import { rename, unlink } from 'node:fs/promises';
import { WavWriter, setWavSampleRate } from './wav.js';
import { cropWavFile } from './crop.js';
import { applyEffects, hasEffects, describeEffects } from './lofi.js';
import { KeyParser } from './keys.js';
import { peaks, toDb, PeakHold, renderMeter, SILENCE_DB } from './levels.js';
import { startTap, watchApp } from './tapcap.js';

const PROMPT = 'Discard this take? y/n';
const PATCH_MS = 1000;
const SILENCE_LINEAR = 10 ** (SILENCE_DB / 20);
// The tap delivers nothing while the source is silent. If no audio has arrived
// for this long, we are in a gap and fill it with silence in real time.
const GAP_MS = 200;
const MAX_FILL_FRAMES = 1 << 16;

const unlinkQuiet = (p) => unlink(p).catch(() => {});

export function record({
  outputPath,
  crop,
  source,
  sourceLabel,
  tapFactory = startTap,
  appWatcher = watchApp,
  input = process.stdin,
  output = process.stdout,
  signals = process,
  now = Date.now,
  frameMs = 33,
  maxDataBytes,
  varispeed = 1,
  effects = null,
}) {
  const partial = outputPath + '.partial';
  return new Promise((resolve, reject) => {
    let session = null;
    let watcher = null;
    let writer = null;
    let writeChain = Promise.resolve();
    let pendingAudio = [];
    let format = null;
    let startedAt = null;
    let promptOpen = false;
    let everLoud = false;
    let finished = false;
    let drawnLines = 0;
    let meterCarry = Buffer.alloc(0);
    let levels = [];
    let lastBlockAt = 0;
    let lastBlockLoud = false;
    let patchTimer = null;
    let framesQueued = 0;
    let anchorFrames = 0;
    let anchorAt = 0;
    let frameTimer = null;
    const keys = new KeyParser();

    const tty = !!input.isTTY && typeof input.setRawMode === 'function';
    const onInput = (d) => keys.feed(d);
    const onInputError = () => {}; // e.g. tcsetattr failing on a hung-up terminal: never lose the take over it
    if (tty) input.setRawMode(true);
    input.on('data', onInput);
    input.on('error', onInputError);
    input.resume?.();
    output.write('\x1b[?25l');

    const onResize = () => {
      // The terminal reflows what we drew; clear it and redraw from scratch.
      if (drawnLines) output.write(`\x1b[${drawnLines}A\r\x1b[J`);
      drawnLines = 0;
      draw();
    };
    output.on?.('resize', onResize);

    const restoreTerminal = () => {
      input.off('data', onInput);
      output.off?.('resize', onResize);
      try { if (tty) input.setRawMode(false); } catch {}
      input.off('error', onInputError);
      input.pause?.();
      output.write('\x1b[?25h');
    };
    const onExit = () => { if (tty) input.setRawMode(false); output.write?.('\x1b[?25h'); };
    process.on('exit', onExit);

    const draw = () => {
      if (!finished) fillGap(now());
      const waiting = !session
        ? `waiting for ${sourceLabel}…`
        : !format || !lastBlockLoud || now() - lastBlockAt > 500;
      const lines = renderMeter({
        elapsedMs: startedAt === null ? 0 : now() - startedAt,
        source: sourceLabel,
        channels: levels.length ? levels.map((l) => ({ db: l.db, holdDb: l.holdDb, clipped: l.clipped }))
          : [{ db: -Infinity, holdDb: -Infinity, clipped: false }, { db: -Infinity, holdDb: -Infinity, clipped: false }],
        waiting,
        prompt: promptOpen ? PROMPT : null,
      }, output.columns ?? 80);
      let s = drawnLines ? `\x1b[${drawnLines}A` : '';
      for (const l of lines) s += `\r\x1b[2K${l}\n`;
      drawnLines = lines.length;
      output.write(s);
    };

    const meter = (buf) => {
      const channels = format.channels;
      const frameBytes = channels * 4;
      const data = meterCarry.length ? Buffer.concat([meterCarry, buf]) : buf;
      const whole = data.length - (data.length % frameBytes);
      meterCarry = Buffer.from(data.subarray(whole));
      if (!whole) return;
      const aligned = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + whole));
      const p = peaks(aligned, channels);
      const t = now();
      if (levels.length !== channels) levels = p.map(() => ({ db: -Infinity, holdDb: -Infinity, clipped: false, hold: new PeakHold() }));
      lastBlockLoud = false;
      p.forEach((lin, i) => {
        const db = toDb(lin);
        const l = levels[i];
        l.db = db;
        l.holdDb = l.hold.update(db, t);
        if (lin >= 1) l.clipped = true;
        if (lin >= SILENCE_LINEAR) { everLoud = true; lastBlockLoud = true; }
      });
      lastBlockAt = t;
    };

    const writeAudio = (buf) => {
      framesQueued += Math.floor(buf.length / (format.channels * 4));
      writeChain = writeChain.then(async () => {
        if (finished && !writer) return;
        const r = await writer.write(buf);
        if (r.full) finish('save', 'limit');
      }).catch((e) => finish('save', 'writeError', `Could not write audio: ${e.message}`));
    };

    // Pad with silence up to "now" while no audio is arriving. Never pads while
    // audio flows, so wall-clock vs audio-clock drift can't insert glitches.
    const fillGap = (t) => {
      if (!format || t - anchorAt <= GAP_MS) return;
      const target = anchorFrames + Math.round(((t - anchorAt) / 1000) * format.sampleRate);
      while (framesQueued < target) {
        const n = Math.min(target - framesQueued, MAX_FILL_FRAMES);
        writeAudio(Buffer.alloc(n * format.channels * 4));
      }
    };

    const onFormat = (fmt) => {
      if (format || finished) return;
      format = fmt;
      startedAt = now();
      anchorAt = startedAt;
      writeChain = writeChain.then(async () => {
        writer = await WavWriter.open(partial, { ...fmt, maxDataBytes });
        if (finished) return; // take ended while the file was opening: no header timer
        patchTimer = setInterval(() => { writeChain = writeChain.then(() => writer.patchHeader()).catch(() => {}); }, PATCH_MS);
      }).catch((e) => finish('fail', null, null, e));
      for (const b of pendingAudio) writeAudio(b);
      pendingAudio = [];
    };

    const onData = (buf) => {
      if (finished) return;
      if (!format) { pendingAudio.push(buf); return; }
      meter(buf);
      writeAudio(buf);
      anchorFrames = framesQueued;
      anchorAt = now();
    };

    const attachSession = (s) => {
      session = s;
      s.on('format', onFormat);
      s.on('data', onData);
      s.on('formatChange', () => finish('save', 'formatChange', 'Output device changed — recording stopped and saved.'));
      s.on('error', (e) => {
        if (format) finish('save', 'helper', e.message);
        else finish('fail', null, null, e);
      });
    };

    if (source.all) attachSession(tapFactory({ all: true }));
    else {
      watcher = appWatcher(source.app);
      watcher.on('pids', (pids) => {
        if (finished) return;
        if (!session) attachSession(tapFactory({ pids }));
        else session.updatePids(pids);
      });
      watcher.on('error', (e) => { if (!format) finish('fail', null, null, e); });
    }

    keys.on('esc', () => { if (promptOpen) promptOpen = false; else finish('save', 'esc'); draw(); });
    keys.on('ctrlc', () => { if (promptOpen) finish('discard'); else { promptOpen = true; draw(); } });
    keys.on('char', (ch) => {
      if (!promptOpen) return;
      const k = ch.toLowerCase();
      if (k === 'y') finish('discard');
      else if (k === 'n') { promptOpen = false; draw(); }
    });
    const onSignal = () => finish('save', 'signal');
    for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) signals.on(sig, onSignal);

    frameTimer = setInterval(draw, frameMs);
    draw();

    async function finish(kind, reason = null, warning = null, error = null) {
      if (finished) return;
      finished = true;
      clearInterval(frameTimer);
      clearInterval(patchTimer);
      if (kind === 'save') fillGap(now());
      for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) signals.off(sig, onSignal);
      keys.removeAllListeners();
      let outcome = null;
      let failure = null;
      try {
        watcher?.stop();
        await session?.stop();
        await writeChain.catch(() => {});
        if (writer) await writer.close().catch(() => {});
        promptOpen = false;
        if (format) draw();
        outcome = await finalize(kind, reason, warning, error);
      } catch (e) {
        failure = e;
      }
      // Only touch the terminal once the file is safe: restoring a hung-up tty can fail.
      try { restoreTerminal(); } catch {}
      process.off('exit', onExit);
      if (failure) reject(failure);
      else resolve(outcome);
    }

    async function finalize(kind, reason, warning, error) {
      if (kind === 'fail') {
        if (writer) await unlinkQuiet(partial);
        throw error;
      }
      if (kind === 'discard' || !writer) {
        if (writer) await unlinkQuiet(partial);
        return { status: kind === 'discard' ? 'discarded' : 'empty' };
      }
      const base = { reason, sampleRate: format.sampleRate, channels: format.channels };
      const relabel = async (result) => {
        if (varispeed === 1) return result;
        const playbackRate = Math.round(format.sampleRate * varispeed);
        await setWavSampleRate(outputPath, playbackRate);
        return { ...result, varispeed, playbackRate };
      };
      // Pipeline: crop → lo-fi effects → move into place → speed relabel.
      const result = { status: 'saved', path: outputPath, ...base };
      let current = partial;
      if (crop) {
        const cropped = outputPath + '.crop.partial';
        const r = await cropWavFile(partial, cropped);
        await unlinkQuiet(partial);
        if (!r) return { status: 'empty', reason };
        current = cropped;
        result.seconds = r.keptFrames / r.sampleRate;
        result.croppedSeconds = r.croppedFrames / r.sampleRate;
        if (warning) result.warning = warning;
      } else {
        result.seconds = writer.frames / format.sampleRate;
        const w = warning ?? (everLoud ? null : 'Take is silent — nothing was playing?');
        if (w) result.warning = w;
      }
      if (hasEffects(effects)) {
        const processed = outputPath + '.fx.partial';
        await applyEffects(current, processed, effects);
        await unlinkQuiet(current);
        current = processed;
        result.effects = describeEffects(effects);
      }
      await rename(current, outputPath);
      return relabel(result);
    }
  });
}
