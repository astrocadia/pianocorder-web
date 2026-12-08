// Pianocorder frame encoder.
//
// Format reference: M. Fontana, "Preservation and MIDI Translation of the
// Pianocorder Music Library" (thesis), Ch. 2-4 and Appendix A.
//
//  * Data is a continuous stream of 128-bit frames at 4500 bits/s
//    (4500 / 128 = 35.15625 frames per second), each frame holding the full
//    state of the piano. Bits are listed below in transmission order.
//  * Bit 0 soft pedal, 1 sustain pedal, 2 unused, 3-7 bass intensity (LSB first),
//    8-15 Superscan lyric byte, 16-55 notes 5-44 (C#1..E4, MIDI 25-64),
//    56-63 unused, 64-65 split-point control bits, 66 unused,
//    67-71 treble intensity (LSB first), 72-111 notes 45-84 (F4..G#7, MIDI 65-104),
//    112-119 song counter, 120-127 sync byte 11111101 (FDh).
//  * Split control 00 = E/F split: MIDI <= 64 use bass intensity, >= 65 treble.
//  * The player resets if the sync pattern appears anywhere other than the
//    frame end, so stray occurrences are removed after encoding.

export const BIT_RATE = 4500;
export const FRAME_BITS = 128;
export const FPS = BIT_RATE / FRAME_BITS;
export const LOW_NOTE = 25; // C#1, Pianocorder note 5
export const HIGH_NOTE = 104; // G#7, Pianocorder note 84
export const SPLIT_NOTE = 64; // E4: last bass-intensity note
export const SYNC = [1, 1, 1, 1, 1, 1, 0, 1];

const BIT_SOFT = 0;
const BIT_SUSTAIN = 1;
const BASS_INT = 3; // 5 bits, LSB first
const TREBLE_INT = 67; // 5 bits, LSB first
const SYNC_POS = 120;

// Normalized output of the Pianocorder's 5-bit expression DAC (thesis Table 4.1).
// Note the "notch": levels 16-17 are softer than level 15.
export const DAC = [
  0, 0.031731, 0.069809, 0.101541, 0.153991, 0.185722, 0.2238, 0.255532, 0.268497, 0.300228,
  0.338306, 0.370038, 0.422488, 0.454219, 0.492297, 0.524028, 0.475972, 0.507703, 0.545781,
  0.577512, 0.629963, 0.661694, 0.699772, 0.731503, 0.744469, 0.7762, 0.814278, 0.846009,
  0.898459, 0.930191, 0.968269, 1,
];

export function noteBit(midi) {
  return midi <= SPLIT_NOTE ? 16 + (midi - LOW_NOTE) : 72 + (midi - (SPLIT_NOTE + 1));
}

export const DEFAULTS = {
  speed: 1, // 1 = original tempo; 1.1 = 10% faster
  softLevel: 6, // Pianocorder level used for the softest notes (0-31)
  loudLevel: 26, // level used for the loudest notes
  normalize: true, // stretch this file's velocity range across soft..loud
  dacCompensation: true, // pick levels by the real DAC curve (avoids the 15/16 notch)
  minNoteFrames: 3, // minimum frames a key is held (one frame = 28.4 ms)
  softNoteExtra: true, // hold soft notes (level < 12) one extra frame: they strike slower
  sustain: true,
  softPedal: true,
  outOfRange: 'fold', // 'fold' (shift by octaves into range) or 'drop'
  leadInSeconds: 2, // blank frames before the music so the player can lock on
  tailSeconds: 2,
};

function intensityToLevel(x, dacComp) {
  x = Math.min(1, Math.max(0, x));
  if (!dacComp) return Math.round(x * 31);
  let best = 0;
  for (let l = 1; l < 32; l++) if (Math.abs(DAC[l] - x) < Math.abs(DAC[best] - x)) best = l;
  return best;
}

function levelIntensity(level, dacComp) {
  return dacComp ? DAC[level] : level / 31;
}

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
}

// Turn a list of time intervals on one key/pedal into non-overlapping frame
// intervals [s, e) with at least `gap` empty frames between them.
function frameIntervals(items, fps, lead, minLen, gap) {
  const out = items
    .map((it) => {
      const s = Math.round(it.start * fps) + lead;
      const natural = Math.round(it.end * fps) + lead;
      const len = it.minLen ?? minLen;
      return { ...it, s, e: Math.max(s + len, natural), lengthened: natural < s + len };
    })
    .sort((a, b) => a.s - b.s);
  for (let i = 0; i + 1 < out.length; i++) {
    const cur = out[i], next = out[i + 1];
    if (next.s < cur.e + gap) {
      cur.e = next.s - gap;
      if (cur.e < cur.s + 1) {
        cur.e = cur.s + 1;
        next.s = cur.e + gap;
        next.e = Math.max(next.e, next.s + 1);
      }
    }
  }
  return out;
}

