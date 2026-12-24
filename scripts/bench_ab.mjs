// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Alternating A/B benchmark runner comparing engine.wasm (scalar) vs engine.simd.wasm (SIMD128)
// plus decoding & verifying the compile-time packed `rattle_sab_layout` (RSAB v1) custom section.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRAMES = 200;
const ROUNDS = 5;
const HOP = 1024;
const RING = 65536;
const ELEM_BYTES = [1, 1, 2, 2, 4, 4, 4, 8];

function decodeSabDescriptor(mod) {
  const secs = WebAssembly.Module.customSections(mod, 'rattle_sab_layout');
  if (secs.length === 0) return null;
  const dv = new DataView(secs[0]);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'RSAB') throw new Error(`Bad rattle_sab_layout magic: ${magic}`);
  const version = dv.getUint16(4, true);
  const count = dv.getUint16(6, true);
  if (dv.byteLength !== 8 + count * 16) {
    throw new Error(`RSAB v${version} byteLength ${dv.byteLength} != ${8 + count * 16}`);
  }
  let totalBytes = 0;
  for (let i = 0; i < count; i++) {
    const p = 8 + i * 16;
    const byteOffset = dv.getUint32(p + 4, true);
    const len = dv.getUint32(p + 8, true);
    const elemType = dv.getUint8(p + 12);
    const end = byteOffset + len * ELEM_BYTES[elemType];
    if (end > totalBytes) totalBytes = end;
  }
  return { version, count, totalBytes, sectionBytes: secs[0].byteLength };
}

function makeEngine(bytes) {
  const mod = new WebAssembly.Module(bytes);
  const sab = decodeSabDescriptor(mod);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  ex.init();
  ex.set_sample_rate(44100);
  ex.calculate_optimal_curve();
  ex.set_hop_samples(HOP);
  const ring = new Float32Array(ex.memory.buffer, ex.get_ptr_ring_buf(), RING);
  // Pre-fill ring with realistic inharmonic A440 piano tone (6 partials)
  const w0 = (2 * Math.PI * 440) / 44100;
  for (let i = 0; i < RING; i++) {
    let s = 0;
    for (let n = 1; n <= 6; n++) {
      s += (0.5 / n) * Math.sin(w0 * n * Math.sqrt(1 + 0.00025 * n * n) * i);
    }
    ring[i] = s;
  }
  return { ex, sab };
}

function benchOne(ex) {
  for (let f = 0; f < 10; f++) ex.process_audio(((f + 1) * HOP) & (RING - 1));
  const t0 = performance.now();
  for (let f = 0; f < FRAMES; f++) ex.process_audio(((f + 11) * HOP) & (RING - 1));
  return (performance.now() - t0) / FRAMES;
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
};

const aBytes = await readFile(path.join(ROOT, 'engine.wasm'));
const bBytes = await readFile(path.join(ROOT, 'engine.simd.wasm'));
const engA = makeEngine(aBytes);
const engB = makeEngine(bBytes);

const timesA = [];
const timesB = [];
for (let r = 0; r < ROUNDS; r++) {
  if (r % 2 === 0) {
    timesA.push(benchOne(engA.ex));
    timesB.push(benchOne(engB.ex));
  } else {
    timesB.push(benchOne(engB.ex));
    timesA.push(benchOne(engA.ex));
  }
}

const medA = median(timesA);
const medB = median(timesB);
const speedup = medA / medB;

console.log('=== Alternating A/B Benchmark (process_audio, 6-partial A440, 200 frames x 5 rounds) ===');
console.log(`  engine.wasm      : ${aBytes.length.toLocaleString()} B | med ${medA.toFixed(4)} ms/frame (${(1000 / medA).toFixed(0)} fps) | runs=[${timesA.map((v) => v.toFixed(4)).join(', ')}]`);
console.log(`  engine.simd.wasm : ${bBytes.length.toLocaleString()} B | med ${medB.toFixed(4)} ms/frame (${(1000 / medB).toFixed(0)} fps) | runs=[${timesB.map((v) => v.toFixed(4)).join(', ')}]`);
console.log(`  SIMD speedup     : ${speedup.toFixed(2)}x`);
if (engA.sab) {
  console.log(`  rattle_sab_layout: RSAB v${engA.sab.version} | ${engA.sab.count} slots | ${engA.sab.totalBytes} B packed (vs 4,096 B sparse = -${((1 - engA.sab.totalBytes / 4096) * 100).toFixed(1)}%) | ${engA.sab.sectionBytes} B custom section`);
}
