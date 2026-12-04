import { spawn, execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { UsageError } from './args.js';

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MESSAGES = {
  missing: () => `tapcap helper not found — run 'npm run build' in ${PACKAGE_ROOT}`,
  permission: () => 'macOS blocked audio recording. Enable your terminal app in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.',
};

export class HelperError extends Error {
  constructor(code, message) {
    super(message ?? MESSAGES[code]?.() ?? `audio helper failed (${code})`);
    this.name = 'HelperError';
    this.code = code;
  }
}

export function helperPath() {
  return process.env.CAPTURE_TAPCAP || join(PACKAGE_ROOT, 'build', 'tapcap');
}

function assertHelper() {
  const p = helperPath();
  try { accessSync(p, constants.X_OK); } catch { throw new HelperError('missing'); }
  return p;
}

export function listProcesses() {
  return new Promise((resolve, reject) => {
    let p;
    try { p = assertHelper(); } catch (e) { reject(e); return; }
    execFile(p, ['--list'], { maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const ev = parseEvent(stderr.split('\n')[0]);
        reject(new HelperError(ev?.code ?? 'crashed', ev?.code && !MESSAGES[ev.code] ? ev.message : undefined));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new HelperError('crashed', 'audio helper returned unreadable output')); }
    });
  });
}

function parseEvent(line) {
  try { const o = JSON.parse(line); return o && typeof o === 'object' ? o : null; } catch { return null; }
}

const belongsTo = (bundleId, app) => !!bundleId && (bundleId === app.bundleId || bundleId.startsWith(app.bundleId + '.'));

export function matchApp(query, list) {
  const q = query.toLowerCase();
  const hits = new Map();
  for (const a of list.apps) {
    if (!a.bundleId) continue;
    if (a.name?.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q)) hits.set(a.bundleId, a);
  }
  if (hits.size === 0) {
    const playing = [...new Set(list.apps.filter((a) => list.audio.some((p) => belongsTo(p.bundleId, a))).map((a) => a.name))];
    throw new HelperError('noProcess',
      `No running app matches "${query}".` + (playing.length ? ` Apps using audio: ${playing.join(', ')}` : ''));
  }
  if (hits.size > 1) {
    throw new UsageError(`"${query}" matches more than one app: ${[...hits.values()].map((a) => a.name).join(', ')} — be more specific`);
  }
  const app = [...hits.values()][0];
  const pids = [...new Set(list.audio.filter((p) => belongsTo(p.bundleId, app)).map((p) => p.pid))].sort((a, b) => a - b);
  return { app, pids };
}

export class TapSession extends EventEmitter {
  #child = null;
  #stopping = false;
  #failed = false;
  #exited;

  constructor(args) {
    super();
    let p;
    try { p = assertHelper(); } catch (e) {
      this.#exited = Promise.resolve();
      queueMicrotask(() => this.#fail(e));
      return;
    }
    const child = spawn(p, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child = child;
    this.#exited = new Promise((res) => child.once('exit', res));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (b) => this.emit('data', b));
    let buf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        this.#onEvent(parseEvent(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    child.on('error', (e) => this.#fail(new HelperError('crashed', `audio helper failed to start: ${e.message}`)));
    child.on('exit', (code, signal) => {
      if (!this.#stopping) this.#fail(new HelperError('crashed', `audio helper stopped unexpectedly (${signal ?? `exit ${code}`})`));
      this.emit('exit', code);
    });
  }

  #onEvent(ev) {
    if (!ev) return;
    if (ev.event === 'format') this.emit('format', { sampleRate: ev.sampleRate, channels: ev.channels });
    else if (ev.event === 'formatChange') this.emit('formatChange', { sampleRate: ev.sampleRate, channels: ev.channels });
    else if (ev.event === 'error') this.#fail(new HelperError(ev.code, MESSAGES[ev.code] ? undefined : ev.message));
    else if (ev.event === 'debug') this.emit('debug', ev);
  }

  #fail(err) {
    if (this.#failed) return;
    this.#failed = true;
    this.emit('error', err);
  }

  updatePids(pids) {
    this.#child?.stdin.write(`pids=${pids.join(',')}\n`);
  }

  async stop() {
    if (!this.#child) return;
    this.#stopping = true;
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill('SIGTERM');
      const kill = setTimeout(() => this.#child.kill('SIGKILL'), 2000);
      await this.#exited;
      clearTimeout(kill);
    }
  }
}

export function startTap(source) {
  return new TapSession(source.all ? ['--all'] : [`--pids=${source.pids.join(',')}`]);
}

export function watchApp(query, { intervalMs = 1000, list = listProcesses } = {}) {
  const w = new EventEmitter();
  let last = null;
  let timer = null;
  let stopped = false;
  const tick = async () => {
    try {
      let pids;
      try { pids = matchApp(query, await list()).pids; } catch (e) {
        if (e instanceof HelperError && e.code === 'noProcess') pids = [];
        else throw e;
      }
      const key = pids.join(',');
      if (!stopped && key !== last && (last !== null || pids.length > 0)) {
        last = key;
        w.emit('pids', pids);
      }
    } catch (e) {
      if (!stopped) w.emit('error', e);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  tick();
  w.stop = () => { stopped = true; clearTimeout(timer); };
  return w;
}
