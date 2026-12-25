// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Background DSP Web Worker: runs engine.wasm over SharedArrayBuffer,
// binds UI SAB views directly from the compile-time packed `rattle_sab_layout` (RSAB v1)
// custom section, signals main thread via Edge-Triggered Atomic Doorbell (Atomics.waitAsync),
// and runs periodic canary-guarded PTR_HEALTH round-trip verification.

const RING_SIZE = 65536;
const RING_MASK = RING_SIZE - 1;
const CANARY_MAGIC = 0xDEADBEEF;

// Canonical RSAB v1 slot IDs (offsets decoded at runtime from `rattle_sab_layout` custom section)
const SLOT = {
    STATS: 1,
    DATA_VERSION: 2,
    DOORBELL: 3,
    CURVE_VERSION: 4,
    TEMPERAMENT: 5,
    STRETCH: 6,
    SETTINGS_VER: 7,
    REF_PITCH: 8,
    DSP_PARAMS: 9,
    PURE12: 10,
    STRETCH_MULT: 11,
    LOCKED_MIDI: 12,
    LOCK_WINDOW_C: 13,
    CURVE_CMD: 14,
    CURVE_PAYLOAD: 15,
    HEALTH_IN: 16,
    HEALTH_OUT: 17,
    HEALTH_CANARY: 18,
    HARMONICS: 19,
    FREEZE: 20,
    FLOAT_CENTS: 21,
};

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

const RSAB_ELEM_SIZES = [1, 1, 2, 2, 4, 4, 4, 8];

function decodeSabSlots(mod, bufferBytes) {
    const secs = WebAssembly.Module.customSections(mod, 'rattle_sab_layout');
    if (secs.length !== 1) {
        throw new Error(`Expected exactly 1 rattle_sab_layout (RSAB v1) custom section, found ${secs.length}`);
    }
    const dv = new DataView(secs[0]);
    if (dv.byteLength < 8) throw new Error('RSAB descriptor truncated (< 8 B header)');
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    const version = dv.getUint16(4, true);
    const count = dv.getUint16(6, true);
    if (magic !== 'RSAB' || version !== 1 || dv.byteLength !== 8 + count * 16) {
        throw new Error(`Invalid RSAB descriptor (magic=${magic}, v=${version}, len=${dv.byteLength})`);
    }
    const map = {};
    const seen = new Set();
    const ranges = [];
    for (let i = 0; i < count; i++) {
        const p = 8 + i * 16;
        const id = dv.getUint32(p, true);
        const byteOffset = dv.getUint32(p + 4, true);
        const len = dv.getUint32(p + 8, true);
        const elemType = dv.getUint8(p + 12);
        const flags = dv.getUint8(p + 13);
        const reserved = dv.getUint16(p + 14, true);
        const elemSize = RSAB_ELEM_SIZES[elemType];
        if (seen.has(id)) throw new Error(`Duplicate RSAB slot id ${id}`);
        seen.add(id);
        if (len === 0) throw new Error(`RSAB slot ${id} len must be >= 1`);
        if (!elemSize) throw new Error(`RSAB slot ${id} unknown elem_type ${elemType}`);
        if ((flags & ~0x03) !== 0) throw new Error(`RSAB slot ${id} unknown flags 0x${flags.toString(16)}`);
        if (reserved !== 0) throw new Error(`RSAB slot ${id} non-zero reserved ${reserved}`);
        if ((byteOffset & 3) !== 0 || byteOffset % elemSize !== 0) {
            throw new Error(`RSAB slot ${id} offset ${byteOffset} misaligned`);
        }
        const end = byteOffset + len * elemSize;
        if (bufferBytes != null && end > bufferBytes) {
            throw new Error(`RSAB slot ${id} end ${end} exceeds UI SAB size ${bufferBytes}`);
        }
        if ((flags & 0x01) === 0) {
            ranges.push([byteOffset, end, id]);
        }
        map[id] = byteOffset >>> 2; // 32-bit element index in uiI32 / uiF32
    }
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) {
        if (ranges[i][0] < ranges[i - 1][1]) {
            throw new Error(`RSAB slot ${ranges[i][2]} overlaps slot ${ranges[i - 1][2]}`);
        }
    }
    return map;
}

let wasm = null;
let sab = null;
let memF32 = null;
let memI32 = null;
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
            let mod = null;
            let instance = null;
            let wasmVariant = 'scalar';
            if (baseUrl === './engine.wasm' && supportsSimd()) {
                try {
                    const sRes = await fetch('./engine.simd.wasm');
                    if (sRes.ok) {
                        const sBytes = await sRes.arrayBuffer();
                        mod = await WebAssembly.compile(sBytes);
                        instance = await WebAssembly.instantiate(mod, {});
                        wasmVariant = 'simd';
                    }
                } catch (_) {
                    mod = null;
                    instance = null;
                }
            }
            if (!instance) {
                const res = await fetch(baseUrl);
                const bytes = await res.arrayBuffer();
                mod = await WebAssembly.compile(bytes);
                instance = await WebAssembly.instantiate(mod, {});
            }
            sab = decodeSabSlots(mod, msg.uiSab ? msg.uiSab.byteLength : null);
            wasm = instance.exports;

            const buf = wasm.memory.buffer;
            memF32 = new Float32Array(buf);
            memI32 = new Int32Array(buf);

            wasm.init();
            if (msg.sampleRate) wasm.set_sample_rate(msg.sampleRate);
            wasm.calculate_optimal_curve();
            copyStretchToUi();

            Atomics.store(uiI32, sab[SLOT.HEALTH_CANARY], CANARY_MAGIC | 0);
            self.postMessage({ type: 'READY', buildVersion: wasm.get_build_version(), wasmVariant, sabSlots: sab });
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
    uiF32.set(memF32.subarray(stretchIdx, stretchIdx + 128), sab[SLOT.STRETCH]);
    Atomics.add(uiI32, sab[SLOT.CURVE_VERSION], 1);
}

