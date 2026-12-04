import { open } from 'node:fs/promises';

// RIFF(12) + fmt chunk(8+18) + fact chunk(8+4) + data chunk header(8)
export const WAV_HEADER_BYTES = 58;
const RIFF_OVERHEAD = WAV_HEADER_BYTES - 8; // RIFF size = 50 + dataBytes
const WAVE_FORMAT_IEEE_FLOAT = 3;

export function maxDataBytesFor(channels) {
  const frameBytes = channels * 4;
  const limit = 0xffffffff - RIFF_OVERHEAD;
  return limit - (limit % frameBytes);
}
export const MAX_DATA_BYTES = maxDataBytesFor(2);

export function buildWavHeader({ sampleRate, channels, frames }) {
  const blockAlign = channels * 4;
  const dataBytes = frames * blockAlign;
  const b = Buffer.alloc(WAV_HEADER_BYTES);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(RIFF_OVERHEAD + dataBytes, 4);
  b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(18, 16);
  b.writeUInt16LE(WAVE_FORMAT_IEEE_FLOAT, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * blockAlign, 28);
  b.writeUInt16LE(blockAlign, 32);
  b.writeUInt16LE(32, 34);
  b.writeUInt16LE(0, 36);
  b.write('fact', 38, 'ascii');
  b.writeUInt32LE(4, 42);
  b.writeUInt32LE(frames, 46);
  b.write('data', 50, 'ascii');
  b.writeUInt32LE(dataBytes, 54);
  return b;
}

// Relabel a finished WAV's sample rate without touching the samples: players then
// run it faster or slower, with pitch and tempo moving together (varispeed).
export async function setWavSampleRate(path, sampleRate) {
  const fh = await open(path, 'r+');
  try {
    const h = Buffer.alloc(WAV_HEADER_BYTES);
    await fh.read(h, 0, WAV_HEADER_BYTES, 0);
    const blockAlign = h.readUInt16LE(32);
    h.writeUInt32LE(sampleRate, 24);
    h.writeUInt32LE(sampleRate * blockAlign, 28);
    await fh.write(h, 24, 8, 24);
  } finally {
    await fh.close();
  }
}

export class WavWriter {
  #fh; #sampleRate; #channels; #frameBytes; #maxDataBytes;
  #dataBytes = 0;
  #carry = Buffer.alloc(0);
  #chain = Promise.resolve();

  constructor(fh, { sampleRate, channels, maxDataBytes }) {
    this.#fh = fh;
    this.#sampleRate = sampleRate;
    this.#channels = channels;
    this.#frameBytes = channels * 4;
    const cap = maxDataBytes ?? maxDataBytesFor(channels);
    this.#maxDataBytes = cap - (cap % this.#frameBytes);
  }

  static async open(path, { sampleRate, channels, maxDataBytes }) {
    const fh = await open(path, 'wx');
    const w = new WavWriter(fh, { sampleRate, channels, maxDataBytes });
    await fh.write(buildWavHeader({ sampleRate, channels, frames: 0 }), 0, WAV_HEADER_BYTES, 0);
    return w;
  }

  get frames() { return this.#dataBytes / this.#frameBytes; }
  get sampleRate() { return this.#sampleRate; }
  get channels() { return this.#channels; }

  #queue(fn) {
    const p = this.#chain.then(fn);
    this.#chain = p.catch(() => {});
    return p;
  }

  write(buf) {
    return this.#queue(async () => {
      let data = this.#carry.length ? Buffer.concat([this.#carry, buf]) : buf;
      const room = this.#maxDataBytes - this.#dataBytes;
      let full = false;
      let whole = data.length - (data.length % this.#frameBytes);
      if (whole >= room) { whole = room; full = true; }
      this.#carry = full ? Buffer.alloc(0) : Buffer.from(data.subarray(whole));
      if (whole > 0) {
        await this.#fh.write(data, 0, whole, WAV_HEADER_BYTES + this.#dataBytes);
        this.#dataBytes += whole;
      }
      return { full };
    });
  }

  patchHeader() {
    return this.#queue(() => this.#writeHeader());
  }

  async #writeHeader() {
    const h = buildWavHeader({ sampleRate: this.#sampleRate, channels: this.#channels, frames: this.frames });
    await this.#fh.write(h, 0, WAV_HEADER_BYTES, 0);
  }

  close() {
    return this.#queue(async () => {
      await this.#writeHeader();
      await this.#fh.close();
    });
  }
}
