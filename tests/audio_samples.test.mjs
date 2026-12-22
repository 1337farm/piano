// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SAMPLES_DIR = path.join(__dirname, 'samples');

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

const NOTE_MAP = {
  C: 0, Cs: 1, Db: 1, D: 2, Ds: 3, Eb: 3, E: 4, F: 5,
  Fs: 6, Gb: 6, G: 7, Gs: 8, Ab: 8, A: 9, As: 10, Bb: 10, B: 11,
};

function noteToMidi(name) {
  const m = name.match(/^([A-G][sb]?)(-?\d)$/);
  if (!m) throw new Error(`Invalid note name: ${name}`);
  return (parseInt(m[2], 10) + 1) * 12 + NOTE_MAP[m[1]];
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
  const numSamples = Math.floor(dataSize / 2);
  const samples = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768.0;
  }
  return { sampleRate, samples };
}

function pitchShiftSamples(samples, cents) {
  const ratio = Math.pow(2, cents / 1200);
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const frac = srcIdx - i0;
    const s0 = samples[i0] || 0;
    const s1 = samples[i0 + 1] || 0;
    out[i] = s0 + frac * (s1 - s0);
  }
  return out;
}

function streamThroughEngine(wasm, mem, samples, sampleRate = 44100) {
  wasm.init();
  wasm.set_sample_rate(sampleRate);
  wasm.set_ref_pitch(440.0);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);

  let head = 0;
  let best = null;
  const pllHistory = [];

  for (let pos = 0; pos < samples.length; pos += 128) {
    const end = Math.min(pos + 128, samples.length);
    for (let i = pos; i < end; i++) {
      ring[head] = samples[i];
      head = (head + 1) & 65535;
    }
    if (pos >= 16384 && pos % 2048 === 0) {
      const status = wasm.process_audio(head);
      const sf = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      const si = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      if (status >= 2 && sf[0] > 0) {
        pllHistory.push([sf[8], sf[9]]);
        if (!best || sf[4] > best.snr) {
          best = {
            pitch: sf[0],
            cents: sf[1],
            conf: sf[2],
            midi: si[3],
            snr: sf[4],
            b: sf[5],
            status,
            pllRe: sf[8],
            pllIm: sf[9],
          };
        }
      }
    }
  }
  return { best, pllHistory };
}

console.log('=== Maestro Piano Tuner — Multi-Piano Real Audio Processing Suite ===\n');

const wasmBytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
const mem = wasm.memory;

const PIANO_PACKS = [
  { dir: 'salamander', label: 'Salamander Grand Piano (Yamaha C5 Concert Grand, 30 notes)', minHits: 30, maxCentsTol: 100 },
  { dir: 'kawai_upright', label: 'FreePats Kawai Upright Piano (Living-Room Upright, 38 notes)', minHits: 38, maxCentsTol: 100 },
  { dir: 'steinway_b', label: 'UIowa Steinway & Sons Model B (6\'11" Parlor Grand, 15 notes)', minHits: 15, maxCentsTol: 70 },
  { dir: 'meta_piano', label: 'Meta Open Sound Studio Piano (CC0, 16 notes)', minHits: 16, maxCentsTol: 100 },
];

const salamanderMeasured = new Map();

for (const pack of PIANO_PACKS) {
  await test(`${pack.label}`, async () => {
    const dir = path.join(SAMPLES_DIR, pack.dir);
    const files = (await fs.readdir(dir))
      .filter((f) => f.endsWith('.wav'))
      .sort((a, b) => noteToMidi(a.slice(0, -4)) - noteToMidi(b.slice(0, -4)));

    let hits = 0;
    const misses = [];
    for (const file of files) {
      const name = file.slice(0, -4);
      const expectedMidi = noteToMidi(name);
      const expectedHz = 440 * Math.pow(2, (expectedMidi - 69) / 12);
      const { sampleRate, samples } = loadWav(await fs.readFile(path.join(dir, file)));
      const { best } = streamThroughEngine(wasm, mem, samples, sampleRate);
      if (pack.dir === 'salamander' && best) salamanderMeasured.set(name, best);

      const errCents = best ? 1200 * Math.log2(best.pitch / expectedHz) : NaN;
      // Count hit if exact MIDI OR within maxCentsTol (e.g. UIowa Steinway B A7/C8 are physically recorded ~56c flat)
      if (best && (best.midi === expectedMidi || Math.abs(errCents) <= pack.maxCentsTol)) {
        hits++;
      } else {
        misses.push(`${name}->${best ? `${best.pitch.toFixed(1)}Hz (${errCents.toFixed(0)}c)` : 'NO_LOCK'}`);
      }
    }
    console.log(`         Accuracy: ${hits}/${files.length} (${((hits / files.length) * 100).toFixed(1)}%)${misses.length ? ` | Misses: ${misses.join(', ')}` : ''}`);
    assert.ok(hits >= pack.minHits, `${pack.dir}: expected >= ${pack.minHits}/${files.length}, got ${hits}`);
  });
}

