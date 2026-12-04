import { relative, sep, isAbsolute } from 'node:path';

const yellow = (s) => `\x1b[33m${s}\x1b[0m`;

const formatRate = (hz) => `${(hz / 1000).toFixed(1).replace(/\.0$/, '')}kHz`;
const formatChannels = (n) => (n === 1 ? 'mono' : n === 2 ? 'stereo' : `${n}ch`);

export function summary(result, cwd) {
  if (result.status === 'discarded') return ['✗ Discarded take'];
  if (result.status === 'empty') return ['– Nothing saved: the take was silent'];
  const rel = relative(cwd, result.path);
  const shown = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ? result.path : rel;
  const parts = [`${result.seconds.toFixed(1)}s`, `${formatRate(result.sampleRate)} ${formatChannels(result.channels)}`];
  if (result.croppedSeconds !== undefined) parts.push(`${result.croppedSeconds.toFixed(1)}s silence cropped`);
  if (result.effects) parts.push(`lo-fi: ${result.effects}`);
  if (result.varispeed && result.varispeed !== 1) {
    parts.push(`varispeed ×${result.varispeed.toFixed(3)} → plays ${(result.seconds / result.varispeed).toFixed(1)}s at ${formatRate(result.playbackRate)}`);
  }
  const lines = [`✓ Saved ${shown}  (${parts.join(', ')})`];
  if (result.warning) lines.push(yellow(result.warning));
  return lines;
}
