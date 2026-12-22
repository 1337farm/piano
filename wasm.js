// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Layer 1 module: strictly decoupled from app.js to prevent ES6 Circular Dependency Shadows
import { AppState, Globals, Temperaments } from './state.js';
import { AcousticMath, TensionMath, InharmonicityMath } from './math.js';
import { $, getRgb } from './utils.js';

export const CANARY_MAGIC = 0xDEADBEEF;

export function syncTensionToWasm() {
    const _uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    const _uiF32 = Globals.uiF32 || (typeof window !== 'undefined' && window.uiF32);
    const _ready = Globals.isWorkerReady || (typeof window !== 'undefined' && window.isWorkerReady);
    if (_uiI32 && _uiF32 && _ready) {
        for (let i = 0; i < 128; i++) _uiF32[601 + i] = AppState.fullTensionMap[i];
        Atomics.store(_uiI32, 600, 3);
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
        for (let i = 0; i < 128; i++) _uiF32[601 + i] = bArray[i];
        Atomics.store(_uiI32, 600, 1);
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

function interpolateSection(sectionKeys, bMap, lo, hi, denseB) {
    if (sectionKeys.length === 0) {
        for (let i = lo; i <= hi; i++) denseB[i] = InharmonicityMath.defaultB(i);
        return;
    }
    if (sectionKeys.length === 1) {
        const k0 = sectionKeys[0];
        const scale = bMap[k0] / InharmonicityMath.defaultB(k0);
        for (let i = lo; i <= hi; i++) denseB[i] = InharmonicityMath.defaultB(i) * scale;
        return;
    }
    let seg = 0;
    const kFirst = sectionKeys[0];
    const kLast = sectionKeys[sectionKeys.length - 1];
    const scaleFirst = bMap[kFirst] / InharmonicityMath.defaultB(kFirst);
    const scaleLast = bMap[kLast] / InharmonicityMath.defaultB(kLast);
    for (let i = lo; i <= hi; i++) {
        if (i <= kFirst) denseB[i] = InharmonicityMath.defaultB(i) * scaleFirst;
        else if (i >= kLast) denseB[i] = InharmonicityMath.defaultB(i) * scaleLast;
        else {
            while (seg + 1 < sectionKeys.length && sectionKeys[seg + 1] <= i) seg++;
            const k1 = sectionKeys[seg];
            const k2 = sectionKeys[seg + 1];
            if (k1 === i || k1 === k2) denseB[i] = bMap[k1];
            else {
                const b1 = Math.log(bMap[k1]);
                const b2 = Math.log(bMap[k2]);
                const pct = (i - k1) / (k2 - k1);
                denseB[i] = Math.exp(b1 + pct * (b2 - b1));
            }
        }
    }
}

export function syncMapToWasm() {
    if (!Globals.uiF32 || !Globals.isWorkerReady) return;
    const keys = Object.keys(AppState.initialTensionMap).map(Number).filter((k) => k >= 21 && k <= 108 && AppState.initialTensionMap[k] > 0).sort((a, b) => a - b);
    const denseB = new Float32Array(128).fill(0);

    if (keys.length === 0) {
        for (let i = 21; i <= 108; i++) denseB[i] = InharmonicityMath.defaultB(i);
    } else {
        const breakMidi = detectBassBreak(AppState.initialTensionMap);
        AppState.bassBreakMidi = breakMidi;
        const bassKeys = keys.filter((k) => k < breakMidi);
        const steelKeys = keys.filter((k) => k >= breakMidi);
        if (bassKeys.length > 0 && steelKeys.length > 0) {
            interpolateSection(bassKeys, AppState.initialTensionMap, 21, breakMidi - 1, denseB);
            interpolateSection(steelKeys, AppState.initialTensionMap, breakMidi, 108, denseB);
        } else {
            interpolateSection(keys, AppState.initialTensionMap, 21, 108, denseB);
        }
    }

    if (!AppState.fullTensionMap) AppState.fullTensionMap = new Float32Array(128);
    for (let i = 21; i <= 108; i++) {
        Globals.uiF32[601 + i] = denseB[i];
        AppState.fullTensionMap[i] = denseB[i];
    }
    if (Globals.uiI32) Atomics.store(Globals.uiI32, 600, 1);
}

export function syncSettingsToWasm() {
    const _uiI32 = Globals.uiI32 || (typeof window !== 'undefined' && window.uiI32);
    const _uiF32 = Globals.uiF32 || (typeof window !== 'undefined' && window.uiF32);
    const _ready = Globals.isWorkerReady || (typeof window !== 'undefined' && window.isWorkerReady);
    if (!_uiI32 || !_uiF32 || !_ready) return;

    _uiF32[401] = AppState.referencePitch;
    const strobeSl = $('strobeSlider');
    if (strobeSl) _uiF32[402] = +strobeSl.value;
    _uiI32[403] = AppState.isAdvancedOpen ? 1 : 0;
    _uiI32[404] = AppState.isGuidedMode ? 1 : 0;
    _uiI32[405] = AppState.guidedTarget;

    ['prom', 'clarity', 'subTol', 'bassSnr', 'grace', 'transThresh', 'trebleComp', 'nAtt', 'nRel', 'nHold', 'gAtt', 'gRel', 'envReset'].forEach((k, i) => {
        const sl = $(`${k}Slider`);
        if (sl) _uiF32[406 + i] = +sl.value;
    });

    _uiI32[419] = AppState.pitchRaiseState;
    _uiI32[440] = AppState.isPure12th ? 1 : 0;
    _uiF32[441] = Number.isFinite(AppState.stretchMultiplier) ? AppState.stretchMultiplier : 1.0;
    _uiI32[442] = (AppState.isGuidedMode && AppState.guidedTarget >= 21 && AppState.guidedTarget <= 108) ? AppState.guidedTarget : 0;
    _uiF32[443] = AppState.pitchRaiseState > 0 ? 200.0 : 85.0;

    const cRgb = getRgb(Globals.cachedColors.bg);
    const mRgb = getRgb(Globals.cachedColors.meterBg);
    const calRgb = getRgb(Globals.cachedColors.cal);
    const actRgb = getRgb(Globals.cachedColors.active);
    const rawRgb = getRgb(Globals.cachedColors.rawWave);
    const specRgb = getRgb(Globals.cachedColors.specLive);
    _uiF32[420] = cRgb[0]; _uiF32[421] = cRgb[1]; _uiF32[422] = cRgb[2];
    _uiF32[423] = mRgb[0]; _uiF32[424] = mRgb[1]; _uiF32[425] = mRgb[2];
    _uiF32[426] = calRgb[0]; _uiF32[427] = calRgb[1]; _uiF32[428] = calRgb[2];
    _uiF32[429] = actRgb[0]; _uiF32[430] = actRgb[1]; _uiF32[431] = actRgb[2];
    _uiF32[432] = rawRgb[0]; _uiF32[433] = rawRgb[1]; _uiF32[434] = rawRgb[2];
    _uiF32[435] = specRgb[0]; _uiF32[436] = specRgb[1]; _uiF32[437] = specRgb[2];

    _uiI32[438] = (typeof document !== 'undefined' && document.body.classList.contains('light-mode')) ? 1 : 0;
    _uiF32[439] = AppState.maxOverpullLimit;

    const tempOffsets = Temperaments[AppState.temperamentIdx].offsets;
    for (let i = 0; i < 12; i++) _uiF32[110 + i] = tempOffsets[i];

    Atomics.add(_uiI32, 400, 1);
}

export function verifyMemoryHealth() {
    if (!Globals.uiF32 || !Globals.uiI32) return { ok: false, reason: 'SAB_UNINITIALIZED' };
    const input = Globals.uiF32[750];
    const reflected = Globals.uiF32[751];
    const canary = (Atomics.load(Globals.uiI32, 752) >>> 0);
    if (canary !== CANARY_MAGIC) return { ok: false, reason: 'CANARY_CORRUPTED' };
    if (Math.abs(reflected - input * 2.0) > 1e-4) return { ok: false, reason: 'REFLECTION_MISMATCH' };
    return { ok: true, input, reflected };
}
