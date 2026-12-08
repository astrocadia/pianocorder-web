// Bi-phase mark ("Harvard bi-phase") modulation of the Pianocorder bit stream.
// Every bit cell starts with a zero crossing; a 1 adds a second crossing in the
// middle of the cell. At 4500 bits/s, zeros are half-cycles of 2.25 kHz and
// ones are full cycles of 4.5 kHz.

import { BIT_RATE, FRAME_BITS, SYNC } from './encoder.js';

/**
 * Streaming renderer: call fill(buffer) repeatedly until it returns 0.
 * waveform: 'sine' (each half-cycle is a sine lobe: smooth, codec friendly,
 * zero crossings exactly on the cell boundaries) or 'square' (anti-aliased).
 */
export class BiphaseRenderer {
  constructor(bits, { sampleRate = 44100, bitRate = BIT_RATE, amplitude = 0.85, waveform = 'sine', padSeconds = 0.25 } = {}) {
    this.bits = bits;
    this.spb = sampleRate / bitRate; // samples per bit
    this.amp = amplitude;
    this.square = waveform === 'square';
    this.pad = Math.round(padSeconds * sampleRate);
    this.nbits = bits.length + 8; // 8 trailing zero bits close the final cell cleanly
    this.dataSamples = this.nbits * this.spb;
    this.total = Math.ceil(this.pad * 2 + this.dataSamples);
    this.n = 0; // next output sample index
    // Current segment between two zero crossings, in data-relative samples.
    this.k = 0; // bit index of the segment's starting cell
    this.half = 0; // 0 = segment starts at cell start, 1 = at cell middle
    this.polarity = 1;
    this.segStart = 0;
    this.segEnd = this._segEnd();
  }

  get length() { return this.total; }

  _segEnd() {
    if (this.k >= this.nbits) return Infinity;
    const cell = this.k * this.spb;
    if (this.bits[this.k] === 1) return this.half ? cell + this.spb : cell + this.spb / 2;
    return cell + this.spb;
  }

  _advance() {
    if (this.bits[this.k] === 1 && this.half === 0) this.half = 1;
    else { this.k++; this.half = 0; }
    this.segStart = this.segEnd;
    this.segEnd = this._segEnd();
    this.polarity = -this.polarity;
  }

  fill(out) {
    let i = 0;
    const end = this.dataSamples;
    while (i < out.length && this.n < this.total) {
      const t = this.n - this.pad; // data-relative sample time
      let v = 0;
      if (t >= 0 && t < end) {
        while (t >= this.segEnd) this._advance();
        if (this.square) {
          v = this.polarity;
          // Anti-alias: blend if an edge falls inside this sample's span.
          const e = this.segEnd;
          if (e < t + 0.5 && e < end) v = this.polarity * ((e - (t - 0.5)) - ((t + 0.5) - e));
          else if (this.segStart > t - 0.5 && this.segStart > 0) {
            const s = this.segStart;
            v = this.polarity * (((t + 0.5) - s) - (s - (t - 0.5)));
          }
          v *= 0.9;
        } else {
          v = this.polarity * Math.sin((Math.PI * (t - this.segStart)) / (this.segEnd - this.segStart));
        }
        v *= this.amp;
      }
      out[i++] = v;
      this.n++;
    }
    return i;
  }
}

/**
 * Decode a mono audio channel back into Pianocorder frames (used to verify our
 * own output, including after MP3 encoding).
 */
export function decodeBiphase(samples, sampleRate, bitRate = BIT_RATE) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const thr = peak * 0.08;
  const spb = sampleRate / bitRate;

  // Zero crossings with hysteresis and linear interpolation.
  const crossings = [];
  let sign = 0, lastIdx = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    if (x > thr || x < -thr) {
      const s = x > 0 ? 1 : -1;
      if (sign !== 0 && s !== sign) {
        // Interpolate the crossing between the last sample of the old sign and this one.
        let j = i - 1;
        while (j > lastIdx && Math.sign(samples[j]) !== sign) j--;
        const a = samples[j], b2 = samples[j + 1];
        const frac = a !== b2 ? a / (a - b2) : 0.5;
        crossings.push(j + Math.min(1, Math.max(0, frac)));
      }
      sign = s;
      lastIdx = i;
    }
  }

  const bits = [];
  let pendingHalf = false;
  for (let c = 1; c < crossings.length; c++) {
    const u = (crossings[c] - crossings[c - 1]) / spb;
    if (u < 0.25) continue;
    if (u < 0.75) {
      if (pendingHalf) { bits.push(1); pendingHalf = false; } else pendingHalf = true;
    } else if (u < 1.5) {
      pendingHalf = false;
      bits.push(0);
    } else {
      pendingHalf = false;
      bits.push(-1); // gap / dropout marker
    }
  }

  // Frame alignment on the sync byte.
  const frames = [];
  let bad = 0;
  const matchSync = (end) => {
    for (let i = 0; i < 8; i++) if (bits[end - 7 + i] !== SYNC[i]) return false;
    return true;
  };
  let first = -1;
  for (let i = 7; i < bits.length; i++) if (matchSync(i)) { first = i; break; }
  if (first >= 0) {
    let i = first;
    while (i + FRAME_BITS < bits.length) {
      const end = i + FRAME_BITS;
      const frame = bits.slice(i + 1, end + 1);
      if (matchSync(end)) { frames.push(Uint8Array.from(frame)); i = end; }
      else {
        bad++;
        let j = i + 1;
        while (j < bits.length && !matchSync(j)) j++;
        i = j;
      }
    }
  }
  return { frames, badFrames: bad, bitCount: bits.length };
}

/** Compare decoded frames with the encoded bit array. Decoding starts after the first sync, i.e. frame 1. */
export function compareFrames(bits, decoded) {
  const frameCount = bits.length / FRAME_BITS;
  const expected = frameCount - 1;
  let matching = 0;
  for (let f = 0; f < decoded.frames.length && f < expected; f++) {
    const fr = decoded.frames[f];
    const base = (f + 1) * FRAME_BITS;
    let ok = true;
    for (let i = 0; i < FRAME_BITS; i++) if (fr[i] !== bits[base + i]) { ok = false; break; }
    if (ok) matching++;
  }
  return { expected, decoded: decoded.frames.length, matching, badFrames: decoded.badFrames, ok: matching === expected && decoded.badFrames === 0 };
}
