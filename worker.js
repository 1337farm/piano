// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Background DSP Web Worker: runs engine.wasm over SharedArrayBuffer,
// signals main thread via Edge-Triggered Atomic Doorbell (Atomics.waitAsync),
// and runs periodic canary-guarded PTR_HEALTH round-trip verification.

const RING_SIZE = 65536;
const RING_MASK = RING_SIZE - 1;
const CANARY_MAGIC = 0xDEADBEEF;

const SIMD_PROBE = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00,
    0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b
]);

function supportsSimd() {
    try {
        return typeof WebAssembly !== 'undefined' && typeof WebAssembly.validate === 'function' && WebAssembly.validate(SIMD_PROBE);
    } catch (_) {
        return false;
    }
}

let wasm = null;
let memF32 = null;
let memI32 = null;
let memU32 = null;
let uiI32 = null;
let uiF32 = null;
let ringCtrlI32 = null;
let ringF32 = null;
let lastSettingsVer = -1;
let lastRingHead = 0;
let frameCounter = 0;
let running = false;

self.onmessage = async (e) => {
    const msg = e.data;
    if (msg.type === 'INIT') {
        try {
            uiI32 = new Int32Array(msg.uiSab);
            uiF32 = new Float32Array(msg.uiSab);
            ringCtrlI32 = new Int32Array(msg.ringSab, 0, 16);
            ringF32 = new Float32Array(msg.ringSab, 64, RING_SIZE);

            const baseUrl = msg.wasmUrl || './engine.wasm';
            let instance = null;
            let wasmVariant = 'scalar';
            if (baseUrl === './engine.wasm' && supportsSimd()) {
                try {
                    const sRes = await fetch('./engine.simd.wasm');
                    if (sRes.ok) {
                        const sBytes = await sRes.arrayBuffer();
                        ({ instance } = await WebAssembly.instantiate(sBytes, {}));
                        wasmVariant = 'simd';
                    }
                } catch (_) {
                    // Graceful fallback to universal scalar MVP engine.wasm
                }
            }
            if (!instance) {
                const res = await fetch(baseUrl);
                const bytes = await res.arrayBuffer();
                ({ instance } = await WebAssembly.instantiate(bytes, {}));
            }
            wasm = instance.exports;

            const buf = wasm.memory.buffer;
            memF32 = new Float32Array(buf);
            memI32 = new Int32Array(buf);
            memU32 = new Uint32Array(buf);

            wasm.init();
            if (msg.sampleRate) wasm.set_sample_rate(msg.sampleRate);
            wasm.calculate_optimal_curve();
            copyStretchToUi();

            Atomics.store(uiI32, 752, CANARY_MAGIC | 0);
            self.postMessage({ type: 'READY', buildVersion: wasm.get_build_version(), wasmVariant });
            running = true;
            dspLoop();
        } catch (err) {
            self.postMessage({ type: 'ERROR', error: err.message });
        }
    } else if (msg.type === 'STOP') {
        running = false;
    }
};

function copyStretchToUi() {
    const stretchIdx = wasm.get_ptr_stretch() >>> 2;
    for (let m = 0; m < 128; m++) uiF32[200 + m] = memF32[stretchIdx + m];
    Atomics.add(uiI32, 102, 1);
}

