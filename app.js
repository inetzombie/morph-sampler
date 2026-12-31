import {
  detectPitchYIN,
  detectLoopPoints,
  sliceAudio,
  transcribeMelody,
  renderCrossfade,
  renderSpectralMorph,
  renderGranular,
  renderFX,
  encodeWAV,
  encodeMP3,
  midiToName,
  midiToHz,
  getMono
} from "./audio-dsp.js";
import {
  saveSample,
  loadAllSamples,
  deleteSample,
  saveProject,
  loadProject
} from "./storage.js";

// --- Audio Context ---
let audioCtx = null;
function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

// --- App State ---
const SCALE_MINOR_PENT = [0, 3, 5, 7, 10, 12, 15];
const makeEmptyPat = () => ({
  tracks: [
    new Array(16).fill(0), // KICK / Pad 0
    new Array(16).fill(0), // SNARE / Pad 1
    new Array(16).fill(0), // HAT / Pad 2
    new Array(16).fill(0)  // PERC / Pad 3
  ],
  melody: new Array(16).fill(null) // null or midi number
});

const state = {
  samples: [],
  activeId: null,
  selectedPad: 0,
  baseOctave: 3, // C3..B4
  loopEnabled: false,
  adsr: { a: 0.008, d: 0.15, s: 0.85, r: 0.18 },
  morphMode: "spectral",
  skin: "copper",
  livingPixels: true,
  seq: {
    bpm: 116,
    swing: 12,
    activePat: "A",
    chain: "A A B A",
    patterns: {
      A: makeEmptyPat(),
      B: makeEmptyPat(),
      C: makeEmptyPat(),
      D: makeEmptyPat()
    },
    playing: false,
    songMode: false,
    step: -1,
    chainIdx: 0,
    timerId: null
  },
  activeVoices: new Map(), // key -> { src, gain }
  lastMorphBuffer: null,
  animTick: 0,
  isPlayingVisual: false
};

const $ = (id) => document.getElementById(id);

function getActiveSample() {
  return state.samples.find((s) => s.id === state.activeId) || null;
}

function getSampleById(id) {
  return state.samples.find((s) => s.id === id) || null;
}

// --- Service Worker & Share Target ---
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").then(() => {
    $("statusBadge").textContent = "OFFLINE READY";
  }).catch(() => {
    $("statusBadge").textContent = "LOCAL ONLY";
  });
}

async function checkSharedFile() {
  const params = new URLSearchParams(location.search);
  if (!params.has("shared")) return;
  try {
    const resp = await fetch("./__shared_audio__");
    if (resp.ok) {
      const name = decodeURIComponent(resp.headers.get("X-File-Name") || "shared-audio.wav");
      const blob = await resp.blob();
      await loadAudioBlob(blob, name);
    }
  } catch (_) {}
  history.replaceState({}, "", "./");
}

// --- Sample Loading & Auto-Analysis ---
async function addSampleFromBuffer(buffer, name) {
  const pitch = detectPitchYIN(buffer);
  const loop = detectLoopPoints(buffer, pitch);
  const sens = parseFloat($("sliceSens").value) || 0.55;
  const slices = sliceAudio(buffer, sens, 16);
  const sample = {
    id: "smp_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
    name,
    createdAt: Date.now(),
    buffer,
    pitch,
    loop,
    slices,
    melody: []
  };
  state.samples.push(sample);
  state.activeId = sample.id;
  state.selectedPad = 0;
  try { await saveSample(sample); } catch (_) {}
  refreshAllUI();
  return sample;
}

async function loadAudioBlob(blob, name) {
  const ctx = ensureAudio();
  const ab = await blob.arrayBuffer();
  const decoded = await ctx.decodeAudioData(ab.slice(0));
  return addSampleFromBuffer(decoded, name);
}

// --- Polyphonic Voice Player (Keys) ---
function noteOn(midi, voiceKey = "m_" + midi, velocity = 0.9) {
  const smp = getActiveSample();
  if (!smp) return;
  const ctx = ensureAudio();
  noteOff(voiceKey);

  const rootMidi = smp.pitch ? smp.pitch.midi : 60;
  const rate = Math.pow(2, (midi - rootMidi) / 12);

  const src = ctx.createBufferSource();
  src.buffer = smp.buffer;
  src.playbackRate.value = Math.max(0.125, Math.min(8, rate));

  if (state.loopEnabled && smp.loop && smp.loop.loopEnd > smp.loop.loopStart + 0.01) {
    src.loop = true;
    src.loopStart = smp.loop.loopStart;
    src.loopEnd = smp.loop.loopEnd;
  }

  const gain = ctx.createGain();
  const now = ctx.currentTime;
  const { a, d, s } = state.adsr;
  const peak = Math.max(0.05, Math.min(1, velocity));
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peak, now + a);
  gain.gain.linearRampToValueAtTime(Math.max(0.01, peak * s), now + a + d);

  src.connect(gain).connect(ctx.destination);
  src.start(now);
  state.activeVoices.set(voiceKey, { src, gain });
  pokeVisual();
}

function noteOff(voiceKey) {
  const v = state.activeVoices.get(voiceKey);
  if (!v || !audioCtx) return;
  state.activeVoices.delete(voiceKey);
  const now = audioCtx.currentTime;
  const r = Math.max(0.015, state.adsr.r);
  try {
    v.gain.gain.cancelScheduledValues(now);
    v.gain.gain.setValueAtTime(Math.max(0.0001, v.gain.gain.value), now);
    v.gain.gain.exponentialRampToValueAtTime(0.0001, now + r);
    v.src.stop(now + r + 0.02);
  } catch (_) {}
}

