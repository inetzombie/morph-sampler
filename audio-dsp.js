// Pure-JS offline Audio DSP engine for Morph Sampler
// FFT, YIN pitch detection, sustain loop finder, onset slicer & classifier,
// monophonic melody transcription, spectral morph, granular synthesis, FX, WAV & MP3 export.

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function hzToMidi(hz) {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function midiToName(midi) {
  const m = Math.round(midi);
  const oct = Math.floor(m / 12) - 1;
  return NOTE_NAMES[((m % 12) + 12) % 12] + oct;
}

export function getMono(audioBuffer) {
  const len = audioBuffer.length;
  const nCh = audioBuffer.numberOfChannels;
  if (nCh === 1) return audioBuffer.getChannelData(0);
  const out = new Float32Array(len);
  const scale = 1 / nCh;
  for (let c = 0; c < nCh; c++) {
    const d = audioBuffer.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += d[i] * scale;
  }
  return out;
}

// --- Radix-2 Cooley-Tukey FFT (in-place) ---
export function fft(re, im, inverse = false) {
  const n = re.length;
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
    let m = n >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let uRe = 1, uIm = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tRe = uRe * re[b] - uIm * im[b];
        const tIm = uRe * im[b] + uIm * re[b];
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] += tRe;
        im[a] += tIm;
        const nRe = uRe * wRe - uIm * wIm;
        uIm = uRe * wIm + uIm * wRe;
        uRe = nRe;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

function hannWindow(n) {
  const w = new Float32Array(n);
  const k = (2 * Math.PI) / (n - 1);
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos(k * i));
  return w;
}

// --- YIN Pitch Detection ---
export function yinFrame(samples, offset, frameSize, sampleRate, threshold = 0.15) {
  const half = frameSize >> 1;
  const maxTau = Math.min(half - 1, Math.floor(sampleRate / 50));
  const minTau = Math.max(2, Math.floor(sampleRate / 2200));
  if (offset + frameSize > samples.length || maxTau <= minTau) {
    return { hz: 0, confidence: 0 };
  }

  let rms = 0;
  for (let i = 0; i < frameSize; i++) {
    const v = samples[offset + i];
    rms += v * v;
  }
  rms = Math.sqrt(rms / frameSize);
  if (rms < 0.004) return { hz: 0, confidence: 0 };

  const diff = new Float32Array(maxTau + 1);
  const cmnd = new Float32Array(maxTau + 1);
  cmnd[0] = 1;
  let runningSum = 0;

  for (let tau = 1; tau <= maxTau; tau++) {
    let sum = 0;
    for (let j = 0; j < half; j++) {
      const d = samples[offset + j] - samples[offset + j + tau];
      sum += d * d;
    }
    diff[tau] = sum;
    runningSum += sum;
    cmnd[tau] = runningSum > 0 ? (sum * tau) / runningSum : 1;
  }

  let tauEst = -1;
  for (let tau = minTau; tau <= maxTau; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
      tauEst = tau;
      break;
    }
  }
  if (tauEst === -1) {
    let best = 1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmnd[tau] < best) {
        best = cmnd[tau];
        tauEst = tau;
      }
    }
    if (best > 0.45) return { hz: 0, confidence: 1 - best };
  }

  // Parabolic interpolation
  let betterTau = tauEst;
  if (tauEst > 1 && tauEst < maxTau) {
    const s0 = cmnd[tauEst - 1];
    const s1 = cmnd[tauEst];
    const s2 = cmnd[tauEst + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-9) {
      betterTau = tauEst + (s2 - s0) / denom;
    }
  }

  const hz = sampleRate / betterTau;
  const confidence = Math.max(0, Math.min(1, 1 - cmnd[tauEst]));
  return { hz, confidence };
}

