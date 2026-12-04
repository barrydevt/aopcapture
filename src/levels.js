export const METER_FLOOR_DB = -60;
export const SILENCE_DB = -50;
const MAX_BAR = 64;

const c = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  boldYellow: (s) => `\x1b[1;33m${s}\x1b[0m`,
  boldRed: (s) => `\x1b[1;31m${s}\x1b[0m`,
};

export function peaks(samples, channels) {
  const out = new Array(channels).fill(0);
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    const ch = i % channels;
    if (a > out[ch]) out[ch] = a;
  }
  return out;
}

export const toDb = (linear) => (linear > 0 ? 20 * Math.log10(linear) : -Infinity);

export class PeakHold {
  #holdMs; #fall; #db = -Infinity; #at = 0;
  constructor({ holdMs = 1500, fallDbPerSec = 20 } = {}) {
    this.#holdMs = holdMs;
    this.#fall = fallDbPerSec;
  }
  update(db, nowMs) {
    const held = this.#current(nowMs);
    if (db >= held) { this.#db = db; this.#at = nowMs; return db; }
    return held;
  }
  #current(nowMs) {
    const since = nowMs - this.#at;
    if (since <= this.#holdMs) return this.#db;
    return this.#db - (this.#fall * (since - this.#holdMs)) / 1000;
  }
}

export const visibleWidth = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, '')].length;

function truncate(s, n) {
  const chars = [...s];
  if (chars.length <= n) return s;
  if (n <= 0) return '';
  return chars.slice(0, n - 1).join('') + '…';
}

function formatTime(ms) {
  const tenths = Math.floor(ms / 100);
  const m = Math.floor(tenths / 600);
  const s = Math.floor((tenths % 600) / 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenths % 10}`;
}

function header({ elapsedMs, source, waiting, prompt }, cols) {
  const base = `● REC  ${formatTime(elapsedMs)}   `;
  let right; let paint;
  if (prompt) { right = prompt; paint = c.boldYellow; }
  else if (waiting) { right = typeof waiting === 'string' ? waiting : 'waiting for audio…'; paint = c.yellow; }
  else { right = 'Esc save · Ctrl-C discard'; paint = c.dim; }

  const baseW = visibleWidth(base);
  const paintedBase = c.red('●') + base.slice(1);
  if (baseW + right.length + 1 > cols) {
    // Not enough room: drop the source, keep (truncated) right-hand text.
    return paintedBase + paint(truncate(right, cols - baseW));
  }
  const room = cols - baseW - right.length - 2;
  const src = truncate(source, Math.max(0, room));
  const gap = cols - baseW - visibleWidth(src) - right.length;
  return paintedBase + src + ' '.repeat(Math.max(1, gap)) + paint(right);
}

function cellColor(i, width) {
  const db = METER_FLOOR_DB + ((i + 0.5) / width) * -METER_FLOOR_DB;
  return db < -12 ? c.green : db < -3 ? c.yellow : c.red;
}

const position = (db, width) =>
  Math.max(0, Math.min(width, Math.round(((db - METER_FLOOR_DB) / -METER_FLOOR_DB) * width)));

function channelLine(label, { db, holdDb, clipped }, cols) {
  const width = Math.max(1, Math.min(MAX_BAR, cols - 13));
  const fill = Number.isFinite(db) ? position(db, width) : 0;
  const hold = Number.isFinite(holdDb) && holdDb > METER_FLOOR_DB ? Math.min(width - 1, Math.max(fill - 1, position(holdDb, width) - 1)) : -1;
  let bar = '';
  for (let i = 0; i < width; i++) {
    if (i < fill) bar += cellColor(i, width)('█');
    else if (i === hold) bar += cellColor(i, width)('│');
    else bar += c.dim('░');
  }
  const readout = clipped
    ? c.boldRed('CLIP'.padStart(9))
    : (!Number.isFinite(db) || db <= METER_FLOOR_DB ? '-inf dB' : `${db.toFixed(1)} dB`).padStart(9);
  return ` ${label} ${bar} ${readout}`;
}

function labels(n) {
  if (n === 1) return ['M'];
  if (n === 2) return ['L', 'R'];
  return Array.from({ length: n }, (_, i) => String(i + 1));
}

// Lines are drawn one column short of the terminal width so the cursor never
// sits in the last column (where terminals differ on wrapping).
export function renderMeter(state, columns) {
  const cols = Math.max(20, columns - 1);
  const names = labels(state.channels.length);
  return [header(state, cols), ...state.channels.map((ch, i) => channelLine(names[i], ch, cols))];
}
