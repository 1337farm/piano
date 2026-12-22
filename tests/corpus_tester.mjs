#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Standalone multi-piano corpus accuracy tester for Maestro Piano Tuner (engine.wasm).
//
// Usage:
//   node tests/corpus_tester.mjs
//   node tests/corpus_tester.mjs --dir tests/samples
//   node tests/corpus_tester.mjs --dir tests/corpus --report corpus_report.json --min-accuracy 95

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    dir: path.join(ROOT, 'tests', 'corpus'),
    wasm: path.join(ROOT, 'engine.wasm'),
    tolCents: 70,
    report: null,
    minAccuracy: 0,
    verbose: false,
    mode: 'modal',
    boost: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === '--wasm' && argv[i + 1]) opts.wasm = path.resolve(argv[++i]);
    else if (a === '--tol-cents' && argv[i + 1]) opts.tolCents = Math.max(5, parseFloat(argv[++i]) || 70);
    else if (a === '--report' && argv[i + 1]) opts.report = path.resolve(argv[++i]);
    else if (a === '--min-accuracy' && argv[i + 1]) opts.minAccuracy = Math.max(0, parseFloat(argv[++i]) || 0);
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--boost') opts.boost = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node tests/corpus_tester.mjs [options]
  --dir path          Corpus root containing pack subdirectories of .wav files (default: tests/corpus)
  --wasm path         Path to compiled engine.wasm (default: engine.wasm)
  --tol-cents N       Physical pitch tolerance in cents when MIDI straddles boundary (default: 70)
  --report file.json  Write structured JSON benchmark report
  --min-accuracy PCT  Exit non-zero if overall accuracy falls below PCT (0–100)
  --verbose           Print every individual sample result`);
      process.exit(0);
    }
  }
  return opts;
}

const NOTE_MAP = {
  C: 0, Cs: 1, Db: 1, D: 2, Ds: 3, Eb: 3, E: 4, F: 5,
  Fs: 6, Gb: 6, G: 7, Gs: 8, Ab: 8, A: 9, As: 10, Bb: 10, B: 11,
};

// Supports filenames from Salamander, Kawai Upright, UIowa Steinway, Meta Open Sound, Splendid Grand, etc.
export function parseNoteFromFilename(filename, packName = '') {
  const stem = path.basename(filename, path.extname(filename));
  const midiMatch = stem.match(/^S-Upright[_\s]+(\d{2,3})$/i);
  if (midiMatch) {
    const midi = parseInt(midiMatch[1], 10);
    if (midi >= 21 && midi <= 108) {
      const NAMES = ['C', 'Cs', 'D', 'Ds', 'E', 'F', 'Fs', 'G', 'Gs', 'A', 'As', 'B'];
      const oct = Math.floor(midi / 12) - 1;
      return { note: `${NAMES[midi % 12]}${oct}`, midi, hz: 440 * Math.pow(2, (midi - 69) / 12) };
    }
  }
  const patterns = [
    /^([A-G][sb#]?)([0-8])(?:v[HL]|_.*)?$/i,                     // A4, Ds4_v01, A0vH, C4_pp
    /^INSPiano_Vel\d+_([A-G][sb#]?)([0-8])_\d+$/i,              // INSPiano_Vel03_A4_01
    /^(?:PP|MP|MF|FF)[_\s]+([A-G][sb#]?)([0-8])$/i,             // FF_As4, PP_C4
    /(?:^|[_\-.])([A-G][sb#]?)([0-8])(?:$|[_\-.])/i,            // generic token
  ];

  for (const re of patterns) {
    const m = stem.match(re);
    if (!m) continue;
    let letter = m[1][0].toUpperCase();
    let acc = m[1].slice(1).toLowerCase().replace('#', 's');
    const key = letter + acc;
    if (!(key in NOTE_MAP)) continue;
    // AKAI Splendid Grand uses C3 = middle C (MIDI 60) octave numbering instead of scientific C4 = 60.
    const octaveOffset = packName === 'splendid_grand' ? 1 : 0;
    const octave = parseInt(m[2], 10) + octaveOffset;
    const midi = (octave + 1) * 12 + NOTE_MAP[key];
    if (midi >= 21 && midi <= 108) {
      return { note: `${key}${octave}`, midi, hz: 440 * Math.pow(2, (midi - 69) / 12) };
    }
  }
  return null;
}

function getRegister(midi) {
  if (midi <= 35) return 'Sub-Bass (A0-B1)';
  if (midi <= 47) return 'Bass (C2-B2)';
  if (midi <= 59) return 'Tenor (C3-B3)';
  if (midi <= 71) return 'Mid (C4-B4)';
  if (midi <= 83) return 'High (C5-B5)';
  return 'Treble (C6-C8)';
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

function streamThroughEngine(wasm, mem, samples, sampleRate, mode = 'modal') {
  wasm.init();
  wasm.set_sample_rate(sampleRate);
  wasm.set_ref_pitch(440.0);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);

  let peakRms = 0;
  if (mode === 'sustain' || mode === 'clean') {
    for (let p = 0; p + 2048 <= samples.length; p += 2048) {
      let e = 0;
      for (let i = 0; i < 2048; i++) { const v = samples[p + i]; e += v * v; }
      const r = Math.sqrt(e / 2048);
      if (r > peakRms) peakRms = r;
    }
  }
  const sustainFloor = peakRms * Math.pow(10, -24 / 20);

  let head = 0;
  let winE = 0;
  let winN = 0;
  const minPos = 16384;
  const votes = new Map(); // midi -> { count, best }
  for (let pos = 0; pos < samples.length; pos += 128) {
    const end = Math.min(pos + 128, samples.length);
    for (let i = pos; i < end; i++) {
      const v = samples[i];
      ring[head] = v;
      head = (head + 1) & 65535;
      winE += v * v;
      winN++;
    }
    if (pos >= minPos && pos % 2048 === 0) {
      const rms = winN > 0 ? Math.sqrt(winE / winN) : 0;
      winE = 0; winN = 0;
      const activeOk = mode !== 'sustain' || rms >= sustainFloor || pos <= 28672;
      const status = wasm.process_audio(head);
      const sf = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      const si = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
      if (activeOk && status >= 2 && sf[0] > 0) {
        const midi = si[3];
        const entry = votes.get(midi) || { count: 0, best: null };
        const isRumbleTail = mode === 'clean' && rms < peakRms * Math.pow(10, -20 / 20) && sf[0] < 52.0;
        if (isRumbleTail) continue;
        entry.count += mode === 'energy' ? (rms + 1e-6) : 1;
        if (!entry.best || sf[4] > entry.best.snr) {
          entry.best = { pitch: sf[0], cents: sf[1], midi, snr: sf[4], b: sf[5] };
        }
        votes.set(midi, entry);
      }
    }
  }
  let winner = null;
  for (const entry of votes.values()) {
    if (!winner || entry.count > winner.count || (entry.count === winner.count && entry.best.snr > winner.best.snr)) {
      winner = entry;
    }
  }
  return winner ? winner.best : null;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const wasmBytes = await fs.readFile(opts.wasm);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const wasm = instance.exports;
  const mem = wasm.memory;

  let entries;
  try {
    entries = await fs.readdir(opts.dir, { withFileTypes: true });
  } catch {
    console.error(`Corpus directory not found: ${opts.dir}\nRun "npm run fetch:corpus" first or pass --dir tests/samples.`);
    process.exit(1);
  }

  const packs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  if (packs.length === 0) {
    console.error(`No pack subdirectories found in ${opts.dir}`);
    process.exit(1);
  }

  console.log(`=== Maestro Corpus Accuracy Tester ===`);
  console.log(`Directory: ${opts.dir}`);
  console.log(`Tolerance: exact MIDI OR ±${opts.tolCents}c physical pitch\n`);

  const report = {
    dir: opts.dir,
    tolCents: opts.tolCents,
    timestamp: new Date().toISOString(),
    packs: {},
    registers: {},
    overall: { total: 0, exactMidi: 0, withinTol: 0, noLock: 0, medianAbsCents: 0, p95AbsCents: 0 },
  };

  const allAbsErrs = [];
  const registerStats = new Map();

  for (const pack of packs) {
    const pDir = path.join(opts.dir, pack);
    const files = (await fs.readdir(pDir)).filter((f) => f.toLowerCase().endsWith('.wav')).sort();
    let total = 0;
    let exactMidi = 0;
    let withinTol = 0;
    let noLock = 0;
    const absErrs = [];
    const misses = [];

    for (const file of files) {
      const target = parseNoteFromFilename(file, pack);
      if (!target) {
        if (opts.verbose) console.log(`  [SKIP] ${pack}/${file} (unrecognized note name)`);
        continue;
      }
      total++;
      const { sampleRate, samples } = loadWav(await fs.readFile(path.join(pDir, file)));
      let procSamples = samples;
      if (opts.boost) {
        let peak = 0;
        for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
        if (peak > 1e-6 && peak < 0.5) {
          const gain = Math.min(0.5 / peak, Math.pow(10, 42 / 20));
          procSamples = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i++) procSamples[i] = samples[i] * gain;
        }
      }
      const best = streamThroughEngine(wasm, mem, procSamples, sampleRate, opts.mode);
      const reg = getRegister(target.midi);
      const rs = registerStats.get(reg) || { total: 0, hits: 0 };
      rs.total++;

      if (!best) {
        noLock++;
        misses.push({ file, expected: target.note, got: 'NO_LOCK', errCents: null });
        if (opts.verbose) console.log(`  [MISS] ${pack}/${file} -> NO_LOCK`);
      } else {
        const errCents = 1200 * Math.log2(best.pitch / target.hz);
        const absErr = Math.abs(errCents);
        const isExact = best.midi === target.midi;
        const isHit = isExact || absErr <= opts.tolCents;
        if (isExact) exactMidi++;
        if (isHit) {
          withinTol++;
          rs.hits++;
          absErrs.push(absErr);
          allAbsErrs.push(absErr);
          if (opts.verbose) {
            console.log(`  [OK  ] ${pack}/${file} -> ${best.pitch.toFixed(1)} Hz (${errCents >= 0 ? '+' : ''}${errCents.toFixed(1)}c, B=${best.b.toFixed(5)})`);
          }
        } else {
          misses.push({ file, expected: target.note, got: `m${best.midi} (${best.pitch.toFixed(1)}Hz)`, errCents: Number(errCents.toFixed(1)) });
          if (opts.verbose) {
            console.log(`  [MISS] ${pack}/${file} -> m${best.midi} ${best.pitch.toFixed(1)} Hz (${errCents.toFixed(1)}c)`);
          }
        }
      }
      registerStats.set(reg, rs);
    }

    absErrs.sort((a, b) => a - b);
    const pct = total > 0 ? (withinTol / total) * 100 : 0;
    const med = percentile(absErrs, 50);
    const p95 = percentile(absErrs, 95);
    console.log(
      `  ${pack.padEnd(16)} ${String(withinTol).padStart(3)}/${String(total).padStart(3)} (${pct.toFixed(1).padStart(5)}%) | exact MIDI: ${exactMidi}/${total} | med ${med.toFixed(1)}c | p95 ${p95.toFixed(1)}c`
    );
    if (misses.length > 0) {
      console.log(`    Misses (${misses.length}): ${misses.slice(0, 8).map((m) => `${m.file}->${m.got}`).join(', ')}${misses.length > 8 ? ' ...' : ''}`);
    }

    report.packs[pack] = { total, exactMidi, withinTol, noLock, accuracyPct: Number(pct.toFixed(2)), medianAbsCents: Number(med.toFixed(2)), p95AbsCents: Number(p95.toFixed(2)), misses };
    report.overall.total += total;
    report.overall.exactMidi += exactMidi;
    report.overall.withinTol += withinTol;
    report.overall.noLock += noLock;
  }

  allAbsErrs.sort((a, b) => a - b);
  const overallPct = report.overall.total > 0 ? (report.overall.withinTol / report.overall.total) * 100 : 0;
  report.overall.accuracyPct = Number(overallPct.toFixed(2));
  report.overall.medianAbsCents = Number(percentile(allAbsErrs, 50).toFixed(2));
  report.overall.p95AbsCents = Number(percentile(allAbsErrs, 95).toFixed(2));

  console.log('\nBy Register:');
  const regOrder = ['Sub-Bass (A0-B1)', 'Bass (C2-B2)', 'Tenor (C3-B3)', 'Mid (C4-B4)', 'High (C5-B5)', 'Treble (C6-C8)'];
  for (const reg of regOrder) {
    const rs = registerStats.get(reg);
    if (!rs) continue;
    const pct = (rs.hits / rs.total) * 100;
    report.registers[reg] = { hits: rs.hits, total: rs.total, accuracyPct: Number(pct.toFixed(2)) };
    console.log(`  ${reg.padEnd(20)} ${String(rs.hits).padStart(3)}/${String(rs.total).padStart(3)} (${pct.toFixed(1).padStart(5)}%)`);
  }

  console.log(
    `\nOVERALL: ${report.overall.withinTol}/${report.overall.total} (${overallPct.toFixed(1)}%) | exact MIDI: ${report.overall.exactMidi}/${report.overall.total} | median |err|: ${report.overall.medianAbsCents}c | p95 |err|: ${report.overall.p95AbsCents}c`
  );

  if (opts.report) {
    await fs.writeFile(opts.report, JSON.stringify(report, null, 2) + '\n');
    console.log(`Report saved: ${opts.report}`);
  }

  if (opts.minAccuracy > 0 && overallPct < opts.minAccuracy) {
    console.error(`\nAccuracy ${overallPct.toFixed(1)}% is below required --min-accuracy ${opts.minAccuracy}%`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