export function detectPitchYIN(audioBuffer) {
  const mono = getMono(audioBuffer);
  const sr = audioBuffer.sampleRate;
  const frameSize = Math.min(4096, 1 << Math.floor(Math.log2(Math.max(512, mono.length))));
  if (mono.length < 256) {
    return { hz: 261.63, midi: 60, noteName: "C4", cents: 0, confidence: 0 };
  }

  // Find loudest steady window
  let bestOff = 0;
  let bestE = -1;
  const step = Math.max(128, frameSize >> 2);
  for (let off = 0; off + frameSize <= mono.length; off += step) {
    let e = 0;
    for (let i = 0; i < frameSize; i += 4) {
      const v = mono[off + i];
      e += v * v;
    }
    if (e > bestE) {
      bestE = e;
      bestOff = off;
    }
  }

  // Sample up to 5 frames around peak and take median confident pitch
  const candidates = [];
  for (let k = -2; k <= 2; k++) {
    const off = Math.max(0, Math.min(mono.length - frameSize, bestOff + k * (frameSize >> 1)));
    const r = yinFrame(mono, off, frameSize, sr, 0.15);
    if (r.hz > 45 && r.hz < 2200 && r.confidence > 0.5) {
      candidates.push(r);
    }
  }
  if (!candidates.length) {
    const fallback = yinFrame(mono, bestOff, frameSize, sr, 0.35);
    if (fallback.hz > 45 && fallback.hz < 2200) candidates.push(fallback);
  }
  if (!candidates.length) {
    return { hz: 261.63, midi: 60, noteName: "C4", cents: 0, confidence: 0 };
  }
  candidates.sort((a, b) => a.hz - b.hz);
  const pick = candidates[candidates.length >> 1];
  const midiFloat = hzToMidi(pick.hz);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  return {
    hz: Number(pick.hz.toFixed(2)),
    midi,
    noteName: midiToName(midi),
    cents,
    confidence: Number(pick.confidence.toFixed(2))
  };
}

// --- Auto Sustain Loop Point Finder ---
export function detectLoopPoints(audioBuffer, pitchInfo) {
  const mono = getMono(audioBuffer);
  const sr = audioBuffer.sampleRate;
  const n = mono.length;
  if (n < 1024) return { loopStart: 0, loopEnd: audioBuffer.duration };

  // Find active bounds (>5% peak)
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
  }
  const thresh = peak * 0.08;
  let activeStart = 0, activeEnd = n - 1;
  while (activeStart < n - 1 && Math.abs(mono[activeStart]) < thresh) activeStart++;
  while (activeEnd > activeStart && Math.abs(mono[activeEnd]) < thresh) activeEnd--;

  const span = activeEnd - activeStart;
  if (span < 512) return { loopStart: activeStart / sr, loopEnd: activeEnd / sr };

  let targetStart = Math.floor(activeStart + span * 0.25);
  let targetEnd = Math.floor(activeStart + span * 0.78);

  // Snap targetStart to nearest upward zero crossing
  const snapZero = (idx, range = 256) => {
    let best = idx;
    let bestDist = range + 1;
    const lo = Math.max(1, idx - range);
    const hi = Math.min(n - 2, idx + range);
    for (let i = lo; i <= hi; i++) {
      if (mono[i - 1] <= 0 && mono[i] > 0) {
        const d = Math.abs(i - idx);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
    }
    return best;
  };

  targetStart = snapZero(targetStart, 512);

  // If we have a confident pitch, align loop length to integer cycles and maximize correlation
  if (pitchInfo && pitchInfo.confidence > 0.6 && pitchInfo.hz > 45) {
    const period = sr / pitchInfo.hz;
    const cycles = Math.max(1, Math.round((targetEnd - targetStart) / period));
    targetEnd = Math.min(n - 256, Math.round(targetStart + cycles * period));
    targetEnd = snapZero(targetEnd, Math.ceil(period * 0.6));
  } else {
    targetEnd = snapZero(targetEnd, 512);
  }

  // Refine end point by waveform correlation over 128 samples
  const win = Math.min(128, Math.floor((targetEnd - targetStart) / 4));
  if (win >= 16 && targetEnd + win < n) {
    let bestEnd = targetEnd;
    let bestCorr = -Infinity;
    const search = Math.min(256, Math.floor(win * 1.5));
    for (let e = Math.max(targetStart + win * 2, targetEnd - search); e <= Math.min(n - win - 1, targetEnd + search); e++) {
      if (!(mono[e - 1] <= 0 && mono[e] > 0)) continue;
      let corr = 0;
      for (let k = 0; k < win; k++) corr += mono[targetStart + k] * mono[e + k];
      if (corr > bestCorr) {
        bestCorr = corr;
        bestEnd = e;
      }
    }
    targetEnd = bestEnd;
  }

  if (targetEnd <= targetStart + 64) {
    return { loopStart: activeStart / sr, loopEnd: activeEnd / sr };
  }
  return {
    loopStart: Number((targetStart / sr).toFixed(4)),
    loopEnd: Number((targetEnd / sr).toFixed(4))
  };
}