/**
 * Build Pianocorder frames.
 * @param {Array} parts - parts from parseMidi() to include
 * @param {object} options - see DEFAULTS
 * @returns {{bits: Uint8Array, frameCount: number, levels: Uint8Array, stats: object}}
 *   bits: frameCount*128 entries (0/1) in transmission order.
 *   levels: per frame [bass, treble] intensity levels (for previews).
 */
export function buildFrames(parts, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const stats = { notesIn: 0, notesEncoded: 0, folded: 0, dropped: 0, merged: 0, lengthened: 0, syncFixes: 0 };
  const speed = o.speed > 0 ? o.speed : 1;
  const lead = Math.round(o.leadInSeconds * FPS);

  // 1. Collect notes, map range, velocities.
  const notes = [];
  for (const p of parts) {
    for (const n of p.notes) {
      stats.notesIn++;
      let m = n.note;
      if (m < LOW_NOTE || m > HIGH_NOTE) {
        if (o.outOfRange === 'drop') { stats.dropped++; continue; }
        while (m < LOW_NOTE) m += 12;
        while (m > HIGH_NOTE) m -= 12;
        stats.folded++;
      }
      notes.push({ note: m, vel: n.vel, start: n.start / speed, end: n.end / speed });
    }
  }

  const vels = notes.map((n) => n.vel).sort((a, b) => a - b);
  let vlo = 1, vhi = 127;
  if (o.normalize && vels.length) {
    vlo = percentile(vels, 0.02);
    vhi = percentile(vels, 0.98);
  }
  const iSoft = levelIntensity(o.softLevel, o.dacCompensation);
  const iLoud = levelIntensity(o.loudLevel, o.dacCompensation);
  const velToLevel = (v) => {
    const t = vhi - vlo < 1 ? 0.6 : Math.min(1, Math.max(0, (v - vlo) / (vhi - vlo)));
    return intensityToLevel(iSoft + t * (iLoud - iSoft), o.dacCompensation);
  };

  // 2. Per-key frame intervals (re-strikes need at least one "off" frame).
  const baseMin = Math.max(1, o.minNoteFrames | 0);
  const byKey = new Map();
  for (const n of notes) {
    n.minLen = baseMin + (o.softNoteExtra && velToLevel(n.vel) < 12 ? 1 : 0);
    if (!byKey.has(n.note)) byKey.set(n.note, []);
    byKey.get(n.note).push(n);
  }
  // Merge exact-duplicate notes (e.g. folding put two notes on one key).
  let lastFrame = lead;
  const keyIntervals = [];
  for (const [note, list] of byKey) {
    const iv = frameIntervals(list, FPS, lead, baseMin, 1);
    const merged = [];
    for (const x of iv) {
      const prev = merged[merged.length - 1];
      if (prev && x.s <= prev.s) { prev.vel = Math.max(prev.vel, x.vel); prev.e = Math.max(prev.e, x.e); stats.merged++; continue; }
      merged.push(x);
    }
    for (const x of merged) {
      keyIntervals.push({ note, s: x.s, e: x.e, level: velToLevel(x.vel) });
      if (x.lengthened) stats.lengthened++;
      lastFrame = Math.max(lastFrame, x.e);
    }
  }
  stats.notesEncoded = keyIntervals.length;

  // 3. Pedals.
  const pedalIv = (key) => {
    const all = [];
    for (const p of parts) for (const iv of p[key]) all.push({ start: iv.start / speed, end: iv.end / speed });
    // OR together overlapping pedal intervals from several parts.
    all.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const iv of all) {
      const last = merged[merged.length - 1];
      if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
      else merged.push({ ...iv });
    }
    // Pedals are slow (~100 ms) so require 2 frames up between presses.
    return frameIntervals(merged, FPS, lead, 2, 2);
  };
  const sustainIv = o.sustain ? pedalIv('sustain') : [];
  const softIv = o.softPedal ? pedalIv('soft') : [];
  for (const iv of [...sustainIv, ...softIv]) lastFrame = Math.max(lastFrame, iv.e);

  const frameCount = lastFrame + Math.round(o.tailSeconds * FPS) + 1;
  const bits = new Uint8Array(frameCount * FRAME_BITS);
  const levels = new Uint8Array(frameCount * 2);

  // 4. Note bits + strikes per half.
  const strikeBass = new Int8Array(frameCount).fill(-1);
  const strikeTreble = new Int8Array(frameCount).fill(-1);
  for (const k of keyIntervals) {
    const bit = noteBit(k.note);
    for (let f = k.s; f < k.e && f < frameCount; f++) bits[f * FRAME_BITS + bit] = 1;
    const arr = k.note <= SPLIT_NOTE ? strikeBass : strikeTreble;
    if (k.s < frameCount) arr[k.s] = Math.max(arr[k.s], k.level);
  }
  for (const iv of sustainIv) for (let f = iv.s; f < iv.e && f < frameCount; f++) bits[f * FRAME_BITS + BIT_SUSTAIN] = 1;
  for (const iv of softIv) for (let f = iv.s; f < iv.e && f < frameCount; f++) bits[f * FRAME_BITS + BIT_SOFT] = 1;

  // 5. Intensities: set when a note strikes, held otherwise (a strike takes ~2
  //    frames on the Pianocorder, so holding keeps it steady while it lands).
  let curBass = velToLevel(vlo + (vhi - vlo) / 2), curTreble = curBass;
  for (let f = 0; f < frameCount; f++) {
    if (strikeBass[f] >= 0) curBass = strikeBass[f];
    if (strikeTreble[f] >= 0) curTreble = strikeTreble[f];
    const base = f * FRAME_BITS;
    const blank = f < lead || f >= lastFrame;
    const b = blank ? 0 : curBass, t = blank ? 0 : curTreble;
    for (let i = 0; i < 5; i++) {
      bits[base + BASS_INT + i] = (b >> i) & 1;
      bits[base + TREBLE_INT + i] = (t >> i) & 1;
    }
    // Control bits 64/65 stay 0 (E/F split). Superscan, song counter: 0.
    for (let i = 0; i < 8; i++) bits[base + SYNC_POS + i] = SYNC[i];
  }

  // 6. Remove stray sync patterns.
  stats.syncFixes = removeStraySync(bits, frameCount);

  for (let f = 0; f < frameCount; f++) {
    let b = 0, t = 0;
    for (let i = 0; i < 5; i++) {
      b |= bits[f * FRAME_BITS + BASS_INT + i] << i;
      t |= bits[f * FRAME_BITS + TREBLE_INT + i] << i;
    }
    levels[f * 2] = b;
    levels[f * 2 + 1] = t;
  }

  return {
    bits,
    frameCount,
    levels,
    leadFrames: lead,
    stats: { ...stats, frames: frameCount, seconds: frameCount / FPS, velLow: vlo, velHigh: vhi },
  };
}

