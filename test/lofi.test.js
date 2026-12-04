import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Crush, Wobble, Crackle, applyEffects, describeEffects } from '../src/lofi.js';
import { WavWriter } from '../src/wav.js';

const SR = 48000;
function sine(seconds, hz, amp = 0.5, channels = 2, sr = SR) {
  const n = Math.round(seconds * sr);
  const f = new Float32Array(n * channels);
  for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) f[i * channels + c] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return f;
}
const rms = (f) => Math.sqrt(f.reduce((a, x) => a + x * x, 0) / f.length);
function inTwoChunks(makeFx, input, channels = 2) {
  const whole = makeFx().process(input);
  const fx = makeFx();
  const cut = Math.floor(input.length / channels / 3) * channels;
  const a = fx.process(input.subarray(0, cut));
  const b = fx.process(input.subarray(cut));
  return { whole, split: Float32Array.from([...a, ...b]) };
}

// ---- crush ----
test('crush quantises to 12-bit steps', () => {
  const out = new Crush(SR, 2, { bits: 12 }).process(sine(0.05, 440));
  for (const x of out) assert.ok(Math.abs(x * 2048 - Math.round(x * 2048)) < 1e-6, `${x}`);
});
test('crush 8-bit has at most 256 levels', () => {
  const ramp = new Float32Array(20000).map((_, i) => -1 + (2 * i) / 20000);
  const out = new Crush(SR, 1, { bits: 8 }).process(ramp);
  assert.ok(new Set(out).size <= 256);
});
test('crush holds samples at about 26.04 kHz', () => {
  // Noise, not a sine: a sine aliases into runs of repeated values.
  let seed = 12345;
  const noise = new Float32Array(SR).map(() => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 1073741824 - 1; });
  const out = new Crush(SR, 1, { bits: 12 }).process(noise);
  let changes = 0;
  for (let i = 1; i < out.length; i++) if (out[i] !== out[i - 1]) changes++;
  assert.ok(Math.abs(changes - 26040) < 26040 * 0.02, `changes ${changes}`);
});
test('crush is the same processed in chunks', () => {
  const { whole, split } = inTwoChunks(() => new Crush(SR, 2, { bits: 12 }), sine(0.2, 1000));
  assert.deepEqual(split, whole);
});

// ---- wobble ----
test('wobble keeps silence silent', () => {
  assert.ok(new Wobble(SR, 2).process(new Float32Array(SR * 2)).every((x) => x === 0));
});
test('wobble keeps level and bends pitch subtly', () => {
  const input = sine(4, 1000, 0.5, 1);
  const out = new Wobble(SR, 1).process(input);
  assert.ok(Math.abs(rms(out.subarray(SR)) - rms(input.subarray(SR))) < 0.01);
  // Instantaneous frequency from zero-crossing intervals, after the first second.
  const periods = [];
  let last = null;
  for (let i = SR + 1; i < out.length; i++) {
    if (out[i - 1] < 0 && out[i] >= 0) {
      const t = i - 1 + out[i - 1] / (out[i - 1] - out[i]);
      if (last !== null) periods.push(t - last);
      last = t;
    }
  }
  const hz = periods.map((p) => SR / p);
  const dev = Math.max(...hz.map((h) => Math.abs(h - 1000)));
  assert.ok(dev > 2, `pitch should move (max dev ${dev.toFixed(2)} Hz)`);
  assert.ok(dev < 15, `pitch should stay subtle (max dev ${dev.toFixed(2)} Hz)`);
});
test('wobble is the same processed in chunks', () => {
  const { whole, split } = inTwoChunks(() => new Wobble(SR, 2), sine(0.5, 440));
  for (let i = 0; i < whole.length; i++) assert.ok(Math.abs(whole[i] - split[i]) < 1e-6);
});

// ---- crackle ----
test('crackle adds clicks and quiet hiss to silence', () => {
  const out = new Crackle(SR, 2, { seed: 1 }).process(new Float32Array(SR * 2 * 2));
  let peak = 0;
  for (const x of out) peak = Math.max(peak, Math.abs(x));
  assert.ok(peak > 0.02 && peak < 0.6, `peak ${peak}`);
  const sorted = Float32Array.from(out.map(Math.abs)).sort();
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(20 * Math.log10(median) < -50, `hiss median ${20 * Math.log10(median)} dB`);
});
test('crackle is deterministic for a seed and chunk-independent', () => {
  const input = sine(0.5, 440);
  const { whole, split } = inTwoChunks(() => new Crackle(SR, 2, { seed: 7 }), input);
  assert.deepEqual(split, whole);
});
test('crackle leaves the music audible', () => {
  const input = sine(1, 440);
  const out = new Crackle(SR, 2, { seed: 3 }).process(input);
  assert.ok(Math.abs(rms(out) - rms(input)) < 0.02);
});

// ---- file processing ----
test('applyEffects writes a same-length float WAV that differs from the input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aop-lofi-'));
  const src = join(dir, 'in.wav');
  const dst = join(dir, 'out.wav');
  const w = await WavWriter.open(src, { sampleRate: 44100, channels: 2 });
  await w.write(Buffer.from(sine(3, 440, 0.5, 2, 44100).buffer)); // > 1 MiB: crosses chunks
  await w.close();
  const r = await applyEffects(src, dst, { crush: 12, crackle: true, wobble: true });
  assert.equal(r.frames, 3 * 44100);
  const a = await readFile(src);
  const b = await readFile(dst);
  assert.equal(b.length, a.length);
  assert.deepEqual(b.subarray(0, 58), a.subarray(0, 58));
  assert.notDeepEqual(b.subarray(58), a.subarray(58));
});

test('describeEffects', () => {
  assert.equal(describeEffects({ crush: 12, crackle: true, wobble: true }), 'wobble + 12-bit crush + crackle');
  assert.equal(describeEffects({ crush: null, crackle: false, wobble: false }), null);
});