// --- Onset / Transient Slicer & Rough Drum Classifier ---
export function sliceAudio(audioBuffer, sensitivity = 0.55, maxSlices = 16) {
  const mono = getMono(audioBuffer);
  const sr = audioBuffer.sampleRate;
  const n = mono.length;
  const frameSize = 1024;
  const hop = 256;
  const nFrames = Math.max(1, Math.floor((n - frameSize) / hop));
  const win = hannWindow(frameSize);
  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const prevMag = new Float32Array(frameSize >> 1);
  const flux = new Float32Array(nFrames);
  const rmsArr = new Float32Array(nFrames);

  for (let f = 0; f < nFrames; f++) {
    const off = f * hop;
    let e = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = mono[off + i] || 0;
      e += s * s;
      re[i] = s * win[i];
      im[i] = 0;
    }
    rmsArr[f] = Math.sqrt(e / frameSize);
    fft(re, im, false);
    let sf = 0;
    const half = frameSize >> 1;
    for (let b = 1; b < half; b++) {
      const mag = Math.hypot(re[b], im[b]);
      const d = mag - prevMag[b];
      if (d > 0) sf += d;
      prevMag[b] = mag;
    }
    flux[f] = sf;
  }

  let peakRms = 0;
  for (let f = 0; f < nFrames; f++) if (rmsArr[f] > peakRms) peakRms = rmsArr[f];
  if (peakRms < 1e-4) {
    return [{ id: 0, start: 0, end: audioBuffer.duration, label: "PERC", centroid: 0, energy: 0 }];
  }

  // Adaptive threshold (sensitivity 0..1 -> lower multiplier means more slices)
  const mult = 2.6 - sensitivity * 1.9;
  const minGapFrames = Math.max(2, Math.round((0.075 * sr) / hop));
  const onsets = [];

  // Check if audio starts immediately with a hit
  if (rmsArr[0] > peakRms * 0.18 || rmsArr[1] > peakRms * 0.18) {
    onsets.push(0);
  }

  for (let f = 1; f < nFrames - 1; f++) {
    if (rmsArr[f] < peakRms * 0.06) continue;
    if (flux[f] <= flux[f - 1] || flux[f] < flux[f + 1]) continue;
    const lo = Math.max(0, f - 10);
    const hi = Math.min(nFrames - 1, f + 10);
    let mean = 0;
    for (let k = lo; k <= hi; k++) mean += flux[k];
    mean /= (hi - lo + 1);
    let variance = 0;
    for (let k = lo; k <= hi; k++) {
      const d = flux[k] - mean;
      variance += d * d;
    }
    const std = Math.sqrt(variance / (hi - lo + 1));
    if (flux[f] > mean + std * mult && flux[f] > mean * 1.25) {
      if (!onsets.length || f - onsets[onsets.length - 1] >= minGapFrames) {
        onsets.push(f);
      }
    }
  }

  if (!onsets.length) onsets.push(0);

  // If more than maxSlices, keep strongest flux peaks while preserving chronological order
  let selected = onsets;
  if (selected.length > maxSlices) {
    selected = [...onsets]
      .sort((a, b) => flux[b] - flux[a])
      .slice(0, maxSlices)
      .sort((a, b) => a - b);
  }

  // Convert frame indices to sample offsets, back up slightly to catch attack, classify each slice
  const slices = [];
  const half = frameSize >> 1;
  for (let idx = 0; idx < selected.length; idx++) {
    const startSample = Math.max(0, selected[idx] * hop - Math.floor(sr * 0.004));
    const endSample = idx + 1 < selected.length
      ? Math.max(startSample + 256, selected[idx + 1] * hop - Math.floor(sr * 0.004))
      : n;

    // Classify slice using first ~60ms
    const cLen = Math.min(frameSize, endSample - startSample);
    let zc = 0;
    let energy = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = i < cLen ? mono[startSample + i] : 0;
      energy += s * s;
      if (i > 0 && i < cLen && ((mono[startSample + i - 1] >= 0) !== (s >= 0))) zc++;
      re[i] = s * win[i];
      im[i] = 0;
    }
    fft(re, im, false);
    let num = 0, den = 0, lowE = 0, midE = 0, highE = 0;
    for (let b = 1; b < half; b++) {
      const freq = (b * sr) / frameSize;
      const mag2 = re[b] * re[b] + im[b] * im[b];
      const mag = Math.sqrt(mag2);
      num += freq * mag;
      den += mag;
      if (freq < 220) lowE += mag2;
      else if (freq < 2500) midE += mag2;
      else if (freq > 3500) highE += mag2;
    }
    const totalE = lowE + midE + highE + 1e-12;
    const centroid = den > 0 ? num / den : 0;
    const lowRatio = lowE / totalE;
    const highRatio = highE / totalE;
    const zcr = zc / Math.max(1, cLen);

    const midRatio = midE / totalE;
    let label = "PERC";
    if (lowRatio > 0.42 && centroid < 600) label = "KICK";
    else if ((lowRatio + midRatio) > 0.12 && highRatio < 0.88) label = "SNARE";
    else if (highRatio > 0.45 || centroid > 4800 || zcr > 0.28) label = "HAT";
    else if (centroid >= 400 && (midRatio > 0.22 || zcr > 0.08)) label = "SNARE";

    slices.push({
      id: idx,
      start: Number((startSample / sr).toFixed(4)),
      end: Number((endSample / sr).toFixed(4)),
      label,
      centroid: Math.round(centroid),
      energy: Number(Math.sqrt(energy / Math.max(1, cLen)).toFixed(3))
    });
  }
  return slices;
}

