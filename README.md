# aopcapture — Audio Output Capture

Record whatever your Mac is playing straight to a WAV file, from the terminal.
No virtual audio devices, no routing, no drivers to install: run one command,
press **Esc** when you've got the bit you want.

```
$ aopcapture --output=break.wav --crop
● REC  00:07.3   all system audio                       Esc save · Ctrl-C discard
 L ████████████████████████░░░░░░░░│    -6.2 dB
 R ██████████████████████░░░░░░░░░░ │   -7.8 dB
✓ Saved recordings/break.wav  (6.1s, 44.1kHz stereo, 1.2s silence cropped)
```

Built for **sampling**: grab short bursts (or long passages) of anything playing on
your Mac, crop the silence automatically, and optionally give it some character on
the way in: early-sampler bit crush, vinyl crackle, tape wobble, or the slowed-down
"wrong sample rate" sound.

## Features

- Records **all system audio**, or **just one app** (`--app=spotify`)
- Lossless 32-bit float WAV at your Mac's native sample rate
- Live stereo level meters with peak hold and clip warning
- **Esc** saves. **Ctrl-C** asks before throwing a take away
- `--crop` trims silence from the start and end
- Speed presets that slow pitch and tempo together, with no processing (`--slow`, `--slower`, `--slowest`, `--varispeed`)
- Lo-fi effects: `--crush` (SP-1200 style), `--crackle` (vinyl), `--wobble` (wow and flutter)
- Takes are never lost to a crash or a closed terminal window: they're saved

## Requirements

- **macOS 14.2 (Sonoma) or later.** It uses Core Audio process taps, which were added in 14.2.
- **Xcode Command Line Tools** with a macOS 14.2+ SDK, to compile the small native helper. Full Xcode is not needed.
- **Node.js 22 or later**

## Installation

### 1. Install the Command Line Tools (if you don't have them)

```sh
xcode-select --install
```

If you already have them, check that the SDK is new enough:

```sh
xcrun --show-sdk-version     # needs to be 14.2 or higher
```

If it's older, update via **System Settings → General → Software Update**, or run
`softwareupdate --list` and install the "Command Line Tools for Xcode" entry it
shows. The installer needs several GB of free space while it runs.

### 2. Get the code and build it

```sh
git clone https://github.com/<your-username>/aopcapture.git
cd aopcapture
npm install
npm run build
```

`npm run build` compiles the native helper (`build/tapcap`). Recent versions of
npm don't run install scripts automatically, so run it yourself even if
`npm install` looked successful. There are no npm dependencies to download.

### 3. Make the `aopcapture` command available everywhere

```sh
npm link
```

Check it worked:

```sh
aopcapture --help    # prints the usage line
```

If you use `nvm`, the link belongs to the Node version that was active when you
ran `npm link`. Run it again after switching versions.

### 4. Allow audio recording (first run only)

The first time you record, macOS shows a prompt asking whether **aopcapture** may
record audio. Click **Allow**.

If no prompt appears and your recordings come out silent, grant access manually:

1. Open **System Settings → Privacy & Security → Screen & System Audio Recording**
2. Under **System Audio Recording Only**, click **+** and add your terminal app
   (Terminal, iTerm2, …), and make sure it's switched on

Rebuilding the helper (`npm run build`) makes macOS treat it as a new program,
so you may be asked once more after updating.

## Quick start

Start something playing, then:

```sh
aopcapture                          # record everything; press Esc to save
aopcapture --app=spotify --crop     # just Spotify, silence trimmed
aopcapture --output=kick.wav --crush --crop    # gritty 12-bit sample
aopcapture --slow                   # slowed-down, pitched-down take
```

Recordings are saved in a `recordings/` folder inside whatever folder you run the
command from. It's created if it doesn't exist.

**For every option, the keys, the effects and troubleshooting, see [USAGE.md](USAGE.md).**

## How it works

aopcapture has two parts:

- **`tapcap`** (`native/tapcap.m`): a small Objective-C helper. It creates a Core Audio **process tap**
  (a copy of an app's audio taken before it reaches the speakers), wraps it in a
  private, invisible aggregate device, and streams the raw samples to its stdout.
  Its only job is to turn "what my Mac is playing" into a byte stream.
- **The Node side** (`bin/`, `src/`) runs the helper and does everything you see: argument parsing,
  app matching, keys, meters, writing the WAV, filling silent gaps, cropping,
  effects and the summary.

Because the tap is taken before the system volume, your volume setting doesn't
affect the recording level, and you keep hearing the audio normally while it
records.

## Development

```sh
npm test          # node:test, no dependencies
npm run build     # rebuild the native helper
```

The Node tests run against a fake helper (`test/fixtures/fake-tapcap.js`), so they
don't need audio permissions or anything playing.

## Responsible use

Comeo on guys, don't get me into shit. :-)

aopcapture records audio playing on your own Mac, the same as holding a
recorder up to your speakers, just cleaner. It's intended for sampling, sound
design and personal projects. Respect copyright and the terms of the services you
use: what you're allowed to do with a recording depends on where the audio came
from.
