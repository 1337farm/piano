// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Automated WASM toolchain gate: enforces binary size, linear memory page cap,
// canary/health invariants, and reports runtime SIMD128 / Relaxed-SIMD support.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Tightened caps matching verified 10-page (640 KB) engine layout.
const TARGETS = [
  { file: 'engine.wasm', maxBytes: 40_960, maxPages: 10 },
  { file: 'engine.simd.wasm', maxBytes: 46_080, maxPages: 10 },
];

// Minimal valid modules probing SIMD128 (i8x16.splat) and Relaxed-SIMD (f32x4.relaxed_madd).
const SIMD128_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
]);

const RELAXED_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x0f, 0x01, 0x0d, 0x00,
  0x41, 0x00, 0xfd, 0x0f,
  0x41, 0x00, 0xfd, 0x0f,
  0x41, 0x00, 0xfd, 0x0f,
  0xfd, 0x85, 0x02, 0x0b,
]);

const hasSimd128 = WebAssembly.validate(SIMD128_PROBE);
const hasRelaxedSimd = WebAssembly.validate(RELAXED_SIMD_PROBE);

console.log('=== Maestro WASM Toolchain Gate ===');
console.log(`Runtime: Node ${process.version} | SIMD128=${hasSimd128} | RelaxedSIMD=${hasRelaxedSimd}`);

for (const { file, maxBytes, maxPages } of TARGETS) {
  const full = path.join(ROOT, file);
  assert.ok(fs.existsSync(full), `Missing WASM artifact: ${file}`);
  const bytes = fs.readFileSync(full);
  assert.ok(
    bytes.length <= maxBytes,
    `${file} size ${bytes.length} B exceeds cap ${maxBytes} B`,
  );

  const isValid = WebAssembly.validate(bytes);
  if (!isValid && file === 'engine.simd.wasm' && !hasSimd128) {
    console.log(`  [SKIP] ${file}: ${bytes.length} B (SIMD128 unsupported on this runtime)`);
    continue;
  }
  assert.ok(isValid, `${file} failed WebAssembly.validate()`);

  const mod = await WebAssembly.compile(bytes);
  const inst = await WebAssembly.instantiate(mod);
  const ex = inst.exports;
  const pages = ex.memory.buffer.byteLength / 65_536;
  assert.ok(
    pages <= maxPages,
    `${file} linear memory ${pages} pages (${pages * 64} KB) exceeds cap ${maxPages} pages`,
  );

  ex.init();
  assert.equal(ex.get_build_version(), 201, `${file} build version mismatch`);
  const canary = new Uint32Array(ex.memory.buffer, ex.get_ptr_canary(), 1);
  assert.equal(canary[0], 0xdeadbeef, `${file} canary mismatch`);
  const health = new Float32Array(ex.memory.buffer, ex.get_ptr_health(), 2);
  health[0] = 42.5;
  assert.equal(ex.health_check(), 1, `${file} health_check() failed`);
  assert.ok(Math.abs(health[1] - 85.0) < 1e-4, `${file} health round-trip mismatch`);

  console.log(
    `  [PASS] ${file}: ${bytes.length.toLocaleString()} B (cap ${maxBytes.toLocaleString()} B) | ` +
    `${pages} pages / ${pages * 64} KB (cap ${maxPages} pages) | v${ex.get_build_version()} | health=OK`,
  );
}

console.log('=== WASM Toolchain Gate: PASS ===');
