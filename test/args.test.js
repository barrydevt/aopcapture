import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCaptureArgs, resolveOutputPath, prepareOutputPath, UsageError } from '../src/args.js';

test('defaults', () => assert.deepEqual(parseCaptureArgs([]), { output: null, crop: false, app: null, varispeed: 1, effects: { crush: null, crackle: false, wobble: false } }));
test('--crop alone is true', () => assert.equal(parseCaptureArgs(['--crop']).crop, true));
test('--crop=true', () => assert.equal(parseCaptureArgs(['--crop=true']).crop, true));
test('--crop=false', () => assert.equal(parseCaptureArgs(['--crop=false']).crop, false));
test('--crop=maybe throws', () => assert.throws(() => parseCaptureArgs(['--crop=maybe']), UsageError));
test('unknown flag throws', () => assert.throws(() => parseCaptureArgs(['--nope']), UsageError));
test('--output and --app', () =>
  assert.deepEqual(parseCaptureArgs(['--output=baz.wav', '--app=spotify']), { output: 'baz.wav', crop: false, app: 'spotify', varispeed: 1, effects: { crush: null, crackle: false, wobble: false } }));

const ctx = { cwd: '/w', home: '/Users/u', now: new Date(2026, 11, 4, 9, 5, 7) };
test('default name', () => assert.equal(resolveOutputPath(null, ctx), '/w/recordings/capture-2026-12-04-090507.wav'));
test('bare name goes in recordings', () => assert.equal(resolveOutputPath('baz.wav', ctx), '/w/recordings/baz.wav'));
test('./ path used as given', () => assert.equal(resolveOutputPath('./baz.wav', ctx), '/w/baz.wav'));
test('~ expanded', () => assert.equal(resolveOutputPath('~/Desktop/baz.wav', ctx), '/Users/u/Desktop/baz.wav'));
test('absolute used as given', () => assert.equal(resolveOutputPath('/tmp/a.wav', ctx), '/tmp/a.wav'));
test('relative subdir used as given', () => assert.equal(resolveOutputPath('takes/a.wav', ctx), '/w/takes/a.wav'));

async function tmp() { return mkdtemp(join(tmpdir(), 'capture-args-')); }

test('creates recordings/', async () => {
  const cwd = await tmp();
  await prepareOutputPath(join(cwd, 'recordings', 'a.wav'), { cwd });
  assert.ok((await stat(join(cwd, 'recordings'))).isDirectory());
});

test('refuses existing file', async () => {
  const cwd = await tmp();
  const p = join(cwd, 'recordings', 'a.wav');
  await prepareOutputPath(p, { cwd });
  await writeFile(p, 'keep');
  await assert.rejects(prepareOutputPath(p, { cwd }), (e) => e instanceof UsageError && /already exists/.test(e.message));
  assert.equal(await readFile(p, 'utf8'), 'keep');
});

test('refuses when a .partial for it exists', async () => {
  const cwd = await tmp();
  const p = join(cwd, 'recordings', 'a.wav');
  await prepareOutputPath(p, { cwd });
  await writeFile(p + '.partial', 'x');
  await assert.rejects(prepareOutputPath(p, { cwd }), UsageError);
});

test('missing non-recordings parent', async () => {
  const cwd = await tmp();
  await assert.rejects(prepareOutputPath(join(cwd, 'nope', 'a.wav'), { cwd }),
    (e) => e instanceof UsageError && e.message.includes('nope'));
});

test('varispeed defaults to 1', () => assert.equal(parseCaptureArgs([]).varispeed, 1));
test('--slow is the 48k→44.1k ratio', () => assert.equal(parseCaptureArgs(['--slow']).varispeed, 44100 / 48000));
test('--varispeed=0.8', () => assert.equal(parseCaptureArgs(['--varispeed=0.8']).varispeed, 0.8));
test('--varispeed out of range throws', () => {
  assert.throws(() => parseCaptureArgs(['--varispeed=0']), UsageError);
  assert.throws(() => parseCaptureArgs(['--varispeed=5']), UsageError);
  assert.throws(() => parseCaptureArgs(['--varispeed=fast']), UsageError);
});
test('--slow with --varispeed throws', () => assert.throws(() => parseCaptureArgs(['--slow', '--varispeed=0.8']), UsageError));
test('--slower is exactly 3 semitones down', () => assert.equal(parseCaptureArgs(['--slower']).varispeed, 2 ** (-3 / 12)));
test('--slowest is 0.75', () => assert.equal(parseCaptureArgs(['--slowest']).varispeed, 0.75));
test('only one speed option at a time', () => {
  assert.throws(() => parseCaptureArgs(['--slow', '--slower']), UsageError);
  assert.throws(() => parseCaptureArgs(['--slowest', '--varispeed=0.9']), UsageError);
});
test('no effects by default', () => assert.deepEqual(parseCaptureArgs([]).effects, { crush: null, crackle: false, wobble: false }));
test('--crush defaults to 12-bit', () => assert.equal(parseCaptureArgs(['--crush']).effects.crush, 12));
test('--crush=8', () => assert.equal(parseCaptureArgs(['--crush=8']).effects.crush, 8));
test('--crush=10 throws', () => assert.throws(() => parseCaptureArgs(['--crush=10']), UsageError));
test('effects combine', () => assert.deepEqual(parseCaptureArgs(['--crush', '--crackle', '--wobble']).effects, { crush: 12, crackle: true, wobble: true }));
