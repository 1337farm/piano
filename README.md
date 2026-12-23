# Maestro Piano Tuner

Precision browser-based piano tuning workbench powered by a bare-metal Rust WebAssembly DSP engine (`engine.wasm`), `SharedArrayBuffer` zero-copy ring buffering, and `Atomics.waitAsync` doorbell synchronization.

## Architecture & Key Features

- **Bare-Metal Rust WASM DSP (`engine/lib.rs` -> `engine.wasm` 38.0 KB MVP `0.217 ms/frame` / optional `engine.simd.wasm` 42.6 KB, 1.75× faster corpus)**
  - 32,768-point Hann-windowed real-input FFT (computed via 16,384-point complex FFT + O(N/2) unpack, `1.346 Hz/bin`) with sqrt-free power-to-dB, parabolic sub-bin refinement, unison spectral-width tracking (`stats[11]`), and branchless NaN/subnormal float scrubbing.
  - **88-Key Dual-$B$ Inharmonic Template Bank**: Evaluates grand and upright inharmonicity priors across the keyboard, handling weak/absent bass fundamentals even when partials #12–#24 dominate (uprights & studio pianos), plus midrange sub-fundamental detection (`820–1400 Hz`) and high-treble (`>1800 Hz`) prominence compensation.
  - **Singular Harmonic Fallback**: Locks directly to the fundamental with $B = 0.0$ when fewer than 2 valid harmonics are present (pure sine waves, extreme treble `A7`/`C8`).
  - **Symmetric Logarithmic Temperament Engine**: Exact $\log_2(A/B) = -\log_2(B/A)$ symmetry for $\pm 50\text{c}$ temperaments with zero boundary-smoothing dilution, plus Pure 12th mode.
  - **Software PLL Strobe & Canary Memory Health Check**: Unit-circle phase tracking (`0xDEADBEEF` canary + `val * 2.0` reflection check).
- **Zero-Circular-DAG ES Modules**: Leaf modules (`state.js`, `utils.js`, `math.js`, `storage.js`) -> `wasm.js` -> `crm.js`, `render.js`, `audio.js` -> `app.js`.
- **Modern Sync & Organic UI**: Edge-triggered `Atomics.waitAsync` worker doorbell (`uiI32[101]`) with monotonic `DATA_VERSION` (`uiI32[100]`), preserving `requestAnimationFrame` strictly for rendering and `0.11344` needle easing.
- **Audio Safety & Cross-Origin Isolation**: Microphone PCM flows `source -> gain -> AudioWorkletNode` into `SharedArrayBuffer` with zero connection to `audioCtx.destination`. `server.js` enforces `COOP: same-origin`, `COEP: require-corp`, and `CORP: cross-origin`.
- **Virtualized Storage (`storage.js`)**: Cursor-based IndexedDB library virtualization, strict FIFO Promise queue (`dbQueue`), 1000ms failsafe timeout, and automatic in-memory `Map()` fallback.

## Quick Start

```bash
# Run pure unit tests (24), real 4-piano audio tests (99 recordings), and acoustic stress tests (6)
npm test

# Run suites individually
npm run test:pure
npm run test:audio
npm run test:stress
npm run test:augment
npm run test:audit

# Start the COOP/COEP-isolated local dev server (http://localhost:8080)
npm start

# Rebuild engine.wasm (requires rustc with wasm32-unknown-unknown target)
npm run build:wasm
```

## Real Acoustic Piano Benchmark (`npm run test:audio
npm run test:stress
npm run test:augment
npm run test:audit`)

| Piano Library | Type | License | Accuracy |
| :--- | :--- | :--- | :--- |
| [Salamander Grand Piano](https://github.com/Tonejs/audio/tree/master/salamander) | Yamaha C5 Concert Grand (30 notes) | CC-BY 3.0 | **30/30 (100.0%)** |
| [FreePats Kawai Upright](https://github.com/freepats/upright-piano-KW) | Living-Room Upright (38 notes) | CC0 | **38/38 (100.0%)** |
| [UIowa Steinway Model B](https://theremin.music.uiowa.edu/mispiano.html) | 6'11" Parlor Grand (15 notes) | Public Domain | **15/15 (100.0%)** |
| [Meta Open Sound Piano](https://github.com/facebookincubator/Meta-open-sound) | Studio Piano (16 notes) | CC0 | **16/16 (100.0%)** |
| **Total** | **4 Real Acoustic Pianos** | — | **99/99 (100.0%)** |

## Multi-Velocity Corpus Downloader & Tester (715+ Samples, 5 Pianos)

`scripts/fetch_corpus.mjs` downloads and normalizes multi-velocity recordings to 44.1 kHz mono 16-bit PCM WAV into `tests/corpus/` (gitignored), and `tests/corpus_tester.mjs` streams every sample through `engine.wasm` with per-piano, per-register, and median/p95 cents-error reporting:

```bash
# Discover all 715 available samples without downloading
node scripts/fetch_corpus.mjs --dry-run

# Download a strided sample subset or the full 715-sample corpus
node scripts/fetch_corpus.mjs --limit-per-pack 12
npm run fetch:corpus

# Benchmark the downloaded corpus (optional JSON report & accuracy gate)
npm run test:corpus -- --dir tests/corpus --min-accuracy 95 --report corpus_report.json

# Run the corpus tester directly against the bundled 99-sample suite
npm run test:corpus -- --dir tests/samples --tol-cents 100 --min-accuracy 100
```

| Pack | Source | Discovered Samples |
| :--- | :--- | ---: |
| `salamander` | Salamander Grand Piano (Yamaha C5) | 30 |
| `kawai_upright` | FreePats Kawai Upright (`vL`/`vH`, CC0) | 66 |
| `steinway_b` | UIowa MIS Steinway Model B (`pp`/`mf`/`ff`) | 45 |
| `meta_piano` | Meta Open Sound Studio Piano (CC0) | 352 |
| `splendid_grand` | AKAI Splendid Grand (Steinway, 4 vel, PD) | 222 |
| **Total** | **5 Real Acoustic Pianos** | **715** |

## Live Web App (GitHub Pages)

Run directly in any modern browser at **https://1337farm.github.io/piano/** (uses `coi-serviceworker.js` to provide `COOP: same-origin` / `COEP: require-corp` cross-origin isolation for `SharedArrayBuffer` on static hosting).

## License & Attribution

**Copyright (c) 2026 Daniel White (`1337farm`) — All Rights Reserved**  
**SPDX-License-Identifier:** `LicenseRef-DanielWhite-Mandatory-Attribution-1.0`

**Public Source Code Is NOT Open Source.** This repository is source-available publication only and is governed by [`LICENSE-ATTRIBUTION.md`](./LICENSE-ATTRIBUTION.md) and the canonical licensing hub at [`https://github.com/1337farm/licensing`](https://github.com/1337farm/licensing). Third-party acoustic test samples in `tests/samples/` remain under their respective original licenses (CC-BY 3.0 / CC0 / Public Domain).

- **Private Licensing & Permission Requests (Human-Only, Non-Blanket)**: [Submit Request Form](https://docs.google.com/forms/d/e/1FAIpQLSdo4cs7_PUKKlKlDP1iEcE_DzQIKUlQMoAOXdUekaiAJDZHSw/viewform)
