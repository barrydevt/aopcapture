import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peaks, toDb, PeakHold, renderMeter, visibleWidth, METER_FLOOR_DB, SILENCE_DB } from '../src/levels.js';

test('constants', () => { assert.equal(METER_FLOOR_DB, -60); assert.equal(SILENCE_DB, -50); });

test('peaks per channel', () => {
  const p = peaks(new Float32Array([0.1, -0.5, 0.3, 0.2]), 2);
  assert.ok(Math.abs(p[0] - 0.3) < 1e-6 && Math.abs(p[1] - 0.5) < 1e-6);
});

test('toDb', () => {
  assert.equal(toDb(1), 0);
  assert.equal(Math.round(toDb(0.5) * 10) / 10, -6);
  assert.equal(toDb(0), -Infinity);
});

test('peak hold holds then falls', () => {
  const h = new PeakHold({ holdMs: 1500, fallDbPerSec: 20 });
  assert.equal(h.update(-6, 0), -6);
  assert.equal(h.update(-30, 1000), -6);
  assert.equal(h.update(-30, 2500), -26);
  assert.equal(h.update(-30, 5000), -30);
  assert.equal(h.update(-3, 5100), -3);
});

const sample = {
  elapsedMs: 7300,
  source: 'all system audio',
  channels: [{ db: -6.2, holdDb: -3, clipped: false }, { db: -7.8, holdDb: -4, clipped: false }],
  waiting: false,
  prompt: null,
};

test('lines never exceed columns', () => {
  for (const cols of [40, 60, 80, 200]) {
    for (const s of [sample, { ...sample, waiting: true }, { ...sample, prompt: 'Discard this take? y/n' },
      { ...sample, source: 'a very long application name that goes on and on and on' }]) {
      const lines = renderMeter(s, cols);
      assert.equal(lines.length, 3);
      for (const l of lines) assert.ok(visibleWidth(l) <= cols, `${cols}: ${visibleWidth(l)} "${l}"`);
    }
  }
});

test('header shows time, source and hints', () => {
  const h = renderMeter(sample, 100)[0].replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(h.includes('● REC'));
  assert.ok(h.includes('00:07.3'));
  assert.ok(h.includes('all system audio'));
  assert.ok(h.includes('Esc save · Ctrl-C discard'));
});

test('minutes roll over', () => {
  assert.ok(renderMeter({ ...sample, elapsedMs: 75_050 }, 100)[0].includes('01:15.0'));
});

test('waiting replaces hints', () => {
  const [h] = renderMeter({ ...sample, waiting: true }, 100);
  assert.ok(h.includes('waiting for audio…'));
  assert.ok(!h.includes('Esc save'));
});

test('custom waiting text', () => {
  const [h] = renderMeter({ ...sample, waiting: 'waiting for Spotify…' }, 100);
  assert.ok(h.includes('waiting for Spotify…'));
});

test('prompt replaces hints', () => {
  const [h] = renderMeter({ ...sample, prompt: 'Discard this take? y/n' }, 100);
  assert.ok(h.includes('Discard this take? y/n'));
  assert.ok(!h.includes('Esc save'));
});

test('channel lines have labels and readouts', () => {
  const [, l, r] = renderMeter(sample, 80);
  assert.match(l, /^ L /);
  assert.match(r, /^ R /);
  assert.ok(l.includes('-6.2 dB'));
  assert.ok(r.includes('-7.8 dB'));
  assert.ok(l.includes('│'));
});

test('bar fill is proportional', () => {
  const half = renderMeter({ ...sample, channels: [{ db: -30, holdDb: -Infinity, clipped: false }] }, 80)[1];
  const plain = half.replace(/\x1b\[[0-9;]*m/g, '');
  const filled = (plain.match(/█/g) || []).length;
  const empty = (plain.match(/░/g) || []).length;
  assert.ok(Math.abs(filled - empty) <= 1, `${filled} vs ${empty}`);
});

test('clip shows CLIP', () => {
  const [, l] = renderMeter({ ...sample, channels: [{ db: 0, holdDb: 0, clipped: true }, sample.channels[1]] }, 80);
  assert.ok(l.includes('CLIP'));
});

test('-inf below floor', () => {
  const [, l] = renderMeter({ ...sample, channels: [{ db: -Infinity, holdDb: -Infinity, clipped: false }] }, 80);
  assert.ok(l.includes('-inf dB'));
});

test('mono label', () => {
  assert.match(renderMeter({ ...sample, channels: [sample.channels[0]] }, 80)[1], /^ M /);
});
