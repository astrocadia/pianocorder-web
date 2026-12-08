// Turns a Pianocorder bit stream into an MP3 or WAV file.
// The kit expects the data on the RIGHT channel; the left channel is silent
// (it is the accompaniment channel passed through to the OUT jack).

import { BiphaseRenderer } from './biphase.js';
import { Mp3Encoder } from '../vendor/lamejs.js';

const CHUNK = 1152 * 20;

export function encodeAudio(bits, { format = 'mp3', sampleRate = 44100, kbps = 192, waveform = 'sine', amplitude = 0.85, dataChannel = 'right', onProgress } = {}) {
  const r = new BiphaseRenderer(bits, { sampleRate, waveform, amplitude });
  const total = r.length;
  const f32 = new Float32Array(CHUNK);
  const data = new Int16Array(CHUNK);
  const silent = new Int16Array(CHUNK);
  const pick = (d) => {
    if (dataChannel === 'both') return [d, d];
    if (dataChannel === 'left') return [d, silent];
    return [silent, d];
  };

  if (format === 'wav') {
    const pcm = new Int16Array(total * 2);
    let pos = 0;
    for (;;) {
      const n = r.fill(f32);
      if (!n) break;
      const [L, R] = pick(toInt16(f32, n, data));
      for (let i = 0; i < n; i++) { pcm[(pos + i) * 2] = L[i]; pcm[(pos + i) * 2 + 1] = R[i]; }
      pos += n;
      onProgress?.(pos / total);
    }
    return new Blob([wavHeader(pcm.length / 2, sampleRate), pcm.buffer], { type: 'audio/wav' });
  }

  const enc = new Mp3Encoder(2, sampleRate, kbps);
  const parts = [];
  let pos = 0;
  for (;;) {
    const n = r.fill(f32);
    if (!n) break;
    const d = toInt16(f32, n, data);
    const [L, R] = pick(d);
    const out = enc.encodeBuffer(L.subarray(0, n), R.subarray(0, n));
    if (out.length) parts.push(new Uint8Array(out));
    pos += n;
    onProgress?.(pos / total);
  }
  const last = enc.flush();
  if (last.length) parts.push(new Uint8Array(last));
  return new Blob(parts, { type: 'audio/mpeg' });
}

function toInt16(f32, n, out) {
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    out[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return out;
}

function wavHeader(frames, sampleRate) {
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  const dataLen = frames * 4;
  str(0, 'RIFF'); h.setUint32(4, 36 + dataLen, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 2, true);
  h.setUint32(24, sampleRate, true); h.setUint32(28, sampleRate * 4, true);
  h.setUint16(32, 4, true); h.setUint16(34, 16, true);
  str(36, 'data'); h.setUint32(40, dataLen, true);
  return h.buffer;
}