// --- Pad Trigger ---
function triggerPad(padIdx, when = 0, gainVal = 0.92, targetCtx = null, dest = null) {
  const smp = getActiveSample();
  if (!smp || !smp.slices || !smp.slices[padIdx]) return;
  const ctx = targetCtx || ensureAudio();
  const sl = smp.slices[padIdx];
  const dur = Math.max(0.02, sl.end - sl.start);
  const src = ctx.createBufferSource();
  src.buffer = smp.buffer;
  const g = ctx.createGain();
  const t = when || ctx.currentTime;
  g.gain.setValueAtTime(gainVal, t);
  g.gain.setValueAtTime(gainVal, t + Math.max(0.01, dur - 0.01));
  g.gain.linearRampToValueAtTime(0.0001, t + dur);
  src.connect(g).connect(dest || ctx.destination);
  src.start(t, sl.start, dur);

  if (!targetCtx) {
    const el = $("padGrid").children[padIdx];
    if (el) {
      el.classList.add("hit");
      setTimeout(() => el.classList.remove("hit"), 110);
    }
    pokeVisual();
  }
}

// --- Keyboard Builder (2 Octaves, Multi-Touch) ---
const WHITE_OFFSETS = [0, 2, 4, 5, 7, 9, 11];
const BLACK_MAP = [
  { semi: 1, pos: 0.68 },
  { semi: 3, pos: 1.68 },
  { semi: 6, pos: 3.68 },
  { semi: 8, pos: 4.68 },
  { semi: 10, pos: 5.68 }
];

function buildKeyboard() {
  const kb = $("pianoKeyboard");
  kb.innerHTML = "";
  const baseMidi = (state.baseOctave + 1) * 12;
  $("octLabel").textContent = `C${state.baseOctave}–B${state.baseOctave + 1}`;
  const totalWhites = 14;

  for (let oct = 0; oct < 2; oct++) {
    for (let i = 0; i < 7; i++) {
      const midi = baseMidi + oct * 12 + WHITE_OFFSETS[i];
      const div = document.createElement("div");
      div.className = "keyW";
      div.dataset.midi = midi;
      div.textContent = i === 0 ? midiToName(midi) : "";
      kb.appendChild(div);
    }
  }
  for (let oct = 0; oct < 2; oct++) {
    for (const b of BLACK_MAP) {
      const midi = baseMidi + oct * 12 + b.semi;
      const div = document.createElement("div");
      div.className = "keyB";
      div.dataset.midi = midi;
      div.style.left = (((oct * 7 + b.pos) / totalWhites) * 100) + "%";
      kb.appendChild(div);
    }
  }

  const pointerVoices = new Map();
  kb.onpointerdown = (e) => {
    const keyEl = e.target.closest("[data-midi]");
    if (!keyEl) return;
    e.preventDefault();
    keyEl.setPointerCapture?.(e.pointerId);
    const midi = parseInt(keyEl.dataset.midi, 10);
    const vKey = "p_" + e.pointerId;
    pointerVoices.set(e.pointerId, { vKey, el: keyEl });
    keyEl.classList.add("down");
    noteOn(midi, vKey, 0.92);
  };
  const releasePtr = (e) => {
    const rec = pointerVoices.get(e.pointerId);
    if (!rec) return;
    pointerVoices.delete(e.pointerId);
    rec.el.classList.remove("down");
    noteOff(rec.vKey);
  };
  kb.onpointerup = releasePtr;
  kb.onpointercancel = releasePtr;
}

// --- Web MIDI Support ---
function initMIDI() {
  if (!navigator.requestMIDIAccess) {
    $("midiStatus").textContent = "MIDI: N/A";
    return;
  }
  navigator.requestMIDIAccess().then((access) => {
    const bindInputs = () => {
      let count = 0;
      for (const inp of access.inputs.values()) {
        count++;
        inp.onmidimessage = (ev) => {
          const [status, data1, data2] = ev.data;
          const cmd = status & 0xf0;
          if (cmd === 0x90 && data2 > 0) {
            noteOn(data1, "midi_" + data1, data2 / 127);
          } else if (cmd === 0x80 || (cmd === 0x90 && data2 === 0)) {
            noteOff("midi_" + data1);
          }
        };
      }
      $("midiStatus").textContent = count > 0 ? `MIDI: ${count} ON` : "MIDI: Ready";
    };
    bindInputs();
    access.onstatechange = bindInputs;
  }).catch(() => {
    $("midiStatus").textContent = "MIDI: Off";
  });
}

// --- Pads UI ---
function renderPads() {
  const grid = $("padGrid");
  grid.innerHTML = "";
  const smp = getActiveSample();
  const slices = smp ? smp.slices : [];
  $("sliceCount").textContent = `${slices.length} slices`;

  for (let i = 0; i < 16; i++) {
    const sl = slices[i];
    const div = document.createElement("div");
    div.className = "pad" + (sl ? "" : " emptyPad") + (i === state.selectedPad ? " sel" : "");
    div.dataset.pad = i;
    if (sl) {
      div.innerHTML = `<span class="pNum">${i + 1}</span><span class="pLbl">${sl.label}</span><span class="pDur">${((sl.end - sl.start) * 1000).toFixed(0)}ms</span>`;
    } else {
      div.innerHTML = `<span class="pNum">${i + 1}</span><span class="pLbl">--</span><span class="pDur"></span>`;
    }
    div.onpointerdown = (e) => {
      e.preventDefault();
      state.selectedPad = i;
      updatePadSliders();
      triggerPad(i);
      for (const c of grid.children) c.classList.toggle("sel", parseInt(c.dataset.pad, 10) === i);
    };
    grid.appendChild(div);
  }
  updatePadSliders();
}