await test('real piano inharmonicity (B) follows physical treble climb and bass-break curve', () => {
  const bA0 = salamanderMeasured.get('A0').b;
  const bC2 = salamanderMeasured.get('C2').b;
  const bA2 = salamanderMeasured.get('A2').b;
  const bA4 = salamanderMeasured.get('A4').b;
  const bA6 = salamanderMeasured.get('A6').b;

  assert.ok(bA0 > 0 && bC2 > 0 && bA2 > 0 && bA4 > 0 && bA6 > 0, 'all bass/mid/treble B values must be > 0');
  assert.ok(bA0 > bC2, `wound bass A0 B (${bA0}) should exceed tenor-break C2 B (${bC2})`);
  assert.ok(bA4 > bA2, `A4 B (${bA4}) should exceed A2 B (${bA2})`);
  assert.ok(bA6 > bA4, `A6 B (${bA6}) should exceed A4 B (${bA4})`);
});

await test('measured real-piano B values generate physically valid Railsback stretch curve', () => {
  wasm.init();
  wasm.set_ref_pitch(440.0);
  for (const [name, data] of salamanderMeasured.entries()) {
    if (data.b > 0) wasm.set_b_value(noteToMidi(name), data.b);
  }
  wasm.calculate_optimal_curve();
  const stretch = new Float32Array(mem.buffer, wasm.get_ptr_stretch(), 128);
  assert.ok(stretch[21] < -3.5, `A0 bass stretch should be flat (<-3.5c), got ${stretch[21].toFixed(2)}c`);
  assert.ok(Math.abs(stretch[69]) < 1.0, `A4 anchor stretch should be ~0c, got ${stretch[69].toFixed(2)}c`);
  assert.ok(stretch[105] > 10.0, `A7 treble stretch should be sharp (>+10c), got ${stretch[105].toFixed(2)}c`);
});

await test('detuned real A4.wav (+15c sharp & -20c flat) measured within ±1.5 cents', async () => {
  const buf = await fs.readFile(path.join(SAMPLES_DIR, 'salamander', 'A4.wav'));
  const { sampleRate, samples } = loadWav(buf);
  const base = streamThroughEngine(wasm, mem, samples, sampleRate).best;

  const sharp = streamThroughEngine(wasm, mem, pitchShiftSamples(samples, 15.0), sampleRate).best;
  const sharpDelta = 1200 * Math.log2(sharp.pitch / base.pitch);
  assert.ok(Math.abs(sharpDelta - 15.0) <= 1.5, `+15c shift measured ${sharpDelta.toFixed(2)}c`);

  const flat = streamThroughEngine(wasm, mem, pitchShiftSamples(samples, -20.0), sampleRate).best;
  const flatDelta = 1200 * Math.log2(flat.pitch / base.pitch);
  assert.ok(Math.abs(flatDelta - -20.0) <= 1.5, `-20c shift measured ${flatDelta.toFixed(2)}c`);
});

await test('noisy room resilience: real C4.wav & A4.wav with -30 dB noise + 60 Hz AC hum', async () => {
  let seed = 0x1337BEEF;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xFFFFFFFF) * 2 - 1;
  };

  for (const [name, expectedMidi] of [['C4', 60], ['A4', 69]]) {
    const buf = await fs.readFile(path.join(SAMPLES_DIR, 'salamander', `${name}.wav`));
    const { sampleRate, samples } = loadWav(buf);
    const clean = streamThroughEngine(wasm, mem, samples, sampleRate).best;

    const noisy = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      noisy[i] = samples[i] + 0.015 * Math.sin(2 * Math.PI * 60.0 * (i / sampleRate)) + 0.01 * nextRand();
    }
    const res = streamThroughEngine(wasm, mem, noisy, sampleRate).best;
    assert.ok(res && res.midi === expectedMidi, `${name}: wrong MIDI under noise`);
    const driftCents = Math.abs(1200 * Math.log2(res.pitch / clean.pitch));
    assert.ok(driftCents <= 2.0, `${name}: noise drift ${driftCents.toFixed(2)}c exceeded ±2.0c`);
  }
});

await test('software PLL strobe rotates smoothly on unit circle for detuned real A4.wav', async () => {
  const buf = await fs.readFile(path.join(SAMPLES_DIR, 'salamander', 'A4.wav'));
  const { sampleRate, samples } = loadWav(buf);
  const { pllHistory } = streamThroughEngine(wasm, mem, pitchShiftSamples(samples, 15.0), sampleRate);

  assert.ok(pllHistory.length >= 4, `expected >= 4 locked PLL frames, got ${pllHistory.length}`);
  let phaseChanged = false;
  for (let i = 0; i < pllHistory.length; i++) {
    const [re, im] = pllHistory[i];
    assert.ok(Math.abs(Math.hypot(re, im) - 1.0) < 1e-3, 'PLL vector must lie on unit circle');
    if (i > 0 && Math.abs(re - pllHistory[i - 1][0]) > 1e-3) phaseChanged = true;
  }
  assert.ok(phaseChanged, 'PLL strobe phase must rotate across consecutive frames when detuned');
});

console.log(`\n=== Multi-Piano Real Audio Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
