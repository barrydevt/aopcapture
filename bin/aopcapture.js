#!/usr/bin/env node
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { parseCaptureArgs, resolveOutputPath, prepareOutputPath, UsageError } from '../src/args.js';
import { listProcesses, matchApp, HelperError } from '../src/tapcap.js';
import { record } from '../src/recorder.js';
import { summary } from '../src/summary.js';

const red = (s) => `\x1b[31m${s}\x1b[0m`;

const USAGE = 'usage: aopcapture [--output=<file.wav>] [--crop[=true|false]] [--app=<name>] [--slow | --slower | --slowest | --varispeed=<0.25–4>] [--crush[=12|8]] [--crackle] [--wobble]';

const HELP = `aopcapture — Audio Output Capture
Record what your Mac is playing to a WAV file. Esc saves, Ctrl-C asks to discard.

${USAGE}

Recording
  --output=<file.wav>   File name (bare names go in ./recordings/). Default: capture-<date>-<time>.wav
  --app=<name>          Record only this app (e.g. spotify). Default: all system audio
  --crop                Trim silence from the start and end

Speed (pitch and tempo together, no processing; pick one)
  --slow                ×0.919 — 48 kHz played as 44.1 kHz
  --slower              ×0.841 — 3 semitones down
  --slowest             ×0.75
  --varispeed=<ratio>   Any ratio from 0.25 to 4

Lo-fi effects (can be combined)
  --crush[=12|8]        Early-sampler crush: 26.04 kHz, 12-bit (default) or 8-bit
  --crackle             Vinyl clicks, pops and surface hiss
  --wobble              Tape wow and flutter

More: USAGE.md`;

async function main() {
  const cwd = process.cwd();
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  const args = parseCaptureArgs(process.argv.slice(2));
  const outputPath = resolveOutputPath(args.output, { cwd, home: homedir(), now: new Date() });

  let source = { all: true };
  let sourceLabel = 'all system audio';
  if (args.app) {
    const { app } = matchApp(args.app, await listProcesses());
    source = { app: args.app };
    sourceLabel = app.name;
  }
  await prepareOutputPath(outputPath, { cwd });

  // Signals, plus uncaught errors, all mean "stop and save".
  const signals = new EventEmitter();
  for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(sig, () => signals.emit(sig));
  process.on('uncaughtException', (e) => { process.stderr.write(red(String(e?.stack ?? e)) + '\n'); signals.emit('SIGTERM'); });

  const result = await record({ outputPath, crop: args.crop, source, sourceLabel, signals, varispeed: args.varispeed, effects: args.effects });
  for (const l of summary(result, cwd)) console.log(l);
}

main().then(
  () => process.exit(0),
  (e) => {
    if (e instanceof UsageError || e instanceof HelperError) {
      console.error(red(`aopcapture: ${e.message}`));
      if (e instanceof UsageError) console.error(USAGE);
    } else {
      console.error(red(String(e?.stack ?? e)));
    }
    process.exit(1);
  },
);