function updatePadSliders() {
  const smp = getActiveSample();
  const sl = smp && smp.slices[state.selectedPad];
  if (!smp || !sl) {
    $("padStartVal").textContent = "0.00s";
    $("padEndVal").textContent = "0.00s";
    return;
  }
  const dur = smp.buffer.duration;
  $("padStart").max = dur;
  $("padEnd").max = dur;
  $("padStart").value = sl.start;
  $("padEnd").value = sl.end;
  $("padStartVal").textContent = sl.start.toFixed(2) + "s";
  $("padEndVal").textContent = sl.end.toFixed(2) + "s";
}

// --- Melody Tab UI ---
function renderMelodyUI() {
  const smp = getActiveSample();
  const notes = (smp && smp.melody) || [];
  $("melodyCount").textContent = `${notes.length} notes`;
  const box = $("melodyNotes");
  if (!notes.length) {
    box.innerHTML = `<div class="empty">Load a monophonic melody and tap Transcribe.</div>`;
    return;
  }
  box.innerHTML = notes.map((n) =>
    `<div class="noteChip"><b>${n.name}</b> ${n.start.toFixed(2)}s (${(n.duration * 1000).toFixed(0)}ms)</div>`
  ).join("");
}

function replayMelody() {
  const smp = getActiveSample();
  if (!smp || !smp.melody || !smp.melody.length) return;
  const instr = getSampleById($("melodyInstrSel").value) || smp;
  const ctx = ensureAudio();
  const rootMidi = instr.pitch ? instr.pitch.midi : 60;
  const t0 = ctx.currentTime + 0.05;
  for (const n of smp.melody) {
    const src = ctx.createBufferSource();
    src.buffer = instr.buffer;
    src.playbackRate.value = Math.max(0.125, Math.min(8, Math.pow(2, (n.midi - rootMidi) / 12)));
    const g = ctx.createGain();
    const st = t0 + n.start;
    const dur = Math.max(0.05, n.duration);
    g.gain.setValueAtTime(0.0001, st);
    g.gain.linearRampToValueAtTime(0.85 * (n.velocity || 0.8), st + 0.01);
    g.gain.setValueAtTime(0.8 * (n.velocity || 0.8), st + dur - 0.015);
    g.gain.linearRampToValueAtTime(0.0001, st + dur + 0.03);
    src.connect(g).connect(ctx.destination);
    src.start(st);
    src.stop(st + dur + 0.05);
  }
  pokeVisual();
}

// --- Morph & FX ---
function computeMorphBuffer() {
  const ctx = ensureAudio();
  const sA = getSampleById($("morphA").value) || getActiveSample();
  const sB = getSampleById($("morphB").value) || sA;
  if (!sA) return null;

  let buf = sA.buffer;
  if (state.morphMode === "spectral" && sB) {
    buf = renderSpectralMorph(ctx, sA.buffer, sB.buffer, parseFloat($("spectralMix").value), 2048);
  } else if (state.morphMode === "crossfade" && sB) {
    buf = renderCrossfade(ctx, sA.buffer, sB.buffer, parseFloat($("xfadeMix").value), $("xfadeSweep").checked ? "sweep" : "static");
  } else if (state.morphMode === "granular" && sB) {
    buf = renderGranular(ctx, sA.buffer, sB.buffer, {
      grainMs: parseFloat($("gSize").value),
      density: parseFloat($("gDens").value),
      position: parseFloat($("gPos").value),
      spray: parseFloat($("gSpray").value),
      mix: parseFloat($("gMix").value)
    });
  }

  const fxOpts = {
    reverse: $("fxReverse").checked,
    pitchSemis: parseFloat($("fxPitch").value),
    filterType: $("fxFilterType").value,
    filterFreq: parseFloat($("fxCutoff").value),
    bitDepth: parseInt($("fxBits").value, 10),
    reverbWet: parseFloat($("fxReverb").value)
  };
  const needsFx = fxOpts.reverse || fxOpts.pitchSemis !== 0 || fxOpts.filterType !== "off" || fxOpts.bitDepth < 16 || fxOpts.reverbWet > 0;
  if (needsFx || state.morphMode === "fxonly") {
    buf = renderFX(ctx, buf, fxOpts);
  }
  state.lastMorphBuffer = buf;
  return buf;
}

// --- Sequencer ---
function getPadMapForSeq() {
  const smp = getActiveSample();
  if (!smp || !smp.slices.length) return [0, 0, 0, 0];
  const findBy = (lbl, fallback) => {
    const idx = smp.slices.findIndex((s) => s.label === lbl);
    return idx >= 0 ? idx : Math.min(fallback, smp.slices.length - 1);
  };
  return [
    findBy("KICK", 0),
    findBy("SNARE", 1),
    findBy("HAT", 2),
    findBy("PERC", 3)
  ];
}

