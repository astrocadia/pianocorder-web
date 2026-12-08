// Minimal Standard MIDI File parser (formats 0, 1 and 2, plus RIFF/RMID wrappers).
// Produces "parts": one per (track, channel) that contains notes, with note and
// pedal events already converted to seconds using the file's tempo map.

export const GM_PROGRAMS = [
  'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano',
  'Electric Piano 1', 'Electric Piano 2', 'Harpsichord', 'Clavinet', 'Celesta', 'Glockenspiel',
  'Music Box', 'Vibraphone', 'Marimba', 'Xylophone', 'Tubular Bells', 'Dulcimer', 'Drawbar Organ',
  'Percussive Organ', 'Rock Organ', 'Church Organ', 'Reed Organ', 'Accordion', 'Harmonica',
  'Tango Accordion', 'Nylon Guitar', 'Steel Guitar', 'Jazz Guitar', 'Clean Guitar', 'Muted Guitar',
  'Overdriven Guitar', 'Distortion Guitar', 'Guitar Harmonics', 'Acoustic Bass', 'Finger Bass',
  'Pick Bass', 'Fretless Bass', 'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2',
  'Violin', 'Viola', 'Cello', 'Contrabass', 'Tremolo Strings', 'Pizzicato Strings',
  'Orchestral Harp', 'Timpani', 'String Ensemble 1', 'String Ensemble 2', 'Synth Strings 1',
  'Synth Strings 2', 'Choir Aahs', 'Voice Oohs', 'Synth Voice', 'Orchestra Hit', 'Trumpet',
  'Trombone', 'Tuba', 'Muted Trumpet', 'French Horn', 'Brass Section', 'Synth Brass 1',
  'Synth Brass 2', 'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax', 'Oboe', 'English Horn',
  'Bassoon', 'Clarinet', 'Piccolo', 'Flute', 'Recorder', 'Pan Flute', 'Blown Bottle', 'Shakuhachi',
  'Whistle', 'Ocarina', 'Square Lead', 'Saw Lead', 'Calliope Lead', 'Chiff Lead', 'Charang Lead',
  'Voice Lead', 'Fifths Lead', 'Bass + Lead', 'New Age Pad', 'Warm Pad', 'Polysynth Pad',
  'Choir Pad', 'Bowed Pad', 'Metallic Pad', 'Halo Pad', 'Sweep Pad', 'Rain FX', 'Soundtrack FX',
  'Crystal FX', 'Atmosphere FX', 'Brightness FX', 'Goblins FX', 'Echoes FX', 'Sci-fi FX', 'Sitar',
  'Banjo', 'Shamisen', 'Koto', 'Kalimba', 'Bagpipe', 'Fiddle', 'Shanai', 'Tinkle Bell', 'Agogo',
  'Steel Drums', 'Woodblock', 'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal',
  'Guitar Fret Noise', 'Breath Noise', 'Seashore', 'Bird Tweet', 'Telephone Ring', 'Helicopter',
  'Applause', 'Gunshot',
];

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (n) => NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 1);

function findChunk(b, id, from) {
  const c = [...id].map((ch) => ch.charCodeAt(0));
  for (let i = from; i + 4 <= b.length; i++) {
    if (b[i] === c[0] && b[i + 1] === c[1] && b[i + 2] === c[2] && b[i + 3] === c[3]) return i;
  }
  return -1;
}

