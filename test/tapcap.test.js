import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { matchApp, listProcesses, startTap, watchApp, helperPath, HelperError } from '../src/tapcap.js';
import { UsageError } from '../src/args.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-tapcap.js', import.meta.url));
const KEYS = ['CAPTURE_TAPCAP', 'FAKE_LIST', 'FAKE_MODE'];
afterEach(() => { for (const k of KEYS) delete process.env[k]; });
function useFake(vars = {}) { Object.assign(process.env, { CAPTURE_TAPCAP: FAKE }, vars); }

const list = {
  apps: [{ pid: 10, bundleId: 'com.spotify.client', name: 'Spotify' }, { pid: 20, bundleId: 'com.apple.Music', name: 'Music' }],
  audio: [
    { pid: 11, bundleId: 'com.spotify.client.helper', name: 'Spotify Helper', isRunningOutput: true },
    { pid: 10, bundleId: 'com.spotify.client', name: 'Spotify', isRunningOutput: false },
    { pid: 30, bundleId: 'com.spotify.clientish', name: 'Other', isRunningOutput: true },
  ],
};

test('matches name case-insensitively and includes helpers', () => {
  const m = matchApp('spotify', list);
  assert.equal(m.app.name, 'Spotify');
  assert.deepEqual(m.pids, [10, 11]);
});
test('does not include lookalike bundle ids', () => assert.ok(!matchApp('Spotify', list).pids.includes(30)));
test('matches bundle id substring', () => assert.equal(matchApp('apple.mus', list).app.name, 'Music'));
test('ambiguous query throws UsageError listing both', () =>
  assert.throws(() => matchApp('i', list), (e) => e instanceof UsageError && e.message.includes('Spotify') && e.message.includes('Music')));
test('no match throws noProcess', () =>
  assert.throws(() => matchApp('tidal', list), (e) => e instanceof HelperError && e.code === 'noProcess'));
test('running app with no audio procs yet → pids []', () =>
  assert.deepEqual(matchApp('music', list).pids, []));
test('same app listed twice is not ambiguous', () => {
  const l = { apps: [...list.apps, { pid: 12, bundleId: 'com.spotify.client', name: 'Spotify' }], audio: [] };
  assert.equal(matchApp('spotify', l).app.bundleId, 'com.spotify.client');
});

test('helperPath honours CAPTURE_TAPCAP', () => {
  useFake();
  assert.equal(helperPath(), FAKE);
});

test('missing helper gives HelperError missing', async () => {
  process.env.CAPTURE_TAPCAP = '/nonexistent/tapcap';
  await assert.rejects(listProcesses(), (e) => e instanceof HelperError && e.code === 'missing' && /npm run build/.test(e.message));
});

test('listProcesses parses helper JSON', async () => {
  useFake({ FAKE_LIST: JSON.stringify(list) });
  assert.deepEqual(await listProcesses(), list);
});

test('session emits format then data', async () => {
  useFake();
  const s = startTap({ all: true });
  const [fmt] = await once(s, 'format');
  assert.deepEqual(fmt, { sampleRate: 48000, channels: 2 });
  const [buf] = await once(s, 'data');
  assert.ok(buf.length > 0);
  await s.stop();
});

test('permission error is mapped', async () => {
  useFake({ FAKE_MODE: 'error:permission' });
  const s = startTap({ all: true });
  const [err] = await once(s, 'error');
  assert.equal(err.code, 'permission');
  assert.match(err.message, /Screen & System Audio Recording/);
});

test('updatePids reaches helper', async () => {
  useFake();
  const s = startTap({ pids: [11] });
  await once(s, 'format');
  const got = new Promise((res) => s.on('debug', res));
  s.updatePids([11, 12]);
  assert.equal((await got).pids, '11,12');
  await s.stop();
});

test('unexpected exit is crashed', async () => {
  useFake({ FAKE_MODE: 'die@50' });
  const s = startTap({ all: true });
  const [err] = await once(s, 'error');
  assert.equal(err.code, 'crashed');
});

test('formatChange is emitted', async () => {
  useFake({ FAKE_MODE: 'formatChange@30' });
  const s = startTap({ all: true });
  const [fc] = await once(s, 'formatChange');
  assert.deepEqual(fc, { sampleRate: 44100, channels: 2 });
  await s.stop();
});

test('stop does not emit error', async () => {
  useFake();
  const s = startTap({ all: true });
  await once(s, 'format');
  let errored = false;
  s.on('error', () => { errored = true; });
  await s.stop();
  assert.equal(errored, false);
});

test('watchApp emits on change only', async () => {
  const lists = [
    { apps: list.apps, audio: [list.audio[1]] },
    { apps: list.apps, audio: [list.audio[1]] },
    { apps: list.apps, audio: list.audio },
  ];
  let i = 0;
  const w = watchApp('spotify', { intervalMs: 5, list: async () => lists[Math.min(i++, 2)] });
  const seen = [];
  await new Promise((res) => w.on('pids', (p) => { seen.push(p); if (seen.length === 2) res(); }));
  w.stop();
  assert.deepEqual(seen, [[10], [10, 11]]);
});

test('watchApp does not emit an empty set first', async () => {
  let i = 0;
  const lists = [{ apps: list.apps, audio: [] }, { apps: list.apps, audio: [list.audio[0]] }];
  const w = watchApp('spotify', { intervalMs: 5, list: async () => lists[Math.min(i++, 1)] });
  const [p] = await once(w, 'pids');
  w.stop();
  assert.deepEqual(p, [11]);
});
