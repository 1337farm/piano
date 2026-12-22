#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Seeded randomized acoustic augmentation stress suite across all real piano recordings.
//
// Usage:
//   node tests/augment_stress.test.mjs
//   node tests/augment_stress.test.mjs --trials 300 --seed 1337 --verbose

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNoteFromFilename } from './corpus_tester.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    dir: path.join(ROOT, 'tests', 'corpus'),
    wasm: path.join(ROOT, 'engine.wasm'),
    trials: 200,
    seed: 0xC0FFEE42,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === '--wasm' && argv[i + 1]) opts.wasm = path.resolve(argv[++i]);
    else if (a === '--trials' && argv[i + 1]) opts.trials = Math.max(10, parseInt(argv[++i], 10) || 200);
    else if (a === '--seed' && argv[i + 1]) opts.seed = (parseInt(argv[++i], 10) >>> 0) || 0xC0FFEE42;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
  }
  return opts;
}

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function randRange(rand, lo, hi) {
  return lo + (hi - lo) * rand();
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
    offset += 8 + size;
  }
  const n = Math.floor(Math.min(dataSize, buf.length - dataOffset) / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  return { samples, sampleRate };
}

function pitchShift(samples, cents) {
  const ratio = Math.pow(2, cents / 1200);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    if (i0 + 1 >= samples.length) break;
    const frac = src - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i0 + 1] * frac;
  }
  return out;
}

function dbToLin(db) {
  return Math.pow(10, db / 20);
}

function getRegister(midi) {
  if (midi <= 35) return 'Sub-Bass (A0-B1)';
  if (midi <= 47) return 'Bass (C2-B2)';
  if (midi <= 59) return 'Tenor (C3-B3)';
  if (midi <= 71) return 'Mid (C4-B4)';
  if (midi <= 83) return 'High (C5-B5)';
  return 'Treble (C6-C8)';
}