function renderSeqGrid() {
  const grid = $("seqGrid");
  grid.innerHTML = "";
  const pat = state.seq.patterns[state.seq.activePat];
  const labels = ["KICK", "SNARE", "HAT", "PERC"];

  for (let t = 0; t < 4; t++) {
    const row = document.createElement("div");
    row.className = "seqRow";
    const lbl = document.createElement("div");
    lbl.className = "seqLbl";
    lbl.textContent = labels[t];
    row.appendChild(lbl);
    for (let s = 0; s < 16; s++) {
      const btn = document.createElement("button");
      btn.className = "stepBtn" + (s % 4 === 0 ? " beat" : "") + (pat.tracks[t][s] ? " on" : "") + (state.seq.step === s ? " now" : "");
      btn.dataset.track = t;
      btn.dataset.step = s;
      btn.onclick = () => {
        pat.tracks[t][s] = pat.tracks[t][s] ? 0 : 1;
        btn.classList.toggle("on", !!pat.tracks[t][s]);
        persistProject();
      };
      row.appendChild(btn);
    }
    grid.appendChild(row);
  }

  // Melodic lane
  const mRow = document.createElement("div");
  mRow.className = "seqRow";
  const mLbl = document.createElement("div");
  mLbl.className = "seqLbl";
  mLbl.textContent = "MEL";
  mRow.appendChild(mLbl);
  const rootMidi = (getActiveSample()?.pitch?.midi) || 60;
  for (let s = 0; s < 16; s++) {
    const btn = document.createElement("button");
    const val = pat.melody[s];
    btn.className = "stepBtn mel" + (s % 4 === 0 ? " beat" : "") + (val !== null ? " on" : "") + (state.seq.step === s ? " now" : "");
    btn.textContent = val !== null ? midiToName(val).replace(/[0-9-]/g, "") : "";
    btn.onclick = () => {
      if (pat.melody[s] === null) {
        pat.melody[s] = rootMidi + SCALE_MINOR_PENT[s % SCALE_MINOR_PENT.length];
      } else {
        // Cycle up through scale, then off
        const rel = pat.melody[s] - rootMidi;
        const idx = SCALE_MINOR_PENT.indexOf(rel);
        if (idx >= 0 && idx < SCALE_MINOR_PENT.length - 1) {
          pat.melody[s] = rootMidi + SCALE_MINOR_PENT[idx + 1];
        } else {
          pat.melody[s] = null;
        }
      }
      renderSeqGrid();
      persistProject();
    };
    mRow.appendChild(btn);
  }
  grid.appendChild(mRow);
}

// Euclidean rhythm helper (Bjorklund-style evenly spaced pulses)
function euclidean(pulses, steps, rot = 0) {
  const arr = new Array(steps).fill(0);
  if (pulses <= 0) return arr;
  for (let i = 0; i < pulses; i++) {
    arr[(Math.floor((i * steps) / pulses) + rot) % steps] = 1;
  }
  return arr;
}

function generateBeat() {
  const pat = state.seq.patterns[state.seq.activePat];
  const kPulses = [4, 5][Math.floor(Math.random() * 2)];
  const hPulses = [8, 11, 12][Math.floor(Math.random() * 3)];
  pat.tracks[0] = euclidean(kPulses, 16, 0);
  pat.tracks[1] = euclidean(2, 16, 4); // classic backbeat on 4 & 12
  pat.tracks[2] = euclidean(hPulses, 16, 0);
  pat.tracks[3] = euclidean(3, 16, 2);
  renderSeqGrid();
  persistProject();
}

function generateMelody() {
  const pat = state.seq.patterns[state.seq.activePat];
  const root = (getActiveSample()?.pitch?.midi) || 60;
  let deg = 0;
  for (let s = 0; s < 16; s++) {
    if (s % 2 === 0 || Math.random() < 0.35) {
      const stepMove = [-1, 0, 1, 2][Math.floor(Math.random() * 4)];
      deg = Math.max(0, Math.min(SCALE_MINOR_PENT.length - 1, deg + stepMove));
      pat.melody[s] = root + SCALE_MINOR_PENT[deg];
    } else {
      pat.melody[s] = null;
    }
  }
  renderSeqGrid();
  persistProject();
}

function parseChain() {
  const raw = ($("songChain").value || "A").toUpperCase().match(/[ABCD]/g);
  return raw && raw.length ? raw : ["A"];
}

function stopSeq() {
  state.seq.playing = false;
  if (state.seq.timerId) {
    clearTimeout(state.seq.timerId);
    state.seq.timerId = null;
  }
  state.seq.step = -1;
  renderSeqGrid();
}

function startSeq(songMode = false) {
  ensureAudio();
  stopSeq();
  state.seq.playing = true;
  state.seq.songMode = songMode;
  state.seq.chainIdx = 0;
  state.seq.step = 0;

  const tick = () => {
    if (!state.seq.playing) return;
    const chain = parseChain();
    if (state.seq.songMode) {
      state.seq.activePat = chain[state.seq.chainIdx % chain.length];
      for (const b of document.querySelectorAll("[data-pat]")) {
        b.classList.toggle("on", b.dataset.pat === state.seq.activePat);
      }
    }
    const pat = state.seq.patterns[state.seq.activePat];
    const s = state.seq.step;
    const padMap = getPadMapForSeq();
    const ctx = ensureAudio();
    const now = ctx.currentTime;

    for (let t = 0; t < 4; t++) {
      if (pat.tracks[t][s]) triggerPad(padMap[t], now, t === 0 ? 0.95 : 0.78);
    }
    const mNote = pat.melody[s];
    const smp = getActiveSample();
    if (mNote !== null && smp) {
      const rootMidi = smp.pitch ? smp.pitch.midi : 60;
      const src = ctx.createBufferSource();
      src.buffer = smp.buffer;
      src.playbackRate.value = Math.max(0.125, Math.min(8, Math.pow(2, (mNote - rootMidi) / 12)));
      const g = ctx.createGain();
      const stepSec = 60 / state.seq.bpm / 4;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.65, now + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + stepSec * 1.4);
      src.connect(g).connect(ctx.destination);
      src.start(now);
      src.stop(now + stepSec * 1.5);
    }

    renderSeqGrid();
    pokeVisual();

    const baseMs = (60000 / Math.max(50, state.seq.bpm)) / 4;
    const sw = (state.seq.swing / 100) * baseMs * 0.5;
    const delayMs = s % 2 === 0 ? baseMs + sw : Math.max(30, baseMs - sw);

    state.seq.step = (s + 1) % 16;
    if (state.seq.step === 0 && state.seq.songMode) {
      state.seq.chainIdx = (state.seq.chainIdx + 1) % chain.length;
    }
    state.seq.timerId = setTimeout(tick, delayMs);
  };
  tick();
}

