// Round-trip test: synthetic MIDI -> frames -> bi-phase audio -> decode -> compare.
// Usage: node test/roundtrip.mjs [file.mid]
// Also writes test/out/*.mp3/.wav and, on macOS, decodes the MP3 with afconvert
// to prove the data survives MP3 compression.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseMidi } from '../lib/midi.js';
import { buildFrames, findStraySync, FRAME_BITS, noteBit, FPS } from '../lib/encoder.js';
import { BiphaseRenderer, decodeBiphase, compareFrames } from '../lib/biphase.js';
import { encodeAudio } from '../lib/audio.js';

const outDir = new URL('./out/', import.meta.url).pathname;
mkdirSync(outDir, { recursive: true });
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

// --- tiny MIDI writer -------------------------------------------------------
function vlq(n) { const b = [n & 0x7f]; while ((n >>= 7)) b.unshift((n & 0x7f) | 0x80); return b; }
function track(events) { // events: [tick, bytes[]]
  events.sort((a, b) => a[0] - b[0]);
  const data = []; let t = 0;
  for (const [tick, bytes] of events) { data.push(...vlq(tick - t), ...bytes); t = tick; }
  data.push(0, 0xff, 0x2f, 0);
  return [0x4d, 0x54, 0x72, 0x6b, ...u32(data.length), ...data];
}
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function makeMidi() {
  const ppq = 480;
  const t0 = [[0, [0xff, 0x51, 3, 0x07, 0xa1, 0x20]], [ppq * 8, [0xff, 0x51, 3, 0x05, 0x16, 0x15]]]; // 120 -> 180 bpm
  const piano = [[0, [0xff, 0x03, 5, ...Buffer.from('Piano')]], [0, [0xc0, 0]]];
  const note = (tick, len, n, v) => { piano.push([tick, [0x90, n, v]], [tick + len, [0x80, n, 0]]); };
  // Scale over full range incl. out-of-range notes (21..108)
  for (let i = 0; i < 88; i++) note(i * 60, 50, 21 + i, 30 + i);
  // Chords: 6 adjacent semitones + (tries to provoke stray sync bytes)
  for (let c = 0; c < 16; c++) {
    const base = ppq * 12 + c * ppq;
    for (const n of [60, 61, 62, 63, 64, 66, 67, 68, 69, 70, 71, 72, 74]) note(base, ppq - 10, n, 127);
  }
  // Fast repeated notes
  for (let i = 0; i < 24; i++) note(ppq * 30 + i * 40, 30, 72, 80);
  // Sustain pedal down/up
  piano.push([ppq * 12, [0xb0, 64, 127]], [ppq * 20, [0xb0, 64, 0]], [ppq * 20 + 10, [0xb0, 64, 127]], [ppq * 26, [0xb0, 64, 0]]);
  const strings = [[0, [0xc1, 48]], [0, [0x91, 50, 90]], [ppq * 4, [0x81, 50, 0]]];
  const hdr = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 3, (ppq >> 8) & 255, ppq & 255];
  return new Uint8Array([...hdr, ...track(t0), ...track(piano), ...track(strings)]).buffer;
}

// --- run --------------------------------------------------------------------
const input = process.argv[2];
const midiBuf = input ? readFileSync(input).buffer : makeMidi();
if (!input) writeFileSync(outDir + 'sample.mid', Buffer.from(midiBuf));
const midi = parseMidi(midiBuf);
console.log(`Parsed ${midi.parts.length} parts, ${midi.duration.toFixed(2)} s`);
for (const p of midi.parts) console.log(`  ${p.id} ${p.trackName || '-'} ${p.instrument} notes=${p.notes.length} sustain=${p.sustain.length}`);

const parts = input ? midi.parts.filter((p) => !p.isDrums) : midi.parts.filter((p) => p.isPiano);
const res = buildFrames(parts);
console.log('Stats', res.stats);
check(findStraySync(res.bits, res.frameCount).length === 0, 'no stray sync bytes remain');
if (!input) {
  check(res.stats.notesIn === 88 + 16 * 13 + 24, 'all piano notes read (strings excluded)');
  check(res.stats.folded === 8, '8 out-of-range notes folded');
  // A middle-C note should be present in frames around its start.
  const f = res.leadFrames + Math.round((40 * 60 / 480) * 0.5 * FPS) + 1; // note 61 at tick 2400 = 2.5 s
  check(res.bits[f * FRAME_BITS + noteBit(61)] === 1, 'C#4 on at expected frame');
  // Repeated notes must have an off frame between strikes.
  let restrikes = 0;
  for (let fr = 1; fr < res.frameCount; fr++) if (res.bits[fr * FRAME_BITS + noteBit(72)] && !res.bits[(fr - 1) * FRAME_BITS + noteBit(72)]) restrikes++;
  check(restrikes >= 16 + 20, `repeated C5 re-strikes preserved (${restrikes})`);
}

for (const waveform of ['sine', 'square']) {
  for (const sr of [44100, 48000]) {
    const r = new BiphaseRenderer(res.bits, { sampleRate: sr, waveform });
    const pcm = new Float32Array(r.length);
    r.fill(pcm);
    const cmp = compareFrames(res.bits, decodeBiphase(pcm, sr));
    check(cmp.ok, `${waveform} @ ${sr} Hz decodes bit-exact (${cmp.matching}/${cmp.expected}, bad ${cmp.badFrames})`);
  }
}

// MP3 path
const mp3 = await encodeAudio(res.bits, { format: 'mp3' });
const mp3Path = outDir + 'roundtrip.mp3';
writeFileSync(mp3Path, Buffer.from(await mp3.arrayBuffer()));
const wav = await encodeAudio(res.bits, { format: 'wav' });
writeFileSync(outDir + 'roundtrip.wav', Buffer.from(await wav.arrayBuffer()));
console.log(`Wrote ${mp3Path} (${(mp3.size / 1024).toFixed(0)} KB)`);

if (existsSync('/usr/bin/afconvert')) {
  const dec = outDir + 'roundtrip-decoded.wav';
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@44100', mp3Path, dec]);
  const b = readFileSync(dec);
  // find 'data' chunk
  let p = 12; let data = null; let ch = 2;
  while (p < b.length) {
    const id = b.toString('latin1', p, p + 4); const len = b.readUInt32LE(p + 4);
    if (id === 'fmt ') ch = b.readUInt16LE(p + 10);
    if (id === 'data') { data = b.subarray(p + 8, p + 8 + len); break; }
    p += 8 + len + (len & 1);
  }
  const frames = data.length / (2 * ch);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) { left[i] = data.readInt16LE(i * 2 * ch) / 32768; right[i] = data.readInt16LE(i * 2 * ch + 2) / 32768; }
  const cmp = compareFrames(res.bits, decodeBiphase(right, 44100));
  check(cmp.ok, `MP3 right channel decodes bit-exact after afconvert (${cmp.matching}/${cmp.expected}, bad ${cmp.badFrames})`);
  let lpeak = 0; for (const v of left) lpeak = Math.max(lpeak, Math.abs(v));
  check(lpeak < 0.01, `left channel silent (peak ${lpeak.toFixed(4)})`);
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
