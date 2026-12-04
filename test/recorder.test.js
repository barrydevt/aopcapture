import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { record } from '../src/recorder.js';
import { HelperError } from '../src/tapcap.js';

class FakeTap extends EventEmitter {
  constructor() { super(); this.pidUpdates = []; this.stopped = false; }
  updatePids(p) { this.pidUpdates.push(p); }
  async stop() { this.stopped = true; }
  format(sampleRate = 48000, channels = 2) { this.emit('format', { sampleRate, channels }); }
  audio(seconds, amp, sampleRate = 48000, channels = 2) {
    const frames = Math.round(seconds * sampleRate);
    const f = new Float32Array(frames * channels);
    if (amp) for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) f[i * channels + c] = amp * Math.sin(i / 10);
    this.emit('data', Buffer.from(f.buffer));
  }
}

async function setup(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'capture-rec-'));
  const tap = new FakeTap();
  const tapCalls = [];
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = extra.columns ?? 80;
  let screen = '';
  output.on('data', (d) => { screen += d; });
  const signals = new EventEmitter();
  const outputPath = join(dir, 'take.wav');
  const run = record({
    outputPath,
    crop: false,
    source: { all: true },
    sourceLabel: 'all system audio',
    tapFactory: (src) => { tapCalls.push(src); return tap; },
    input,
    output,
    signals,
    frameMs: 5,
    ...extra,
  });
  const key = async (s) => { input.write(Buffer.from(s, 'latin1')); await sleep(60); };
  return { dir, tap, tapCalls, input, output, signals, outputPath, run, key, screen: () => screen };
}

const exists = async (p) => { try { await stat(p); return true; } catch { return false; } };
const dataBytes = async (p) => (await readFile(p)).readUInt32LE(54);

test('Esc saves a playable WAV', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.5, 0.5);
  await s.key('\x1b');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.reason, 'esc');
  assert.equal(r.path, s.outputPath);
  assert.equal(r.sampleRate, 48000);
  assert.equal(r.channels, 2);
  assert.ok(Math.abs(r.seconds - 0.5) < 0.01);
  assert.equal(await dataBytes(s.outputPath), 24000 * 8);
  assert.equal(await exists(s.outputPath + '.partial'), false);
  assert.ok(s.tap.stopped);
});

test('meter is drawn while recording', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await sleep(30);
  await s.key('\x1b');
  await s.run;
  assert.ok(s.screen().includes('REC'));
  assert.ok(s.screen().includes('all system audio'));
});

test('Ctrl-C then n keeps recording, then Esc saves', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await s.key('\x03');
  assert.ok(s.screen().includes('Discard this take? y/n'));
  await s.key('n');
  s.tap.audio(0.1, 0.5);
  await s.key('\x1b');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(await dataBytes(s.outputPath), 2 * 4800 * 8);
});

test('audio during the prompt is kept', async () => {
  const s = await setup();
  s.tap.format();
  await s.key('\x03');
  s.tap.audio(0.1, 0.5);
  await s.key('n');
  await s.key('\x1b');
  await s.run;
  assert.equal(await dataBytes(s.outputPath), 4800 * 8);
});

test('Ctrl-C then y discards and deletes files', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await s.key('\x03');
  await s.key('y');
  const r = await s.run;
  assert.equal(r.status, 'discarded');
  assert.deepEqual(await readdir(s.dir), []);
});

test('Ctrl-C twice discards', async () => {
  const s = await setup();
  s.tap.format();
  await s.key('\x03');
  await s.key('\x03');
  assert.equal((await s.run).status, 'discarded');
  assert.deepEqual(await readdir(s.dir), []);
});

test('Ctrl-C then Esc closes prompt, keeps recording', async () => {
  const s = await setup();
  s.tap.format();
  await s.key('\x03');
  await s.key('\x1b');
  let done = false;
  s.run.then(() => { done = true; });
  await sleep(30);
  assert.equal(done, false);
  s.tap.audio(0.1, 0.5);
  await s.key('\x1b');
  assert.equal((await s.run).status, 'saved');
});

test('SIGHUP while prompt open still saves', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await s.key('\x03');
  s.signals.emit('SIGHUP');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.reason, 'signal');
  assert.ok(await exists(s.outputPath));
});

test('helper crash mid-take saves', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await sleep(10);
  s.tap.emit('error', new HelperError('crashed', 'boom'));
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.reason, 'helper');
  assert.match(r.warning, /boom/);
});

test('helper error before audio rejects', async () => {
  const s = await setup();
  s.tap.emit('error', new HelperError('permission'));
  await assert.rejects(s.run, (e) => e instanceof HelperError && e.code === 'permission');
  assert.deepEqual(await readdir(s.dir), []);
});