function syncCommandsFromUi() {
    const settingsVer = Atomics.load(uiI32, sab[SLOT.SETTINGS_VER]);
    if (settingsVer !== lastSettingsVer) {
        lastSettingsVer = settingsVer;
        const pBase = sab[SLOT.DSP_PARAMS];
        const paramOr = (off, defVal) => {
            const v = uiF32[pBase + off];
            if (settingsVer === 0) return v || defVal;
            return Number.isFinite(v) ? v : defVal;
        };
        const slotOr = (id, defVal) => {
            const v = uiF32[sab[id]];
            if (settingsVer === 0) return v || defVal;
            return Number.isFinite(v) ? v : defVal;
        };
        const refPitch = uiF32[sab[SLOT.REF_PITCH]];
        wasm.set_ref_pitch(refPitch > 0 ? refPitch : 440.0);
        wasm.set_params(paramOr(0, 12), paramOr(1, 0.85), paramOr(2, 25), paramOr(3, 10), paramOr(4, 30) | 0);
        wasm.set_transient_params(paramOr(5, 15), paramOr(6, 0.25));
        wasm.set_noise_params(paramOr(7, 0.001), paramOr(8, 0.02), paramOr(9, 0.0005), paramOr(10, 0.02), paramOr(11, 0.15));
        wasm.set_env_reset(paramOr(12, 6.0));
        wasm.set_pure12(uiI32[sab[SLOT.PURE12]] || 0);
        wasm.set_stretch_mult(slotOr(SLOT.STRETCH_MULT, 1.0));
        if (typeof wasm.set_locked_midi === 'function') {
            wasm.set_locked_midi(uiI32[sab[SLOT.LOCKED_MIDI]] || 0, slotOr(SLOT.LOCK_WINDOW_C, 85.0));
        }
        if (typeof wasm.set_freeze === 'function') wasm.set_freeze(uiI32[sab[SLOT.FREEZE]] || 0);
        if (typeof wasm.set_float_offset === 'function') wasm.set_float_offset(slotOr(SLOT.FLOAT_CENTS, 0.0));
        const tBase = sab[SLOT.TEMPERAMENT];
        const tempIdx = wasm.get_ptr_temperament() >>> 2;
        for (let i = 0; i < 12; i++) {
            const v = uiF32[tBase + i];
            memF32[tempIdx + i] = Number.isFinite(v) ? v : 0;
        }
        wasm.calculate_optimal_curve();
        copyStretchToUi();
    }

    const curveCmd = Atomics.exchange(uiI32, sab[SLOT.CURVE_CMD], 0);
    if (curveCmd === 1 || curveCmd === 3) {
        const cBase = sab[SLOT.CURVE_PAYLOAD];
        const bIdx = wasm.get_ptr_b_curve() >>> 2;
        for (let m = 21; m <= 108; m++) memF32[bIdx + m] = uiF32[cBase + m] || 0.00018;
        wasm.calculate_optimal_curve();
        copyStretchToUi();
    } else if (curveCmd === 2 && typeof wasm.interpolate_b_curve === 'function') {
        const cBase = sab[SLOT.CURVE_PAYLOAD];
        const bIdx = wasm.get_ptr_b_curve() >>> 2;
        memF32.set(uiF32.subarray(cBase + 21, cBase + 109), bIdx + 21);
        wasm.interpolate_b_curve();
        wasm.calculate_optimal_curve();
        copyStretchToUi();
    }
}

function runHealthCheck() {
    const healthIdx = wasm.get_ptr_health() >>> 2;
    const probe = 1.25 + ((frameCounter & 15) * 0.5);
    uiF32[sab[SLOT.HEALTH_IN]] = probe;
    memF32[healthIdx] = probe;
    const canaryOk = wasm.health_check();
    uiF32[sab[SLOT.HEALTH_OUT]] = memF32[healthIdx + 1];
    Atomics.store(uiI32, sab[SLOT.HEALTH_CANARY], canaryOk === 1 ? (CANARY_MAGIC | 0) : 0);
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
    const statsOut = sab[SLOT.STATS];
    const harmOut = sab[SLOT.HARMONICS];
    const dataVerIdx = sab[SLOT.DATA_VERSION];
    const doorbellIdx = sab[SLOT.DOORBELL];

    while (running && wasm) {
        syncCommandsFromUi();

        const head = Atomics.load(ringCtrlI32, 0);
        const delta = (head - lastRingHead) & 0x7FFFFFFF;
        if (delta >= 256) {
            copyRingBulk(wasmRingIdx, lastRingHead, delta);
            lastRingHead = head;

            if (typeof wasm.set_hop_samples === 'function') wasm.set_hop_samples(delta);
            wasm.process_audio(head & RING_MASK);

            uiI32.set(memI32.subarray(statsIdx, statsIdx + 12), statsOut);
            uiF32.set(memF32.subarray(harmIdx, harmIdx + 48), harmOut);

            frameCounter++;
            if ((frameCounter & 15) === 0) runHealthCheck();

            // Monotonic DATA_VERSION bump + Edge-Triggered Atomic Doorbell (0 -> 1)
            Atomics.add(uiI32, dataVerIdx, 1);
            if (Atomics.compareExchange(uiI32, doorbellIdx, 0, 1) === 0) {
                Atomics.notify(uiI32, doorbellIdx, 1);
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
