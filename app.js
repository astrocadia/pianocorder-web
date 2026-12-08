import { parseMidi, noteName } from './lib/midi.js';
import { buildFrames, defaultSelection, DEFAULTS, FPS, FRAME_BITS, noteBit, LOW_NOTE, HIGH_NOTE, SPLIT_NOTE } from './lib/encoder.js';
import { decodeBiphase, compareFrames } from './lib/biphase.js';

const $ = (id) => document.getElementById(id);
const state = { midi: null, fileName: 'song', selected: new Set(), result: null, url: null, blob: null };

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ---------- file loading ----------
$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $('file-error').hidden = true;
  try {
    const midi = parseMidi(await file.arrayBuffer());
    if (!midi.parts.length) throw new Error('No notes found in this MIDI file.');
    state.midi = midi;
    state.fileName = file.name.replace(/\.(mid|midi|kar|rmi)$/i, '') || 'song';
    state.selected = defaultSelection(midi.parts);
    $('file-label').textContent = file.name;
    renderParts();
    $('step-parts').hidden = false;
    $('step-settings').hidden = false;
    $('step-result').hidden = true;
    update();
  } catch (err) {
    $('file-error').textContent = err.message || String(err);
    $('file-error').hidden = false;
  }
});

function fmtTime(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function renderParts() {
  const ul = $('parts');
  ul.innerHTML = '';
  for (const p of state.midi.parts) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.has(p.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(p.id); else state.selected.delete(p.id);
      update();
    });
    const text = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'part-name';
    name.textContent = p.trackName ? `${p.trackName} · ${p.instrument}` : p.instrument;
    const meta = document.createElement('div');
    meta.className = 'part-meta';
    const outside = p.notes.filter((n) => n.note < LOW_NOTE || n.note > HIGH_NOTE).length;
    meta.textContent = `Track ${p.track + 1}, ch ${p.channel + 1} · ${p.notes.length} notes · ${noteName(p.lowNote)}–${noteName(p.highNote)}`
      + (outside ? ` · ${outside} outside Pianocorder range` : '')
      + (p.sustain.length ? ' · pedal' : '');
    text.append(name, meta);
    label.append(cb, text);
    li.append(label);
    ul.append(li);
  }
}

// ---------- settings ----------
const sliderOutputs = {
  speed: (v) => `${v}%`,
  soft: (v) => `level ${v} / 31`,
  loud: (v) => `level ${v} / 31`,
  minlen: (v) => `${v} frame${v > 1 ? 's' : ''} (${Math.round((v / FPS) * 1000)} ms)`,
  lead: (v) => `${v} s`,
};
for (const [id, fmt] of Object.entries(sliderOutputs)) {
  const el = $(id);
  const show = () => { $(`${id}-out`).textContent = fmt(Number(el.value)); };
  el.addEventListener('input', () => { show(); scheduleUpdate(); });
  show();
}
for (const id of ['sustain', 'softpedal', 'normalize', 'dac', 'softextra', 'range']) $(id).addEventListener('change', update);
$('soft').addEventListener('input', () => { if (+$('soft').value > +$('loud').value) { $('loud').value = $('soft').value; $('loud-out').textContent = sliderOutputs.loud($('loud').value); } });
$('loud').addEventListener('input', () => { if (+$('loud').value < +$('soft').value) { $('soft').value = $('loud').value; $('soft-out').textContent = sliderOutputs.soft($('soft').value); } });

function options() {
  return {
    ...DEFAULTS,
    speed: Number($('speed').value) / 100,
    softLevel: Number($('soft').value),
    loudLevel: Number($('loud').value),
    sustain: $('sustain').checked,
    softPedal: $('softpedal').checked,
    normalize: $('normalize').checked,
    dacCompensation: $('dac').checked,
    minNoteFrames: Number($('minlen').value),
    softNoteExtra: $('softextra').checked,
    leadInSeconds: Number($('lead').value),
    outOfRange: $('range').value,
  };
}

let pending = 0;
function scheduleUpdate() {
  cancelAnimationFrame(pending);
  pending = requestAnimationFrame(update);
}

function update() {
  if (!state.midi) return;
  const parts = state.midi.parts.filter((p) => state.selected.has(p.id));
  $('convert').disabled = !parts.length;
  if (!parts.length) {
    state.result = null;
    $('stats').textContent = 'Select at least one part.';
    drawRoll(null);
    return;
  }
  state.result = buildFrames(parts, options());
  const s = state.result.stats;
  const bits = [
    `<b>${fmtTime(s.seconds)}</b> long`,
    `<b>${s.notesEncoded}</b> notes`,
    s.folded ? `${s.folded} moved by octave` : '',
    s.dropped ? `${s.dropped} left out` : '',
    s.lengthened ? `${s.lengthened} short notes lengthened` : '',
    s.syncFixes ? `${s.syncFixes} sync-safe tweak${s.syncFixes > 1 ? 's' : ''}` : '',
  ].filter(Boolean);
  $('stats').innerHTML = bits.join(' · ')
    + ' · <span class="legend-bass">■ bass</span> <span class="legend-treble">■ treble</span>';
  drawRoll(state.result);
}

