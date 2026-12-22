#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Spectral forensics & root-cause diagnostic tool for Maestro Piano Tuner.
// Zero dependencies — uses pure-JS 32768-pt Hann FFT matching engine.wasm resolution.
//
// Usage:
//   node scripts/forensics.mjs tests/corpus/splendid_grand/FF_G3.wav
//   node scripts/forensics.mjs path/to/file.wav --exp-hz 392 --start 16384
//   node scripts/forensics.mjs --dir tests/corpus --misses-only

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNoteFromFilename } from '../tests/corpus_tester.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const NFFT = 32768;

function loadWav(buf) {
  let offset = 12;
  let sampleRate = 44100;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(size, buf.length - dataOffset);
      break;
    }
    offset += 8 + size + (size & 1);
  }
  const bytesPerSample = bitsPerSample >> 3;
  const frameCount = Math.floor(dataSize / (bytesPerSample * channels));
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = dataOffset + i * bytesPerSample * channels;
    for (let c = 0; c < channels; c++) {
      if (bitsPerSample === 16) {
        sum += buf.readInt16LE(base + c * 2) / 32768;
      } else if (bitsPerSample === 24) {
        const p = base + c * 3;
        let v = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
        if (v & 0x800000) v |= 0xff000000;
        sum += v / 8388608;
      } else if (bitsPerSample === 32) {
        sum += buf.readFloatLE(base + c * 4);
      }
    }
    samples[i] = sum / channels;
  }
  return { samples, sampleRate };
}

// In-place iterative radix-2 Cooley-Tukey FFT
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenR = Math.cos(ang);
    const wlenI = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wR = 1;
      let wI = 0;
      for (let j = 0; j < half; j++) {
        const u = i + j;
        const v = u + half;
        const tR = wR * re[v] - wI * im[v];
        const tI = wR * im[v] + wI * re[v];
        re[v] = re[u] - tR;
        im[v] = im[u] - tI;
        re[u] += tR;
        im[u] += tI;
        const nextR = wR * wlenR - wI * wlenI;
        wI = wR * wlenI + wI * wlenR;
        wR = nextR;
      }
    }
  }
}

const HANN = new Float32Array(NFFT);
for (let i = 0; i < NFFT; i++) {
  HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (NFFT - 1)));
}

function computeSpectrum(samples, sampleRate, start = 16384, boost = true) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const gain = boost && peak > 1e-6 ? Math.min(0.5 / peak, Math.pow(10, 42 / 20)) : 1;
  const s = samples.length <= NFFT ? 0 : Math.min(start, samples.length - NFFT);
  const re = new Float32Array(NFFT);
  const im = new Float32Array(NFFT);
  for (let i = 0; i < NFFT; i++) {
    const idx = s + i;
    re[i] = (idx < samples.length ? samples[idx] * gain : 0) * HANN[i];
  }
  fft(re, im);
  const half = NFFT >> 1;
  const db = new Float32Array(half);
  const norm = 2 / NFFT;
  for (let k = 0; k < half; k++) {
    const mag = Math.hypot(re[k], im[k]) * norm;
    db[k] = 20 * Math.log10(Math.max(mag, 1e-12));
  }
  const binHz = sampleRate / NFFT;
  return { db, binHz, gainDb: 20 * Math.log10(gain), startSample: s };
}

function localProminence(db, k) {
  const half = db.length;
  let sum = 0;
  let cnt = 0;
  const lo1 = Math.max(1, k - 10), lo2 = Math.max(1, k - 4);
  const hi1 = Math.min(half - 2, k + 4), hi2 = Math.min(half - 2, k + 10);
  for (let i = lo1; i <= lo2; i++) { sum += db[i]; cnt++; }
  for (let i = hi1; i <= hi2; i++) { sum += db[i]; cnt++; }
  return cnt > 0 ? db[k] - sum / cnt : 0;
}

function refineBin(db, k) {
  if (k <= 0 || k + 1 >= db.length) return k;
  const y0 = db[k - 1], y1 = db[k], y2 = db[k + 1];
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) < 1e-6) return k;
  const d = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
  return k + d;
}

