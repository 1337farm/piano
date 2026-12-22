#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Programmatic acoustic stress tests using real Salamander Grand Piano WAVs
// augmented with room noise, HVAC/mains hum, sympathetic "sister" string resonance,
// unison detuning/beating, keybed thump, and mic preamp soft-clipping.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SAL_DIR = path.join(__dirname, 'samples', 'salamander');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.stack || err.message}`);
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
    if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size & 1);
  }
  const n = Math.floor(dataSize / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768.0;
  return { sampleRate, samples };
}

function pitchShift(samples, cents) {
  const ratio = Math.pow(2, cents / 1200);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    if (i0 + 1 >= samples.length) break;
    const frac = idx - i0;
    out[i] = samples[i0] + frac * (samples[i0 + 1] - samples[i0]);
  }
  return out;
}

function makePrng(seed = 0xCAFEBABE) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 0xFFFFFFFF) * 2 - 1;
  };
}

function mixInto(base, extra, gainDb) {
  const g = Math.pow(10, gainDb / 20);
  const out = new Float32Array(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = base[i] + g * (extra[i] || 0);
  }
  return out;
}

function streamDetect(wasm, mem, samples, sampleRate = 44100) {
  wasm.init();
  wasm.set_sample_rate(sampleRate);
  wasm.set_ref_pitch(440.0);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);

  let head = 0;
  const votes = new Map();
  for (let pos = 0; pos < samples.length; pos += 128) {
    const end = Math.min(pos + 128, samples.length);
    for (let i = pos; i < end; i++) {
      ring[head] = samples[i];
      head = (head + 1) & 65535;
    }
    if (pos >= 16384 && pos % 2048 === 0) {
      const st = wasm.process_audio(head);
      const sf = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      const si = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      if (st >= 2 && sf[0] > 0) {
        const midi = si[3];
        const e = votes.get(midi) || { count: 0, best: null };
        e.count++;
        if (!e.best || sf[4] > e.best.snr) {
          e.best = { pitch: sf[0], midi, snr: sf[4], b: sf[5] };
        }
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

console.log('=== Maestro Piano Tuner — Programmatic Acoustic Stress Suite ===\n');

const wasmBytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
const mem = wasm.memory;

const loadNote = async (name) => loadWav(await fs.readFile(path.join(SAL_DIR, `${name}.wav`)));
const [A2, C3, A3, C4, A4, C5, A5, C6] = await Promise.all(
  ['A2', 'C3', 'A3', 'C4', 'A4', 'C5', 'A5', 'C6'].map(loadNote)
);

await test('sympathetic sister-string resonance (octave above +12st at -14 dB)', () => {
  const cases = [
    ['A2 + A3', A2, A3, 45],
    ['C3 + C4', C3, C4, 48],
    ['A3 + A4', A3, A4, 57],
    ['C4 + C5', C4, C5, 60],
    ['A4 + A5', A4, A5, 69],
    ['C5 + C6', C5, C6, 72],
  ];
  for (const [label, target, sister, expectedMidi] of cases) {
    const clean = streamDetect(wasm, mem, target.samples, target.sampleRate);
    const mixed = mixInto(target.samples, sister.samples, -14);
    const res = streamDetect(wasm, mem, mixed, target.sampleRate);
    assert.ok(res && res.midi === expectedMidi, `${label}: expected MIDI ${expectedMidi}, got ${res ? res.midi : 'NO_LOCK'}`);
    const drift = Math.abs(1200 * Math.log2(res.pitch / clean.pitch));
    assert.ok(drift <= 2.5, `${label}: pitch drift ${drift.toFixed(2)}c exceeded ±2.5c`);
  }
});

await test('sympathetic sister-string resonance (octave below -12st & semitone bleed at -16 dB)', () => {
  const mixedLowOct = mixInto(A4.samples, A3.samples, -16);
  const resLow = streamDetect(wasm, mem, mixedLowOct, A4.sampleRate);
  assert.ok(resLow && resLow.midi === 69, `A4 + (-16dB A3): expected MIDI 69, got ${resLow ? resLow.midi : 'NO_LOCK'}`);

  const semi = pitchShift(C4.samples, 100);
  const mixedSemi = mixInto(C4.samples, semi, -16);
  const resSemi = streamDetect(wasm, mem, mixedSemi, C4.sampleRate);
  assert.ok(resSemi && resSemi.midi === 60, `C4 + (-16dB C#4): expected MIDI 60, got ${resSemi ? resSemi.midi : 'NO_LOCK'}`);
});

await test('sympathetic chord bleed (C4 target with -18 dB G4 fifth + -18 dB C5 octave)', () => {
  const g4 = pitchShift(C4.samples, 700);
  const m1 = mixInto(C4.samples, g4, -18);
  const m2 = mixInto(m1, C5.samples, -18);
  const res = streamDetect(wasm, mem, m2, C4.sampleRate);
  const clean = streamDetect(wasm, mem, C4.samples, C4.sampleRate);
  assert.ok(res && res.midi === 60, `expected MIDI 60, got ${res ? res.midi : 'NO_LOCK'}`);
  assert.ok(Math.abs(1200 * Math.log2(res.pitch / clean.pitch)) <= 2.5);
});

await test('unison trichord detuning & beating (A4 strings at -3c, 0c, +3c)', () => {
  const clean = streamDetect(wasm, mem, A4.samples, A4.sampleRate);
  const sFlat = pitchShift(A4.samples, -3);
  const sSharp = pitchShift(A4.samples, 3);
  const unison = new Float32Array(A4.samples.length);
  for (let i = 0; i < unison.length; i++) {
    unison[i] = (A4.samples[i] + sFlat[i] + sSharp[i]) / 3;
  }
  const res = streamDetect(wasm, mem, unison, A4.sampleRate);
  assert.ok(res && res.midi === 69, `expected MIDI 69, got ${res ? res.midi : 'NO_LOCK'}`);
  const drift = Math.abs(1200 * Math.log2(res.pitch / clean.pitch));
  assert.ok(drift <= 2.5, `beating trichord drifted ${drift.toFixed(2)}c (> ±2.5c)`);
});

await test('heavy room noise + 60/120 Hz HVAC hum (-24 dB white + brown rumble)', () => {
  const rand = makePrng(0x55AA1234);
  for (const [note, midi] of [[A2, 45], [C4, 60], [A4, 69], [C5, 72]]) {
    const clean = streamDetect(wasm, mem, note.samples, note.sampleRate);
    const out = new Float32Array(note.samples.length);
    let brown = 0;
    for (let i = 0; i < out.length; i++) {
      const w = rand();
      brown = Math.max(-1, Math.min(1, brown * 0.96 + w * 0.04));
      const hum = 0.025 * Math.sin(2 * Math.PI * 60 * (i / note.sampleRate)) +
                  0.012 * Math.sin(2 * Math.PI * 120 * (i / note.sampleRate));
      out[i] = note.samples[i] + 0.02 * w + 0.03 * brown + hum;
    }
    const res = streamDetect(wasm, mem, out, note.sampleRate);
    assert.ok(res && res.midi === midi, `MIDI ${midi} failed under heavy noise: got ${res ? res.midi : 'NO_LOCK'}`);
    const drift = Math.abs(1200 * Math.log2(res.pitch / clean.pitch));
    assert.ok(drift <= 3.0, `MIDI ${midi} drifted ${drift.toFixed(2)}c under noise (> ±3.0c)`);
  }
});

await test('keybed thump impulse + mic preamp soft-clipping (tanh overdrive)', () => {
  const rand = makePrng(0x99887766);
  const out = new Float32Array(A4.samples.length);
  for (let i = 0; i < out.length; i++) {
    const thump = i < 2000 ? 0.45 * Math.exp(-i / 350) * (rand() * 0.5 + 0.5 * Math.sin(2 * Math.PI * 95 * i / 44100)) : 0;
    out[i] = Math.tanh((A4.samples[i] + thump) * 3.0) * 0.85;
  }
  const clean = streamDetect(wasm, mem, A4.samples, A4.sampleRate);
  const res = streamDetect(wasm, mem, out, A4.sampleRate);
  assert.ok(res && res.midi === 69, `clipped+thump A4 expected MIDI 69, got ${res ? res.midi : 'NO_LOCK'}`);
  assert.ok(Math.abs(1200 * Math.log2(res.pitch / clean.pitch)) <= 2.5);
});

console.log(`\n=== Acoustic Stress Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