function streamDetectEnergyWeighted(wasm, mem, samples, sampleRate) {
  wasm.init();
  wasm.set_sample_rate(sampleRate);
  wasm.set_ref_pitch(440.0);
  wasm.set_noise_params(0.0, 0.0, 0.0);
  wasm.set_transient_params(0.0, 0.0);
  for (let pc = 0; pc < 12; pc++) wasm.set_temperament_offset(pc, 0.0);

  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);
  const hop = 2048;
  let head = 0;
  const maxSamples = Math.min(samples.length, Math.floor(sampleRate * 3.0));
  const votes = new Map();

  for (let pos = 0; pos + hop <= maxSamples; pos += hop) {
    let e = 0;
    for (let i = 0; i < hop; i++) {
      const v = samples[pos + i];
      ring[head] = v;
      head = (head + 1) & 65535;
      e += v * v;
    }
    const rms = Math.sqrt(e / hop);
    const status = wasm.process_audio(head);
    if (pos >= 16384 && status >= 2) {
      const sf = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      const si = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      if (sf[0] > 0) {
        const midi = si[3];
        const entry = votes.get(midi) || { weight: 0, best: null };
        entry.weight += rms + 1e-6;
        if (!entry.best || sf[4] > entry.best.snr) {
          entry.best = { pitch: sf[0], cents: sf[1], midi, snr: sf[4], b: sf[5] };
        }
        votes.set(midi, entry);
      }
    }
  }
  let winner = null;
  for (const entry of votes.values()) {
    if (!winner || entry.weight > winner.weight) winner = entry;
  }
  return winner ? winner.best : null;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function applyAugmentation(kind, samples, sampleRate, rand) {
  const out = new Float32Array(samples.length);
  if (kind === 'room_noise') {
    const wAmp = dbToLin(randRange(rand, -38, -26));
    const bAmp = dbToLin(randRange(rand, -34, -22));
    let brown = 0;
    for (let i = 0; i < out.length; i++) {
      const w = rand() * 2 - 1;
      brown = Math.max(-1, Math.min(1, brown * 0.96 + w * 0.04));
      out[i] = samples[i] + wAmp * w + bAmp * brown;
    }
    return { pcm: out, pitchShiftCents: 0, info: `w=${(20*Math.log10(wAmp)).toFixed(0)}dB b=${(20*Math.log10(bAmp)).toFixed(0)}dB` };
  }
  if (kind === 'ac_hum') {
    const humHz = rand() < 0.5 ? 50 : 60;
    const hAmp = dbToLin(randRange(rand, -38, -28));
    const ph1 = randRange(rand, 0, Math.PI * 2);
    const ph2 = randRange(rand, 0, Math.PI * 2);
    for (let i = 0; i < out.length; i++) {
      const t = i / sampleRate;
      const hum = hAmp * (Math.sin(2 * Math.PI * humHz * t + ph1) + 0.5 * Math.sin(4 * Math.PI * humHz * t + ph2));
      out[i] = samples[i] + hum;
    }
    return { pcm: out, pitchShiftCents: 0, info: `${humHz}Hz @ ${(20*Math.log10(hAmp)).toFixed(0)}dB` };
  }
  if (kind === 'sister_octave') {
    const oct = rand() < 0.5 ? 1200 : -1200;
    const sAmp = dbToLin(randRange(rand, -22, -14));
    const sis = pitchShift(samples, oct);
    for (let i = 0; i < out.length; i++) out[i] = samples[i] + sAmp * sis[i];
    return { pcm: out, pitchShiftCents: 0, info: `${oct > 0 ? '+12st' : '-12st'} @ ${(20*Math.log10(sAmp)).toFixed(0)}dB` };
  }
  if (kind === 'sister_bleed') {
    const st = [700, 100, -100][Math.floor(rand() * 3)];
    const sAmp = dbToLin(randRange(rand, -24, -16));
    const sis = pitchShift(samples, st);
    for (let i = 0; i < out.length; i++) out[i] = samples[i] + sAmp * sis[i];
    return { pcm: out, pitchShiftCents: 0, info: `${st / 100 > 0 ? '+' : ''}${st / 100}st @ ${(20*Math.log10(sAmp)).toFixed(0)}dB` };
  }
  if (kind === 'detune_unison') {
    const shift = randRange(rand, -38, 38);
    const beat = randRange(rand, 1.5, 3.0);
    const main = pitchShift(samples, shift);
    const s1 = pitchShift(samples, shift - beat);
    const s2 = pitchShift(samples, shift + beat);
    for (let i = 0; i < out.length; i++) out[i] = (main[i] + s1[i] + s2[i]) / 3;
    return { pcm: out, pitchShiftCents: shift, info: `${shift >= 0 ? '+' : ''}${shift.toFixed(1)}c ±${beat.toFixed(1)}c` };
  }
  // thump_and_clip
  const drive = randRange(rand, 1.8, 3.2);
  const thumpAmp = randRange(rand, 0.25, 0.45);
  for (let i = 0; i < out.length; i++) {
    const thump = i < 2000 ? thumpAmp * Math.exp(-i / 350) * ((rand() * 2 - 1) * 0.4 + 0.6 * Math.sin(2 * Math.PI * 95 * i / sampleRate)) : 0;
    out[i] = Math.tanh((samples[i] + thump) * drive) * 0.85;
  }
  return { pcm: out, pitchShiftCents: 0, info: `drive=${drive.toFixed(1)}x thump=${thumpAmp.toFixed(2)}` };
}

