// Lo-fi effects, applied to a finished take. Each effect processes interleaved
// float32 audio and keeps its state between calls, so a file can be processed
// in chunks with exactly the same result as processing it whole.
import { open } from 'node:fs/promises';
import { WAV_HEADER_BYTES } from './wav.js';

const CHUNK_FRAMES = 1 << 16;

// Small, fast, seedable PRNG (mulberry32), so effects are repeatable in tests.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Early-sampler crush: sample-and-hold down to a lower rate (aliasing included,
// like the originals) and quantise to a lower bit depth. Default is the
// SP-1200 recipe: 12-bit at 26.04 kHz.
export class Crush {
  #channels; #step; #levels; #phase = 1; #held;
  constructor(sampleRate, channels, { bits = 12, targetRate = 26040 } = {}) {
    this.#channels = channels;
    this.#step = Math.min(1, targetRate / sampleRate);
    this.#levels = 2 ** (bits - 1);
    this.#held = new Float32Array(channels);
  }
  process(input) {
    const ch = this.#channels;
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += ch) {
      this.#phase += this.#step;
      if (this.#phase >= 1) {
        this.#phase -= 1;
        for (let c = 0; c < ch; c++) {
          const x = Math.max(-1, Math.min(1, input[i + c]));
          // Two's-complement range: -levels … levels-1 (e.g. 256 steps at 8 bits).
          this.#held[c] = Math.min(this.#levels - 1, Math.round(x * this.#levels)) / this.#levels;
        }
      }
      for (let c = 0; c < ch; c++) out[i + c] = this.#held[c];
    }
    return out;
  }
}

// Wow (slow drift) and flutter (fast shimmer): a modulated delay line read with
// linear interpolation. Pitch deviation ≈ 2π·rate·depth, kept to roughly 10 cents.
export class Wobble {
  #channels; #sr; #wowHz; #wowDepth; #flutterHz; #flutterDepth; #base;
  #buf; #size; #write = 0; #n = 0;
  constructor(sampleRate, channels, { wowHz = 0.5, wowDepthMs = 1.6, flutterHz = 6, flutterDepthMs = 0.1 } = {}) {
    this.#channels = channels;
    this.#sr = sampleRate;
    this.#wowHz = wowHz;
    this.#flutterHz = flutterHz;
    this.#wowDepth = (wowDepthMs / 1000) * sampleRate;
    this.#flutterDepth = (flutterDepthMs / 1000) * sampleRate;
    this.#base = this.#wowDepth + this.#flutterDepth + 2;
    this.#size = Math.ceil(this.#base * 2 + 4);
    this.#buf = new Float32Array(this.#size * channels);
  }
  process(input) {
    const ch = this.#channels;
    const out = new Float32Array(input.length);
    const twoPi = 2 * Math.PI;
    for (let i = 0; i < input.length; i += ch) {
      for (let c = 0; c < ch; c++) this.#buf[this.#write * ch + c] = input[i + c];
      const t = this.#n / this.#sr;
      const delay = this.#base
        + this.#wowDepth * Math.sin(twoPi * this.#wowHz * t)
        + this.#flutterDepth * Math.sin(twoPi * this.#flutterHz * t);
      let pos = this.#write - delay;
      while (pos < 0) pos += this.#size;
      const i0 = Math.floor(pos);
      const i1 = (i0 + 1) % this.#size;
      const frac = pos - i0;
      for (let c = 0; c < ch; c++) {
        out[i + c] = this.#buf[i0 * ch + c] * (1 - frac) + this.#buf[i1 * ch + c] * frac;
      }
      this.#write = (this.#write + 1) % this.#size;
      this.#n++;
    }
    return out;
  }
}

// Vinyl surface: random clicks and pops (short decaying impulses, slightly
// different per channel) plus quiet, softened hiss, mixed under the music.
export class Crackle {
  #channels; #rand; #clickProb; #popProb; #decay; #hissGain; #hissLP = [];
  #env = []; #sign = [];
  constructor(sampleRate, channels, { seed = Date.now(), clicksPerSec = 6, popsPerSec = 0.4, hissDb = -62 } = {}) {
    this.#channels = channels;
    this.#rand = prng(seed);
    this.#clickProb = clicksPerSec / sampleRate;
    this.#popProb = popsPerSec / sampleRate;
    this.#decay = Math.exp(-1 / (0.0008 * sampleRate)); // ~0.8 ms clicks
    this.#hissGain = 10 ** (hissDb / 20) * 3;
    for (let c = 0; c < channels; c++) { this.#hissLP.push(0); this.#env.push(0); this.#sign.push(1); }
  }
  process(input) {
    const ch = this.#channels;
    const r = this.#rand;
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += ch) {
      const u = r();
      let amp = 0;
      if (u < this.#popProb) amp = 0.15 + 0.3 * r();
      else if (u < this.#popProb + this.#clickProb) amp = 0.02 + 0.08 * r();
      for (let c = 0; c < ch; c++) {
        if (amp > 0) {
          this.#env[c] = amp * (0.7 + 0.3 * r());
          this.#sign[c] = r() < 0.5 ? -1 : 1;
        }
        const click = this.#sign[c] * this.#env[c];
        this.#env[c] *= this.#decay;
        this.#hissLP[c] += 0.25 * ((r() * 2 - 1) - this.#hissLP[c]);
        out[i + c] = input[i + c] + click + this.#hissLP[c] * this.#hissGain;
      }
    }
    return out;
  }
}

export function hasEffects(fx) {
  return !!fx && (fx.crush != null || fx.crackle || fx.wobble);
}

export function describeEffects(fx) {
  if (!hasEffects(fx)) return null;
  const parts = [];
  if (fx.wobble) parts.push('wobble');
  if (fx.crush != null) parts.push(`${fx.crush}-bit crush`);
  if (fx.crackle) parts.push('crackle');
  return parts.join(' + ');
}

// Stream a float WAV (as written by WavWriter) through the chain:
// wobble → crush → crackle. Output has the same header and length.
export async function applyEffects(src, dst, fx, { seed } = {}) {
  const inp = await open(src, 'r');
  try {
    const header = Buffer.alloc(WAV_HEADER_BYTES);
    await inp.read(header, 0, WAV_HEADER_BYTES, 0);
    const channels = header.readUInt16LE(22);
    const sampleRate = header.readUInt32LE(24);
    const dataBytes = header.readUInt32LE(54);
    const frameBytes = channels * 4;
    const frames = Math.floor(dataBytes / frameBytes);

    const chain = [];
    if (fx.wobble) chain.push(new Wobble(sampleRate, channels));
    if (fx.crush != null) chain.push(new Crush(sampleRate, channels, { bits: fx.crush }));
    if (fx.crackle) chain.push(new Crackle(sampleRate, channels, seed === undefined ? {} : { seed }));

    const out = await open(dst, 'wx');
    try {
      await out.write(header, 0, WAV_HEADER_BYTES, 0);
      const buf = Buffer.alloc(CHUNK_FRAMES * frameBytes);
      for (let done = 0; done < frames; done += CHUNK_FRAMES) {
        const n = Math.min(CHUNK_FRAMES, frames - done) * frameBytes;
        const off = WAV_HEADER_BYTES + done * frameBytes;
        await inp.read(buf, 0, n, off);
        let samples = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n));
        for (const effect of chain) samples = effect.process(samples);
        await out.write(Buffer.from(samples.buffer), 0, n, off);
      }
    } finally {
      await out.close();
    }
    return { frames, sampleRate, channels };
  } finally {
    await inp.close();
  }
}
