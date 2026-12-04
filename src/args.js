import { parseArgs } from 'node:util';
import { mkdir, stat } from 'node:fs/promises';
import { resolve, dirname, join, sep } from 'node:path';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export const RECORDINGS_DIR = 'recordings';
// Speed presets. --slow is 48 kHz audio played as if it were 44.1 kHz: the classic
// "wrong sample rate" slowdown. --slower is exactly 3 semitones down; --slowest is
// chopped-and-screwed territory.
export const SLOW_RATIO = 44100 / 48000;
export const PRESETS = { slow: SLOW_RATIO, slower: 2 ** (-3 / 12), slowest: 0.75 };
const VARISPEED_MIN = 0.25;
const VARISPEED_MAX = 4;

export function parseCaptureArgs(argv) {
  const normalized = argv.map((a) => (a === '--crop' ? '--crop=true' : a === '--crush' ? '--crush=12' : a));
  let values;
  try {
    ({ values } = parseArgs({
      args: normalized,
      strict: true,
      allowPositionals: false,
      options: {
        output: { type: 'string' },
        crop: { type: 'string' },
        app: { type: 'string' },
        slow: { type: 'boolean' },
        slower: { type: 'boolean' },
        slowest: { type: 'boolean' },
        varispeed: { type: 'string' },
        crush: { type: 'string' },
        crackle: { type: 'boolean' },
        wobble: { type: 'boolean' },
      },
    }));
  } catch (e) {
    throw new UsageError(e.message);
  }
  let crop = false;
  if (values.crop !== undefined) {
    if (values.crop === 'true') crop = true;
    else if (values.crop === 'false') crop = false;
    else throw new UsageError(`--crop must be true or false (got "${values.crop}")`);
  }
  let varispeed = 1;
  const chosen = Object.keys(PRESETS).filter((k) => values[k]);
  if (chosen.length + (values.varispeed !== undefined ? 1 : 0) > 1) {
    throw new UsageError('use only one of --slow, --slower, --slowest or --varispeed');
  }
  if (chosen.length) varispeed = PRESETS[chosen[0]];
  if (values.varispeed !== undefined) {
    varispeed = Number(values.varispeed);
    if (!Number.isFinite(varispeed) || varispeed < VARISPEED_MIN || varispeed > VARISPEED_MAX) {
      throw new UsageError(`--varispeed must be a number from ${VARISPEED_MIN} to ${VARISPEED_MAX} (got "${values.varispeed}")`);
    }
  }
  let crushBits = null;
  if (values.crush !== undefined) {
    if (values.crush !== '12' && values.crush !== '8') throw new UsageError(`--crush must be 12 or 8 (got "${values.crush}")`);
    crushBits = Number(values.crush);
  }
  const effects = { crush: crushBits, crackle: !!values.crackle, wobble: !!values.wobble };
  return { output: values.output ?? null, crop, app: values.app ?? null, varispeed, effects };
}

const pad = (n) => String(n).padStart(2, '0');

function defaultName(now) {
  return `capture-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.wav`;
}

export function resolveOutputPath(output, { cwd, home, now }) {
  if (output == null) return join(cwd, RECORDINGS_DIR, defaultName(now));
  if (output === '~' || output.startsWith('~/')) return join(home, output.slice(1));
  if (!output.includes('/')) return join(cwd, RECORDINGS_DIR, output);
  return resolve(cwd, output);
}

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

export async function prepareOutputPath(absPath, { cwd = process.cwd() } = {}) {
  const dir = dirname(absPath);
  const recordings = join(resolve(cwd), RECORDINGS_DIR);
  if (dir === recordings) {
    await mkdir(recordings, { recursive: true });
  } else if (!(await exists(dir))) {
    throw new UsageError(`directory ${dir} does not exist`);
  }
  const shown = absPath.startsWith(resolve(cwd) + sep) ? absPath.slice(resolve(cwd).length + 1) : absPath;
  if (await exists(absPath)) throw new UsageError(`${shown} already exists — choose another --output`);
  if (await exists(absPath + '.partial')) throw new UsageError(`${shown}.partial exists (an interrupted take?) — move it or choose another --output`);
}