// --- Monophonic Melody Transcription (YIN-based) ---
export function transcribeMelody(audioBuffer) {
  const mono = getMono(audioBuffer);
  const sr = audioBuffer.sampleRate;
  const frameSize = 2048;
  const hop = 512;
  const nFrames = Math.floor((mono.length - frameSize) / hop);
  if (nFrames <= 0) return [];

  const frameMidi = new Int16Array(nFrames);
  const frameRms = new Float32Array(nFrames);
  let maxRms = 0;

  for (let f = 0; f < nFrames; f++) {
    const off = f * hop;
    let e = 0;
    for (let i = 0; i < frameSize; i += 2) {
      const v = mono[off + i];
      e += v * v;
    }
    const rms = Math.sqrt(e / (frameSize >> 1));
    frameRms[f] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  const floor = Math.max(0.008, maxRms * 0.12);
  for (let f = 0; f < nFrames; f++) {
    if (frameRms[f] < floor) {
      frameMidi[f] = -1;
      continue;
    }
    const r = yinFrame(mono, f * hop, frameSize, sr, 0.16);
    if (r.hz > 55 && r.hz < 2000 && r.confidence > 0.55) {
      frameMidi[f] = Math.round(hzToMidi(r.hz));
    } else {
      frameMidi[f] = -1;
    }
  }

  // 3-frame median filter on MIDI values
  const smooth = new Int16Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    const a = frameMidi[Math.max(0, f - 1)];
    const b = frameMidi[f];
    const c = frameMidi[Math.min(nFrames - 1, f + 1)];
    const arr = [a, b, c].sort((x, y) => x - y);
    smooth[f] = arr[1];
  }

  // Segment into discrete notes
  const notes = [];
  let curMidi = -1;
  let startF = 0;
  let sumRms = 0;
  let countF = 0;
  const minFrames = Math.max(2, Math.round((0.055 * sr) / hop));

  const flush = (endF) => {
    if (curMidi >= 0 && endF - startF >= minFrames) {
      const start = (startF * hop) / sr;
      const duration = ((endF - startF) * hop) / sr;
      notes.push({
        midi: curMidi,
        name: midiToName(curMidi),
        hz: Number(midiToHz(curMidi).toFixed(2)),
        start: Number(start.toFixed(3)),
        duration: Number(duration.toFixed(3)),
        velocity: Number(Math.min(1, (sumRms / Math.max(1, countF)) / (maxRms || 1)).toFixed(2))
      });
    }
  };

  for (let f = 0; f < nFrames; f++) {
    const m = smooth[f];
    const reAttack = f > 1 && curMidi === m && m >= 0 && frameRms[f] > frameRms[f - 1] * 2.2 && (f - startF) >= minFrames;
    if (m !== curMidi || reAttack) {
      flush(f);
      curMidi = m;
      startF = f;
      sumRms = frameRms[f];
      countF = 1;
    } else if (m >= 0) {
      sumRms += frameRms[f];
      countF++;
    }
  }
  flush(nFrames);
  return notes;
}

