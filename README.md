# Maestro Piano Tuner

Precision browser-based piano tuning workbench powered by a bare-metal Rust WebAssembly DSP engine (`engine.wasm`), `SharedArrayBuffer` zero-copy ring buffering, and `Atomics.waitAsync` doorbell synchronization.

## Architecture & Key Features

- **Bare-Metal Rust WASM DSP (`engine/lib.rs` -> `engine.wasm`, ~17 KB)**
  - 32,768-point Hann-windowed FFT (`1.346 Hz/bin`) with parabolic sub-bin refinement and branchless NaN/subnormal float scrubbing.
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
# Run both pure unit tests (22) and real 4-piano audio tests (99 recordings)
npm test

# Run suites individually
npm run test:pure
npm run test:audio

# Start the COOP/COEP-isolated local dev server (http://localhost:8080)
npm start

# Rebuild engine.wasm (requires rustc with wasm32-unknown-unknown target)
npm run build:wasm
```

## Real Acoustic Piano Benchmark (`npm run test:audio`)

| Piano Library | Type | License | Accuracy |
| :--- | :--- | :--- | :--- |
| [Salamander Grand Piano](https://github.com/Tonejs/audio/tree/master/salamander) | Yamaha C5 Concert Grand (30 notes) | CC-BY 3.0 | **30/30 (100.0%)** |
| [FreePats Kawai Upright](https://github.com/freepats/upright-piano-KW) | Living-Room Upright (38 notes) | CC0 | **38/38 (100.0%)** |
| [UIowa Steinway Model B](https://theremin.music.uiowa.edu/mispiano.html) | 6'11" Parlor Grand (15 notes) | Public Domain | **15/15 (100.0%)** |
| [Meta Open Sound Piano](https://github.com/facebookincubator/Meta-open-sound) | Studio Piano (16 notes) | CC0 | **16/16 (100.0%)** |
| **Total** | **4 Real Acoustic Pianos** | — | **99/99 (100.0%)** |
