#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Anti-cheating & anti-overfitting audit for Maestro Piano Tuner (engine.wasm).
// Verifies physical generalization across reference pitches, sample rates, gain levels,
// unseen augmentation seeds, real multi-harmonic tones at 50/60 Hz, and static source hygiene.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.log(`  [FAIL] ${name}`);
    console.log(`         ${err.message}`);
  }
}

function loadWav(buf) {
  let offset = 12;
  let sampleRate = 44100;
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') sampleRate = buf.readUInt32LE(offset + 12);
    if (id === 'data') { dataOffset = offset + 8; dataSize = size; break; }
    offset += 8 + size;
  }
  const n = Math.floor(Math.min(dataSize, buf.length - dataOffset) / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  return { samples, sampleRate };
}

function resampleLinear(samples, srcRate, dstRate) {
  const ratio = srcRate / dstRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const s0 = samples[i0] ?? 0;
    const s1 = samples[i0 + 1] ?? s0;
    out[i] = s0 * (1 - frac) + s1 * frac;
  }
  return out;
}

function makeInharmonicTone(f0, b, sr, durSec, numH = 6, amp = 0.25) {
  const n = Math.floor(sr * durSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (let h = 1; h <= numH; h++) {
      const fh = h * f0 * Math.sqrt(1 + b * h * h);
      if (fh >= sr * 0.45) break;
      v += (1 / Math.pow(h, 0.85)) * Math.sin(2 * Math.PI * fh * t);
    }
    out[i] = v * amp;
  }
  return out;
}

function detectPitch(wasm, mem, samples, sr, refPitch = 440.0) {
  wasm.init();
  wasm.set_sample_rate(sr);
  wasm.set_ref_pitch(refPitch);
  wasm.set_noise_params(0.0, 0.0, 0.0);
  wasm.set_transient_params(0.0, 0.0);
  for (let pc = 0; pc < 12; pc++) wasm.set_temperament_offset(pc, 0.0);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);
  const hop = 2048;
  let head = 0;
  const votes = new Map();
  const maxS = Math.min(samples.length, Math.floor(sr * 2.5));
  for (let pos = 0; pos + hop <= maxS; pos += hop) {
    for (let i = 0; i < hop; i++) {
      ring[head] = samples[pos + i];
      head = (head + 1) & 65535;
    }
    const status = wasm.process_audio(head);
    if (pos >= 16384 && status >= 2) {
      const sf = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      const si = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      if (sf[0] > 0) {
        const midi = si[3];
        const e = votes.get(midi) || { count: 0, best: null };
        e.count++;
        if (!e.best || sf[4] > e.best.snr) e.best = { pitch: sf[0], cents: sf[1], midi, snr: sf[4], b: sf[5] };
        votes.set(midi, e);
      }
    }
  }
  let win = null;
  for (const e of votes.values()) {
    if (!win || e.count > win.count || (e.count === win.count && e.best.snr > win.best.snr)) win = e;
  }
  return win ? win.best : null;
}

const wasmBytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
const mem = wasm.memory;

console.log('=== Maestro Anti-Cheat & Generalization Audit ===\n');

await test('static source hygiene: engine/lib.rs contains zero dataset/test/filename references', async () => {
  const src = await fs.readFile(path.join(ROOT, 'engine', 'lib.rs'), 'utf8');
  const forbidden = [
    'salamander', 'kawai', 'steinway', 'meta_piano', 'splendid_grand',
    'schulmann', 'old_piano_fb', 'INSPiano', 'C8vL', 'A7_pp', 'C0FFEE42',
    'tests/', 'corpus', '.wav', '.flac',
  ];
  for (const tok of forbidden) {
    assert.ok(!src.toLowerCase().includes(tok.toLowerCase()), `Forbidden test token found in engine/lib.rs: ${tok}`);
  }
});

await test('non-440 reference pitch invariance (A=415, 432, 442, 446 Hz)', () => {
  for (const ref of [415.0, 432.0, 442.0, 446.0]) {
    for (const midi of [36, 48, 60, 69, 81, 93]) {
      const f0 = ref * Math.pow(2, (midi - 69) / 12);
      const tone = makeInharmonicTone(f0, 0.0003, 44100, 1.2, 5, 0.2);
      const res = detectPitch(wasm, mem, tone, 44100, ref);
      assert.ok(res && res.midi === midi, `ref=${ref} MIDI ${midi}: expected ${midi}, got ${res ? res.midi : 'NO_LOCK'}`);
      const errC = Math.abs(1200 * Math.log2(res.pitch / f0));
      assert.ok(errC < 2.5, `ref=${ref} MIDI ${midi}: pitch error ${errC.toFixed(2)}c`);
    }
  }
});

