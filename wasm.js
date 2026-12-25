// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Layer 1 module: strictly decoupled from app.js to prevent ES6 Circular Dependency Shadows
import { AppState, Globals, SettingsManager, Temperaments } from './state.js';
import { AcousticMath, TensionMath, InharmonicityMath } from './math.js';
import { $ } from './utils.js';

export const CANARY_MAGIC = 0xDEADBEEF;

export const UI_SAB_BYTES = 1424; // Exact packed RSAB v1 descriptor size (21 slots, 0B padding)
export const sabIdx = (id, fallback) => {
    const idx = (Globals.sabSlots && Globals.sabSlots[id] !== undefined) ? Globals.sabSlots[id] : fallback;
    const uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    if (uiI32 && (idx < 0 || idx >= uiI32.length)) {
        throw new RangeError(`SAB slot ${id} index ${idx} out of bounds for UI SAB length ${uiI32.length}`);
    }
    return idx;
};

export function syncTensionToWasm() {
    const _uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    const _uiF32 = Globals.uiF32 || (typeof window !== 'undefined' && window.uiF32);
    const _ready = Globals.isWorkerReady || (typeof window !== 'undefined' && window.isWorkerReady);
    if (_uiI32 && _uiF32 && _ready) {
        _uiF32.set(AppState.fullTensionMap.subarray(0, 128), sabIdx(15, 601));
        Atomics.store(_uiI32, sabIdx(14, 600), 3);
    }
}

export function syncStretchToWasm() {
    const warnings = AcousticMath.validateAnchors(AppState.calibratedNotes);
    if (warnings.length > 0 && AppState.pitchRaiseState === 0 && Object.keys(AppState.calibratedNotes).length > 2) {
        console.warn('Anchor Warning: ' + warnings.join(', '));
    }
    const bArray = InharmonicityMath.calculateStretchProfile(AppState.calibratedNotes, AppState.isPure12th, AppState.stretchMultiplier);
    const _uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    const _uiF32 = Globals.uiF32 || (typeof window !== 'undefined' && window.uiF32);
    const _ready = Globals.isWorkerReady || (typeof window !== 'undefined' && window.isWorkerReady);
    if (_uiI32 && _uiF32 && _ready) {
        _uiF32.set(bArray.subarray(0, 128), sabIdx(15, 601));
        Atomics.store(_uiI32, sabIdx(14, 600), 1);
    }
}

export function interpolateTensionMap() {
    const newMap = TensionMath.interpolate(AppState.initialTensionMap);
    for (let i = 0; i < 128; i++) AppState.fullTensionMap[i] = newMap[i];
    Globals.forceGraphRedraw = true;
}

export function detectBassBreak(bMap) {
    const keys = Object.keys(bMap || {}).map(Number)
        .filter((k) => k >= 36 && k <= 52 && bMap[k] > 0)
        .sort((a, b) => a - b);
    let breakMidi = 42; // Default F#2 bass-to-tenor break
    let bestDrop = -0.25; // Require a meaningful negative log-B step from wound to plain steel
    for (let i = 0; i < keys.length - 1; i++) {
        const k1 = keys[i], k2 = keys[i + 1];
        if (k2 - k1 > 6) continue;
        const logDrop = Math.log(bMap[k2] / bMap[k1]);
        if (logDrop < bestDrop) {
            bestDrop = logDrop;
            breakMidi = Math.round((k1 + k2) * 0.5);
        }
    }
    return breakMidi;
}

export function syncMapToWasm() {
    if (!Globals.uiF32 || !Globals.isWorkerReady) return;
    const map = AppState.initialTensionMap || {};
    AppState.bassBreakMidi = detectBassBreak(map);
    const denseB = InharmonicityMath.calculateStretchProfile(map, false, 1.0);
    if (!AppState.fullTensionMap) AppState.fullTensionMap = new Float32Array(128);
    Globals.uiF32.set(denseB.subarray(21, 109), sabIdx(15, 601) + 21);
    AppState.fullTensionMap.set(denseB.subarray(21, 109), 21);
    if (Globals.uiI32) Atomics.store(Globals.uiI32, sabIdx(14, 600), 1);
}

export function syncSettingsToWasm() {
    const _uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    const _uiF32 = Globals.uiF32 || (typeof window !== 'undefined' && window.uiF32);
    const _ready = Globals.isWorkerReady || (typeof window !== 'undefined' && window.isWorkerReady);
    if (!_uiI32 || !_uiF32 || !_ready) return;

    _uiF32[sabIdx(8, 401)] = AppState.referencePitch;

    const pBase = sabIdx(9, 406);
    ['prom', 'clarity', 'subTol', 'bassSnr', 'grace', 'transThresh', 'trebleComp', 'nAtt', 'nRel', 'nHold', 'gAtt', 'gRel', 'envReset'].forEach((k, i) => {
        const sl = $(`${k}Slider`);
        _uiF32[pBase + i] = sl ? +sl.value : SettingsManager.defaults[k];
    });

    _uiI32[sabIdx(10, 440)] = AppState.isPure12th ? 1 : 0;
    _uiF32[sabIdx(11, 441)] = Number.isFinite(AppState.stretchMultiplier) ? AppState.stretchMultiplier : 1.0;
    _uiI32[sabIdx(12, 442)] = (AppState.isGuidedMode && AppState.guidedTarget >= 21 && AppState.guidedTarget <= 108) ? AppState.guidedTarget : 0;
    _uiF32[sabIdx(13, 443)] = AppState.pitchRaiseState > 0 ? 200.0 : 85.0;
    _uiI32[sabIdx(20, 444)] = AppState.isFrozen ? 1 : 0;
    _uiF32[sabIdx(21, 445)] = Number.isFinite(AppState.floatCents) ? AppState.floatCents : 0.0;

    const tempEntry = Temperaments[AppState.temperamentIdx] || Temperaments[0];
    _uiF32.set(tempEntry.offsets, sabIdx(5, 110));

    Atomics.add(_uiI32, sabIdx(7, 400), 1);
}

export function verifyMemoryHealth() {
    if (!Globals.uiF32 || !Globals.uiI32) return { ok: false, reason: 'SAB_UNINITIALIZED' };
    const input = Globals.uiF32[sabIdx(16, 750)];
    const reflected = Globals.uiF32[sabIdx(17, 751)];
    const canary = (Atomics.load(Globals.uiI32, sabIdx(18, 752)) >>> 0);
    if (canary !== CANARY_MAGIC) return { ok: false, reason: 'CANARY_CORRUPTED' };
    if (Math.abs(reflected - input * 2.0) > 1e-4) return { ok: false, reason: 'REFLECTION_MISMATCH' };
    return { ok: true, input, reflected };
}
