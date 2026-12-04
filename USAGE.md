# Using aopcapture

- [Recording](#recording)
- [While recording: keys and meters](#while-recording-keys-and-meters)
- [Where recordings go](#where-recordings-go)
- [Recording one app](#recording-one-app)
- [Cropping silence](#cropping-silence)
- [Speed: slow, slower, slowest](#speed-slow-slower-slowest)
- [Lo-fi effects](#lo-fi-effects)
- [Combining options](#combining-options)
- [What happens when…](#what-happens-when)
- [Troubleshooting](#troubleshooting)
- [Uninstalling](#uninstalling)
- [All options](#all-options)

Want to write your own effect? See [EFFECTS.md](EFFECTS.md).

---

## Recording

Start something playing, then run:

```sh
aopcapture
```

You'll see live meters. Press **Esc** when you're done and the take is saved:

```
✓ Saved recordings/capture-2026-12-04-143210.wav  (12.4s, 44.1kHz stereo)
```

You can start recording before you press play. Silence at the start is recorded
as silence, and `--crop` removes it.

## While recording: keys and meters

```
● REC  00:07.3   all system audio                       Esc save · Ctrl-C discard
 L ████████████████████████░░░░░░░░│    -6.2 dB
 R ██████████████████████░░░░░░░░░░ │   -7.8 dB
```

| Key | What it does |
|---|---|
| **Esc** | Stop and save |
| **Ctrl-C** | Asks `Discard this take? y/n`. Recording carries on while the question is shown |
| **y** (or Ctrl-C again) | Discard the take. Nothing is saved |
| **n** or **Esc** | Close the question and keep recording. Nothing is lost |

The meters show:
- **Bars**: the current level of the left and right channels, from −60 dB to 0 dB (green, then yellow, then red).
- **`│` marker**: the recent peak. It holds for a moment, then falls.
- **dB readout**: the current level.
- **`CLIP`** (red): the audio hit full scale at some point in this take. It stays lit until the end so you don't miss it.
- **`waiting for audio…`**: nothing is coming through, either because nothing is playing or because it's paused.

The meters always show the clean input, even when lo-fi effects or a speed preset
are switched on. Those are applied to the saved file.

## Where recordings go

By default, takes are saved in a **`recordings/`** folder inside the folder you
ran the command from. It's created automatically.

| You type | File is saved as |
|---|---|
| *(nothing)* | `recordings/capture-YYYY-MM-DD-HHMMSS.wav` |
| `--output=kick.wav` | `recordings/kick.wav` |
| `--output=./kick.wav` | `kick.wav` in the current folder |
| `--output=takes/kick.wav` | `takes/kick.wav` (the folder must already exist) |
| `--output=~/Desktop/kick.wav` | `kick.wav` on your Desktop |

aopcapture **never overwrites** a file. If the name is taken, it stops before
recording and asks you to choose another.

**Format:** WAV, 32-bit float, stereo, at your Mac's output sample rate (usually
44.1 or 48 kHz). Nothing is lost on the way in. Every DAW and audio editor opens it.

## Recording one app

```sh
aopcapture --app=spotify
```

This records only that app. Notifications, YouTube in your browser and other apps
are left out. The name is matched loosely (case doesn't matter, and part of the
name or the app's bundle ID works too):

```sh
aopcapture --app=spot
aopcapture --app=com.spotify.client
```

- If the app is open but hasn't played anything yet, you'll see `waiting for Spotify…` and recording starts as soon as it makes a sound.
- If the app isn't running, you get an error listing the apps that are currently making sound.
- If the name matches more than one app, you get a list of matches to choose from.
- If the app starts a new audio process mid-take, aopcapture follows it (checking once a second).

**Known limitation:** Safari plays audio from a separate system process
(`com.apple.WebKit.GPU`), so `--app=safari` won't capture it. Use the default
all-system mode for Safari.

## Cropping silence

```sh
aopcapture --crop
```

Trims the silence from the start and end of the take. Anything quieter than
−50 dBFS counts as silence, and 5 ms is kept either side so the first hit isn't cut
off. Silence in the *middle* of a take, such as a pause, is kept.

If the whole take was silent, `--crop` saves nothing and tells you.

## Speed: slow, slower, slowest

These change the **playback speed** of the saved file: pitch and tempo move together,
like a turntable or tape machine running at the wrong speed. The audio itself isn't
processed at all. Only the sample rate written in the file changes, so there's
no quality loss.

| Option | Speed | Pitch | Sound |
|---|---|---|---|
| `--slow` | ×0.919 | −1.5 semitones | The classic "wrong sample rate" bug: 48 kHz played as 44.1 kHz |
| `--slower` | ×0.841 | −3 semitones | Noticeably heavier |
| `--slowest` | ×0.75 | about −5 semitones | Syrupy, chopped-and-screwed |
| `--varispeed=<ratio>` | anything from 0.25 to 4 | | `0.8` slower, `1.1` faster and higher |

Use only one of these per take.

```
✓ Saved recordings/slow.wav  (3.9s, 44.1kHz stereo, varispeed ×0.919 → plays 4.3s at 40.5kHz)
```

**DAW note:** many DAWs offer to convert a file to the project's sample rate on
import. Let them: the conversion keeps the slowed sound. If your DAW plays the
file at its own rate without converting, it will play at normal speed.

Why does this sound different from pitching down with an effect? Most pitch
shifters keep the tempo the same and change only the pitch, which means chopping
and stretching the audio. Varispeed doesn't touch the audio, so transients, reverb
tails and groove all slow down naturally.

## Lo-fi effects

These **change the actual audio** of the saved file. They can't be undone afterwards,
so record a clean take too if you might want one. They can be combined.

### `--crush`: early-sampler grit

```sh
aopcapture --crush        # 12-bit at 26.04 kHz: the E-mu SP-1200 recipe
aopcapture --crush=8      # 8-bit: harsher and noisier
```

The sound is reduced to a lower sample rate (sample-and-hold, aliasing included,
the way the original machines did it) and a lower bit depth. The file itself stays
at the normal rate, so it plays anywhere.

### `--crackle`: vinyl

```sh
aopcapture --crackle
```

Adds random clicks (about 6 a second), occasional bigger pops, and soft surface
hiss underneath the music.

### `--wobble`: wow and flutter

```sh
aopcapture --wobble
```

Gentle pitch movement, like worn tape or a slightly warped record: a slow drift
(about 0.5 Hz) plus a faster shimmer (about 6 Hz), kept to around ±10 cents.

### Order

Effects are applied after you press Esc, in this order:

**crop → wobble → crush → crackle → speed**

The crackle goes on last so it sits "on top" like real surface noise. The speed
change affects everything, crackle included, just like slowing down a real
record.

## Combining options

```sh
# A dusty, slowed 12-bit loop from Spotify, silence trimmed
aopcapture --app=spotify --output=loop.wav --crop --crush --crackle --wobble --slower

# Harsh 8-bit one-shot
aopcapture --output=stab.wav --crop --crush=8
```

```
✓ Saved recordings/loop.wav  (5.9s, 44.1kHz stereo, lo-fi: wobble + 12-bit crush + crackle, varispeed ×0.841 → plays 7.1s at 37.1kHz)
```

## What happens when…

| Situation | What aopcapture does |
|---|---|
| You pause the music mid-take | The pause is kept as silence, so the file matches real time |
| Nothing is playing when you start | Shows `waiting for audio…` and records silence until sound arrives |
| You close the terminal window | The take is **saved** |
| The process is killed (`kill`) | The take is **saved** |
| Your Mac switches output device (e.g. AirPods connect) | Recording stops and the take is saved, with a message |
| The audio helper crashes | The take so far is saved, with a message |
| Something goes badly wrong mid-save | The audio is left as `<name>.wav.partial`, a playable WAV. Rename it to keep it |
| The disk fills up | Recording stops and what was written is saved |
| You change the system volume | No effect on the recording: it's captured before the volume control |

## Troubleshooting

**The recording is silent, or meters stay on `waiting for audio…`**
- Make sure something is actually playing. The macOS tap sends nothing during silence.
- Check permission: **System Settings → Privacy & Security → Screen & System Audio Recording**.
  Make sure **aopcapture** (or your terminal app, under *System Audio Recording Only*)
  is switched on.
- After rebuilding the helper, macOS may ask again. Look for the dialog, which can appear behind other windows.

**`tapcap helper not found — run 'npm run build'`**
- The native helper hasn't been compiled. Run `npm run build` in the aopcapture folder.

**`npm run build` fails with `'CoreAudio/AudioHardwareTapping.h' file not found`**
- Your Command Line Tools are too old. Run `xcrun --show-sdk-version`: it needs to be 14.2 or higher.
  See [Installation](README.md#installation).

**`command not found: aopcapture`**
- Run `npm link` in the aopcapture folder. With nvm, the link belongs to the active
  Node version, so run it again after switching.

**`<file> already exists — choose another --output`**
- aopcapture never overwrites. Use a different name, or move the old file.

**`<file>.partial exists (an interrupted take?)`**
- A previous take was interrupted. The `.partial` file is a playable WAV: rename it
  if you want it, or delete it.

**`No running app matches "…"`**
- The app isn't running. The message lists the apps currently making sound.

**Recording hangs at startup when the default output is BlackHole, Loopback or a similar virtual device**
- Some virtual loopback drivers don't work as the clock for the private device
  aopcapture creates. Switch your Mac's output to your speakers, headphones or audio
  interface while recording.

## Uninstalling

```sh
npm rm -g aopcapture      # remove the command
rm -rf ~/path/to/aopcapture
```

To remove the permission too, go to **System Settings → Privacy & Security → Screen & System
Audio Recording** and remove aopcapture.

## All options

```
aopcapture [--output=<file.wav>] [--crop[=true|false]] [--app=<name>]
           [--slow | --slower | --slowest | --varispeed=<0.25–4>]
           [--crush[=12|8]] [--crackle] [--wobble]
```

| Option | Default | Description |
|---|---|---|
| `--output=<file.wav>` | `capture-<date>-<time>.wav` | Output file. Bare names go in `./recordings/` |
| `--app=<name>` | all system audio | Record only this app |
| `--crop` | off | Trim silence at the start and end |
| `--slow` / `--slower` / `--slowest` | off | Speed presets ×0.919 / ×0.841 / ×0.75 |
| `--varispeed=<ratio>` | 1 | Custom speed, 0.25–4 |
| `--crush[=12\|8]` | off | Early-sampler crush, 12-bit unless `=8` |
| `--crackle` | off | Vinyl crackle and hiss |
| `--wobble` | off | Wow and flutter |
| `--help`, `-h` | | Show help |