// --- Offline Song Mixdown Renderer ---
async function renderSongMixdown() {
  const smp = getActiveSample();
  if (!smp) throw new Error("Load a sample first");
  const chain = parseChain();
  const bpm = Math.max(50, parseFloat($("seqBpm").value) || 116);
  const swing = Math.max(0, Math.min(50, parseFloat($("seqSwing").value) || 0));
  const stepSec = 60 / bpm / 4;
  const totalSteps = chain.length * 16;
  const totalSec = totalSteps * stepSec + 1.0;
  const sr = smp.buffer.sampleRate;
  const offCtx = new OfflineAudioContext(2, Math.ceil(totalSec * sr), sr);
  const padMap = getPadMapForSeq();
  const rootMidi = smp.pitch ? smp.pitch.midi : 60;

  let curT = 0.02;
  for (let cIdx = 0; cIdx < chain.length; cIdx++) {
    const pat = state.seq.patterns[chain[cIdx]] || state.seq.patterns.A;
    for (let s = 0; s < 16; s++) {
      for (let t = 0; t < 4; t++) {
        if (pat.tracks[t][s]) {
          triggerPad(padMap[t], curT, t === 0 ? 0.9 : 0.72, offCtx, offCtx.destination);
        }
      }
      const mNote = pat.melody[s];
      if (mNote !== null) {
        const src = offCtx.createBufferSource();
        src.buffer = smp.buffer;
        src.playbackRate.value = Math.max(0.125, Math.min(8, Math.pow(2, (mNote - rootMidi) / 12)));
        const g = offCtx.createGain();
        g.gain.setValueAtTime(0.0001, curT);
        g.gain.linearRampToValueAtTime(0.6, curT + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, curT + stepSec * 1.4);
        src.connect(g).connect(offCtx.destination);
        src.start(curT);
        src.stop(curT + stepSec * 1.5);
      }
      const sw = (swing / 100) * stepSec * 0.5;
      curT += s % 2 === 0 ? stepSec + sw : Math.max(0.02, stepSec - sw);
    }
  }
  const rendered = await offCtx.startRendering();
  let peak = 0;
  for (let c = 0; c < rendered.numberOfChannels; c++) {
    const ch = rendered.getChannelData(c);
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak > 0.94) {
    const g = 0.94 / peak;
    for (let c = 0; c < rendered.numberOfChannels; c++) {
      const ch = rendered.getChannelData(c);
      for (let i = 0; i < ch.length; i++) ch[i] *= g;
    }
  }
  return rendered;
}

// --- Skin Lab Living-Pixel Waveform Renderer ---
const PALETTES = {
  copper: ["#d98a4e", "#f5b97a", "#3aa0ff", "#7a3f1d"],
  obsidian: ["#b36bff", "#3de0c8", "#ff66c4", "#281e45"],
  cherenkov: ["#3aa0ff", "#6ef3ff", "#1c62c9", "#0f2e59"]
};

let visualIdleTimer = null;
function pokeVisual() {
  state.isPlayingVisual = true;
  if (visualIdleTimer) clearTimeout(visualIdleTimer);
  visualIdleTimer = setTimeout(() => { state.isPlayingVisual = false; }, 1200);
}