function fitInharmonicityIRLS(partials) {
  // partials: [{ n, hz, db, prom }]
  const valid = partials.filter((p) => p.prom >= 4.5 && p.db > -95);
  if (valid.length < 3) return null;

  const ols = (pts) => {
    let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    const minDb = Math.min(...pts.map((p) => p.db));
    for (const p of pts) {
      const rel = Math.max(1, p.db - (minDb - 6));
      const w = (rel * rel) / (0.6 + 0.1 * p.n);
      const x = p.n * p.n;
      const y = (p.hz / p.n) ** 2;
      sw += w; sx += w * x; sy += w * y; sxx += w * x * x; sxy += w * x * y;
    }
    const den = sw * sxx - sx * sx;
    if (Math.abs(den) < 1e-9 || sw <= 0) return null;
    const slope = (sw * sxy - sx * sy) / den;
    const intercept = (sy - slope * sx) / sw;
    if (intercept <= 100) return null;
    const f0 = Math.sqrt(intercept);
    const b = slope / intercept;
    return { f0, b: b > 0 && b < 0.05 ? b : 0 };
  };

  const init = ols(valid);
  if (!init) return null;
  const inliers = [];
  const outliers = [];
  for (const p of valid) {
    const fFit = p.n * init.f0 * Math.sqrt(1 + init.b * p.n * p.n);
    const errPct = Math.abs(p.hz - fFit) / fFit;
    if (errPct <= 0.022) inliers.push(p);
    else outliers.push({ ...p, errCents: Math.round(1200 * Math.log2(p.hz / fFit)) });
  }
  const refit = inliers.length >= 3 && inliers.length < valid.length ? (ols(inliers) || init) : init;
  return { ...refit, inliers: inliers.length, totalValid: valid.length, outliers };
}

export function analyzeAudioFile(samples, sampleRate, expHz, opts = {}) {
  const start = opts.start ?? 16384;
  const boost = opts.boost !== false;
  const { db, binHz, gainDb, startSample } = computeSpectrum(samples, sampleRate, start, boost);

  const minK = Math.max(1, Math.floor(24 / binHz));
  const maxK = Math.min(db.length - 2, Math.floor(4700 / binHz));
  const peaks = [];
  for (let k = minK; k <= maxK; k++) {
    if (db[k] > -86 && db[k] >= db[k - 1] && db[k] >= db[k + 1]) {
      const prom = localProminence(db, k);
      if (prom >= 5.0) {
        peaks.push({ hz: refineBin(db, k) * binHz, db: db[k], prom });
      }
    }
  }
  peaks.sort((a, b) => b.db - a.db);

  const nearExp = expHz
    ? peaks.filter((p) => Math.abs(p.hz - expHz) / expHz < 0.06).slice(0, 3)
    : [];

  const partials = [];
  if (expHz && expHz < 1600) {
    for (let n = 1; n <= 12; n++) {
      const est = expHz * n;
      if (est > 4600) break;
      const cb = Math.round(est / binHz);
      const sr = Math.max(3, Math.round(cb * 0.04));
      const lo = Math.max(1, cb - sr);
      const hi = Math.min(db.length - 2, cb + sr);
      let bk = lo;
      for (let k = lo + 1; k <= hi; k++) if (db[k] > db[bk]) bk = k;
      const hz = refineBin(db, bk) * binHz;
      partials.push({ n, hz, perN: hz / n, db: db[bk], prom: localProminence(db, bk) });
    }
  }

  const fit = partials.length >= 3 ? fitInharmonicityIRLS(partials) : null;
  const durSec = samples.length / sampleRate;
  const topPeak = peaks[0] || null;

  let diagnosis = 'CLEAN_OR_UNCLASSIFIED';
  if (durSec < 0.5) {
    diagnosis = 'SHORT_CLIP';
  } else if (fit && expHz && fit.inliers >= 4) {
    const cents = 1200 * Math.log2(fit.f0 / expHz);
    if (Math.abs(cents) > 70) diagnosis = 'PHYSICALLY_DETUNED';
    else if (fit.outliers.some((o) => o.n === 1)) diagnosis = 'RUMBLE_AT_N1_OUTLIER';
    else if (topPeak && topPeak.hz > expHz * 1.5) diagnosis = 'PARTIAL_DOMINANCE';
  } else if (expHz && expHz > 1400) {
    if (nearExp.length === 0) diagnosis = 'DECAYED_BELOW_FLOOR';
    else if (topPeak && topPeak.hz < 52 && nearExp[0].prom >= 12) diagnosis = 'RUMBLE_DOMINATED_TREBLE';
  }

  return { durSec, startSample, gainDb, topPeaks: peaks.slice(0, 5), nearExp, partials, fit, diagnosis };
}