// ---------- piano roll preview ----------
function drawRoll(res) {
  const c = $('roll');
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(1, Math.round(c.clientWidth * dpr));
  const H = Math.round(170 * dpr);
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#15120f';
  ctx.fillRect(0, 0, W, H);
  if (!res) return;

  const pedalH = Math.round(6 * dpr);
  const rollH = H - pedalH - 2 * dpr;
  const keys = HIGH_NOTE - LOW_NOTE + 1;
  const img = ctx.createImageData(W, H);
  const d = img.data;
  const nF = res.frameCount;
  const bass = [111, 168, 220], treble = [230, 161, 87], ped = [140, 192, 132];
  for (let x = 0; x < W; x++) {
    const f0 = Math.floor((x * nF) / W), f1 = Math.max(f0 + 1, Math.floor(((x + 1) * nF) / W));
    let sustain = false;
    for (let k = 0; k < keys; k++) {
      const midi = LOW_NOTE + k;
      const bit = noteBit(midi);
      let on = false, lvl = 0;
      for (let f = f0; f < f1; f++) {
        if (res.bits[f * FRAME_BITS + bit]) { on = true; lvl = Math.max(lvl, res.levels[f * 2 + (midi <= SPLIT_NOTE ? 0 : 1)]); }
      }
      if (!on) continue;
      const col = midi <= SPLIT_NOTE ? bass : treble;
      const a = 0.35 + 0.65 * (lvl / 31);
      const y0 = Math.floor(((keys - 1 - k) * rollH) / keys), y1 = Math.max(y0 + 1, Math.floor(((keys - k) * rollH) / keys));
      for (let y = y0; y < y1; y++) {
        const i = (y * W + x) * 4;
        d[i] = col[0] * a; d[i + 1] = col[1] * a; d[i + 2] = col[2] * a; d[i + 3] = 255;
      }
    }
    for (let f = f0; f < f1; f++) if (res.bits[f * FRAME_BITS + 1]) { sustain = true; break; }
    for (let y = H - pedalH; y < H; y++) {
      const i = (y * W + x) * 4;
      const v = sustain ? 1 : 0.12;
      d[i] = ped[0] * v; d[i + 1] = ped[1] * v; d[i + 2] = ped[2] * v; d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // Split line (E4/F4)
  const ySplit = Math.floor(((keys - (SPLIT_NOTE - LOW_NOTE + 1)) * rollH) / keys);
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(0, ySplit, W, Math.max(1, dpr));
}
window.addEventListener('resize', () => drawRoll(state.result));

// ---------- conversion ----------
$('convert').addEventListener('click', () => {
  if (!state.result) return;
  const fmt = $('format').value;
  const format = fmt === 'wav' ? 'wav' : 'mp3';
  const kbps = fmt === 'mp3-320' ? 320 : 192;
  const bits = state.result.bits.slice();
  $('convert').disabled = true;
  $('progress').hidden = false;
  $('bar').style.width = '0%';

  const worker = new Worker(new URL('./lib/worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') $('bar').style.width = `${(m.value * 100).toFixed(1)}%`;
    else if (m.type === 'done') { worker.terminate(); finish(m.blob, format, bits); }
    else if (m.type === 'error') { worker.terminate(); fail(m.message); }
  };
  worker.onerror = (e) => { worker.terminate(); fail(e.message || 'Encoder failed to start.'); };
  worker.postMessage({ bits, options: { format, kbps, waveform: $('waveform').value, dataChannel: $('channel').value } });
});

function fail(msg) {
  $('convert').disabled = false;
  $('progress').hidden = true;
  alert(`Conversion failed: ${msg}`);
}

function finish(blob, format, bits) {
  $('convert').disabled = false;
  $('progress').hidden = true;
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = URL.createObjectURL(blob);
  state.blob = blob;
  const name = `${state.fileName} (Pianocorder).${format}`;
  $('player').src = state.url;
  $('download').href = state.url;
  $('download').download = name;
  const file = new File([blob], name, { type: blob.type });
  const canShare = navigator.canShare && navigator.canShare({ files: [file] });
  $('share').hidden = !canShare;
  $('share').onclick = () => navigator.share({ files: [file], title: name }).catch(() => {});
  $('step-result').hidden = false;
  $('step-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  verify(blob, bits);
}

// Decode the finished file and check every frame survives the encoding.
async function verify(blob, bits) {
  const el = $('verify');
  el.className = 'verify';
  el.textContent = `Checking the file… (${(blob.size / 1048576).toFixed(1)} MB)`;
  try {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(2, 1, 44100);
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const ch = $('channel').value === 'left' ? 0 : Math.min(1, audio.numberOfChannels - 1);
    const cmp = compareFrames(bits, decodeBiphase(audio.getChannelData(ch), audio.sampleRate));
    if (cmp.ok) {
      el.className = 'verify ok';
      el.textContent = `✓ Verified: all ${cmp.expected} data frames decode correctly from this file.`;
    } else {
      el.className = 'verify bad';
      el.textContent = `⚠ Only ${cmp.matching} of ${cmp.expected} frames decoded correctly (${cmp.badFrames} bad). Try WAV or the Square waveform.`;
    }
  } catch (err) {
    el.textContent = `Couldn't self-check the file on this device (${err.message || err}). It may still play fine.`;
  }
}