function syncCommandsFromUi() {
    const settingsVer = Atomics.load(uiI32, 400);
    if (settingsVer !== lastSettingsVer) {
        lastSettingsVer = settingsVer;
        // On settingsVer === 0 (pre-UI init), keep defaults if SAB slots are still zero.
        // Once the UI bumps settingsVer > 0, respect explicit finite 0 values (e.g. grace=0, prom=0).
        const paramOr = (idx, defVal) => {
            const v = uiF32[idx];
            if (settingsVer === 0) return v || defVal;
            return Number.isFinite(v) ? v : defVal;
        };
        wasm.set_ref_pitch(uiF32[401] > 0 ? uiF32[401] : 440.0);
        wasm.set_params(paramOr(406, 12), paramOr(407, 0.85), paramOr(408, 25), paramOr(409, 10), paramOr(410, 30) | 0);
        wasm.set_transient_params(paramOr(411, 15), paramOr(412, 0.25));
        wasm.set_noise_params(paramOr(413, 0.001), paramOr(414, 0.02), paramOr(415, 0.0005), paramOr(416, 0.02), paramOr(417, 0.15));
        wasm.set_env_reset(paramOr(418, 6.0));
        wasm.set_pure12(uiI32[440] || 0);
        wasm.set_stretch_mult(paramOr(441, 1.0));
        if (typeof wasm.set_locked_midi === 'function') {
            wasm.set_locked_midi(uiI32[442] || 0, paramOr(443, 85.0));
        }
        for (let i = 0; i < 12; i++) wasm.set_temperament_offset(i, Number.isFinite(uiF32[110 + i]) ? uiF32[110 + i] : 0);
        wasm.calculate_optimal_curve();
        copyStretchToUi();
    }

    const curveCmd = Atomics.exchange(uiI32, 600, 0);
    if (curveCmd === 1 || curveCmd === 3) {
        for (let m = 21; m <= 108; m++) wasm.set_b_value(m, uiF32[601 + m] || 0.00018);
        wasm.calculate_optimal_curve();
        copyStretchToUi();
    }
}

function runHealthCheck() {
    const healthIdx = wasm.get_ptr_health() >>> 2;
    const probe = 1.25 + ((frameCounter & 15) * 0.5);
    uiF32[750] = probe;
    memF32[healthIdx] = probe;
    const canaryOk = wasm.health_check();
    uiF32[751] = memF32[healthIdx + 1];
    Atomics.store(uiI32, 752, canaryOk === 1 ? (CANARY_MAGIC | 0) : 0);
}

function copyRingBulk(wasmRingIdx, start, count) {
    const n = count > RING_SIZE ? RING_SIZE : count;
    const pos = start & RING_MASK;
    const first = Math.min(n, RING_SIZE - pos);
    memF32.set(ringF32.subarray(pos, pos + first), wasmRingIdx + pos);
    if (n > first) {
        memF32.set(ringF32.subarray(0, n - first), wasmRingIdx);
    }
}

async function dspLoop() {
    const wasmRingIdx = wasm.get_ptr_ring_buf() >>> 2;
    const statsIdx = wasm.get_ptr_stats() >>> 2;
    const harmIdx = wasm.get_ptr_harmonics() >>> 2;

    while (running && wasm) {
        syncCommandsFromUi();

        const head = Atomics.load(ringCtrlI32, 0);
        const delta = (head - lastRingHead) & 0x7FFFFFFF;
        if (delta >= 256) {
            copyRingBulk(wasmRingIdx, lastRingHead, delta);
            lastRingHead = head;

            if (typeof wasm.set_hop_samples === 'function') wasm.set_hop_samples(delta);
            wasm.process_audio(head & RING_MASK);

            for (let i = 0; i < 12; i++) {
                if (i === 3 || i === 6 || i === 7) uiI32[i] = memI32[statsIdx + i];
                else uiF32[i] = memF32[statsIdx + i];
            }

            uiF32.set(memF32.subarray(harmIdx, harmIdx + 48), 65550);

            frameCounter++;
            if ((frameCounter & 15) === 0) runHealthCheck();

            // Monotonic DATA_VERSION bump + Edge-Triggered Atomic Doorbell (0 -> 1)
            Atomics.add(uiI32, 100, 1);
            if (Atomics.compareExchange(uiI32, 101, 0, 1) === 0) {
                Atomics.notify(uiI32, 101, 1);
            }
        }

        // Event-driven sleep on worklet ring-head Atomics.notify (0% idle CPU, 16ms timeout for UI settings sync)
        if (typeof Atomics.waitAsync === 'function') {
            const w = Atomics.waitAsync(ringCtrlI32, 0, head, 16);
            if (w.async) await w.value;
        } else {
            await new Promise((r) => setTimeout(r, 8));
        }
    }
}