function parseArgs(argv) {
  const opts = { files: [], expHz: null, start: 16384, noBoost: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exp-hz' && argv[i + 1]) opts.expHz = parseFloat(argv[++i]);
    else if (a === '--start' && argv[i + 1]) opts.start = parseInt(argv[++i], 10);
    else if (a === '--no-boost') opts.noBoost = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/forensics.mjs <file1.wav> [file2.wav ...] [options]
  --exp-hz HZ    Override expected fundamental frequency (otherwise parsed from filename)
  --start N      Analysis window start sample (default: 16384)
  --no-boost     Disable -6 dBFS peak normalization`);
      process.exit(0);
    } else if (!a.startsWith('-')) {
      opts.files.push(path.resolve(a));
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.files.length === 0) {
    console.error('Provide at least one .wav file (or --help).');
    process.exit(1);
  }
  for (const file of opts.files) {
    const buf = await fs.readFile(file);
    const { samples, sampleRate } = loadWav(buf);
    const packName = path.basename(path.dirname(file));
    const parsed = parseNoteFromFilename(path.basename(file), packName);
    const expHz = opts.expHz ?? parsed?.hz ?? null;
    const res = analyzeAudioFile(samples, sampleRate, expHz, {
      start: opts.start,
      boost: !opts.noBoost,
    });

    console.log(`\n=== ${path.relative(ROOT, file)} ===`);
    console.log(
      `Duration: ${res.durSec.toFixed(2)}s | Window start: ${res.startSample} | Gain: ${res.gainDb.toFixed(1)} dB | ` +
      `Expected: ${parsed ? `${parsed.note} (m${parsed.midi}, ${parsed.hz.toFixed(1)} Hz)` : expHz ? `${expHz.toFixed(1)} Hz` : 'unknown'}`
    );
    console.log(`Diagnosis: ${res.diagnosis}`);
    console.log('Top 5 peaks:', res.topPeaks.map((p) => `${p.hz.toFixed(1)}Hz (${p.db.toFixed(1)}dB, prom +${p.prom.toFixed(1)})`).join(' | '));
    if (expHz) {
      console.log(
        `Near expected (±6%): ${res.nearExp.length ? res.nearExp.map((p) => `${p.hz.toFixed(1)}Hz (${p.db.toFixed(1)}dB, prom +${p.prom.toFixed(1)})`).join(' | ') : 'NONE above -86 dB'}`
      );
    }
    if (res.fit) {
      const cents = expHz ? 1200 * Math.log2(res.fit.f0 / expHz) : 0;
      console.log(
        `IRLS Fit: f0=${res.fit.f0.toFixed(2)} Hz (${cents >= 0 ? '+' : ''}${cents.toFixed(1)}c vs exp) | B=${res.fit.b.toFixed(6)} | ` +
        `inliers=${res.fit.inliers}/${res.fit.totalValid}` +
        (res.fit.outliers.length ? ` | outliers: ${res.fit.outliers.map((o) => `n=${o.n}(${o.hz.toFixed(1)}Hz, ${o.errCents >= 0 ? '+' : ''}${o.errCents}c)`).join(', ')}` : '')
      );
    }
    if (res.partials.length) {
      console.log('Partials (n=1..12):');
      for (const p of res.partials) {
        console.log(`  n=${String(p.n).padStart(2)}: ${p.hz.toFixed(2).padStart(7)} Hz (${p.perN.toFixed(2).padStart(6)}/n) | ${p.db.toFixed(1).padStart(6)} dB | prom +${p.prom.toFixed(1).padStart(4)}`);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
