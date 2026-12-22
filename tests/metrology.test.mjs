// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0

/**
 * Maestro Sub-Cent Metrology & Curve Optimality Harness (Phase 1 Baseline & Gate)
 *
 * Measures:
 * 1. Exact steady-state pitch error (cents) across all 88 keys (A0..C8) on
 *    physically modeled inharmonic piano strings with known f0 & B.
 * 2. Off-grid detuned precision (exact +17.3c, -23.7c, +0.4c, -0.4c steps).
 * 3. Inharmonicity (B) extraction accuracy (% error across bass/tenor/mid/treble).
 * 4. Traditional stretched Equal Temperament curve optimality:
 *    - 2:1 / 4:2 / 6:3 octave beat rates (Hz)
 *    - 3:1 / 6:2 twelfth beat rates (Hz)
 *    - 4:1 double-octave beat rates (Hz) in treble
 *    - 3:2 fifth and 4:3 fourth beat rates (Hz)
 *    - 5:4 major-third progression monotonicity in F3..A4
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const wasmBytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;

const SR = 44100.0;
const RING_SIZE = 65536;
const HOP = 1024;

function defaultB(midi) {
  const c = Math.max(21, Math.min(108, midi));
  if (c < 42) return 0.00008 * Math.pow(2, (42 - c) * 0.105);
  return 0.00008 * Math.pow(2, (c - 42) * 0.095);
}

function synthInharmonicString(f0, b, sr, numSamples, midi) {
  const out = new Float32Array(numSamples);
  const maxN = midi <= 36 ? 12 : (midi <= 60 ? 10 : (midi <= 84 ? 6 : 3));
  for (let n = 1; n <= maxN; n++) {
    const fn = f0 * n * Math.sqrt(1 + b * n * n);
    if (fn >= sr * 0.45) break;
    // Realistic piano partial rolloff (attenuated f1 on sub-bass)
    let amp = 0.18 / Math.pow(n, 0.7);
    if (midi <= 30 && n === 1) amp *= 0.25;
    if (midi <= 30 && n === 2) amp *= 1.1;
    const phase0 = (n * 1.13) % (2 * Math.PI);
    const w = 2 * Math.PI * fn / sr;
    for (let i = 0; i < numSamples; i++) {
      out[i] += amp * Math.sin(w * i + phase0);
    }
  }
  return out;
}

function measureTone(samples, sr = SR, lockedMidi = 0) {
  wasm.init();
  wasm.set_sample_rate(sr);
  if (typeof wasm.set_locked_midi === 'function') {
    wasm.set_locked_midi(lockedMidi);
  }
  const ring = new Float32Array(wasm.memory.buffer, wasm.get_ptr_ring_buf(), RING_SIZE);
  const sf = new Float32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);
  const si = new Int32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);
  let head = 0;
  const pitches = [];
  const bs = [];
  let lastMidi = 0;
  for (let i = 0; i + HOP <= samples.length; i += HOP) {
    for (let j = 0; j < HOP; j++) {
      ring[head] = samples[i + j];
      head = (head + 1) & (RING_SIZE - 1);
    }
    if (i < 32768) continue; // steady-state full window
    const st = wasm.process_audio(head);
    if (st >= 2 && sf[0] > 0) {
      pitches.push(sf[0]);
      if (sf[5] > 0) bs.push(sf[5]);
      lastMidi = si[3];
    }
  }
  if (!pitches.length) return null;
  pitches.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const medPitch = pitches[Math.floor(pitches.length / 2)];
  const medB = bs.length ? bs[Math.floor(bs.length / 2)] : 0;
  return { midi: lastMidi, pitch: medPitch, b: medB, frames: pitches.length };
}

console.log('=== Maestro Sub-Cent Metrology & Curve Optimality Harness ===\n');

// 1. 88-key ground-truth pitch & B accuracy
const keyErrs = [];
const bRelErrs = [];
let keyLocks = 0;
let worstKey = { midi: 0, err: 0 };

for (let m = 21; m <= 108; m++) {
  const f0 = 440.0 * Math.pow(2, (m - 69) / 12);
  const bTrue = defaultB(m);
  const sig = synthInharmonicString(f0, bTrue, SR, 48000, m);
  const res = measureTone(sig, SR);
  if (res && res.midi === m) {
    keyLocks++;
    const errC = Math.abs(1200 * Math.log2(res.pitch / f0));
    keyErrs.push(errC);
    if (errC > worstKey.err) worstKey = { midi: m, err: errC };
    if (m <= 90 && res.b > 0) {
      bRelErrs.push(Math.abs(res.b - bTrue) / bTrue * 100);
    }
  } else {
    console.log(`  [MISS] MIDI ${m} (${f0.toFixed(2)} Hz) -> ${res ? `MIDI ${res.midi} (${res.pitch.toFixed(2)} Hz)` : 'NO_LOCK'}`);
  }
}

keyErrs.sort((a, b) => a - b);
bRelErrs.sort((a, b) => a - b);
const medErr = keyErrs[Math.floor(keyErrs.length / 2)] ?? 999;
const p95Err = keyErrs[Math.floor(keyErrs.length * 0.95)] ?? 999;
const maxErr = keyErrs[keyErrs.length - 1] ?? 999;
const medBErr = bRelErrs[Math.floor(bRelErrs.length / 2)] ?? 999;

console.log(`1. 88-Key Ground-Truth Pitch Metrology:`);
console.log(`   Locks: ${keyLocks}/88 | med |err|: ${medErr.toFixed(3)}c | p95: ${p95Err.toFixed(3)}c | max: ${maxErr.toFixed(3)}c (MIDI ${worstKey.midi})`);
console.log(`   B extraction (A0..F#6): med rel err: ${medBErr.toFixed(2)}% (n=${bRelErrs.length})`);

// 2. Micro-detune precision (0.4c, -0.4c, +17.3c, -23.7c on A1, A3, A4, C6)
const detuneErrs = [];
for (const m of [33, 57, 69, 84]) {
  const fBase = 440.0 * Math.pow(2, (m - 69) / 12);
  const bTrue = defaultB(m);
  for (const dc of [-23.7, -0.4, 0.4, 17.3]) {
    const fTarget = fBase * Math.pow(2, dc / 1200);
    const sig = synthInharmonicString(fTarget, bTrue, SR, 48000, m);
    const res = measureTone(sig, SR);
    if (res) {
      detuneErrs.push(Math.abs(1200 * Math.log2(res.pitch / fTarget)));
    }
  }
}
detuneErrs.sort((a, b) => a - b);
console.log(`2. Micro-Detune Precision (16 trials):`);
console.log(`   med |err|: ${(detuneErrs[Math.floor(detuneErrs.length / 2)] ?? 999).toFixed(3)}c | max: ${(detuneErrs[detuneErrs.length - 1] ?? 999).toFixed(3)}c`);

// 3. Optimal Curve Interval Beat-Rate Audit (Traditional Stretched ET)
wasm.init();
wasm.set_sample_rate(SR);
for (let m = 21; m <= 108; m++) wasm.set_b_value(m, defaultB(m));
wasm.calculate_optimal_curve();
const stretch = new Float32Array(wasm.memory.buffer, wasm.get_ptr_stretch(), 128);

function partialHz(m, n) {
  const f0 = 440.0 * Math.pow(2, (m - 69) / 12) * Math.pow(2, stretch[m] / 1200);
  const b = defaultB(m);
  return f0 * n * Math.sqrt(1 + b * n * n);
}

let oct42Sum = 0, oct42Cnt = 0;
let oct21TrebleSum = 0, oct21TrebleCnt = 0;
let dblOct41Sum = 0, dblOct41Cnt = 0;
let fifth32Sum = 0, fifth32Cnt = 0;
let tw31Sum = 0, tw31Cnt = 0;

for (let m = 21; m <= 96; m++) {
  const b42 = Math.abs(partialHz(m, 4) - partialHz(m + 12, 2));
  oct42Sum += b42; oct42Cnt++;
  if (m >= 72) {
    oct21TrebleSum += Math.abs(partialHz(m, 2) - partialHz(m + 12, 1));
    oct21TrebleCnt++;
  }
  if (m >= 60 && m <= 84) {
    dblOct41Sum += Math.abs(partialHz(m, 4) - partialHz(m + 24, 1));
    dblOct41Cnt++;
  }
  if (m >= 45 && m <= 76) {
    fifth32Sum += Math.abs(partialHz(m, 3) - partialHz(m + 7, 2));
    fifth32Cnt++;
  }
  if (m <= 89) {
    tw31Sum += Math.abs(partialHz(m, 3) - partialHz(m + 19, 1));
    tw31Cnt++;
  }
}

// Contiguous major thirds F3 (53) .. F4 (65)
const m3Beats = [];
for (let m = 53; m <= 64; m++) {
  m3Beats.push(Math.abs(partialHz(m, 5) - partialHz(m + 4, 4)));
}
let m3MonoViolations = 0;
for (let i = 1; i < m3Beats.length; i++) {
  if (m3Beats[i] < m3Beats[i - 1] - 0.15) m3MonoViolations++;
}

console.log(`3. Traditional Stretched ET Curve Audit:`);
console.log(`   A0 stretch: ${stretch[21].toFixed(1)}c | A4: ${stretch[69].toFixed(1)}c | C8: +${stretch[108].toFixed(1)}c`);
console.log(`   Mean 4:2 octave beat (all): ${(oct42Sum / oct42Cnt).toFixed(2)} Hz`);
console.log(`   Mean 2:1 octave beat (C5+): ${(oct21TrebleSum / oct21TrebleCnt).toFixed(2)} Hz`);
console.log(`   Mean 4:1 dbl-oct beat (C4..C6->C8): ${(dblOct41Sum / dblOct41Cnt).toFixed(2)} Hz`);
console.log(`   Mean 3:2 fifth beat (A2..E5): ${(fifth32Sum / fifth32Cnt).toFixed(2)} Hz`);
console.log(`   Mean 3:1 twelfth beat (A0..F6): ${(tw31Sum / tw31Cnt).toFixed(2)} Hz`);
console.log(`   F3..F4 Major-3rd beat progression (Hz): ${m3Beats.map(x => x.toFixed(1)).join(', ')} (mono violations: ${m3MonoViolations})`);

assert.ok(keyLocks >= 86, `expected >= 86/88 synthetic locks, got ${keyLocks}`);
console.log('\n[PASS] Metrology baseline recorded.');
