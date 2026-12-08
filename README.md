# MIDI → Pianocorder

A static web app (works on a phone) that converts the piano part of a MIDI file
into a Pianocorder-encoded MP3 for Mark Fontana's Pianocorder Audio Interface kit.
Play the MP3 from your phone over Bluetooth to the kit's receiver.

Everything runs in the browser: no server-side code, and no uploads.

## Run it

```sh
./serve.sh            # prints http://<mac-ip>:8000/ — open that on your phone (same Wi-Fi)
```

Any static host works too (GitHub Pages, Netlify, …). Over HTTPS you also get the
"Share / Save…" button and offline use after "Add to Home Screen".

## Using it

1. Choose a `.mid` file. Piano parts are pre-selected; tick or untick parts as needed.
2. Adjust tempo, softest/loudest intensity and pedals. The preview shows the 80 keys
   (blue = bass half, orange = treble half, green = sustain pedal).
3. **Create Pianocorder MP3**. The app decodes its own MP3 to verify every frame.
4. Press play (or Download / Share). Phone volume ~90%, EQ and effects off.
   If the piano stutters or the red light flickers, adjust the volume slightly.

## Signal format (from M. Fontana's thesis, Appendix A)

- Bi-phase mark at 4500 bit/s: every bit cell starts with a zero crossing, and a
  1 bit adds a crossing mid-cell. This gives 2.25 kHz / 4.5 kHz tones.
- 128-bit frames, 35.16 frames/s, each holding the whole piano state:
  bit 0 soft pedal, 1 sustain, 3–7 bass intensity (LSB first), 8–15 Superscan,
  16–55 MIDI notes 25–64 (C#1–E4), 64–65 split (00 = E/F), 67–71 treble intensity,
  72–111 MIDI notes 65–104 (F4–G#7), 112–119 song counter, 120–127 sync `11111101`.
- Data goes on the **right** channel. The left channel is silent (the kit passes the
  left channel to its OUT jack for accompaniment).
- The sync byte must never appear mid-frame, or the player resets. The encoder
  detects such occurrences and tweaks one bit, preferring a treble intensity LSB or
  shifting a note edge by one frame.

## How MIDI is mapped

- Only 80 keys exist (C#1–G#7). Notes outside that range are moved by octaves (or dropped).
- There are only two intensities per frame, bass (≤ E4) and treble (≥ F4), with 32 levels each.
  Velocities map linearly to a soft..loud range. "DAC compensation" picks levels using
  the real Pianocorder DAC curve, which has a notch where 16–17 are softer than 15.
- When several notes strike in one frame and half, the loudest one sets the intensity.
  The intensity then holds until the next strike, since strikes take about 2 frames.
- Re-struck notes get at least one off frame in between. Notes last at least
  3 frames (85 ms) by default, plus one more frame for soft notes (level < 12). Pedals need 2 frames up between presses.
- A 2 s blank lead-in lets the player lock on (it needs 2 valid frames).

## Tests

```sh
node test/roundtrip.mjs              # synthetic MIDI; also verifies the MP3 via macOS afconvert
node test/roundtrip.mjs song.mid     # any MIDI file (all non-drum parts)
```

## Files

- `lib/midi.js`: MIDI parser (tempo map, notes, pedals per track/channel)
- `lib/encoder.js`: MIDI → Pianocorder frames
- `lib/biphase.js`: bi-phase renderer and decoder (used for self-verification)
- `lib/audio.js`, `lib/worker.js`: MP3/WAV encoding in a Web Worker
- `vendor/lamejs.js`: [@breezystack/lamejs](https://github.com/shijinyu/lamejs) 1.2.7 (LGPL)