function drawWaveform() {
  const cv = $("waveCanvas");
  const ctx = cv.getContext("2d");
  const w = cv.width, h = cv.height;
  ctx.fillStyle = "#06070a";
  ctx.fillRect(0, 0, w, h);

  const smp = getActiveSample();
  if (!smp) {
    ctx.strokeStyle = "#262d40";
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    return;
  }

  const mono = getMono(smp.buffer);
  const pal = PALETTES[state.skin] || PALETTES.copper;
  const px = state.livingPixels ? 4 : 1;
  const cols = Math.floor(w / px);
  const step = Math.max(1, Math.floor(mono.length / cols));
  const t = state.animTick;

  for (let c = 0; c < cols; c++) {
    let mn = 1, mx = -1;
    const base = c * step;
    for (let i = 0; i < step; i += Math.max(1, step >> 4)) {
      const v = mono[base + i] || 0;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const y1 = Math.floor(((1 - mx) * 0.5) * h);
    const y2 = Math.max(y1 + px, Math.ceil(((1 - mn) * 0.5) * h));
    if (state.livingPixels) {
      for (let y = y1 - (y1 % px); y < y2; y += px) {
        const hash = ((c * 37) ^ ((y / px) * 17) ^ (t >> 1)) & 3;
        ctx.fillStyle = pal[hash];
        ctx.fillRect(c * px, y, px - 1, px - 1);
      }
    } else {
      ctx.fillStyle = pal[0];
      ctx.fillRect(c, y1, 1, Math.max(1, y2 - y1));
    }
  }

  // Draw slice markers
  if (smp.slices && smp.slices.length) {
    ctx.fillStyle = pal[2];
    const dur = smp.buffer.duration || 1;
    for (const sl of smp.slices) {
      const x = Math.floor((sl.start / dur) * w);
      ctx.fillRect(x, 0, 1, h);
    }
  }

  // Draw sustain loop region
  if (state.loopEnabled && smp.loop) {
    const dur = smp.buffer.duration || 1;
    const lx1 = (smp.loop.loopStart / dur) * w;
    const lx2 = (smp.loop.loopEnd / dur) * w;
    ctx.fillStyle = "rgba(79, 209, 139, 0.16)";
    ctx.fillRect(lx1, 0, Math.max(2, lx2 - lx1), h);
  }
}

// 30fps capped loop that sleeps when idle (battery-friendly for $99 Android)
let lastFrame = 0;
function animLoop(ts) {
  if (state.livingPixels && (state.isPlayingVisual || state.seq.playing) && ts - lastFrame > 33) {
    state.animTick++;
    lastFrame = ts;
    drawWaveform();
  }
  requestAnimationFrame(animLoop);
}
requestAnimationFrame(animLoop);

// --- Download Helper ---
function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// --- Full UI Refresh ---
function refreshAllUI() {
  const smp = getActiveSample();
  $("libCount").textContent = String(state.samples.length);

  if (smp) {
    $("activeName").textContent = smp.name;
    $("activeInfo").textContent = `${smp.buffer.duration.toFixed(2)}s · ${smp.buffer.sampleRate}Hz · ${smp.pitch ? smp.pitch.noteName + " (" + smp.pitch.hz + "Hz)" : "--"}`;
    $("pitchReadout").textContent = smp.pitch
      ? `${smp.pitch.noteName} · ${smp.pitch.hz} Hz (${Math.round(smp.pitch.confidence * 100)}%)`
      : "--";
    if (smp.loop) {
      $("loopStart").max = smp.buffer.duration;
      $("loopEnd").max = smp.buffer.duration;
      $("loopStart").value = smp.loop.loopStart;
      $("loopEnd").value = smp.loop.loopEnd;
      $("loopStartVal").textContent = smp.loop.loopStart.toFixed(2) + "s";
      $("loopEndVal").textContent = smp.loop.loopEnd.toFixed(2) + "s";
    }
  } else {
    $("activeName").textContent = "No sample loaded";
    $("activeInfo").textContent = "Load WAV/MP3 or record mic";
    $("pitchReadout").textContent = "--";
  }

  // Library list
  const list = $("sampleList");
  if (!state.samples.length) {
    list.innerHTML = `<div class="empty">Drop or load WAV/MP3/OGG/M4A files, or record from mic.</div>`;
  } else {
    list.innerHTML = "";
    for (const s of state.samples) {
      const item = document.createElement("div");
      item.className = "sampleItem" + (s.id === state.activeId ? " active" : "");
      item.innerHTML = `
        <div>
          <div class="sName">${s.name}</div>
          <div class="sSub">${s.buffer.duration.toFixed(2)}s · ${s.pitch ? s.pitch.noteName : "--"} · ${s.slices.length} slices</div>
        </div>
        <button class="delBtn" title="Delete">&times;</button>
      `;
      item.onclick = (e) => {
        if (e.target.classList.contains("delBtn")) return;
        state.activeId = s.id;
        state.selectedPad = 0;
        refreshAllUI();
      };
      item.querySelector(".delBtn").onclick = async () => {
        state.samples = state.samples.filter((x) => x.id !== s.id);
        if (state.activeId === s.id) state.activeId = state.samples[0]?.id || null;
        try { await deleteSample(s.id); } catch (_) {}
        refreshAllUI();
      };
      list.appendChild(item);
    }
  }

  // Populate selects
  const fillSel = (el, keepVal) => {
    const prev = keepVal || el.value;
    el.innerHTML = state.samples.map((s) => `<option value="${s.id}">${s.name}</option>`).join("");
    if (prev && state.samples.some((s) => s.id === prev)) el.value = prev;
  };
  fillSel($("morphA"));
  fillSel($("morphB"), state.samples[1]?.id || state.samples[0]?.id);
  fillSel($("melodyInstrSel"));

  renderPads();
  renderMelodyUI();
  renderSeqGrid();
  drawWaveform();
}

function persistProject() {
  saveProject({
    id: "default",
    bpm: state.seq.bpm,
    swing: state.seq.swing,
    chain: state.seq.chain,
    patterns: state.seq.patterns,
    skin: state.skin
  }).catch(() => {});
}

// --- Event Wiring ---
function wireEvents() {
  // Tabs
  for (const btn of document.querySelectorAll(".tab")) {
    btn.onclick = () => {
      for (const b of document.querySelectorAll(".tab")) b.classList.toggle("on", b === btn);
      for (const p of document.querySelectorAll(".panel")) p.classList.toggle("on", p.id === "tab-" + btn.dataset.tab);
    };
  }

  // Skin Lab palettes & living pixels
  for (const btn of document.querySelectorAll("[data-skin-btn]")) {
    btn.onclick = () => {
      state.skin = btn.dataset.skinBtn;
      document.body.dataset.skin = state.skin;
      for (const b of document.querySelectorAll("[data-skin-btn]")) b.classList.toggle("on", b === btn);
      drawWaveform();
      persistProject();
    };
  }
  $("livingToggle").onclick = () => {
    state.livingPixels = !state.livingPixels;
    $("livingToggle").classList.toggle("on", state.livingPixels);
    drawWaveform();
  };

  // File picker
  $("fileInput").onchange = async (e) => {
    for (const file of e.target.files) {
      try {
        await loadAudioBlob(file, file.name);
      } catch (err) {
        $("exportStatus").textContent = "Could not decode " + file.name + ": " + err.message;
      }
    }
    e.target.value = "";
  };

  // Drag and drop
  document.body.ondragover = (e) => e.preventDefault();
  document.body.ondrop = async (e) => {
    e.preventDefault();
    if (!e.dataTransfer?.files?.length) return;
    for (const file of e.dataTransfer.files) {
      try { await loadAudioBlob(file, file.name); } catch (_) {}
    }
  };

  // Record from Mic
  let mediaRec = null;
  let recChunks = [];
  $("recBtn").onclick = async () => {
    if (mediaRec && mediaRec.state === "recording") {
      mediaRec.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recChunks = [];
      mediaRec = new MediaRecorder(stream);
      mediaRec.ondataavailable = (ev) => { if (ev.data.size > 0) recChunks.push(ev.data); };
      mediaRec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        $("recBtn").textContent = "Record Mic";
        $("recBtn").classList.remove("rec");
        const blob = new Blob(recChunks, { type: mediaRec.mimeType || "audio/webm" });
        await loadAudioBlob(blob, "Mic_" + new Date().toTimeString().slice(0, 8).replace(/:/g, ""));
      };
      mediaRec.start();
      $("recBtn").textContent = "Stop Rec";
      $("recBtn").classList.add("rec");
    } catch (err) {
      $("exportStatus").textContent = "Mic unavailable: " + err.message;
    }
  };

  // Play active sample
  $("playActiveBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    const ctx = ensureAudio();
    const src = ctx.createBufferSource();
    src.buffer = smp.buffer;
    src.connect(ctx.destination);
    src.start();
    pokeVisual();
  };

  // Export WAV & MP3
  $("exportWavBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    const blob = encodeWAV(smp.buffer);
    const fname = smp.name.replace(/\.[^.]+$/, "") + ".wav";
    triggerDownload(blob, fname);
    $("exportStatus").textContent = `Exported ${fname} (${(blob.size / 1024).toFixed(1)} KB)`;
  };
  $("exportMp3Btn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    const kbps = parseInt($("mp3Bitrate").value, 10) || 128;
    const t0 = performance.now();
    const blob = encodeMP3(smp.buffer, kbps);
    const ms = Math.round(performance.now() - t0);
    const fname = smp.name.replace(/\.[^.]+$/, "") + ".mp3";
    triggerDownload(blob, fname);
    $("exportStatus").textContent = `Encoded ${fname} (${(blob.size / 1024).toFixed(1)} KB @ ${kbps}kbps in ${ms}ms)`;
  };

  // Keys controls
  $("loopToggle").onchange = () => { state.loopEnabled = $("loopToggle").checked; drawWaveform(); };
  $("autoLoopBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    smp.loop = detectLoopPoints(smp.buffer, smp.pitch);
    state.loopEnabled = true;
    $("loopToggle").checked = true;
    saveSample(smp).catch(() => {});
    refreshAllUI();
  };
  $("loopStart").oninput = () => {
    const smp = getActiveSample();
    if (!smp || !smp.loop) return;
    smp.loop.loopStart = parseFloat($("loopStart").value);
    $("loopStartVal").textContent = smp.loop.loopStart.toFixed(2) + "s";
    drawWaveform();
  };
  $("loopEnd").oninput = () => {
    const smp = getActiveSample();
    if (!smp || !smp.loop) return;
    smp.loop.loopEnd = parseFloat($("loopEnd").value);
    $("loopEndVal").textContent = smp.loop.loopEnd.toFixed(2) + "s";
    drawWaveform();
  };
  $("octDownBtn").onclick = () => { state.baseOctave = Math.max(1, state.baseOctave - 1); buildKeyboard(); };
  $("octUpBtn").onclick = () => { state.baseOctave = Math.min(6, state.baseOctave + 1); buildKeyboard(); };
  $("adsrA").oninput = () => { state.adsr.a = parseFloat($("adsrA").value); };
  $("adsrD").oninput = () => { state.adsr.d = parseFloat($("adsrD").value); };
  $("adsrS").oninput = () => { state.adsr.s = parseFloat($("adsrS").value); };
  $("adsrR").oninput = () => { state.adsr.r = parseFloat($("adsrR").value); };

  // Pads controls
  $("sliceSens").oninput = () => { $("sensVal").textContent = Math.round(parseFloat($("sliceSens").value) * 100) + "%"; };
  $("resliceBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    smp.slices = sliceAudio(smp.buffer, parseFloat($("sliceSens").value), 16);
    state.selectedPad = 0;
    saveSample(smp).catch(() => {});
    renderPads();
    drawWaveform();
  };
  $("padStart").oninput = () => {
    const smp = getActiveSample();
    const sl = smp && smp.slices[state.selectedPad];
    if (!sl) return;
    sl.start = Math.min(sl.end - 0.01, parseFloat($("padStart").value));
    $("padStartVal").textContent = sl.start.toFixed(2) + "s";
    drawWaveform();
  };
  $("padEnd").oninput = () => {
    const smp = getActiveSample();
    const sl = smp && smp.slices[state.selectedPad];
    if (!sl) return;
    sl.end = Math.max(sl.start + 0.01, parseFloat($("padEnd").value));
    $("padEndVal").textContent = sl.end.toFixed(2) + "s";
    drawWaveform();
  };

  // Melody tab
  $("transcribeBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp) return;
    smp.melody = transcribeMelody(smp.buffer);
    saveSample(smp).catch(() => {});
    renderMelodyUI();
  };
  $("replayMelodyBtn").onclick = replayMelody;
  $("sendMelodySeqBtn").onclick = () => {
    const smp = getActiveSample();
    if (!smp || !smp.melody || !smp.melody.length) return;
    const pat = state.seq.patterns[state.seq.activePat];
    pat.melody.fill(null);
    const totalDur = Math.max(0.5, smp.buffer.duration);
    for (const n of smp.melody) {
      const step = Math.min(15, Math.floor((n.start / totalDur) * 16));
      pat.melody[step] = n.midi;
    }
    renderSeqGrid();
    persistProject();
  };

  // Morph controls
  for (const btn of document.querySelectorAll("[data-morph-mode]")) {
    btn.onclick = () => {
      state.morphMode = btn.dataset.morphMode;
      for (const b of document.querySelectorAll("[data-morph-mode]")) b.classList.toggle("on", b === btn);
      $("morphCtrlSpectral").classList.toggle("hidden", state.morphMode !== "spectral");
      $("morphCtrlCrossfade").classList.toggle("hidden", state.morphMode !== "crossfade");
      $("morphCtrlGranular").classList.toggle("hidden", state.morphMode !== "granular");
    };
  }
  $("spectralMix").oninput = () => { $("spectralVal").textContent = Math.round($("spectralMix").value * 100) + "%"; };
  $("xfadeMix").oninput = () => { $("xfadeVal").textContent = Math.round($("xfadeMix").value * 100) + "%"; };
  $("gSize").oninput = () => { $("gSizeVal").textContent = $("gSize").value + "ms"; };
  $("gDens").oninput = () => { $("gDensVal").textContent = $("gDens").value + "/s"; };
  $("gPos").oninput = () => { $("gPosVal").textContent = Math.round($("gPos").value * 100) + "%"; };
  $("gSpray").oninput = () => { $("gSprayVal").textContent = Math.round($("gSpray").value * 100) + "%"; };
  $("gMix").oninput = () => { $("gMixVal").textContent = Math.round($("gMix").value * 100) + "%"; };
  $("fxPitch").oninput = () => { $("fxPitchVal").textContent = $("fxPitch").value + " st"; };
  $("fxBits").oninput = () => { $("fxBitsVal").textContent = $("fxBits").value + "-bit"; };
  $("fxCutoff").oninput = () => { $("fxCutoffVal").textContent = $("fxCutoff").value + " Hz"; };
  $("fxReverb").oninput = () => { $("fxReverbVal").textContent = Math.round($("fxReverb").value * 100) + "%"; };

  $("previewMorphBtn").onclick = () => {
    const buf = computeMorphBuffer();
    if (!buf) return;
    const ctx = ensureAudio();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
    $("morphStatus").textContent = `Previewing ${state.morphMode} (${buf.duration.toFixed(2)}s)`;
    pokeVisual();
  };
  $("renderMorphBtn").onclick = async () => {
    const t0 = performance.now();
    const buf = computeMorphBuffer();
    if (!buf) return;
    const ms = Math.round(performance.now() - t0);
    const label = `${state.morphMode}_${state.samples.length + 1}`;
    await addSampleFromBuffer(buf, label);
    $("morphStatus").textContent = `Saved "${label}" (${buf.duration.toFixed(2)}s) in ${ms}ms`;
  };

  // Sequencer controls
  $("seqPlayBtn").onclick = () => startSeq(false);
  $("seqSongBtn").onclick = () => startSeq(true);
  $("seqStopBtn").onclick = stopSeq;
  $("seqBpm").onchange = () => { state.seq.bpm = parseFloat($("seqBpm").value) || 116; persistProject(); };
  $("seqSwing").onchange = () => { state.seq.swing = parseFloat($("seqSwing").value) || 0; persistProject(); };
  $("songChain").onchange = () => { state.seq.chain = $("songChain").value; persistProject(); };
  for (const btn of document.querySelectorAll("[data-pat]")) {
    btn.onclick = () => {
      state.seq.activePat = btn.dataset.pat;
      for (const b of document.querySelectorAll("[data-pat]")) b.classList.toggle("on", b === btn);
      renderSeqGrid();
    };
  }
  $("genBeatBtn").onclick = generateBeat;
  $("genMelodyBtn").onclick = generateMelody;
  $("clearPatBtn").onclick = () => {
    state.seq.patterns[state.seq.activePat] = makeEmptyPat();
    renderSeqGrid();
    persistProject();
  };
  $("exportSongWavBtn").onclick = async () => {
    try {
      $("mixStatus").textContent = "Rendering WAV...";
      const buf = await renderSongMixdown();
      const blob = encodeWAV(buf);
      triggerDownload(blob, "morph-song.wav");
      $("mixStatus").textContent = `WAV ready (${(blob.size / 1024).toFixed(1)} KB, ${buf.duration.toFixed(1)}s)`;
    } catch (err) {
      $("mixStatus").textContent = "Error: " + err.message;
    }
  };
  $("exportSongMp3Btn").onclick = async () => {
    try {
      $("mixStatus").textContent = "Rendering MP3...";
      const buf = await renderSongMixdown();
      const kbps = parseInt($("mp3Bitrate").value, 10) || 128;
      const blob = encodeMP3(buf, kbps);
      triggerDownload(blob, "morph-song.mp3");
      $("mixStatus").textContent = `MP3 ready (${(blob.size / 1024).toFixed(1)} KB, ${buf.duration.toFixed(1)}s)`;
    } catch (err) {
      $("mixStatus").textContent = "Error: " + err.message;
    }
  };
}