test('formatChange saves with warning', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await sleep(10);
  s.tap.emit('formatChange', { sampleRate: 44100, channels: 2 });
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.reason, 'formatChange');
  assert.equal(r.warning, 'Output device changed — recording stopped and saved.');
});

test('limit reached saves', async () => {
  const s = await setup({ maxDataBytes: 800 });
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.reason, 'limit');
  assert.equal(await dataBytes(s.outputPath), 800);
});

test('crop trims and reports croppedSeconds', async () => {
  const s = await setup({ crop: true });
  s.tap.format();
  s.tap.audio(1, 0);
  s.tap.audio(0.5, 0.5);
  s.tap.audio(1, 0);
  await s.key('\x1b');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.ok(Math.abs(r.croppedSeconds - 2.0) < 0.02, `cropped ${r.croppedSeconds}`);
  assert.ok(Math.abs(r.seconds - 0.5) < 0.02);
  assert.equal(await exists(s.outputPath + '.partial'), false);
});

test('crop on silent take → empty, no files', async () => {
  const s = await setup({ crop: true });
  s.tap.format();
  s.tap.audio(0.2, 0);
  await s.key('\x1b');
  assert.equal((await s.run).status, 'empty');
  assert.deepEqual(await readdir(s.dir), []);
});

test('silent take without crop saves with warning', async () => {
  const s = await setup();
  s.tap.format();
  s.tap.audio(0.2, 0);
  await s.key('\x1b');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.warning, 'Take is silent — nothing was playing?');
});

test('Esc before any audio → empty', async () => {
  const s = await setup();
  await s.key('\x1b');
  assert.equal((await s.run).status, 'empty');
  assert.deepEqual(await readdir(s.dir), []);
});

test('app mode waits, then follows pid changes', async () => {
  const watcher = new EventEmitter();
  watcher.stop = () => { watcher.stopped = true; };
  const s = await setup({ source: { app: 'spotify' }, sourceLabel: 'Spotify', appWatcher: () => watcher });
  await sleep(20);
  assert.equal(s.tapCalls.length, 0);
  assert.ok(s.screen().includes('waiting for Spotify…'));
  watcher.emit('pids', [10]);
  assert.deepEqual(s.tapCalls, [{ pids: [10] }]);
  watcher.emit('pids', [10, 11]);
  assert.deepEqual(s.tap.pidUpdates, [[10, 11]]);
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await s.key('\x1b');
  assert.equal((await s.run).status, 'saved');
  assert.ok(watcher.stopped);
});

test('raw mode and cursor restored', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  const raw = [];
  input.setRawMode = (v) => { raw.push(v); };
  const s = await setup({ input });
  s.tap.format();
  input.write('\x1b');
  await sleep(60);
  await s.run;
  assert.deepEqual(raw, [true, false]);
  assert.ok(s.screen().includes('\x1b[?25l'));
  assert.ok(s.screen().endsWith('\x1b[?25h'));
});

// ---- gap filling: the tap sends nothing while the source is silent ----------

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}
const framesIn = async (p) => (await readFile(p)).readUInt32LE(54) / 8;

test('silence before the first audio is recorded', async () => {
  const clock = fakeClock();
  const s = await setup({ now: clock.now });
  s.tap.format();
  clock.advance(1000);
  await sleep(30);
  s.tap.audio(0.1, 0.5);
  await s.key('\x1b');
  const r = await s.run;
  const frames = await framesIn(s.outputPath);
  assert.ok(Math.abs(frames - (48000 + 4800)) <= 480, `frames ${frames}`);
  const b = await readFile(s.outputPath);
  assert.equal(b.readFloatLE(58 + 1000 * 8), 0);
  assert.ok(Math.abs(r.seconds - 1.1) < 0.02);
});

test('a pause mid-take is kept as silence', async () => {
  const clock = fakeClock();
  const s = await setup({ now: clock.now });
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  clock.advance(1000);
  await sleep(30);
  s.tap.audio(0.1, 0.5);
  await s.key('\x1b');
  await s.run;
  const frames = await framesIn(s.outputPath);
  assert.ok(Math.abs(frames - (4800 + 48000 + 4800)) <= 480, `frames ${frames}`);
});

test('trailing silence before Esc is recorded', async () => {
  const clock = fakeClock();
  const s = await setup({ now: clock.now });
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  clock.advance(600);
  await s.key('\x1b');
  await s.run;
  const frames = await framesIn(s.outputPath);
  assert.ok(Math.abs(frames - (4800 + 0.6 * 48000)) <= 480, `frames ${frames}`);
});