await test('quarter-tone & detuned sweep (never snaps falsely to equal-tempered grid)', () => {
  for (const midi of [45, 57, 69, 81]) {
    const base = 440 * Math.pow(2, (midi - 69) / 12);
    for (const offsetC of [-42, -25, -10, 10, 25, 42]) {
      const f0 = base * Math.pow(2, offsetC / 1200);
      const tone = makeInharmonicTone(f0, 0.00025, 44100, 1.2, 5, 0.2);
      const res = detectPitch(wasm, mem, tone, 44100, 440.0);
      assert.ok(res && res.midi === midi, `MIDI ${midi} ${offsetC}c: got ${res ? res.midi : 'NO_LOCK'}`);
      const errC = Math.abs(1200 * Math.log2(res.pitch / f0));
      assert.ok(errC < 2.5, `MIDI ${midi} ${offsetC}c: drift ${errC.toFixed(2)}c (grid-snapping suspected)`);
    }
  }
});

await test('real multi-harmonic tones AT 50.0 Hz & 60.0 Hz still lock accurately (AC hum gate is harmonic-aware)', () => {
  for (const f0 of [50.0, 60.0]) {
    const tone = makeInharmonicTone(f0, 0.0002, 44100, 1.5, 8, 0.2);
    const res = detectPitch(wasm, mem, tone, 44100, 440.0);
    assert.ok(res !== null, `Multi-harmonic ${f0} Hz piano-like tone was wrongly rejected as AC hum`);
    const errC = Math.abs(1200 * Math.log2(res.pitch / f0));
    assert.ok(errC < 5.0, `${f0} Hz multi-harmonic tone drifted ${errC.toFixed(2)}c (got ${res.pitch.toFixed(2)} Hz)`);
  }
});

await test('sample-rate invariance: real A2/C4/A4 at 44.1 kHz vs resampled 48 kHz', async () => {
  for (const [name, expMidi] of [['A2.wav', 45], ['C4.wav', 60], ['A4.wav', 69]]) {
    const buf = await fs.readFile(path.join(ROOT, 'tests', 'samples', 'salamander', name));
    const { samples, sampleRate } = loadWav(buf);
    const r44 = detectPitch(wasm, mem, samples, sampleRate, 440.0);
    const s48 = resampleLinear(samples, sampleRate, 48000);
    const r48 = detectPitch(wasm, mem, s48, 48000, 440.0);
    assert.ok(r44 && r44.midi === expMidi, `${name}@44.1k failed`);
    assert.ok(r48 && r48.midi === expMidi, `${name}@48k failed: got ${r48 ? r48.midi : 'NO_LOCK'}`);
    const drift = Math.abs(1200 * Math.log2(r48.pitch / r44.pitch));
    assert.ok(drift < 2.0, `${name} 44.1k vs 48k drifted ${drift.toFixed(2)}c`);
  }
});

await test('gain invariance: real C4.wav & A4.wav at -6 dB, -12 dB, -18 dB', async () => {
  for (const [name, expMidi] of [['C4.wav', 60], ['A4.wav', 69]]) {
    const buf = await fs.readFile(path.join(ROOT, 'tests', 'samples', 'salamander', name));
    const { samples, sampleRate } = loadWav(buf);
    const base = detectPitch(wasm, mem, samples, sampleRate, 440.0);
    for (const db of [-6, -12, -18]) {
      const g = Math.pow(10, db / 20);
      const scaled = new Float32Array(samples.length);
      for (let i = 0; i < samples.length; i++) scaled[i] = samples[i] * g;
      const r = detectPitch(wasm, mem, scaled, sampleRate, 440.0);
      assert.ok(r && r.midi === expMidi, `${name} @ ${db}dB failed: got ${r ? r.midi : 'NO_LOCK'}`);
      const drift = Math.abs(1200 * Math.log2(r.pitch / base.pitch));
      assert.ok(drift < 0.5, `${name} @ ${db}dB drifted ${drift.toFixed(2)}c`);
    }
  }
});

await test('unseen augmentation seeds generalization (3 fresh seeds × 60 trials >= 90% each)', () => {
  const corpusDir = path.join(ROOT, 'tests', 'corpus');
  const dirArg = existsSync(corpusDir) ? corpusDir : path.join(ROOT, 'tests', 'samples');
  const seeds = ['0x12345678', '0xDEADC0DE', '0xBEEFCAFE'];
  for (const seed of seeds) {
    const r = spawnSync('node', [path.join(ROOT, 'tests', 'augment_stress.test.mjs'), '--trials', '60', '--seed', seed, '--dir', dirArg], { encoding: 'utf8' });
    assert.equal(r.status, 0, `augment_stress failed for seed ${seed}: ${r.stderr}`);
    const m = r.stdout.match(/OVERALL AUGMENTED:\s+(\d+)\/(\d+)\s+\(([\d.]+)%\)/);
    assert.ok(m, `Could not parse output for seed ${seed}`);
    const pct = parseFloat(m[3]);
    assert.ok(pct >= 90.0, `Seed ${seed} scored ${m[1]}/${m[2]} (${pct}%) < 90.0%`);
    console.log(`         seed ${seed}: ${m[1]}/${m[2]} (${pct}%)`);
  }
});

console.log(`\n=== Anti-Cheat Audit Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
