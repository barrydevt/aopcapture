#!/usr/bin/env node
// Stand-in for build/tapcap. Behaviour driven by env:
//   FAKE_LIST  JSON printed for --list
//   FAKE_MODE  sine (default) | silent | error:<code> | formatChange@<ms> | die@<ms>
const CODES = { badArgs: 2, permission: 3, noProcess: 4, tapFailed: 5 };
const args = process.argv.slice(2);
const ev = (o) => process.stderr.write(JSON.stringify(o) + '\n');

if (args[0] === '--list') {
  process.stdout.write(process.env.FAKE_LIST ?? '{"apps":[],"audio":[]}');
  process.exit(0);
}

const mode = process.env.FAKE_MODE ?? 'sine';
if (mode.startsWith('error:')) {
  const code = mode.slice(6);
  ev({ event: 'error', code, message: `fake ${code}` });
  process.exit(CODES[code] ?? 1);
}

const sampleRate = 48000;
const channels = 2;
ev({ event: 'format', sampleRate, channels, sampleType: 'float32le' });

let n = 0;
const frames = sampleRate / 100;
const timer = setInterval(() => {
  const f = new Float32Array(frames * channels);
  if (mode !== 'silent') {
    for (let i = 0; i < frames; i++, n++) {
      const v = 0.5 * Math.sin((2 * Math.PI * 440 * n) / sampleRate);
      f[i * 2] = v;
      f[i * 2 + 1] = v;
    }
  }
  process.stdout.write(Buffer.from(f.buffer));
}, 10);

const at = (m) => Number(mode.split('@')[1]);
if (mode.startsWith('formatChange@')) setTimeout(() => ev({ event: 'formatChange', sampleRate: 44100, channels: 2 }), at(mode));
if (mode.startsWith('die@')) setTimeout(() => process.exit(9), at(mode));

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.startsWith('pids=')) ev({ event: 'debug', pids: line.slice(5) });
  }
});
process.stdout.on('error', () => process.exit(0));
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