// --- Normalize helper ---
function normalizeInPlace(arr, targetPeak = 0.92) {
  let peak = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = Math.abs(arr[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-6) {
    const g = targetPeak / peak;
    for (let i = 0; i < arr.length; i++) arr[i] *= g;
  }
  return arr;
}

// --- Morph A: Crossfade ---
export function renderCrossfade(audioCtx, bufA, bufB, mix = 0.5, mode = "sweep") {
  const sr = bufA.sampleRate;
  const a = getMono(bufA);
  const b = getMono(bufB);
  const len = Math.max(a.length, b.length);
  const out = new Float32Array(len);

  for (let i = 0; i < len; i++) {
    const sa = a[i % a.length];
    const sb = b[i % b.length];
    let t = mix;
    if (mode === "sweep") {
      // Sweep from A to B centered around mix
      const p = i / Math.max(1, len - 1);
      t = Math.max(0, Math.min(1, p * 1.4 + (mix - 0.5) * 1.2 - 0.2));
    }
    const gA = Math.cos(t * Math.PI * 0.5);
    const gB = Math.sin(t * Math.PI * 0.5);
    out[i] = sa * gA + sb * gB;
  }
  normalizeInPlace(out);
  const res = audioCtx.createBuffer(1, len, sr);
  res.copyToChannel(out, 0);
  return res;
}

// --- Morph B: Spectral Morph (STFT magnitude interpolation + coherent phase blend) ---
export function renderSpectralMorph(audioCtx, bufA, bufB, morph = 0.5, fftSize = 2048) {
  const sr = bufA.sampleRate;
  const a = getMono(bufA);
  const b = getMono(bufB);
  const len = Math.max(a.length, b.length);
  const hop = fftSize >> 2;
  const win = hannWindow(fftSize);
  const out = new Float32Array(len + fftSize);
  const norm = new Float32Array(len + fftSize);

  const reA = new Float32Array(fftSize);
  const imA = new Float32Array(fftSize);
  const reB = new Float32Array(fftSize);
  const imB = new Float32Array(fftSize);
  const reO = new Float32Array(fftSize);
  const imO = new Float32Array(fftSize);

  const m = Math.max(0, Math.min(1, morph));
  const mA = 1 - m;
  const mB = m;

  for (let pos = 0; pos < len; pos += hop) {
    for (let i = 0; i < fftSize; i++) {
      const w = win[i];
      const idx = pos + i;
      reA[i] = (idx < a.length ? a[idx] : a[idx % a.length]) * w;
      imA[i] = 0;
      reB[i] = (idx < b.length ? b[idx] : b[idx % b.length]) * w;
      imB[i] = 0;
    }
    fft(reA, imA, false);
    fft(reB, imB, false);

    for (let k = 0; k < fftSize; k++) {
      const magA = Math.hypot(reA[k], imA[k]);
      const magB = Math.hypot(reB[k], imB[k]);
      // Interpolated magnitude + subtle geometric mean for smooth spectral fusion
      const linMag = mA * magA + mB * magB;
      const geoMag = Math.sqrt(magA * magB);
      const mag = linMag * 0.7 + geoMag * 0.3;

      // Magnitude-weighted complex phase blend
      const cRe = mA * reA[k] + mB * reB[k];
      const cIm = mA * imA[k] + mB * imB[k];
      const cMag = Math.hypot(cRe, cIm);
      if (cMag > 1e-9) {
        reO[k] = (cRe / cMag) * mag;
        imO[k] = (cIm / cMag) * mag;
      } else {
        reO[k] = 0;
        imO[k] = 0;
      }
    }

    fft(reO, imO, true);
    for (let i = 0; i < fftSize; i++) {
      const w = win[i];
      out[pos + i] += reO[i] * w;
      norm[pos + i] += w * w;
    }
  }

  const final = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    final[i] = norm[i] > 1e-5 ? out[i] / norm[i] : out[i];
  }
  normalizeInPlace(final);
  const res = audioCtx.createBuffer(1, len, sr);
  res.copyToChannel(final, 0);
  return res;
}

