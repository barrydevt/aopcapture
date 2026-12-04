import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summary } from '../src/summary.js';

const plain = (lines) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));

test('saved with crop', () => {
  assert.deepEqual(plain(summary({ status: 'saved', path: '/w/recordings/baz.wav', seconds: 6.1, sampleRate: 48000, channels: 2, croppedSeconds: 1.2 }, '/w')),
    ['✓ Saved recordings/baz.wav  (6.1s, 48kHz stereo, 1.2s silence cropped)']);
});

test('saved without crop, 44.1k mono', () => {
  assert.deepEqual(plain(summary({ status: 'saved', path: '/w/a.wav', seconds: 2, sampleRate: 44100, channels: 1 }, '/w')),
    ['✓ Saved a.wav  (2.0s, 44.1kHz mono)']);
});

test('outside cwd shows absolute path', () => {
  assert.match(plain(summary({ status: 'saved', path: '/Users/u/Desktop/t.wav', seconds: 1, sampleRate: 48000, channels: 6 }, '/w'))[0],
    /^✓ Saved \/Users\/u\/Desktop\/t\.wav {2}\(1\.0s, 48kHz 6ch\)$/);
});

test('warning on its own line', () => {
  const l = summary({ status: 'saved', path: '/w/a.wav', seconds: 1, sampleRate: 48000, channels: 2, warning: 'Take is silent — nothing was playing?' }, '/w');
  assert.equal(l.length, 2);
  assert.equal(plain(l)[1], 'Take is silent — nothing was playing?');
  assert.ok(l[1].startsWith('\x1b[33m'));
});

test('discarded and empty', () => {
  assert.deepEqual(summary({ status: 'discarded' }, '/w'), ['✗ Discarded take']);
  assert.deepEqual(summary({ status: 'empty' }, '/w'), ['– Nothing saved: the take was silent']);
});

test('varispeed shown in summary', () => {
  assert.deepEqual(plain(summary({ status: 'saved', path: '/w/a.wav', seconds: 6, sampleRate: 44100, channels: 2, varispeed: 44100 / 48000, playbackRate: 40517 }, '/w')),
    ['✓ Saved a.wav  (6.0s, 44.1kHz stereo, varispeed ×0.919 → plays 6.5s at 40.5kHz)']);
});

test('effects shown in summary', () => {
  assert.deepEqual(plain(summary({ status: 'saved', path: '/w/a.wav', seconds: 2, sampleRate: 44100, channels: 2, effects: '12-bit crush + crackle' }, '/w')),
    ['✓ Saved a.wav  (2.0s, 44.1kHz stereo, lo-fi: 12-bit crush + crackle)']);
});
