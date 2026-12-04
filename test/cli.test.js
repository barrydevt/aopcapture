import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const BIN = fileURLToPath(new URL('../bin/aopcapture.js', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-tapcap.js', import.meta.url));

function run(args, { cwd, env = {}, killAfterMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, CAPTURE_TAPCAP: FAKE, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    if (killAfterMs) sleep(killAfterMs).then(() => child.kill('SIGTERM'));
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

test('SIGTERM mid-take saves into recordings/', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'capture-cli-'));
  const r = await run(['--output=t.wav'], { cwd, killAfterMs: 600 });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /✓ Saved recordings\/t\.wav {2}\(\d\.\ds, 48kHz stereo\)/);
  assert.deepEqual(await readdir(join(cwd, 'recordings')), ['t.wav']);
});

test('missing helper prints a plain message', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'capture-cli-'));
  const r = await run([], { cwd, env: { CAPTURE_TAPCAP: '/nonexistent/tapcap' }, killAfterMs: 2000 });
  assert.equal(r.code, 1);
  assert.match(r.err, /aopcapture: tapcap helper not found — run 'npm run build'/);
  assert.doesNotMatch(r.err, /at .*\.js:\d+/);
});

test('bad flag prints usage', async () => {
  const r = await run(['--bogus']);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: aopcapture/);
});

test('permission error before audio exits 1 with guidance', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'capture-cli-'));
  const r = await run([], { cwd, env: { FAKE_MODE: 'error:permission' } });
  assert.equal(r.code, 1);
  assert.match(r.err, /Screen & System Audio Recording/);
  assert.deepEqual(await readdir(join(cwd, 'recordings')), []);
});

test('--help prints usage and options, exit 0', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /usage: aopcapture/);
  for (const flag of ['--output', '--app', '--crop', '--slow', '--slower', '--slowest', '--varispeed', '--crush', '--crackle', '--wobble']) {
    assert.ok(r.out.includes(flag), `help mentions ${flag}`);
  }
  assert.doesNotMatch(r.err, /Unknown option/);
});
