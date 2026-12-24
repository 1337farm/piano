// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as audioMod from '../audio.js';
import { Globals as GlobalsRef } from '../state.js';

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
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.stack || err.message}`);
  }
}

console.log('=== Maestro Piano Tuner — Automated Verification Suite ===\n');

// ---------------------------------------------------------------------------
// 1. WASM Core, Memory Layout, Health Check & DSP Physics
// ---------------------------------------------------------------------------
console.log('1. WebAssembly DSP Engine (engine.wasm)');

const wasmBytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
const mem = wasm.memory;

await test('build version is 201 and init() succeeds', () => {
  assert.equal(wasm.get_build_version(), 201);
  wasm.init();
  wasm.set_sample_rate(44100.0);
  wasm.set_ref_pitch(440.0);
});

await test('pointer alignment and non-overlapping memory layout', () => {
  const ptrs = [
    ['fft_mag', wasm.get_ptr_fft_mag()],
    ['noise', wasm.get_ptr_noise()],
    ['stats', wasm.get_ptr_stats()],
    ['harmonics', wasm.get_ptr_harmonics()],
    ['stretch', wasm.get_ptr_stretch()],
    ['ring_buf', wasm.get_ptr_ring_buf()],
    ['health', wasm.get_ptr_health()],
    ['canary', wasm.get_ptr_canary()],
  ];
  for (const [label, ptr] of ptrs) {
    assert.ok(ptr > 0, `${label} pointer must be > 0`);
    assert.equal(ptr % 4, 0, `${label} pointer must be 4-byte aligned`);
  }
  const unique = new Set(ptrs.map(([, p]) => p));
  assert.equal(unique.size, ptrs.length, 'all buffer pointers must be distinct');
});

await test('noise floor initialized to -150 dB and Hann/trig tables bounded', () => {
  const noise = new Float32Array(mem.buffer, wasm.get_ptr_noise(), 16384);
  assert.equal(noise[0], -150.0);
  assert.equal(noise[1000], -150.0);
  assert.equal(noise[16383], -150.0);

  const cosT = new Float32Array(mem.buffer, wasm.get_ptr_cos(), 8193);
  assert.ok(Math.abs(cosT[0] - 1.0) < 1e-5, 'cos[0] ~ 1');
  assert.ok(Math.abs(cosT[8192]) < 1e-5, 'cos[N/4] ~ 0');
  for (let i = 0; i <= 8192; i += 257) {
    assert.ok(cosT[i] >= -1.0001 && cosT[i] <= 1.0001);
  }
});

await test('canary 0xDEADBEEF integrity and health_check() * 2.0 round-trip', () => {
  const canaryView = new Uint32Array(mem.buffer, wasm.get_ptr_canary(), 1);
  assert.equal(canaryView[0], 0xDEADBEEF);

  const healthView = new Float32Array(mem.buffer, wasm.get_ptr_health(), 2);
  healthView[0] = 123.45;
  const ok = wasm.health_check();
  assert.equal(ok, 1, 'health_check() should return 1 when canary is intact');
  assert.ok(Math.abs(healthView[1] - 246.9) < 1e-3, `expected 246.9, got ${healthView[1]}`);
});

await test('prepare_frame() handles ring buffer wrap-around without corruption', () => {
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  for (let i = 0; i < 65536; i++) ring[i] = Math.sin(i * 0.01);
  // Head at 1000 forces wrap across the 65536 boundary when reading 32768 samples directly from ring_buf
  wasm.prepare_frame(1000);
  wasm.process_audio(1000);
  const stats = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  assert.ok(Number.isFinite(stats[0]) && Number.isFinite(stats[1]));
});

await test('zero-buffer and NaN/Infinity/subnormal input scrubbing produces finite stats', () => {
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);
  wasm.process_audio(32768);
  const stats = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  for (let i = 0; i < 12; i++) {
    assert.ok(Number.isFinite(stats[i]), `zero-buffer stats[${i}] must be finite`);
  }

  // Inject NaN, Infinity, -Infinity, and subnormals
  for (let i = 0; i < 32768; i++) {
    if (i % 7 === 0) ring[i] = Number.NaN;
    else if (i % 7 === 1) ring[i] = Number.POSITIVE_INFINITY;
    else if (i % 7 === 2) ring[i] = Number.NEGATIVE_INFINITY;
    else if (i % 7 === 3) ring[i] = 1e-42;
    else ring[i] = Math.sin(i * 0.37) * 5.0;
  }
  wasm.process_audio(32768);
  for (let i = 0; i < 12; i++) {
    assert.ok(Number.isFinite(stats[i]), `chaotic-buffer stats[${i}] must be finite`);
  }
  const canaryView = new Uint32Array(mem.buffer, wasm.get_ptr_canary(), 1);
  assert.equal(canaryView[0], 0xDEADBEEF, 'canary must remain intact after chaotic input');
});

function feedSineAndProcess(freq, targetMidi, sampleRate = 44100.0, harmonics = null) {
  wasm.init();
  wasm.set_sample_rate(sampleRate);
  wasm.set_ref_pitch(440.0);
  wasm.set_noise_params(0.0, 0.0, 0.0, 0.0, 0.0); // disable adaptive noise floor for clean synthetic test
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  ring.fill(0);
  for (let i = 0; i < 32768; i++) {
    const t = i / sampleRate;
    let v = 0;
    if (!harmonics) {
      v = 0.8 * Math.sin(2 * Math.PI * freq * t);
    } else {
      for (const [n, amp, b] of harmonics) {
        const fn = n * freq * Math.sqrt(1 + b * n * n);
        v += amp * Math.sin(2 * Math.PI * fn * t);
      }
    }
    ring[i] = v;
  }
  // Run 2 frames so trackers settle
  wasm.process_audio(32768);
  wasm.process_audio(32768);
  const statsF32 = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  const statsI32 = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  return {
    pitch: statsF32[0],
    cents: statsF32[1],
    confidence: statsF32[2],
    midi: statsI32[3],
    snr: statsF32[4],
    bVal: statsF32[5],
  };
}

await test('pure sine pitch lock across piano range + Singular Harmonic Fallback (B == 0.0)', () => {
  const cases = [
    ['A0', 27.5, 21],
    ['A1', 55.0, 33],
    ['C2', 65.406, 36],
    ['A2', 110.0, 45],
    ['C3', 130.813, 48],
    ['A3', 220.0, 57],
    ['C4', 261.626, 60],
    ['A4', 440.0, 69],
    ['C6', 1046.502, 84],
    ['C8', 4186.009, 108],
  ];
  for (const [name, freq, midi] of cases) {
    const res = feedSineAndProcess(freq, midi);
    const errHz = Math.abs(res.pitch - freq);
    const tolHz = Math.max(0.5, freq * 0.004);
    assert.ok(
      errHz <= tolHz,
      `${name} (${freq} Hz): detected ${res.pitch.toFixed(3)} Hz (err ${errHz.toFixed(3)} > tol ${tolHz.toFixed(3)})`
    );
    assert.equal(res.bVal, 0.0, `${name}: singular harmonic fallback must yield B === 0.0, got ${res.bVal}`);
  }
});

await test('multi-harmonic inharmonic piano string extracts B > 0 accurately', () => {
  const B_TRUE = 0.00035;
  const harmonics = [
    [1, 0.6, B_TRUE],
    [2, 0.45, B_TRUE],
    [3, 0.35, B_TRUE],
    [4, 0.25, B_TRUE],
    [5, 0.15, B_TRUE],
  ];
  const res = feedSineAndProcess(220.0, 57, 44100.0, harmonics);
  assert.ok(Math.abs(res.pitch - 220.0) < 1.0, `A3 pitch expected ~220 Hz, got ${res.pitch}`);
  assert.ok(res.bVal > 0.0001 && res.bVal < 0.001, `expected B near ${B_TRUE}, got ${res.bVal}`);
});

await test('temperament symmetry (+50c / -50c) with zero boundary smoothing dilution + Pure 12th', () => {
  wasm.init();
  const stretch = new Float32Array(mem.buffer, wasm.get_ptr_stretch(), 128);

  // Baseline (0c)
  for (let pc = 0; pc < 12; pc++) wasm.set_temperament_offset(pc, 0.0);
  wasm.set_pure12(0);
  wasm.calculate_optimal_curve();
  const baseC4 = stretch[60];

  // +50c on C (pitch class 0)
  wasm.set_temperament_offset(0, 50.0);
  wasm.calculate_optimal_curve();
  const plusC4 = stretch[60] - baseC4;

  // -50c on C (pitch class 0)
  wasm.set_temperament_offset(0, -50.0);
  wasm.calculate_optimal_curve();
  const minusC4 = stretch[60] - baseC4;

  assert.ok(plusC4 > 45.0, `expected +50c shift > +45c, got ${plusC4.toFixed(3)}`);
  assert.ok(minusC4 < -45.0, `expected -50c shift < -45c, got ${minusC4.toFixed(3)}`);
  assert.ok(
    Math.abs(plusC4 + minusC4) < 0.5,
    `temperament must be symmetric: +50c=${plusC4.toFixed(3)}, -50c=${minusC4.toFixed(3)}`
  );

  // Pure 12th mode
  wasm.set_temperament_offset(0, 0.0);
  wasm.set_pure12(1);
  wasm.calculate_optimal_curve();
  for (let m = 21; m <= 108; m++) {
    assert.ok(Number.isFinite(stretch[m]), `Pure 12th stretch[${m}] must be finite`);
  }
});

// ---------------------------------------------------------------------------
// 2. Storage (storage.js) — FIFO Queue & In-Memory Fallback
// ---------------------------------------------------------------------------
console.log('\n2. Storage Engine (storage.js)');

const { StorageDB, StorageCache } = await import(path.join(ROOT, 'storage.js'));

await test('StorageCache.set -> immediate StorageDB.get preserves FIFO write order', async () => {
  await StorageDB.init();
  StorageCache.set('fifo_race_key', 'first');
  StorageCache.set('fifo_race_key', 'second');
  StorageCache.set('fifo_race_key', 'third');
  const val = await StorageDB.get('fifo_race_key');
  assert.equal(val, 'third');
  assert.equal(StorageCache.get('fifo_race_key'), 'third');
});

await test('virtualized library CRUD (saveProfile, getLibraryMetadata, getProfile, deleteProfile)', async () => {
  const prof = {
    id: 'test_prof_1',
    name: 'Steinway Model D',
    type: 'named',
    date: Date.now(),
    bCurve: new Array(128).fill(0.0002),
    stretch: new Array(128).fill(0),
    lat: 40.9645,
    lon: -76.8844,
  };
  await StorageDB.saveProfile(prof);
  const meta = await StorageDB.getLibraryMetadata();
  const found = meta.find((m) => m.id === 'test_prof_1');
  assert.ok(found, 'saved profile must appear in metadata');
  assert.equal(found.name, 'Steinway Model D');

  const loaded = await StorageDB.getProfile('test_prof_1');
  assert.equal(loaded.id, 'test_prof_1');
  assert.equal(loaded.bCurve.length, 128);

  await StorageDB.deleteProfile('test_prof_1');
  const afterDel = await StorageDB.getProfile('test_prof_1');
  assert.equal(afterDel, null);
});

// ---------------------------------------------------------------------------
// 3. CRM (crm.js) — Dynamic Test API, Haversine, Search, Quota
// ---------------------------------------------------------------------------
console.log('\n3. CRM & Library Manager (crm.js)');

const {
  getDistance,
  formatDistance,
  filterProfiles,
  saveToLibrary,
  __CRM_TEST_API__,
} = await import(path.join(ROOT, 'crm.js'));

await test('__CRM_TEST_API__ resolves StorageDB dynamically without TDZ', () => {
  assert.equal(__CRM_TEST_API__.StorageDB, StorageDB);
});

await test('Haversine getDistance and formatDistance (metric & imperial)', () => {
  assert.equal(getDistance(40.9645, -76.8844, 40.9645, -76.8844), 0);
  const nycToPhl = getDistance(40.7128, -74.006, 39.9526, -75.1652);
  assert.ok(nycToPhl > 125000 && nycToPhl < 135000, `NYC-PHL expected ~130km, got ${nycToPhl}`);

  assert.equal(formatDistance(500, false), '500 m');
  assert.equal(formatDistance(2500, false), '2.5 km');
  assert.ok(formatDistance(1609.34, true).includes('1.0 mi'));
});

await test('filterProfiles supports fuzzy search and -exclusion tokens', () => {
  const profiles = [
    { id: '1', name: 'Yamaha U3 Upright', notes: 'Bright treble' },
    { id: '2', name: 'Steinway B Grand', notes: 'Concert hall' },
    { id: '3', name: 'Yamaha C7 Grand', notes: 'Studio' },
  ];
  const res1 = filterProfiles(profiles, 'yamaha -upright');
  assert.equal(res1.length, 1);
  assert.equal(res1[0].id, '3');

  const res2 = filterProfiles(profiles, 'concert');
  assert.equal(res2.length, 1);
  assert.equal(res2[0].id, '2');
});

await test('saveToLibrary("named") defaults empty name to "Unnamed Piano" and enforces >100 auto quota', async () => {
  const saved = await saveToLibrary('named');
  assert.equal(saved.name, 'Unnamed Piano');
  await StorageDB.deleteProfile(saved.id);

  // Seed 102 auto saves and verify pruning keeps <= 100
  for (let i = 0; i < 102; i++) {
    await StorageDB.saveProfile({
      id: `auto_${i}`,
      name: `Auto ${i}`,
      type: 'auto',
      date: 1000 + i,
    });
  }
  await saveToLibrary('auto');
  const meta = await StorageDB.getLibraryMetadata();
  const autos = meta.filter((p) => p.type === 'auto');
  assert.ok(autos.length <= 100, `expected <= 100 auto saves, got ${autos.length}`);
});

// ---------------------------------------------------------------------------
// 4. Math, Wasm Sync, Doorbell & Zero-Circular DAG (math.js, wasm.js, audio.js, app.js)
// ---------------------------------------------------------------------------
console.log('\n4. Math, SAB Sync, Atomics.waitAsync Doorbell & DAG Integrity');

const { NEEDLE_EASING, UiPhysics, AcousticMath, InharmonicityMath, TensionMath, GraphMath } =
  await import(path.join(ROOT, 'math.js'));
const { Globals } = await import(path.join(ROOT, 'state.js'));
const {
  CANARY_MAGIC,
  syncSettingsToWasm,
  syncStretchToWasm,
  syncTensionToWasm,
  verifyMemoryHealth,
} = await import(path.join(ROOT, 'wasm.js'));
const { startDoorbellListener } = await import(path.join(ROOT, 'audio.js'));
const appMod = await import(path.join(ROOT, 'app.js'));

await test('UiPhysics preserves exact 0.11344 organic needle easing', () => {
  assert.equal(NEEDLE_EASING, 0.11344);
  assert.equal(UiPhysics.easing, 0.11344);
  const next = UiPhysics.stepNeedle(0, 10);
  assert.ok(Math.abs(next - 1.1344) < 1e-6);
});

await test('AcousticMath, InharmonicityMath, TensionMath, GraphMath sanity', () => {
  assert.ok(Math.abs(AcousticMath.midiToFreq(69, 440) - 440) < 1e-6);
  assert.equal(AcousticMath.freqToMidi(440, 440), 69);
  assert.ok(Math.abs(AcousticMath.centsBetween(440 * Math.pow(2, 10 / 1200), 440) - 10) < 1e-4);
  assert.ok(InharmonicityMath.defaultB(69) > 0);
  assert.ok(Number.isFinite(AcousticMath.calculateRawOverpull(-20, 69)));
  assert.ok(Number.isFinite(GraphMath.centsToY(12.5, 400, 50)));
});

await test('SAB sync (settings, stretch, tension) and verifyMemoryHealth() canary check', () => {
  const sab = new SharedArrayBuffer(512 * 1024);
  Globals.uiSab = sab;
  Globals.uiF32 = new Float32Array(sab);
  Globals.uiI32 = new Int32Array(sab);
  Globals.isWorkerReady = true;

  syncSettingsToWasm();
  assert.ok(Globals.uiI32[400] >= 1, 'settings version incremented');

  syncStretchToWasm();
  assert.equal(Globals.uiI32[600], 1, 'stretch curve cmd = 1');

  syncTensionToWasm();
  assert.equal(Globals.uiI32[600], 3, 'tension cmd = 3');

  // Simulate healthy worker reflection
  Globals.uiI32[752] = CANARY_MAGIC | 0;
  Globals.uiF32[750] = 42.5;
  Globals.uiF32[751] = 85.0;
  const h1 = verifyMemoryHealth();
  assert.equal(h1.ok, true);

  // Corrupt canary and verify detection
  Globals.uiI32[752] = 0x12345678;
  const h2 = verifyMemoryHealth();
  assert.equal(h2.ok, false);
});

await test('Atomics.waitAsync doorbell wakes on worker DATA_VERSION commit', async () => {
  const sab = new SharedArrayBuffer(512 * 1024);
  Globals.uiSab = sab;
  Globals.uiF32 = new Float32Array(sab);
  Globals.uiI32 = new Int32Array(sab);

  let receivedVersion = -1;
  const wakePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Doorbell timed out')), 1500);
    const stop = startDoorbellListener((ver) => {
      receivedVersion = ver;
      clearTimeout(timer);
      stop();
      resolve();
    });
    // Simulate worker committing frame & ringing doorbell
    setTimeout(() => {
      Atomics.add(Globals.uiI32, 100, 1);
      Atomics.store(Globals.uiI32, 101, 1);
      Atomics.notify(Globals.uiI32, 101, 1);
    }, 20);
  });

  await wakePromise;
  assert.equal(receivedVersion, 1);
});

await test('app.js loads with zero circular-dependency TDZ and exposes __TEST_API__', () => {
  assert.ok(appMod.__TEST_API__, '__TEST_API__ must exist');
  assert.equal(appMod.__TEST_API__.StorageDB, StorageDB);
  assert.equal(appMod.__TEST_API__.uiSab, Globals.uiSab);
});

await test('audio.js never routes microphone to audioCtx.destination (speaker safety)', async () => {
  const audioSrc = await fs.readFile(path.join(ROOT, 'audio.js'), 'utf8');
  assert.ok(
    !audioSrc.includes('.connect(audioCtx.destination)') &&
      !audioSrc.includes('.connect(ctx.destination)'),
    'audio.js must NEVER connect microphone graph to audio destination'
  );
});

await test('server.js enforces COOP/COEP/CORP cross-origin isolation headers', async () => {
  const serverSrc = await fs.readFile(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(serverSrc.includes('Cross-Origin-Opener-Policy') && serverSrc.includes('same-origin'));
  assert.ok(serverSrc.includes('Cross-Origin-Embedder-Policy') && serverSrc.includes('require-corp'));
  assert.ok(serverSrc.includes('Cross-Origin-Resource-Policy') && serverSrc.includes('cross-origin'));
});

await test('remediation regressions: server traversal, worker zero params, Haversine clamp, PLL re=0', async () => {
  const serverSrc = await fs.readFile(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(serverSrc.includes('__dirname + path.sep'), 'sibling-prefix traversal guard present');
  assert.ok(serverSrc.includes('decodeURIComponent'), 'URI decoding guarded');

  const workerSrc = await fs.readFile(path.join(ROOT, 'worker.js'), 'utf8');
  assert.ok(workerSrc.includes('Number.isFinite(v) ? v : defVal'), 'explicit 0 param values preserved when settingsVer > 0');

  const crmSrc = await fs.readFile(path.join(ROOT, 'crm.js'), 'utf8');
  assert.ok(!crmSrc.includes('onchange="CRM.'), 'no inline JS handler string interpolation in crm.js');
  assert.ok(Number.isFinite(getDistance(0, 0, 0, 180)), 'antipodal Haversine returns finite distance');

  const renderSrc = await fs.readFile(path.join(ROOT, 'render.js'), 'utf8');
  assert.ok(renderSrc.includes('Number.isFinite(Globals.uiF32[s + 8])'), 'pllRe === 0 preserved at 90 deg phase');
});

await test('unison_width metric (stats[11]) & worker/SAB stretchMultiplier + tension cmd=3 wiring', async () => {
  // Pure sine at A4 should have near-zero unison width
  const sr = 44100.0;
  const memF32 = new Float32Array(wasm.memory.buffer);
  const ringIdx = wasm.get_ptr_ring_buf() >>> 2;
  const statsIdx = wasm.get_ptr_stats() >>> 2;
  wasm.init();
  wasm.set_sample_rate(sr);
  for (let i = 0; i < 65536; i++) {
    memF32[ringIdx + i] = 0.5 * Math.sin(2 * Math.PI * 440.0 * i / sr);
  }
  wasm.process_audio(40000);
  const pureWidth = memF32[statsIdx + 11];
  assert.ok(Number.isFinite(pureWidth) && pureWidth < 0.5, `pure sine unison_width should be <0.5c, got ${pureWidth}`);

  // Detuned unison trichord (-6c, 0c, +6c) at A4 should widen the spectral peak measurably
  wasm.init();
  wasm.set_sample_rate(sr);
  const fLow = 440.0 * Math.pow(2, -6 / 1200);
  const fHigh = 440.0 * Math.pow(2, 6 / 1200);
  for (let i = 0; i < 65536; i++) {
    memF32[ringIdx + i] =
      (0.4 * Math.sin(2 * Math.PI * fLow * i / sr) +
       0.4 * Math.sin(2 * Math.PI * 440.0 * i / sr) +
       0.4 * Math.sin(2 * Math.PI * fHigh * i / sr)) / 3;
  }
  wasm.process_audio(40000);
  const detunedWidth = memF32[statsIdx + 11];
  assert.ok(
    Number.isFinite(detunedWidth) && detunedWidth > pureWidth + 1.0,
    `detuned unison_width (${detunedWidth}) must exceed pure sine (${pureWidth}) by >1c`
  );

  // Worker handles both curveCmd === 1 and 3 and applies stretchMultiplier from SAB slot 441
  const workerSrc = await fs.readFile(path.join(ROOT, 'worker.js'), 'utf8');
  assert.ok(workerSrc.includes('curveCmd === 1 || curveCmd === 3'), 'worker handles syncTensionToWasm cmd=3');
  assert.ok(workerSrc.includes('set_stretch_mult(slotOr(SLOT.STRETCH_MULT'), 'worker applies stretch_mult from RSAB SLOT.STRETCH_MULT');

  appMod.AppState.stretchMultiplier = 1.25;
  syncSettingsToWasm();
  assert.ok(Math.abs(Globals.uiF32[441] - 1.25) < 1e-5, 'syncSettingsToWasm writes stretchMultiplier to SAB[441]');
  appMod.AppState.stretchMultiplier = 1.0;
  syncSettingsToWasm();
});

await test('init() ring zeroing, sub-52 Hz rumble gate vs A0 pure sine, CFG.prominence_db wiring, and telemetry UNI readout', async () => {
  const sr = 44100.0;
  const memF32 = new Float32Array(wasm.memory.buffer);
  const memI32 = new Int32Array(wasm.memory.buffer);
  const ringIdx = wasm.get_ptr_ring_buf() >>> 2;
  const statsIdx = wasm.get_ptr_stats() >>> 2;

  // 1. init() must clear stale ring_buf audio so previous notes cannot leak across resets
  wasm.init();
  wasm.set_sample_rate(sr);
  for (let i = 0; i < 65536; i++) memF32[ringIdx + i] = 0.5 * Math.sin(2 * Math.PI * 440.0 * i / sr);
  wasm.process_audio(40000);
  assert.equal(memI32[statsIdx + 3], 69, 'A4 locks before reset');
  wasm.init();
  wasm.set_sample_rate(sr);
  wasm.process_audio(40000);
  assert.equal(memI32[statsIdx + 7], 0, 'status must be 0 (NO_LOCK) immediately after init() clears ring_buf');
  assert.equal(memF32[statsIdx + 11], 0, 'unison_width resets to 0 on NO_LOCK');

  // 2. Pure A0 sine (27.5 Hz, high prominence) still locks cleanly
  wasm.init();
  wasm.set_sample_rate(sr);
  for (let i = 0; i < 65536; i++) memF32[ringIdx + i] = 0.5 * Math.sin(2 * Math.PI * 27.5 * i / sr);
  wasm.process_audio(40000);
  assert.equal(memI32[statsIdx + 3], 21, 'pure A0 (27.5 Hz) sine still locks to MIDI 21');

  // 3. Low-prominence unharmonic 29.5 Hz room rumble (no upper partials) is rejected
  wasm.init();
  wasm.set_sample_rate(sr);
  const subBand = [18, 20, 22, 24, 34, 36, 38, 40, 42];
  for (let i = 0; i < 65536; i++) {
    const t = i / sr;
    let v = 0.012 * Math.sin(2 * Math.PI * 29.5 * t);
    for (let j = 0; j < subBand.length; j++) v += 0.0025 * Math.sin(2 * Math.PI * subBand[j] * t + j);
    memF32[ringIdx + i] = v;
  }
  wasm.process_audio(40000);
  assert.equal(memI32[statsIdx + 7], 0, 'unharmonic low-prominence 29.5 Hz room rumble must be rejected');

  // 4. app.js telemetry formats unison_width (UNI:) and render.js draws unison spread arc
  const appSrc = await fs.readFile(path.join(ROOT, 'app.js'), 'utf8');
  assert.ok(appSrc.includes('Globals.uiF32[s + 11]') && appSrc.includes('UNI:'), 'app.js telemetry displays live unison_width');
  const renderSrc = await fs.readFile(path.join(ROOT, 'render.js'), 'utf8');
  assert.ok(renderSrc.includes('Globals.uiF32[s + 11]') && renderSrc.includes('unisonWidth >= 1.0'), 'render.js renders live unison spread arc');
});

await test('cumulative Railsback curve physics, doorbell vs tickMain race immunity, and single-temperament math', async () => {
  const stretch = new Float32Array(mem.buffer, wasm.get_ptr_stretch(), 128);
  wasm.init();
  wasm.set_pure12(0);
  wasm.set_stretch_mult(1.0);
  wasm.calculate_optimal_curve();

  assert.ok(Math.abs(stretch[69]) < 1e-4, `A4 anchor must be 0.0c, got ${stretch[69]}`);
  assert.ok(stretch[21] < -5.0 && stretch[21] > -45.0, `A0 bass stretch expected in (-45, -5)c, got ${stretch[21].toFixed(2)}c`);
  assert.ok(stretch[108] > 8.0 && stretch[108] < 50.0, `C8 treble stretch expected in (8, 50)c, got ${stretch[108].toFixed(2)}c`);
  for (let m = 22; m <= 108; m++) {
    assert.ok(stretch[m] >= stretch[m - 1] - 0.05, `Railsback curve must be monotonically non-decreasing at m=${m}`);
  }

  // stretch_mult = 0 yields pure Equal Temperament (0.0c everywhere)
  wasm.set_stretch_mult(0.0);
  wasm.calculate_optimal_curve();
  assert.ok(Math.abs(stretch[21]) < 1e-4 && Math.abs(stretch[108]) < 1e-4, 'stretch_mult=0 must yield 0c');
  wasm.set_stretch_mult(1.0);

  // Doorbell must NOT drop onDataVersion even when tickMain() runs first and consumes Globals.lastUiFrame
  const { tickMain } = await import(path.join(ROOT, 'audio.js'));
  const sab = new SharedArrayBuffer(512 * 1024);
  Globals.uiSab = sab;
  Globals.uiF32 = new Float32Array(sab);
  Globals.uiI32 = new Int32Array(sab);
  Globals.lastUiFrame = 0;

  let doorbellVer = -1;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Doorbell dropped frame after tickMain')), 1500);
    const stop = startDoorbellListener((ver) => {
      doorbellVer = ver;
      clearTimeout(timer);
      stop();
      resolve();
    });
    setTimeout(() => {
      Atomics.add(Globals.uiI32, 100, 1);
      // Simulate 60 Hz rAF tickMain running BEFORE doorbell microtask wakes
      tickMain(performance.now());
      Atomics.store(Globals.uiI32, 101, 1);
      Atomics.notify(Globals.uiI32, 101, 1);
    }, 15);
  });
  assert.equal(doorbellVer, 1, 'doorbell must still deliver version 1 even after tickMain ran first');

  // app.js Guided Mode must not double-apply temperament offset on top of Globals.uiF32[200 + target]
  const appSrc = await fs.readFile(path.join(ROOT, 'app.js'), 'utf8');
  assert.ok(!appSrc.includes('tempOffset / 1200'), 'app.js must not double-apply temperament offset');
});

await test('syncMapToWasm preserves U-shaped defaultB, menu sliders wired, Pure 12th toggle & COI guard present', async () => {
  const sab = new SharedArrayBuffer(512 * 1024);
  Globals.uiSab = sab;
  Globals.uiF32 = new Float32Array(sab);
  Globals.uiI32 = new Int32Array(sab);
  Globals.isWorkerReady = true;

  // Empty initialTensionMap must preserve U-shaped InharmonicityMath.defaultB (never flat 0.0001)
  appMod.AppState.initialTensionMap = {};
  appMod.syncMapToWasm();
  assert.ok(Globals.uiF32[601 + 21] > Globals.uiF32[601 + 42], 'A0 default B must exceed bass-break F#2 B');
  assert.ok(Globals.uiF32[601 + 108] > Globals.uiF32[601 + 69] * 5, 'C8 default B must climb steeply above A4');

  // Single-anchor map must proportionally scale U-shaped defaultB rather than flattening all 88 keys
  appMod.AppState.initialTensionMap = { 69: InharmonicityMath.defaultB(69) * 1.5 };
  appMod.syncMapToWasm();
  assert.ok(Math.abs(Globals.uiF32[601 + 108] - InharmonicityMath.defaultB(108) * 1.5) < 1e-6, '1-key map scales proportionally');
  appMod.AppState.initialTensionMap = {};

  // Verify slider bindings, Pure 12th toggle, and COI guard in app.js & index.html
  const appSrc = await fs.readFile(path.join(ROOT, 'app.js'), 'utf8');
  for (const id of ['refSlider', 'gainSlider', 'stretchMultSlider', 'opLimitSlider']) {
    assert.ok(appSrc.includes(`'${id}'`), `app.js must bind input listener for ${id}`);
  }
  assert.ok(appSrc.includes('export function togglePure12'), 'togglePure12 exported');
  assert.ok(appSrc.includes('ENABLING CROSS-ORIGIN ISOLATION'), 'COI first-visit reload guard present');
});

await test('perf optimizations (event-driven worker, bulk SAB copy, batched strobe, DOM cache) & hex seed parsing', async () => {
  const workerSrc = await fs.readFile(path.join(ROOT, 'worker.js'), 'utf8');
  assert.ok(workerSrc.includes('Atomics.waitAsync'), 'worker.js must use event-driven Atomics.waitAsync');
  assert.ok(workerSrc.includes('ringF32.subarray'), 'worker.js must use bulk TypedArray subarray copy');
  assert.ok(!workerSrc.includes('setTimeout(dspLoop, 8)'), 'worker.js must not poll at 8ms setTimeout');

  const renderSrc = await fs.readFile(path.join(ROOT, 'render.js'), 'utf8');
  assert.ok(renderSrc.includes('lastNoteText') && renderSrc.includes('lastCentsText') && renderSrc.includes('lastFreqText'), 'render.js must cache DOM text reads');
  assert.ok(renderSrc.includes('idleDrawn'), 'render.js must skip redundant idle canvas redraws');

  const augSrc = await fs.readFile(path.join(ROOT, 'tests', 'augment_stress.test.mjs'), 'utf8');
  assert.ok(augSrc.includes('Number(argv[++i])'), 'augment_stress.test.mjs must parse hex --seed flags via Number()');

  // Verify WASM process_audio stays well below real-time frame budget (< 2.5 ms/frame)
  const t0 = performance.now();
  const N = 200;
  for (let i = 0; i < N; i++) wasm.process_audio((i * 2048) & 65535);
  const msPerFrame = (performance.now() - t0) / N;
  assert.ok(msPerFrame < 2.5, `process_audio() too slow: ${msPerFrame.toFixed(3)} ms/frame`);
  console.log(`         WASM perf: ${msPerFrame.toFixed(3)} ms/frame (${Math.round(1000 / msPerFrame)} fps)`);
});

await test('onset-aware right-aligned Hann windowing & settings UI WASM badge placement', async () => {
  wasm.init();
  wasm.set_sample_rate(44100.0);
  wasm.set_ref_pitch(440.0);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  const statsF32 = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  const statsI32 = new Int32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  const fftMag = new Float32Array(mem.buffer, wasm.get_ptr_fft_mag(), 16384);

  // 1. Fill ring with decaying A4 (440 Hz, MIDI 69) so full 32768-pt window is occupied
  let head = 0;
  for (let i = 0; i < 36864; i++) {
    const t = i / 44100.0;
    const env = 0.08 * Math.exp(-t * 2.0);
    ring[head & 65535] = env * (Math.sin(2 * Math.PI * 440.0 * t) + 0.4 * Math.sin(2 * Math.PI * 880.0 * t));
    head++;
  }
  wasm.process_audio(head & 65535);
  assert.equal(statsI32[3], 69, `expected initial lock on A4 (69), got MIDI ${statsI32[3]} (${statsF32[0].toFixed(2)} Hz)`);

  // 2. Strike a new loud C5 (523.2511 Hz, MIDI 72) for 8192 samples (~186 ms, <25% of 743 ms FFT).
  //    With onset-aware right-aligned Hann windowing (active_len 12288 -> 16384 -> 20480 -> 24576),
  //    the new strike must switch to MIDI 72 within 4 frames despite >550 ms of A4 still in the ring.
  const fC5 = 523.2511306;
  let switchedToC5 = false;
  let peakC5OnsetDb = -150;
  const c5Bin = Math.round(fC5 * 32768 / 44100.0);
  for (let frame = 0; frame < 4; frame++) {
    for (let j = 0; j < 2048; j++) {
      const idx = frame * 2048 + j;
      const t = idx / 44100.0;
      ring[head & 65535] = 0.35 * (Math.sin(2 * Math.PI * fC5 * t) + 0.35 * Math.sin(2 * Math.PI * 2 * fC5 * t));
      head++;
    }
    wasm.process_audio(head & 65535);
    const localPeak = Math.max(fftMag[c5Bin - 1], fftMag[c5Bin], fftMag[c5Bin + 1]);
    if (localPeak > peakC5OnsetDb) peakC5OnsetDb = localPeak;
    if (statsI32[3] === 72) switchedToC5 = true;
  }
  assert.ok(switchedToC5, `onset-aware windowing should switch rapidly to C5 (72), got MIDI ${statsI32[3]} (${statsF32[0].toFixed(2)} Hz)`);
  const errCents = Math.abs(1200 * Math.log2(statsF32[0] / fC5));
  assert.ok(errCents < 15.0, `onset C5 pitch error too large: ${errCents.toFixed(2)}c`);

  // 3. Continue C5 to steady-state (full 32768-pt window) and verify coherent-gain norm_db compensation
  for (let frame = 0; frame < 18; frame++) {
    for (let j = 0; j < 2048; j++) {
      const idx = (frame + 4) * 2048 + j;
      const t = idx / 44100.0;
      ring[head & 65535] = 0.35 * (Math.sin(2 * Math.PI * fC5 * t) + 0.35 * Math.sin(2 * Math.PI * 2 * fC5 * t));
      head++;
    }
    wasm.process_audio(head & 65535);
  }
  const steadyPeakDb = Math.max(fftMag[c5Bin - 1], fftMag[c5Bin], fftMag[c5Bin + 1]);
  assert.ok(
    peakC5OnsetDb > steadyPeakDb - 18.0 && Number.isFinite(steadyPeakDb) && steadyPeakDb > -20.0,
    `onset/steady C5 peak out of expected range: onset=${peakC5OnsetDb.toFixed(1)} dB, steady=${steadyPeakDb.toFixed(1)} dB`
  );

  // 4. Verify UI badge move & redundant close button removal in index.html and style.css
  const htmlSrc = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
  const cssSrc = await fs.readFile(path.join(ROOT, 'style.css'), 'utf8');
  const brandBlock = htmlSrc.match(/<div class="brand">[\s\S]*?<\/div>/)?.[0] || '';
  const menuHeadBlock = htmlSrc.match(/<div class="menu-head">[\s\S]*?<\/div>/)?.[0] || '';
  assert.ok(!brandBlock.includes('id="wasm-build"'), '#wasm-build must not be in .brand title bar');
  assert.ok(menuHeadBlock.includes('id="wasm-build"'), '#wasm-build must be inside .menu-head in #dropdown-menu');
  assert.ok(!htmlSrc.includes('menu-close-btn'), 'redundant .menu-close-btn must be removed from index.html');
  assert.ok(!cssSrc.includes('.menu-close-btn'), 'redundant .menu-close-btn rule must be removed from style.css');
});

await test('sub-bass m<=36 guard blocks overlapping midrange ghost locks while preserving real A0-C2', () => {
  const sr = 44100.0;
  wasm.init();
  wasm.set_sample_rate(sr);
  const ring = new Float32Array(wasm.memory.buffer, wasm.get_ptr_ring_buf(), 65536);
  const statsF32 = new Float32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);
  const statsI32 = new Int32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);

  // 1. Overlapping midrange decay: sustained G4 (392.00 Hz, MIDI 67) with lingering
  //    F#4 (369.99 Hz) and stray tenor/mid partials that can align with a phantom
  //    sub-bass (m <= 36) comb if odd/even ratio and low-partial guards are lax.
  const fG4 = 391.995436;
  const fFs4 = 369.994423;
  const fD3 = 146.832384;
  let head = 0;
  for (let frame = 0; frame < 18; frame++) {
    for (let j = 0; j < 2048; j++) {
      const t = (frame * 2048 + j) / sr;
      // Strong G4 + 2nd/3rd harmonics + weaker decaying F#4 & D3 bleed
      const s =
        0.30 * Math.sin(2 * Math.PI * fG4 * t) +
        0.22 * Math.sin(2 * Math.PI * 2 * fG4 * t) +
        0.10 * Math.sin(2 * Math.PI * 3 * fG4 * t) +
        0.04 * Math.sin(2 * Math.PI * fFs4 * t) +
        0.03 * Math.sin(2 * Math.PI * 2 * fFs4 * t) +
        0.025 * Math.sin(2 * Math.PI * 3 * fD3 * t) +
        0.02 * Math.sin(2 * Math.PI * 5 * fD3 * t);
      ring[head & 65535] = s;
      head++;
    }
    const st = wasm.process_audio(head & 65535);
    if (frame >= 8 && st >= 1) {
      assert.ok(
        statsI32[3] > 36,
        `overlapping midrange G4 must not hallucinate sub-bass (m<=36), got MIDI ${statsI32[3]} (${statsF32[0].toFixed(2)} Hz)`
      );
    }
  }
  assert.equal(statsI32[3], 67, `expected lock on G4 (67), got MIDI ${statsI32[3]} (${statsF32[0].toFixed(2)} Hz)`);

  // 2. Real sub-bass notes (A0, E1, C2) with realistic soundboard-attenuated f1 and
  //    strong upper partials (n=2..10, inharmonicity B) must still lock accurately.
  function synthBassSample(t, f0, b) {
    let s = 0;
    for (let n = 1; n <= 10; n++) {
      const fn = n * f0 * Math.sqrt(1.0 + b * n * n);
      const amp = n === 1 ? 0.03 : (n <= 4 ? 0.16 : 0.12 / Math.sqrt(n - 3));
      s += amp * Math.sin(2 * Math.PI * fn * t);
    }
    return s;
  }
  const bassCases = [
    { midi: 21, f0: 27.5, b: 0.00034 },
    { midi: 28, f0: 41.203445, b: 0.00018 },
    { midi: 36, f0: 65.406391, b: 0.00011 },
  ];
  for (const tc of bassCases) {
    wasm.init();
    wasm.set_sample_rate(sr);
    head = 0;
    for (let frame = 0; frame < 18; frame++) {
      for (let j = 0; j < 2048; j++) {
        ring[head & 65535] = synthBassSample((frame * 2048 + j) / sr, tc.f0, tc.b);
        head++;
      }
      wasm.process_audio(head & 65535);
    }
    assert.equal(statsI32[3], tc.midi, `real sub-bass MIDI ${tc.midi} failed to lock, got MIDI ${statsI32[3]} (${statsF32[0].toFixed(2)} Hz)`);
  }
});

await test('Grandke exact Hann precision, set_locked_midi, set_hop_samples, bass-break detection & sectional overpull', async () => {
  const sr = 44100.0;
  wasm.init();
  wasm.set_sample_rate(sr);
  const ring = new Float32Array(wasm.memory.buffer, wasm.get_ptr_ring_buf(), 65536);
  const sf = new Float32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);
  const si = new Int32Array(wasm.memory.buffer, wasm.get_ptr_stats(), 12);

  // 1. Sub-0.02c exact Hann precision on C8 (4186.009 Hz) with inharmonicity B=0.00617
  const fC8 = 440.0 * Math.pow(2, (108 - 69) / 12);
  const bC8 = 0.006174;
  let head = 0;
  for (let i = 0; i < 40960; i++) {
    let s = 0;
    for (let n = 1; n <= 3; n++) {
      const fn = fC8 * n * Math.sqrt(1 + bC8 * n * n);
      if (fn < sr * 0.45) s += (0.18 / Math.pow(n, 0.7)) * Math.sin(2 * Math.PI * fn * i / sr);
    }
    ring[head] = s; head = (head + 1) & 65535;
    if (i >= 32768 && i % 1024 === 0) {
      wasm.set_hop_samples(1024);
      wasm.process_audio(head);
    }
  }
  const c8Err = Math.abs(1200 * Math.log2(sf[0] / fC8));
  assert.equal(si[3], 108, `expected C8 (108), got MIDI ${si[3]}`);
  assert.ok(c8Err < 0.05, `expected C8 error < 0.05c, got ${c8Err.toFixed(4)}c`);

  // 2. Engine-side set_locked_midi holds A4 (69) even when string is 120c flat (pitch raise)
  wasm.init();
  wasm.set_sample_rate(sr);
  wasm.set_locked_midi(69, 200.0);
  const fFlatA4 = 440.0 * Math.pow(2, -120.0 / 1200.0);
  head = 0;
  for (let i = 0; i < 40960; i++) {
    const s = 0.25 * Math.sin(2 * Math.PI * fFlatA4 * i / sr) + 0.15 * Math.sin(2 * Math.PI * 2 * fFlatA4 * i / sr);
    ring[head] = s; head = (head + 1) & 65535;
    if (i >= 32768 && i % 1024 === 0) wasm.process_audio(head);
  }
  assert.equal(si[3], 69, `set_locked_midi(69, 200) must hold MIDI 69 at -120c, got ${si[3]}`);
  assert.ok(Math.abs(sf[1] - (-120.0)) < 1.0, `expected ~-120c on locked A4, got ${sf[1].toFixed(2)}c`);
  wasm.set_locked_midi(0, 85.0);

  // 3. Bass-break auto-detection in wasm.js
  const { detectBassBreak } = await import(path.join(ROOT, 'wasm.js'));
  const brk = detectBassBreak({ 38: 0.00022, 41: 0.00028, 44: 0.00010, 48: 0.00013 });
  assert.ok(brk >= 42 && brk <= 43, `expected bass break between 41 and 44, got ${brk}`);

  // 4. Sectional overpull vs local overpull: single flat note on an in-tune bridge gets reduced overpull
  const localOp = AcousticMath.calculateRawOverpull(-40, 60, 25);
  const secOp = AcousticMath.calculateSectionalOverpull(-40, 60, { 55: 0, 58: 0, 60: -40, 64: 0 }, 25);
  assert.ok(secOp > 0 && secOp < localOp * 0.6, `sectional overpull (${secOp.toFixed(2)}c) should be much smaller than local (${localOp.toFixed(2)}c) when neighbors are in tune`);
});

await test('aural interval check beat-rate physics & guided target-lock SAB sync', () => {
  // 1. AcousticMath.getIntervalCheck covers bass (4:2), temperament (5:4), treble (2:1), and top octave
  const stretch = new Float32Array(128);
  const bMap = new Float32Array(128);
  for (let m = 21; m <= 108; m++) bMap[m] = InharmonicityMath.defaultB(m);

  const bassChk = AcousticMath.getIntervalCheck(36, 440, stretch, bMap);
  assert.equal(bassChk.type, '8ve 4:2');
  assert.equal(bassChk.otherMidi, 48);
  assert.ok(Number.isFinite(bassChk.beatsHz) && bassChk.beatsHz >= 0 && bassChk.beatsHz < 20);

  const m3Low = AcousticMath.getIntervalCheck(53, 440, stretch, bMap); // F3-A3
  const m3High = AcousticMath.getIntervalCheck(60, 440, stretch, bMap); // C4-E4
  assert.equal(m3Low.type, 'M3 5:4');
  assert.equal(m3High.type, 'M3 5:4');
  assert.ok(m3High.beatsHz > m3Low.beatsHz, `expected rising major-third beat rate: F3=${m3Low.beatsHz.toFixed(2)} Hz, C4=${m3High.beatsHz.toFixed(2)} Hz`);

  const topChk = AcousticMath.getIntervalCheck(108, 440, stretch, bMap);
  assert.equal(topChk.type, '8ve 2:1');
  assert.equal(topChk.otherMidi, 96);
  assert.ok(Number.isFinite(topChk.beatsHz));

  // 2. shiftGuided / toggleGuided sync locked_midi into uiI32[442]
  const origReady = appMod.__TEST_API__.isWorkerReady;
  const origI32 = appMod.__TEST_API__.uiI32;
  const origF32 = appMod.__TEST_API__.uiF32;
  const sab = new SharedArrayBuffer(4096);
  appMod.__TEST_API__.uiI32 = new Int32Array(sab);
  appMod.__TEST_API__.uiF32 = new Float32Array(sab);
  appMod.__TEST_API__.isWorkerReady = true;
  try {
    appMod.__TEST_API__.setGuidedNoteFromList(64);
    assert.equal(appMod.__TEST_API__.uiI32[442], 64, 'expected uiI32[442] locked_midi to sync to 64');
    appMod.__TEST_API__.shiftGuided(1);
    assert.equal(appMod.__TEST_API__.uiI32[442], 65, 'expected uiI32[442] locked_midi to advance to 65');
  } finally {
    appMod.__TEST_API__.isWorkerReady = origReady;
    appMod.__TEST_API__.uiI32 = origI32;
    appMod.__TEST_API__.uiF32 = origF32;
  }
});

await test('worker.js SIMD128 auto-detection probe & engine.simd.wasm parity', async () => {
  const workerSrc = await fs.readFile(path.join(ROOT, 'worker.js'), 'utf8');
  assert.ok(workerSrc.includes('WebAssembly.validate(SIMD_PROBE)'), 'worker.js must probe SIMD128 via WebAssembly.validate');
  assert.ok(workerSrc.includes('./engine.simd.wasm'), 'worker.js must attempt ./engine.simd.wasm when supported');
  assert.ok(workerSrc.includes('wasmVariant'), 'worker.js READY message must report wasmVariant');
  const audioSrc = await fs.readFile(path.join(ROOT, 'audio.js'), 'utf8');
  assert.ok(audioSrc.includes("Globals.wasmVariant") && audioSrc.includes("' SIMD'"), 'audio.js must surface SIMD128 variant in #wasm-build badge');

  const simdProbe = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00,
    0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
  ]);
  assert.equal(WebAssembly.validate(simdProbe), true, 'SIMD_PROBE bytes must be a valid minimal SIMD128 module');

  const simdPath = path.join(ROOT, 'engine.simd.wasm');
  let simdBytes = null;
  try { simdBytes = await fs.readFile(simdPath); } catch (_) { /* optional build artifact */ }
  if (simdBytes) {
    assert.equal(WebAssembly.validate(simdBytes), true, 'engine.simd.wasm must validate');
    const { instance: sInst } = await WebAssembly.instantiate(simdBytes, {});
    const sExp = sInst.exports;
    assert.equal(sExp.get_build_version(), 201, 'engine.simd.wasm build version must be 201');
    sExp.init();
    const sMemF32 = new Float32Array(sExp.memory.buffer);
    const sMemU32 = new Uint32Array(sExp.memory.buffer);
    const hIdx = sExp.get_ptr_health() >>> 2;
    const cIdx = sExp.get_ptr_canary() >>> 2;
    sMemF32[hIdx] = 21.5;
    sMemU32[cIdx] = 0xDEADBEEF;
    assert.equal(sExp.health_check(), 1, 'engine.simd.wasm health_check must succeed');
    assert.equal(sMemF32[hIdx + 1], 43.0, 'engine.simd.wasm health_check must double health_in');
  }
});

await test('visibilitychange/pagehide lifecycle guard releases mic on hide cleanly', () => {
  const docHandlers = {};
  const winHandlers = {};
  const fakeDoc = { hidden: false, addEventListener: (ev, fn) => { docHandlers[ev] = fn; } };
  const fakeWin = { addEventListener: (ev, fn) => { winHandlers[ev] = fn; } };

  let stopped = 0;
  let disconnectCalled = 0;
  const fakeTrack = { stop: () => { stopped++; } };
  const prevSource = GlobalsRef.activeSource;
  const prevStream = GlobalsRef.micStream;
  const prevLoop = GlobalsRef.isLooping;

  assert.equal(typeof audioMod.installLifecycleGuards, 'function', 'installLifecycleGuards must be exported');
  assert.equal(audioMod.installLifecycleGuards(() => {}, fakeDoc, fakeWin), true);
  assert.equal(typeof docHandlers.visibilitychange, 'function', 'must bind visibilitychange');
  assert.equal(typeof winHandlers.pagehide, 'function', 'must bind pagehide');

  // Simulate active mic session being backgrounded via visibilitychange
  GlobalsRef.activeSource = { disconnect: () => { disconnectCalled++; } };
  GlobalsRef.micStream = { getTracks: () => [fakeTrack] };
  GlobalsRef.isLooping = true;

  fakeDoc.hidden = true;
  docHandlers.visibilitychange();
  assert.equal(stopped, 1, 'mic track must stop when tab becomes hidden');
  assert.equal(disconnectCalled, 1, 'audio source must disconnect when tab becomes hidden');
  assert.equal(GlobalsRef.activeSource, null, 'activeSource must clear on hide');
  assert.equal(GlobalsRef.isLooping, false, 'rAF loop flag must clear on hide');

  // Restore clean state
  GlobalsRef.activeSource = prevSource;
  GlobalsRef.micStream = prevStream;
  GlobalsRef.isLooping = prevLoop;
});

await test('RSAB v1 rattle_sab_layout descriptor packs 21 slots into exact 1424 B', async () => {
  for (const name of ['engine.wasm', 'engine.simd.wasm']) {
    const bytes = await fs.readFile(path.join(ROOT, name));
    const mod = new WebAssembly.Module(bytes);
    const sections = WebAssembly.Module.customSections(mod, 'rattle_sab_layout');
    assert.equal(sections.length, 1, `${name} must embed exactly 1 rattle_sab_layout section`);
    const buf = sections[0];
    const dv = new DataView(buf);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    assert.equal(magic, 'RSAB', `${name} magic must be RSAB`);
    assert.equal(dv.getUint16(4, true), 1, 'RSAB version must be 1');
    const count = dv.getUint16(6, true);
    assert.equal(count, 21, 'RSAB entry_count must be 21');
    assert.equal(buf.byteLength, 8 + count * 16, 'RSAB byteLength must match header + entries');
    const elemSize = [1, 1, 2, 2, 4, 4, 4, 8];
    const ranges = [];
    const byId = new Map();
    let maxEnd = 0;
    for (let i = 0; i < count; i++) {
      const off = 8 + i * 16;
      const id = dv.getUint32(off, true);
      const byteOffset = dv.getUint32(off + 4, true);
      const len = dv.getUint32(off + 8, true);
      const elemType = dv.getUint8(off + 12);
      const sz = elemSize[elemType];
      assert.ok(sz > 0, `valid elemType for slot ${id}`);
      assert.equal(byteOffset % sz, 0, `slot ${id} aligned to ${sz}B`);
      const end = byteOffset + len * sz;
      if (end > maxEnd) maxEnd = end;
      ranges.push([byteOffset, end, id]);
      byId.set(id, { byteOffset, len, elemType });
    }
    assert.equal(maxEnd, 1424, `${name} packed uiSab must be exactly 1424 B`);
    assert.deepEqual(byId.get(20)?.len, 1);
    assert.equal(byId.get(20)?.elemType, 5, 'freeze_enabled must be i32');
    assert.deepEqual(byId.get(21)?.len, 1);
    assert.equal(byId.get(21)?.elemType, 6, 'float_cents must be f32');
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) {
      assert.ok(ranges[i][0] >= ranges[i - 1][1], `slots ${ranges[i - 1][2]} and ${ranges[i][2]} must not overlap`);
    }
  }
});

await test('interpolate_b_curve() handles 0-anchor, 1-anchor, and bass-break drop', async () => {
  const bytes = await fs.readFile(path.join(ROOT, 'engine.wasm'));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const e = instance.exports;
  e.init();
  const f32 = new Float32Array(e.memory.buffer);
  const bBase = e.get_ptr_b_curve() >>> 2;

  // 0-anchor -> default U-curve, break=42
  f32.fill(0, bBase, bBase + 128);
  assert.equal(e.interpolate_b_curve(), 42);
  assert.ok(f32[bBase + 21] > f32[bBase + 42], 'default B at A0 must exceed D#2');
  assert.ok(f32[bBase + 108] > f32[bBase + 42], 'default B at C8 must exceed D#2');

  // 1-anchor -> all keys populated > 0
  f32.fill(0, bBase, bBase + 128);
  f32[bBase + 69] = 0.0005;
  e.interpolate_b_curve();
  for (let m = 21; m <= 108; m++) assert.ok(f32[bBase + m] > 0 && Number.isFinite(f32[bBase + m]));

  // Bass-break drop between MIDI 43 and 44
  f32.fill(0, bBase, bBase + 128);
  f32[bBase + 40] = 0.00025;
  f32[bBase + 43] = 0.00030;
  f32[bBase + 44] = 0.00010; // sharp wound -> plain drop (< -0.25 ln)
  f32[bBase + 60] = 0.00025;
  const brk = e.interpolate_b_curve();
  assert.ok(brk >= 36 && brk <= 52, `expected bass break in 36..52, got ${brk}`);
});

await test('set_freeze() holds locked stats on silence & set_float_offset() clamps [-100, +100]', () => {
  const res = feedSineAndProcess(440.0, 69, 48000.0);
  const f32 = new Float32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  const u32 = new Uint32Array(mem.buffer, wasm.get_ptr_stats(), 12);
  const ring = new Float32Array(mem.buffer, wasm.get_ptr_ring_buf(), 65536);
  assert.ok(u32[7] >= 2, 'tone must lock before freeze test');
  const baseCents = res.cents;

  // Freeze holds locked pitch on silent buffer
  wasm.set_freeze(1);
  ring.fill(0);
  wasm.prepare_frame(32768);
  wasm.process_audio(32768);
  assert.ok(u32[7] >= 2, 'freeze must keep locked status on silence');

  // Unfreeze releases on silence
  wasm.set_freeze(0);
  wasm.prepare_frame(32768);
  wasm.process_audio(32768);
  assert.ok(u32[7] < 2, 'unfreezing must release on silence');

  // Float pitch +25c shifts measured cents ~ -25c; out-of-range resets to 0.0
  for (let i = 0; i < 32768; i++) ring[i] = 0.8 * Math.sin((2 * Math.PI * 440.0 * i) / 48000.0);
  wasm.set_float_offset(25.0);
  wasm.prepare_frame(32768);
  wasm.process_audio(32768);
  assert.ok(Math.abs((f32[1] - baseCents) + 25.0) < 0.5, `expected ~-25c shift, got ${f32[1] - baseCents}`);

  wasm.set_float_offset(250.0); // out of range -> reset to 0.0
  wasm.prepare_frame(32768);
  wasm.process_audio(32768);
  assert.ok(Math.abs(f32[1] - baseCents) < 0.5, 'out-of-range float_offset must reset to 0');
});

await test('CUSTOM temperament persistence & [-50, +50] clamping', async () => {
  const { Temperaments, AppState, SettingsManager } = await import('../state.js');
  const { StorageCache } = await import('../storage.js');
  const { loadSettings, saveSettings } = appMod;
  assert.equal(Temperaments[6].name, 'CUSTOM');
  assert.deepEqual(SettingsManager.defaults.customTemperament, Array(12).fill(0));
  const prevSet = StorageCache.set;
  const prevGet = StorageCache.get;
  const store = new Map();
  StorageCache.set = (k, v) => store.set(k, v);
  StorageCache.get = (k) => store.get(k);
  try {
    StorageCache.set('tunerSettings', {
      temperamentIdx: 6,
      customTemperament: [-99, -50, -12.5, 0, 5.2, 50, 120, NaN, '3.5', -0.1, 0, 10]
    });
    loadSettings();
    assert.equal(AppState.temperamentIdx, 6);
    assert.deepEqual(Temperaments[6].offsets, [-50, -50, -12.5, 0, 5.2, 50, 50, 0, 3.5, -0.1, 0, 10]);
    saveSettings();
    assert.deepEqual(StorageCache.get('tunerSettings').customTemperament, [-50, -50, -12.5, 0, 5.2, 50, 50, 0, 3.5, -0.1, 0, 10]);
    appMod.__TEST_API__.resetCustomTemp();
    assert.deepEqual(Temperaments[6].offsets, Array(12).fill(0));
  } finally {
    StorageCache.set = prevSet;
    StorageCache.get = prevGet;
  }
});

await test('startDoorbellListener uses RSAB v1 packed dVer/dBell without corrupting legacy indices 100/101', async () => {
  const prevSab = GlobalsRef.uiSab;
  const prevI32 = GlobalsRef.uiI32;
  const prevF32 = GlobalsRef.uiF32;
  const prevSlots = GlobalsRef.sabSlots;
  const sab = new SharedArrayBuffer(1424);
  const i32 = new Int32Array(sab);
  const f32 = new Float32Array(sab);
  // Real RSAB v1 packed indices: slot 2 (data_version)=12, slot 3 (doorbell)=13
  GlobalsRef.uiSab = sab;
  GlobalsRef.uiI32 = i32;
  GlobalsRef.uiF32 = f32;
  GlobalsRef.sabSlots = { 2: 12, 3: 13 };
  // Put sentinel at legacy index 101 to verify it is NOT clobbered
  i32[101] = 0x12345678;
  let seenVer = -1;
  const stop = audioMod.startDoorbellListener((v) => { seenVer = v; });
  try {
    Atomics.store(i32, 12, 7);
    Atomics.store(i32, 13, 1);
    Atomics.notify(i32, 13, 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenVer, 7, 'doorbell must fire onDataVersion with RSAB slot 2 value');
    assert.equal(Atomics.load(i32, 13), 0, 'doorbell must re-arm RSAB slot 3 to 0');
    assert.equal(i32[101], 0x12345678, 'legacy index 101 must remain untouched');
  } finally {
    stop();
    GlobalsRef.uiSab = prevSab;
    GlobalsRef.uiI32 = prevI32;
    GlobalsRef.uiF32 = prevF32;
    GlobalsRef.sabSlots = prevSlots;
  }
});

await test('syncSettingsToWasm populates RSAB slot 9 (dsp_params) defaults without DOM sliders', () => {
  const prevSab = GlobalsRef.uiSab;
  const prevI32 = GlobalsRef.uiI32;
  const prevF32 = GlobalsRef.uiF32;
  const prevSlots = GlobalsRef.sabSlots;
  const prevReady = GlobalsRef.isWorkerReady;
  const sab = new SharedArrayBuffer(1424);
  const i32 = new Int32Array(sab);
  const f32 = new Float32Array(sab);
  GlobalsRef.uiSab = sab;
  GlobalsRef.uiI32 = i32;
  GlobalsRef.uiF32 = f32;
  GlobalsRef.sabSlots = { 5: 15, 7: 155, 8: 156, 9: 157, 10: 170, 11: 171, 12: 172, 13: 173, 20: 354, 21: 355 };
  GlobalsRef.isWorkerReady = true;
  try {
    appMod.syncSettingsToWasm();
    assert.equal(Atomics.load(i32, 155), 1, 'settings_ver must increment to 1');
    assert.equal(f32[157 + 0], 12.0, 'prominence default must be 12.0 (not 0)');
    assert.ok(Math.abs(f32[157 + 1] - 0.85) < 1e-5, 'clarity default must be 0.85');
    assert.ok(Math.abs(f32[157 + 7] - 0.001) < 1e-6, 'nAtt default must be 0.001');
    assert.equal(f32[157 + 12], 6.0, 'envReset default must be 6.0');
  } finally {
    GlobalsRef.uiSab = prevSab;
    GlobalsRef.uiI32 = prevI32;
    GlobalsRef.uiF32 = prevF32;
    GlobalsRef.sabSlots = prevSlots;
    GlobalsRef.isWorkerReady = prevReady;
  }
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
await test('FrameGovernor adapts 60/90/120 Hz and clampStrobeStep prevents wagon-wheel aliasing', async () => {
  const { UiPhysics, createFrameGovernor } = await import('../math.js');
  // Anti-flicker Nyquist clamp across extreme detune & all gears
  for (const gear of [1, 2, 3]) {
    const arcStep = (Math.PI * 2) / (12 * gear);
    for (const cents of [-50, -35, 35, 50]) {
      const step = UiPhysics.clampStrobeStep(cents, gear, 1.0, false);
      const rmStep = UiPhysics.clampStrobeStep(cents, gear, 1.0, true);
      assert.ok(Math.abs(step) <= arcStep * 0.25 + 1e-9, `gear ${gear} exceeded 0.25*arcStep`);
      assert.ok(Math.abs(rmStep) <= arcStep * 0.12 + 1e-9, `reducedMotion exceeded 0.12*arcStep`);
    }
  }
  // Frame-rate-independent needle easing (two 120 Hz half-steps match one 60 Hz step)
  const one60 = UiPhysics.stepNeedle(0, 10, 1.0);
  const two120 = UiPhysics.stepNeedle(UiPhysics.stepNeedle(0, 10, 0.5), 10, 0.5);
  assert.ok(Math.abs(one60 - two120) < 1e-6, 'dtScale easing mismatch');

  // Governor: starts at 90 Hz, leaky promotion to 120 Hz survives 1 blip, ignores 4-frame transient burst & overlay flag
  const gov = createFrameGovernor({ initialHz: 90, reducedMotion: false });
  assert.equal(gov.targetHz, 90);
  for (let i = 0; i < 20; i++) gov.record(1.0, 11.1, 4000 + i * 11);
  gov.record(3.0, 12.0, 4220); // single blip decays streak (-3) instead of full reset
  for (let i = 0; i < 8; i++) gov.record(1.0, 11.1, 4231 + i * 11);
  assert.equal(gov.targetHz, 120, 'leaky streak should still promote 90 -> 120 Hz');

  // 4-frame transient burst at 120 Hz MUST NOT demote a healthy tier
  for (let i = 0; i < 4; i++) gov.record(6.0, 14.0, 6000 + i * 14);
  assert.equal(gov.targetHz, 120, '4-frame transient burst must not demote 120 Hz');

  // Transient UI/overlay redraw frames MUST NOT demote either
  for (let i = 0; i < 10; i++) gov.record(12.0, 20.0, 6200 + i * 20, true);
  assert.equal(gov.targetHz, 120, 'transient overlay flag must not demote');

  // Sustained slow frames demote 120 -> 90 -> 60 Hz
  for (let i = 0; i < 16; i++) gov.record(6.5, 14.0, 7000 + i * 14);
  assert.equal(gov.targetHz, 90, 'sustained pressure should demote 120 -> 90 Hz');
  for (let i = 0; i < 16; i++) gov.record(9.0, 18.0, 9000 + i * 18);
  assert.equal(gov.targetHz, 60, 'sustained heavy throttling should demote 90 -> 60 Hz');

  // Overshoot compensation shortens next delay smoothly without going below 2 ms
  const ovGov = createFrameGovernor({ initialHz: 120, reducedMotion: false });
  const baseDelay = ovGov.nextDelayMs(0.5);
  for (let i = 0; i < 16; i++) ovGov.record(0.5, baseDelay + 2.5, 1000 + i * 10);
  assert.ok(ovGov.nextDelayMs(0.5) < baseDelay, 'overshoot compensation must tighten delay');

  const rmGov = createFrameGovernor({ initialHz: 120, reducedMotion: true });
  assert.equal(rmGov.targetHz, 60, 'reducedMotion must cap at 60 Hz');

  // reset() clears EWMA & overshoot so post-restart ticks start clean
  ovGov.reset();
  assert.equal(ovGov.emaWorkMs, 0, 'reset() must zero emaWorkMs');
  assert.equal(ovGov.emaOvershootMs, 0, 'reset() must zero emaOvershootMs');

  // audio.js must capture forceGraphRedraw BEFORE drawGraph() clears it
  const audioSrc = await fs.readFile(path.join(ROOT, 'audio.js'), 'utf8');
  assert.ok(audioSrc.includes('var didRedrawGraph = !!Globals.forceGraphRedraw;') && audioSrc.includes('if (didRedrawGraph) drawGraph();'), 'audio.js must capture transient graph-redraw flag before drawGraph()');
  assert.ok(audioSrc.includes('frameGov.reset();'), 'audio.js stopAudio() must reset FrameGovernor state');
});

await test('full-audit regressions: midiToName NaN, corrupted settings clamping, invalid temperamentIdx fallback', async () => {
  const { midiToName } = await import('../utils.js');
  assert.equal(midiToName(NaN), '--');
  assert.equal(midiToName(Infinity), '--');
  assert.equal(midiToName(69), 'A4');

  // Corrupted tunerSettings in StorageCache must clamp guidedNote, samplingTier, strobeGear, temperamentIdx
  const prevSettings = appMod.StorageCache.get('tunerSettings');
  try {
    appMod.StorageCache.set('tunerSettings', {
      guidedNote: 999,
      samplingTier: 42,
      strobeGear: 0,
      temperamentIdx: 99,
    });
    appMod.loadSettings();
    assert.equal(appMod.AppState.guidedTarget, 108, 'guidedTarget must clamp <= 108');
    assert.equal(appMod.AppState.samplingTier, 0, 'invalid samplingTier must reset to 0');
    assert.equal(appMod.AppState.strobeGear, 1, 'invalid strobeGear must reset to 1');
    assert.equal(appMod.AppState.temperamentIdx, 0, 'invalid temperamentIdx must reset to 0');
  } finally {
    if (prevSettings === undefined) appMod.StorageCache.remove('tunerSettings');
    else appMod.StorageCache.set('tunerSettings', prevSettings);
    appMod.loadSettings();
  }

  // syncSettingsToWasm must survive out-of-range temperamentIdx without throwing
  const prevSab = GlobalsRef.uiSab, prevI32 = GlobalsRef.uiI32, prevF32 = GlobalsRef.uiF32, prevReady = GlobalsRef.isWorkerReady, prevIdx = appMod.AppState.temperamentIdx;
  try {
    const sab = new SharedArrayBuffer(4096);
    GlobalsRef.uiSab = sab;
    GlobalsRef.uiI32 = new Int32Array(sab);
    GlobalsRef.uiF32 = new Float32Array(sab);
    GlobalsRef.isWorkerReady = true;
    appMod.AppState.temperamentIdx = 999;
    appMod.syncSettingsToWasm();
    assert.equal(GlobalsRef.uiF32[110], 0, 'invalid temperamentIdx falls back to EQUAL (0c)');
  } finally {
    GlobalsRef.uiSab = prevSab;
    GlobalsRef.uiI32 = prevI32;
    GlobalsRef.uiF32 = prevF32;
    GlobalsRef.isWorkerReady = prevReady;
    appMod.AppState.temperamentIdx = prevIdx;
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (appMod.__TEST_API__.syncChannel?.close) appMod.__TEST_API__.syncChannel.close();
process.exit(failed > 0 ? 1 : 0);