// --- Morph C: Granular Synthesizer mixing A & B ---
export function renderGranular(audioCtx, bufA, bufB, opts = {}) {
  const sr = bufA.sampleRate;
  const a = getMono(bufA);
  const b = getMono(bufB);
  const grainMs = opts.grainMs ?? 70;
  const density = opts.density ?? 24; // grains/sec
  const position = opts.position ?? 0.35; // 0..1
  const spray = opts.spray ?? 0.25; // 0..1
  const mix = opts.mix ?? 0.5; // 0=A, 1=B
  const durationSec = opts.durationSec ?? Math.max(1.5, Math.min(4.0, Math.max(bufA.duration, bufB.duration)));

  const outLen = Math.floor(durationSec * sr);
  const out = new Float32Array(outLen);
  const grainLen = Math.max(128, Math.floor((grainMs / 1000) * sr));
  const win = hannWindow(grainLen);
  const step = Math.max(64, Math.floor(sr / Math.max(4, density)));

  // Deterministic PRNG (Mulberry32)
  let seed = (opts.seed ?? 1337) >>> 0;
  const rand = () => {
    seed += 0x6D2B79F5;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let pos = 0; pos < outLen; pos += step) {
    const src = rand() < mix ? b : a;
    const maxStart = Math.max(1, src.length - grainLen);
    const jitter = (rand() - 0.5) * 2 * spray;
    const p = Math.max(0, Math.min(1, position + jitter));
    const readStart = Math.floor(p * maxStart);
    const jitterOut = Math.floor((rand() - 0.5) * step * 0.4);
    const writeStart = Math.max(0, pos + jitterOut);

    for (let i = 0; i < grainLen && writeStart + i < outLen; i++) {
      const s = src[(readStart + i) % src.length];
      out[writeStart + i] += s * win[i];
    }
  }

  normalizeInPlace(out);
  const res = audioCtx.createBuffer(1, outLen, sr);
  res.copyToChannel(out, 0);
  return res;
}