test('continuous audio is never padded, even if the clock runs fast', async () => {
  const clock = fakeClock();
  const s = await setup({ now: clock.now });
  s.tap.format();
  for (let i = 0; i < 100; i++) {
    s.tap.audio(0.01, 0.5);
    clock.advance(11); // wall clock 10% faster than the audio
  }
  await s.key('\x1b');
  await s.run;
  assert.equal(await framesIn(s.outputPath), 100 * 480);
});

test('crop trims gap-filled leading and trailing silence', async () => {
  const clock = fakeClock();
  const s = await setup({ now: clock.now, crop: true });
  s.tap.format();
  clock.advance(1000);
  await sleep(30);
  s.tap.audio(0.5, 0.5);
  clock.advance(1000);
  await s.key('\x1b');
  const r = await s.run;
  assert.ok(Math.abs(r.seconds - 0.5) < 0.02, `seconds ${r.seconds}`);
  assert.ok(Math.abs(r.croppedSeconds - 2.0) < 0.05, `cropped ${r.croppedSeconds}`);
});

// ---- final review fixes -------------------------------------------------------

test('take is still saved when restoring a hung-up terminal fails', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = (v) => { if (!v) input.emit('error', new Error('EIO: tcsetattr failed')); };
  const s = await setup({ input });
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  s.signals.emit('SIGHUP');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.ok(await exists(s.outputPath));
  assert.equal(await exists(s.outputPath + '.partial'), false);
});

test('meter lines fit terminals narrower than 40 columns', async () => {
  const s = await setup({ columns: 30 });
  s.tap.format();
  s.tap.audio(0.1, 0.5);
  await sleep(30);
  await s.key('\x1b');
  await s.run;
  const frames = s.screen().split('\n').map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, ''));
  for (const l of frames) assert.ok([...l].length <= 29, `${[...l].length}: "${l}"`);
});

test('terminal resize clears and redraws the meter', async () => {
  const s = await setup();
  s.tap.format();
  await sleep(20);
  s.output.columns = 60;
  s.output.emit('resize');
  await sleep(20);
  await s.key('\x1b');
  await s.run;
  assert.ok(s.screen().includes('\x1b[J'), 'clears below cursor after resize');
});

test('varispeed relabels the saved file and reports playback', async () => {
  const s = await setup({ varispeed: 44100 / 48000 });
  s.tap.format();
  s.tap.audio(0.5, 0.5);
  await s.key('\x1b');
  const r = await s.run;
  const b = await readFile(s.outputPath);
  assert.equal(b.readUInt32LE(24), 44100);
  assert.equal(r.varispeed, 44100 / 48000);
  assert.equal(r.playbackRate, 44100);
  assert.equal(await dataBytes(s.outputPath), 24000 * 8);
});

test('varispeed applies after crop', async () => {
  const s = await setup({ crop: true, varispeed: 0.5 });
  s.tap.format();
  s.tap.audio(1, 0);
  s.tap.audio(0.5, 0.5);
  s.tap.audio(1, 0);
  await s.key('\x1b');
  const r = await s.run;
  assert.ok(Math.abs(r.seconds - 0.5) < 0.02);
  assert.equal((await readFile(s.outputPath)).readUInt32LE(24), 24000);
});

test('lo-fi effects are applied to the saved take', async () => {
  const s = await setup({ effects: { crush: 8, crackle: false, wobble: false } });
  s.tap.format();
  s.tap.audio(0.2, 0.5);
  await s.key('\x1b');
  const r = await s.run;
  assert.equal(r.status, 'saved');
  assert.equal(r.effects, '8-bit crush');
  const b = await readFile(s.outputPath);
  for (let off = 58; off < b.length; off += 4) {
    const x = b.readFloatLE(off);
    assert.ok(Math.abs(x * 128 - Math.round(x * 128)) < 1e-6);
  }
  assert.deepEqual((await readdir(s.dir)).sort(), ['take.wav']);
});

test('effects run after crop, before varispeed', async () => {
  const s = await setup({ crop: true, varispeed: 0.5, effects: { crush: 12, crackle: true, wobble: true } });
  s.tap.format();
  s.tap.audio(1, 0);
  s.tap.audio(0.5, 0.5);
  s.tap.audio(1, 0);
  await s.key('\x1b');
  const r = await s.run;
  assert.ok(Math.abs(r.seconds - 0.5) < 0.02, `seconds ${r.seconds}`);
  assert.equal((await readFile(s.outputPath)).readUInt32LE(24), 24000);
  assert.equal(r.effects, 'wobble + 12-bit crush + crackle');
  assert.deepEqual((await readdir(s.dir)).sort(), ['take.wav']);
});