const KINDS = ['room_noise', 'ac_hum', 'sister_octave', 'sister_bleed', 'detune_unison', 'thump_and_clip'];

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const wasmBytes = await fs.readFile(opts.wasm);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const wasm = instance.exports;
  const mem = wasm.memory;

  // Gather candidate real WAV files across all packs
  const entries = await fs.readdir(opts.dir, { withFileTypes: true });
  const packs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const candidates = [];
  for (const pack of packs) {
    const pDir = path.join(opts.dir, pack);
    const files = (await fs.readdir(pDir)).filter((f) => f.toLowerCase().endsWith('.wav')).sort();
    for (const file of files) {
      const target = parseNoteFromFilename(file, pack);
      if (!target) continue;
      candidates.push({ pack, file, fullPath: path.join(pDir, file), target });
    }
  }

  const rand = makePrng(opts.seed);
  console.log(`=== Maestro Randomized Acoustic Augmentation Suite ===`);
  console.log(`Pool: ${candidates.length} real WAVs across ${packs.length} pianos | Trials: ${opts.trials} | Seed: 0x${opts.seed.toString(16).toUpperCase()}\n`);

  const byKind = new Map();
  const byReg = new Map();
  const allDrifts = [];
  const failures = [];
  let passed = 0;
  let total = 0;
  let attempts = 0;

  while (total < opts.trials && attempts < opts.trials * 3) {
    attempts++;
    const pick = candidates[Math.floor(rand() * candidates.length)];
    const buf = await fs.readFile(pick.fullPath);
    const { samples, sampleRate } = loadWav(buf);
    if (samples.length < 24576) continue;

    // Require clean baseline lock on exact MIDI so we measure perturbation degradation cleanly
    const clean = streamDetectEnergyWeighted(wasm, mem, samples, sampleRate);
    if (!clean || clean.midi !== pick.target.midi) continue;

    const kind = KINDS[total % KINDS.length];
    const aug = applyAugmentation(kind, samples, sampleRate, rand);
    const res = streamDetectEnergyWeighted(wasm, mem, aug.pcm, sampleRate);
    const expectedPitch = clean.pitch * Math.pow(2, aug.pitchShiftCents / 1200);
    const drift = res ? Math.abs(1200 * Math.log2(res.pitch / expectedPitch)) : null;
    const ok = Boolean(res && res.midi === pick.target.midi && drift <= 8.0) ||
               Boolean(res && Math.abs(res.midi - pick.target.midi) <= 1 && drift <= 8.0);

    total++;
    const reg = getRegister(pick.target.midi);
    const ks = byKind.get(kind) || { total: 0, pass: 0, drifts: [] };
    ks.total++;
    const rs = byReg.get(reg) || { total: 0, pass: 0 };
    rs.total++;

    if (ok) {
      passed++;
      ks.pass++;
      rs.pass++;
      ks.drifts.push(drift);
      allDrifts.push(drift);
    } else {
      failures.push({
        trial: total,
        kind,
        pack: pick.pack,
        file: pick.file,
        midi: pick.target.midi,
        info: aug.info,
        got: res ? `m${res.midi} (${res.pitch.toFixed(1)}Hz, drift=${drift.toFixed(1)}c)` : 'NO_LOCK',
      });
    }
    byKind.set(kind, ks);
    byReg.set(reg, rs);
    if (opts.verbose && !ok) {
      console.log(`  [FAIL] #${total} ${kind} ${pick.pack}/${pick.file} (${aug.info}) -> ${res ? `m${res.midi}` : 'NO_LOCK'}`);
    }
  }

  console.log('By Perturbation:');
  for (const kind of KINDS) {
    const ks = byKind.get(kind) || { total: 0, pass: 0, drifts: [] };
    ks.drifts.sort((a, b) => a - b);
    const pct = ks.total ? ((100 * ks.pass) / ks.total).toFixed(1) : '0.0';
    console.log(`  ${kind.padEnd(18)} ${String(ks.pass).padStart(3)}/${String(ks.total).padStart(3)} (${pct.padStart(5)}%) | med drift ${percentile(ks.drifts, 50).toFixed(2)}c | p95 ${percentile(ks.drifts, 95).toFixed(2)}c`);
  }

  console.log('\nBy Register:');
  for (const reg of ['Sub-Bass (A0-B1)', 'Bass (C2-B2)', 'Tenor (C3-B3)', 'Mid (C4-B4)', 'High (C5-B5)', 'Treble (C6-C8)']) {
    const rs = byReg.get(reg) || { total: 0, pass: 0 };
    const pct = rs.total ? ((100 * rs.pass) / rs.total).toFixed(1) : '0.0';
    console.log(`  ${reg.padEnd(18)} ${String(rs.pass).padStart(3)}/${String(rs.total).padStart(3)} (${pct.padStart(5)}%)`);
  }

  allDrifts.sort((a, b) => a - b);
  const overallPct = total ? ((100 * passed) / total).toFixed(1) : '0.0';
  console.log(`\nOVERALL AUGMENTED: ${passed}/${total} (${overallPct}%) | median drift: ${percentile(allDrifts, 50).toFixed(2)}c | p95 drift: ${percentile(allDrifts, 95).toFixed(2)}c`);

  if (failures.length > 0) {
    console.log(`\nSample Failures (showing up to 12 of ${failures.length}):`);
    for (const f of failures.slice(0, 12)) {
      console.log(`  #${f.trial} [${f.kind}] ${f.pack}/${f.file} (m${f.midi}, ${f.info}) -> ${f.got}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