// --- FX Chain: reverse, pitch, filter, bitcrush, reverb ---
export function renderFX(audioCtx, buf, opts = {}) {
  const sr = buf.sampleRate;
  let data = new Float32Array(getMono(buf));

  // 1. Reverse
  if (opts.reverse) {
    data.reverse();
  }

  // 2. Pitch shift by resampling
  const semis = opts.pitchSemis ?? 0;
  if (Math.abs(semis) > 0.05) {
    const rate = Math.pow(2, semis / 12);
    const newLen = Math.max(128, Math.floor(data.length / rate));
    const resampled = new Float32Array(newLen);
    for (let i = 0; i < newLen; i++) {
      const srcIdx = i * rate;
      const i0 = Math.floor(srcIdx);
      const frac = srcIdx - i0;
      const s0 = data[Math.min(data.length - 1, i0)];
      const s1 = data[Math.min(data.length - 1, i0 + 1)];
      resampled[i] = s0 + (s1 - s0) * frac;
    }
    data = resampled;
  }

  // 3. Biquad Filter (lowpass / highpass)
  const fType = opts.filterType || "off";
  const fFreq = Math.max(60, Math.min(sr * 0.45, opts.filterFreq ?? 18000));
  if (fType === "lowpass" || fType === "highpass") {
    const w0 = (2 * Math.PI * fFreq) / sr;
    const cosW = Math.cos(w0);
    const sinW = Math.sin(w0);
    const alpha = sinW / (2 * 0.85);
    let b0, b1, b2, a0, a1, a2;
    if (fType === "lowpass") {
      b0 = (1 - cosW) / 2; b1 = 1 - cosW; b2 = (1 - cosW) / 2;
    } else {
      b0 = (1 + cosW) / 2; b1 = -(1 + cosW); b2 = (1 + cosW) / 2;
    }
    a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < data.length; i++) {
      const x0 = data[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
      data[i] = y0;
    }
  }

  // 4. Bitcrush (bit depth 2..16)
  const bits = opts.bitDepth ?? 16;
  if (bits < 16) {
    const levels = Math.pow(2, Math.max(2, bits) - 1);
    const hold = bits <= 6 ? Math.max(2, 10 - bits) : 1;
    let held = 0;
    for (let i = 0; i < data.length; i++) {
      if (i % hold === 0) {
        held = Math.round(data[i] * levels) / levels;
      }
      data[i] = held;
    }
  }

  // 5. Algorithmic Schroeder Reverb (4 parallel comb filters + 2 allpass)
  const wet = Math.max(0, Math.min(1, opts.reverbWet ?? 0));
  if (wet > 0.01) {
    const tailLen = Math.floor(sr * 0.75);
    const outLen = data.length + tailLen;
    const wetBuf = new Float32Array(outLen);
    const combDelays = [0.0297, 0.0371, 0.0411, 0.0437].map((t) => Math.floor(t * sr));
    const combGains = [0.78, 0.75, 0.73, 0.70];

    for (let c = 0; c < combDelays.length; c++) {
      const d = combDelays[c];
      const g = combGains[c];
      const bufC = new Float32Array(d);
      let idx = 0;
      for (let i = 0; i < outLen; i++) {
        const inp = i < data.length ? data[i] : 0;
        const y = bufC[idx];
        bufC[idx] = inp + y * g;
        wetBuf[i] += y * 0.25;
        if (++idx >= d) idx = 0;
      }
    }
    const apDelays = [Math.floor(0.005 * sr), Math.floor(0.0017 * sr)];
    for (const d of apDelays) {
      const bufA = new Float32Array(d);
      let idx = 0;
      for (let i = 0; i < outLen; i++) {
        const inp = wetBuf[i];
        const delayed = bufA[idx];
        const y = -0.5 * inp + delayed;
        bufA[idx] = inp + 0.5 * delayed;
        wetBuf[i] = y;
        if (++idx >= d) idx = 0;
      }
    }
    const dry = 1 - wet * 0.5;
    for (let i = 0; i < outLen; i++) {
      wetBuf[i] = (i < data.length ? data[i] * dry : 0) + wetBuf[i] * wet;
    }
    data = wetBuf;
  }

  normalizeInPlace(data);
  const res = audioCtx.createBuffer(1, data.length, sr);
  res.copyToChannel(data, 0);
  return res;
}

// --- WAV Encoder (16-bit PCM) ---
export function encodeWAV(audioBuffer) {
  const numCh = Math.min(2, audioBuffer.numberOfChannels);
  const sr = audioBuffer.sampleRate;
  const len = audioBuffer.length;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = len * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);

  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, numCh, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  writeStr(36, "data");
  v.setUint32(40, dataSize, true);

  const chs = [];
  for (let c = 0; c < numCh; c++) chs.push(audioBuffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, chs[c][i]));
      v.setInt16(off, s < 0 ? s * 32768 : s * 32767, true);
      off += 2;
    }
  }
  return new Blob([buf], { type: "audio/wav" });
}

// --- MP3 Encoder (via bundled @breezystack/lamejs) ---
export function encodeMP3(audioBuffer, kbps = 128) {
  if (!window.lamejs || !window.lamejs.Mp3Encoder) {
    throw new Error("MP3 encoder (lamejs) not loaded");
  }
  const numCh = Math.min(2, audioBuffer.numberOfChannels);
  const sr = audioBuffer.sampleRate;
  const len = audioBuffer.length;
  const encoder = new window.lamejs.Mp3Encoder(numCh, sr, kbps);
  const blockSize = 1152;
  const parts = [];

  const toInt16 = (f32, start, count) => {
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      const s = Math.max(-1, Math.min(1, f32[start + i]));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  };

  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = numCh > 1 ? audioBuffer.getChannelData(1) : null;

  for (let i = 0; i < len; i += blockSize) {
    const count = Math.min(blockSize, len - i);
    const left = toInt16(ch0, i, count);
    const chunk = numCh > 1
      ? encoder.encodeBuffer(left, toInt16(ch1, i, count))
      : encoder.encodeBuffer(left);
    if (chunk.length > 0) {
      parts.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice());
    }
  }
  const end = encoder.flush();
  if (end.length > 0) {
    parts.push(new Uint8Array(end.buffer, end.byteOffset, end.byteLength).slice());
  }
  return new Blob(parts, { type: "audio/mpeg" });
}