// --- Boot ---
async function boot() {
  buildKeyboard();
  wireEvents();
  initMIDI();

  try {
    const proj = await loadProject("default");
    if (proj) {
      state.seq.bpm = proj.bpm || 116;
      state.seq.swing = proj.swing ?? 12;
      state.seq.chain = proj.chain || "A A B A";
      if (proj.patterns) state.seq.patterns = proj.patterns;
      if (proj.skin) {
        state.skin = proj.skin;
        document.body.dataset.skin = proj.skin;
        for (const b of document.querySelectorAll("[data-skin-btn]")) {
          b.classList.toggle("on", b.dataset.skinBtn === proj.skin);
        }
      }
      $("seqBpm").value = state.seq.bpm;
      $("seqSwing").value = state.seq.swing;
      $("songChain").value = state.seq.chain;
    }
  } catch (_) {}

  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    const tempCtx = audioCtx || new AC();
    audioCtx = tempCtx;
    const saved = await loadAllSamples(tempCtx);
    if (saved.length) {
      state.samples = saved;
      state.activeId = saved[saved.length - 1].id;
    }
  } catch (_) {}

  await checkSharedFile();
  refreshAllUI();
}

// Expose test/debug API for automated verification
window.__MORPH_SAMPLER__ = {
  state,
  loadAudioBlob,
  addSampleFromBuffer,
  computeMorphBuffer,
  renderSongMixdown,
  encodeWAV,
  encodeMP3,
  transcribeMelody,
  detectPitchYIN,
  sliceAudio,
  getActiveSample
};

boot();