export function parseMidi(arrayBuffer) {
  const b = new Uint8Array(arrayBuffer);
  const u32 = (p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
  const u16 = (p) => (b[p] << 8) | b[p + 1];

  const head = findChunk(b, 'MThd', 0);
  if (head < 0) throw new Error('This does not look like a MIDI file (no MThd header).');
  const hlen = u32(head + 4);
  const format = u16(head + 8);
  const ntrks = u16(head + 10);
  const division = u16(head + 12);

  let p = head + 8 + hlen;
  const tracks = [];
  for (let t = 0; t < ntrks && p + 8 <= b.length; t++) {
    const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    const len = u32(p + 4);
    const start = p + 8;
    const end = Math.min(start + len, b.length);
    p = end;
    if (id !== 'MTrk') { t--; continue; }
    tracks.push(parseTrack(b, start, end));
  }

  // Tempo map (tempo events may live in any track; usually track 0).
  const tempos = [];
  for (const tr of tracks) for (const e of tr.events) if (e.type === 'tempo') tempos.push(e);
  tempos.sort((a, c) => a.tick - c.tick);
  const toSeconds = makeTickConverter(division, tempos);

  // Build parts: one per (track, channel) holding notes.
  const parts = [];
  tracks.forEach((tr, ti) => {
    const byCh = new Map();
    const get = (ch) => {
      if (!byCh.has(ch)) {
        byCh.set(ch, { notes: [], open: new Map(), sustain: [], soft: [], program: null });
      }
      return byCh.get(ch);
    };
    for (const e of tr.events) {
      if (e.ch === undefined) continue;
      const s = get(e.ch);
      if (e.type === 'on') {
        const key = e.note;
        if (!s.open.has(key)) s.open.set(key, []);
        s.open.get(key).push({ startTick: e.tick, vel: e.vel });
      } else if (e.type === 'off') {
        const q = s.open.get(e.note);
        if (q && q.length) {
          const o = q.shift();
          s.notes.push({ note: e.note, vel: o.vel, startTick: o.startTick, endTick: e.tick });
        }
      } else if (e.type === 'program') {
        if (s.program === null) s.program = e.value;
      } else if (e.type === 'cc' && (e.cc === 64 || e.cc === 67)) {
        (e.cc === 64 ? s.sustain : s.soft).push({ tick: e.tick, down: e.value >= 64 });
      }
    }
    for (const [ch, s] of byCh) {
      for (const [note, q] of s.open) {
        for (const o of q) s.notes.push({ note, vel: o.vel, startTick: o.startTick, endTick: tr.endTick });
      }
      if (!s.notes.length) continue;
      const notes = s.notes
        .map((n) => ({ note: n.note, vel: n.vel, start: toSeconds(n.startTick), end: toSeconds(n.endTick) }))
        .sort((a, c) => a.start - c.start || a.note - c.note);
      let lo = 127, hi = 0;
      for (const n of notes) { lo = Math.min(lo, n.note); hi = Math.max(hi, n.note); }
      const program = s.program ?? 0;
      const isDrums = ch === 9;
      parts.push({
        id: `${ti}:${ch}`,
        track: ti,
        channel: ch,
        trackName: tr.name || '',
        program,
        instrument: isDrums ? 'Drums' : GM_PROGRAMS[program],
        isDrums,
        isPiano: !isDrums && program <= 7,
        notes,
        lowNote: lo,
        highNote: hi,
        sustain: pedalIntervals(s.sustain, toSeconds, tr.endTick),
        soft: pedalIntervals(s.soft, toSeconds, tr.endTick),
      });
    }
  });

  let duration = 0;
  for (const pt of parts) for (const n of pt.notes) duration = Math.max(duration, n.end);
  return { format, division, trackCount: tracks.length, parts, duration };
}

function pedalIntervals(events, toSeconds, endTick) {
  events.sort((a, c) => a.tick - c.tick);
  const out = [];
  let downAt = null;
  for (const e of events) {
    if (e.down && downAt === null) downAt = e.tick;
    else if (!e.down && downAt !== null) {
      out.push({ start: toSeconds(downAt), end: toSeconds(e.tick) });
      downAt = null;
    }
  }
  if (downAt !== null) out.push({ start: toSeconds(downAt), end: toSeconds(endTick) });
  return out;
}

function makeTickConverter(division, tempos) {
  if (division & 0x8000) {
    // SMPTE time code division.
    const fps = 256 - (division >> 8);
    const tpf = division & 0xff;
    const tps = (fps === 29 ? 29.97 : fps) * tpf;
    return (tick) => tick / tps;
  }
  const ppq = division || 480;
  // Precompute segment start times.
  const segs = [{ tick: 0, us: 500000, sec: 0 }];
  for (const t of tempos) {
    const last = segs[segs.length - 1];
    const sec = last.sec + ((t.tick - last.tick) * last.us) / ppq / 1e6;
    if (t.tick === last.tick) last.us = t.us;
    else segs.push({ tick: t.tick, us: t.us, sec });
  }
  return (tick) => {
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].tick <= tick) lo = mid; else hi = mid - 1;
    }
    const s = segs[lo];
    return s.sec + ((tick - s.tick) * s.us) / ppq / 1e6;
  };
}

function parseTrack(b, p, end) {
  const events = [];
  let tick = 0;
  let status = 0;
  let name = '';
  const vlq = () => {
    let v = 0;
    for (let i = 0; i < 4 && p < end; i++) {
      const c = b[p++];
      v = (v << 7) | (c & 0x7f);
      if (!(c & 0x80)) break;
    }
    return v;
  };
  while (p < end) {
    tick += vlq();
    if (p >= end) break;
    let s = b[p];
    if (s & 0x80) { p++; if (s < 0xf0) status = s; } else s = status;
    if (s === 0xff) {
      const type = b[p++];
      const len = vlq();
      const data = b.subarray(p, p + len);
      p += len;
      if (type === 0x51 && len >= 3) events.push({ type: 'tempo', tick, us: (data[0] << 16) | (data[1] << 8) | data[2] });
      else if (type === 0x03 && !name) name = new TextDecoder('latin1').decode(data).trim();
      else if (type === 0x2f) break;
    } else if (s === 0xf0 || s === 0xf7) {
      p += vlq();
    } else {
      const hi = s & 0xf0;
      const ch = s & 0x0f;
      const d1 = b[p++];
      const d2 = hi === 0xc0 || hi === 0xd0 ? 0 : b[p++];
      if (hi === 0x90 && d2 > 0) events.push({ type: 'on', tick, ch, note: d1, vel: d2 });
      else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) events.push({ type: 'off', tick, ch, note: d1 });
      else if (hi === 0xb0) events.push({ type: 'cc', tick, ch, cc: d1, value: d2 });
      else if (hi === 0xc0) events.push({ type: 'program', tick, ch, value: d1 });
    }
  }
  return { events, name, endTick: tick };
}
