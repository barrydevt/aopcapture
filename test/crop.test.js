import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findCropRange, cropWavFile } from '../src/crop.js';
import { WavWriter } from '../src/wav.js';

function mono(...segments) {
  const out = [];
  for (const [n, v] of segments) for (let i = 0; i < n; i++) out.push(v);
  return new Float32Array(out);
}

test('trims leading and trailing silence with padding', () => {
  const s = mono([100, 0], [10, 0.5], [100, 0]);
  assert.deepEqual(findCropRange(s, 1, { padFrames: 5 }), { start: 95, end: 115 });
});

test('loud in either channel counts', () => {
  const s = new Float32Array(40);
  s[2 * 10 + 1] = 0.9; // frame 10, right channel
  assert.deepEqual(findCropRange(s, 2, { padFrames: 3 }), { start: 7, end: 14 });
});

test('negative samples count as loud', () => {
  const s = mono([5, 0], [1, -0.5], [5, 0]);
  assert.deepEqual(findCropRange(s, 1, { padFrames: 0 }), { start: 5, end: 6 });
});

test('quiet below -50 dBFS is silence', () => {
  assert.equal(findCropRange(mono([50, 0.003]), 1, { padFrames: 0 }), null);
  assert.notEqual(findCropRange(mono([50, 0.0032]), 1, { padFrames: 0 }), null);
});

test('clamps padding at file edges', () => {
  const s = mono([1, 0.9], [10, 0], [1, 0.9]);
  assert.deepEqual(findCropRange(s, 1, { padFrames: 5 }), { start: 0, end: 12 });
});

async function writeTake(path, { sampleRate = 48000, channels = 2, segments }) {
  const w = await WavWriter.open(path, { sampleRate, channels });
  for (const [seconds, amp] of segments) {
    const frames = Math.round(seconds * sampleRate);
    const f = new Float32Array(frames * channels);
    if (amp) for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) f[i * channels + c] = amp * Math.sin(i / 10);
    await w.write(Buffer.from(f.buffer));
  }
  await w.close();
}

test('cropWavFile writes a valid cropped WAV', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-crop-'));
  const src = join(dir, 'in.wav');
  const dst = join(dir, 'out.wav');
  await writeTake(src, { segments: [[1, 0], [0.5, 0.5], [1, 0]] });
  const r = await cropWavFile(src, dst, {});
  // sin(i/10) is ~0 at i=0, so the first loud frame is a little after 48000; allow slack.
  assert.equal(r.sampleRate, 48000);
  assert.equal(r.channels, 2);
  assert.ok(Math.abs(r.keptFrames - (24000 + 2 * 240)) < 10, `kept ${r.keptFrames}`);
  assert.equal(r.keptFrames + r.croppedFrames, 120000);
  const b = await readFile(dst);
  assert.equal(b.readUInt32LE(54), r.keptFrames * 8);
  assert.equal(b.readUInt32LE(46), r.keptFrames);
  assert.equal(b.length, 58 + r.keptFrames * 8);
});

test('cropWavFile spans chunk boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-crop-'));
  const src = join(dir, 'in.wav');
  const dst = join(dir, 'out.wav');
  // 6 s of stereo float at 48k = 2.3 MB, more than one 1 MiB chunk on each side.
  await writeTake(src, { segments: [[3, 0], [0.01, 0.9], [3, 0]] });
  const r = await cropWavFile(src, dst, { padMs: 0 });
  assert.ok(r.keptFrames > 400 && r.keptFrames <= 480, `kept ${r.keptFrames}`);
});

test('cropWavFile on silence returns null and writes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-crop-'));
  const src = join(dir, 'in.wav');
  const dst = join(dir, 'out.wav');
  await writeTake(src, { segments: [[0.5, 0]] });
  assert.equal(await cropWavFile(src, dst, {}), null);
  await assert.rejects(stat(dst));
});
