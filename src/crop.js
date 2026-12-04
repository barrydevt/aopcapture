import { open } from 'node:fs/promises';
import { WAV_HEADER_BYTES, buildWavHeader } from './wav.js';

const CHUNK_BYTES = 1 << 20;

export const dbToLinear = (db) => 10 ** (db / 20);

export function findCropRange(samples, channels, { thresholdDb = -50, padFrames = 0 } = {}) {
  const t = dbToLinear(thresholdDb);
  const frames = Math.floor(samples.length / channels);
  let first = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= t) {
      const f = Math.floor(i / channels);
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0) return null;
  return { start: Math.max(0, first - padFrames), end: Math.min(frames, last + 1 + padFrames) };
}

function readFormat(h) {
  if (h.toString('ascii', 0, 4) !== 'RIFF' || h.toString('ascii', 50, 54) !== 'data' || h.readUInt16LE(20) !== 3) {
    throw new Error('not an aopcapture float WAV');
  }
  return { channels: h.readUInt16LE(22), sampleRate: h.readUInt32LE(24), dataBytes: h.readUInt32LE(54) };
}

export async function cropWavFile(src, dst, { thresholdDb = -50, padMs = 5 } = {}) {
  const fh = await open(src, 'r');
  try {
    const h = Buffer.alloc(WAV_HEADER_BYTES);
    await fh.read(h, 0, WAV_HEADER_BYTES, 0);
    const { channels, sampleRate, dataBytes } = readFormat(h);
    const frameBytes = channels * 4;
    const totalFrames = Math.floor(dataBytes / frameBytes);
    const t = dbToLinear(thresholdDb);
    const chunk = Buffer.alloc(CHUNK_BYTES - (CHUNK_BYTES % frameBytes));

    let first = -1;
    let last = -1;
    for (let off = 0; off < totalFrames * frameBytes; off += chunk.length) {
      const n = Math.min(chunk.length, totalFrames * frameBytes - off);
      await fh.read(chunk, 0, n, WAV_HEADER_BYTES + off);
      const f = new Float32Array(chunk.buffer, chunk.byteOffset, n / 4);
      for (let i = 0; i < f.length; i++) {
        if (Math.abs(f[i]) >= t) {
          const frame = (off / 4 + i) / channels | 0;
          if (first < 0) first = frame;
          last = frame;
        }
      }
    }
    if (first < 0) return null;

    const pad = Math.round((padMs / 1000) * sampleRate);
    const start = Math.max(0, first - pad);
    const end = Math.min(totalFrames, last + 1 + pad);
    const keptFrames = end - start;

    const out = await open(dst, 'wx');
    try {
      await out.write(buildWavHeader({ sampleRate, channels, frames: keptFrames }), 0, WAV_HEADER_BYTES, 0);
      let written = 0;
      const total = keptFrames * frameBytes;
      while (written < total) {
        const n = Math.min(chunk.length, total - written);
        await fh.read(chunk, 0, n, WAV_HEADER_BYTES + start * frameBytes + written);
        await out.write(chunk, 0, n, WAV_HEADER_BYTES + written);
        written += n;
      }
    } finally {
      await out.close();
    }
    return { keptFrames, croppedFrames: totalFrames - keptFrames, sampleRate, channels };
  } finally {
    await fh.close();
  }
}