const isNoteBit = (i) => (i >= 16 && i <= 55) || (i >= 72 && i <= 111);
const isTrebleIntBit = (i) => i >= TREBLE_INT && i < TREBLE_INT + 5;

/** Find every occurrence of the sync byte that is not at the end of a frame. */
export function findStraySync(bits, frameCount) {
  const total = frameCount * FRAME_BITS;
  const hits = [];
  for (let g = 0; g + 8 <= total; g++) {
    if ((g + 7) % FRAME_BITS === FRAME_BITS - 1) continue;
    let ok = true;
    for (let i = 0; i < 8; i++) if (bits[g + i] !== SYNC[i]) { ok = false; break; }
    if (ok) hits.push(g);
  }
  return hits;
}

function removeStraySync(bits, frameCount) {
  let fixes = 0;
  for (let pass = 0; pass < 20; pass++) {
    const hits = findStraySync(bits, frameCount);
    if (!hits.length) break;
    for (const g of hits) {
      // Recheck: an earlier fix this pass may have already broken this match.
      let still = true;
      for (let i = 0; i < 8; i++) if (bits[g + i] !== SYNC[i]) { still = false; break; }
      if (!still) continue;
      let best = -1, bestCost = Infinity;
      for (let i = 0; i < 8; i++) {
        if (SYNC[i] !== 1) continue;
        const gi = g + i;
        const f = Math.floor(gi / FRAME_BITS), pos = gi % FRAME_BITS;
        let cost;
        if (isTrebleIntBit(pos)) cost = (pos - TREBLE_INT) * 0.1; // drop treble level slightly
        else if (isNoteBit(pos)) {
          const prev = f > 0 ? bits[gi - FRAME_BITS] : 0;
          const next = f + 1 < frameCount ? bits[gi + FRAME_BITS] : 0;
          if (!prev && next) cost = 1; // delay this note's start by one frame
          else if (prev && !next) cost = 1; // end this note one frame early
          else if (prev && next) cost = 3; // gap in a held note (may re-strike)
          else cost = 5; // removes a one-frame note
        } else continue;
        if (cost < bestCost) { bestCost = cost; best = gi; }
      }
      if (best < 0) best = g + 5; // should not happen; clear a bit anyway
      bits[best] = 0;
      fixes++;
    }
  }
  return fixes;
}

/** Choose which parts to preselect: piano-family parts, else all non-drum parts. */
export function defaultSelection(parts) {
  const pianos = parts.filter((p) => p.isPiano);
  if (pianos.length) return new Set(pianos.map((p) => p.id));
  return new Set(parts.filter((p) => !p.isDrums).map((p) => p.id));
}
