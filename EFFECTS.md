# Writing your own effects

aopcapture's lo-fi effects (`--crush`, `--crackle`, `--wobble`) are plain JavaScript,
with no audio libraries. Adding your own takes one small class and a few lines of
wiring. This guide walks through it with a worked example: a **`--drive`** saturation
effect.

- [How effects work](#how-effects-work)
- [Step 0: try an effect on an existing recording](#step-0-try-an-effect-on-an-existing-recording)
- [Step 1: write the effect](#step-1-write-the-effect)
- [Step 2: add it to the chain](#step-2-add-it-to-the-chain)
- [Step 3: add the command-line flag](#step-3-add-the-command-line-flag)
- [Step 4: test it](#step-4-test-it)
- [Tips for writing effects](#tips-for-writing-effects)
- [Ideas](#ideas)

---

## How effects work

When you press **Esc**, the recording is saved first. Then effects run over the file
as a post-processing pass, in `src/lofi.js`:

```
recording → crop → [ wobble → crush → crackle ] → speed relabel → done
                     └──────── the effect chain ────────┘
```

The file is processed in **chunks** of about 65,000 frames, so long takes don't
fill up memory. Each effect in the chain receives a chunk, transforms it, and passes
the result to the next one.

### The audio data

Each chunk is a `Float32Array` of **interleaved** samples, with values from −1.0 to 1.0:

```
[ L0, R0, L1, R1, L2, R2, … ]     ← stereo: channels = 2
```

So frame `i`, channel `c` is at index `i * channels + c`.

### The effect contract

An effect is a class with two parts:

```js
class MyEffect {
  constructor(sampleRate, channels, options) { /* set up, keep state here */ }
  process(input) { /* Float32Array in → new Float32Array out, same length */ }
}
```

That's the whole interface. The rules:

1. **`process()` returns a new `Float32Array` of the same length** as its input.
2. **Keep state between calls.** `process()` is called once per chunk, so anything that
   spans time (filter memory, delay lines, oscillator phase, random generators)
   lives in the instance, not in local variables. Processing a file in two chunks
   must give exactly the same result as processing it in one.
3. **Use `sampleRate`** for anything time-based (Hz, milliseconds). It's usually 44,100
   or 48,000, but don't assume either.

## Step 0: try an effect on an existing recording

Before wiring anything in, you can try an effect class on a WAV you've already
recorded. Save this as `try-effect.mjs` in the aopcapture folder:

```js
// try-effect.mjs: run an effect over an existing aopcapture recording.
// Usage: node try-effect.mjs recordings/in.wav recordings/out.wav
import { readFile, writeFile } from 'node:fs/promises';
import { Drive } from './src/lofi.js';

const [, , src, dst] = process.argv;
const wav = await readFile(src);
const channels = wav.readUInt16LE(22);
const sampleRate = wav.readUInt32LE(24);
const HEADER = 58; // aopcapture's WAV header size
const samples = new Float32Array(wav.buffer.slice(wav.byteOffset + HEADER, wav.byteOffset + wav.length));

const out = new Drive(sampleRate, channels).process(samples);

await writeFile(dst, Buffer.concat([wav.subarray(0, HEADER), Buffer.from(out.buffer)]));
console.log(`wrote ${dst}`);
```

This loads the whole file into memory, which is fine for experimenting. It only
understands WAVs written by aopcapture (58-byte float header).

## Step 1: write the effect

Add the class to `src/lofi.js`, next to the others. `Drive` is a soft-clipping
saturator: `Math.tanh` squashes loud peaks smoothly instead of chopping them off,
which adds warmth and harmonics, like an overdriven tape machine or preamp.

```js
// Soft saturation: tanh curve, with make-up so full scale stays full scale.
export class Drive {
  #gain; #makeup;
  constructor(sampleRate, channels, { amount = 4 } = {}) {
    this.#gain = amount;
    this.#makeup = 1 / Math.tanh(amount);
  }
  process(input) {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const y = Math.tanh(input[i] * this.#gain) * this.#makeup;
      out[i] = Math.max(-1, Math.min(1, y)); // make-up gain can nudge just past full scale
    }
    return out;
  }
}
```

`Drive` treats every sample the same way, so it doesn't need `channels` or any
state. Most effects do. Look at `Crush`, `Wobble` and `Crackle` in the same file
for effects that keep per-channel state between chunks.

Run `node try-effect.mjs recordings/some-take.wav recordings/driven.wav` and have a listen.

## Step 2: add it to the chain

Three small edits in `src/lofi.js`.

**`hasEffects()`** tells aopcapture whether any effect is switched on:

```js
export function hasEffects(fx) {
  return !!fx && (fx.crush != null || fx.crackle || fx.wobble || fx.drive);
}
```

**`describeEffects()`** gives the text shown in the summary line:

```js
  if (fx.wobble) parts.push('wobble');
  if (fx.drive) parts.push('drive');           // ← add, in chain order
  if (fx.crush != null) parts.push(`${fx.crush}-bit crush`);
```

**`applyEffects()`** builds the chain. Position matters: here drive goes after the
wobble and before the crush, so the crusher gets the saturated signal:

```js
    if (fx.wobble) chain.push(new Wobble(sampleRate, channels));
    if (fx.drive) chain.push(new Drive(sampleRate, channels));   // ← add
    if (fx.crush != null) chain.push(new Crush(sampleRate, channels, { bits: fx.crush }));
```

## Step 3: add the command-line flag

In `src/args.js`, add the option to the `parseArgs` options list:

```js
        crackle: { type: 'boolean' },
        wobble: { type: 'boolean' },
        drive: { type: 'boolean' },          // ← add
```

…and to the `effects` object it returns:

```js
  const effects = { crush: crushBits, crackle: !!values.crackle, wobble: !!values.wobble, drive: !!values.drive };
```

Finally, mention it in the `HELP` text and the `USAGE` line in `bin/aopcapture.js`, so
`aopcapture --help` lists it.

Want an adjustable amount, like `--drive=8`? Make the option `{ type: 'string' }`,
convert it with `Number(values.drive)`, check the range, and pass it through:
`new Drive(sampleRate, channels, { amount: fx.drive })`. `--crush=8` in the same file
does exactly this.

That's it:

```sh
aopcapture --drive --crush --crop
✓ Saved recordings/capture-….wav  (4.2s, 44.1kHz stereo, lo-fi: drive + 12-bit crush)
```

## Step 4: test it

Add tests to `test/lofi.test.js`. Test what you'd listen for:

```js
import { Crush, Wobble, Crackle, Drive, applyEffects, describeEffects } from '../src/lofi.js';

test('drive keeps silence silent and loud audio within full scale', () => {
  const out = new Drive(48000, 1).process(new Float32Array([0, 0.1, 2, -2]));
  assert.equal(out[0], 0);
  assert.ok(out[1] > 0.1, 'quiet audio gets louder (saturation adds gain)');
  assert.ok(out[2] <= 1 && out[3] >= -1, 'peaks are soft-clipped');
});
```

If your effect keeps state, add a chunking test as well. The test file has an
`inTwoChunks()` helper that checks processing in two chunks matches processing in
one:

```js
test('drive is the same processed in chunks', () => {
  const { whole, split } = inTwoChunks(() => new Drive(SR, 2), sine(0.2, 1000));
  assert.deepEqual(split, whole);
});
```

The argument tests compare the full `effects` object, so after adding a new
effect, add `drive: false` to the expected objects in `test/args.test.js` (search
for `effects:`).

Then run everything:

```sh
npm test
```

## Tips for writing effects

- **Clamp if you might exceed ±1.0.** WAV floats can go above 1.0, but many players and DAWs will clip.
- **Avoid clicks at chunk boundaries.** If your output jumps at chunk edges, you're
  keeping state in local variables instead of on the instance. The chunking test catches this.
- **Randomness:** for repeatable tests, use a seeded generator. `Crackle` uses the
  small `prng(seed)` helper at the top of `src/lofi.js`. `Math.random()` is fine
  for the real thing.
- **Delay-based effects** (chorus, wobble, echo): keep a ring buffer on the instance.
  `Wobble` is a compact example of a modulated delay line with interpolation.
- **Filters:** a one-pole low-pass is one line: `y += a * (x - y)`, with
  `a = 1 - Math.exp(-2 * Math.PI * cutoffHz / sampleRate)`. Keep `y` per channel on the instance.
- **Order in the chain changes the sound.** For example, crackle after crush keeps
  the crackle clean; crackle before crush crushes it too.
- **Speed presets come last** and affect everything, effects included, like
  slowing down a real record.

## Ideas

| Effect | How |
|---|---|
| **Low-pass** ("through the wall") | One-pole or biquad filter, cutoff around 3–5 kHz |
| **Tape stop** | Ramp the playback rate down to 0 over the last second, reading through a buffer |
| **Mono** | Average L and R into both channels |
| **Reverse** | Needs the whole file: easiest as its own pass over the file rather than a chunk effect |
| **Gate / stutter** | Multiply by a square wave at a tempo-synced rate |
| **Telephone** | High-pass around 300 Hz plus low-pass around 3.4 kHz, plus a little drive |
| **Cassette** | Low-pass at 10 kHz + `Drive` (amount 1.5) + `Wobble` + quiet hiss |
