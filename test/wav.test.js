import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WavWriter, WAV_HEADER_BYTES, setWavSampleRate } from '../src/wav.js';

async function tmpFile(name = 'a.wav') {
  return join(await mkdtemp(join(tmpdir(), 'capture-wav-')), name);
}
const floats = (...xs) => Buffer.from(new Float32Array(xs).buffer);

test('header for 48k stereo after 3 frames', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 48000, channels: 2 });
  await w.write(floats(0.1, 0.2, 0.3, 0.4, 0.5, 0.6));
  assert.equal(w.frames, 3);
  await w.close();
  const b = await readFile(p);
  assert.equal(WAV_HEADER_BYTES, 58);
  assert.equal(b.length, 58 + 24);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), 50 + 24);
  assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  assert.equal(b.toString('ascii', 12, 16), 'fmt ');
  assert.equal(b.readUInt32LE(16), 18);
  assert.equal(b.readUInt16LE(20), 3);
  assert.equal(b.readUInt16LE(22), 2);
  assert.equal(b.readUInt32LE(24), 48000);
  assert.equal(b.readUInt32LE(28), 384000);
  assert.equal(b.readUInt16LE(32), 8);
  assert.equal(b.readUInt16LE(34), 32);
  assert.equal(b.readUInt16LE(36), 0);
  assert.equal(b.toString('ascii', 38, 42), 'fact');
  assert.equal(b.readUInt32LE(42), 4);
  assert.equal(b.readUInt32LE(46), 3);
  assert.equal(b.toString('ascii', 50, 54), 'data');
  assert.equal(b.readUInt32LE(54), 24);
  assert.ok(Math.abs(b.readFloatLE(58) - 0.1) < 1e-7);
});

test('44.1k mono header uses given format', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 44100, channels: 1 });
  await w.close();
  const b = await readFile(p);
  assert.equal(b.readUInt16LE(22), 1);
  assert.equal(b.readUInt32LE(24), 44100);
  assert.equal(b.readUInt32LE(28), 176400);
  assert.equal(b.readUInt16LE(32), 4);
});

test('partial frame is held until completed', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 48000, channels: 1 });
  const one = floats(0.25);
  await w.write(one.subarray(0, 1));
  assert.equal(w.frames, 0);
  await w.write(one.subarray(1));
  assert.equal(w.frames, 1);
  await w.close();
  const b = await readFile(p);
  assert.equal(b.readFloatLE(58), 0.25);
});

test('patchHeader makes an unclosed file valid', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 48000, channels: 2 });
  await w.write(floats(1, 1, 1, 1));
  await w.patchHeader();
  const b = await readFile(p);
  assert.equal(b.readUInt32LE(4), 50 + 16);
  assert.equal(b.readUInt32LE(46), 2);
  assert.equal(b.readUInt32LE(54), 16);
  await w.close();
});

test('stops at maxDataBytes', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 48000, channels: 1, maxDataBytes: 16 });
  const r = await w.write(floats(1, 2, 3, 4, 5, 6));
  assert.equal(r.full, true);
  await w.close();
  const b = await readFile(p);
  assert.equal(b.readUInt32LE(54), 16);
  assert.equal(b.length, 58 + 16);
});

test('below limit is not full', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 48000, channels: 1 });
  assert.deepEqual(await w.write(floats(1)), { full: false });
  await w.close();
});

test('setWavSampleRate rewrites rate and byte rate only', async () => {
  const p = await tmpFile();
  const w = await WavWriter.open(p, { sampleRate: 44100, channels: 2 });
  await w.write(floats(0.1, 0.2, 0.3, 0.4));
  await w.close();
  const before = await readFile(p);
  await setWavSampleRate(p, 40517);
  const b = await readFile(p);
  assert.equal(b.readUInt32LE(24), 40517);
  assert.equal(b.readUInt32LE(28), 40517 * 8);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(44100 * 8, 28);
  assert.deepEqual(b, before);
});
