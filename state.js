// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Leaf module: zero internal imports (strict DAG architecture)

export const Temperaments = [
    { name: 'EQUAL', offsets: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { name: 'WERCK III', offsets: [0, -9.8, -3.9, -5.9, -9.8, -2.0, -9.8, -3.9, -7.8, -9.8, -3.9, -7.8] },
    { name: 'KIRNB III', offsets: [0, -9.8, -3.4, -5.9, -13.7, -2.0, -9.8, -3.4, -7.8, -6.8, -3.9, -11.7] },
    { name: 'VALLOTTI', offsets: [0, -5.9, -3.9, -2.0, -7.8, +2.0, -7.8, -2.0, -3.9, -5.9, 0, -9.8] },
    { name: 'YOUNG II', offsets: [0, -6.0, -2.0, -4.0, -6.0, +2.0, -8.0, 0, -4.0, -4.0, 0, -8.0] },
    { name: 'MEANTONE 1/4', offsets: [0, -24.0, -6.8, +10.3, -13.7, +3.4, -20.5, -3.4, -27.4, -10.3, +6.8, -17.1] },
    { name: 'CUSTOM', offsets: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
];

export const AppState = {
    referencePitch: 440,
    isFpsEnabled: false,
    isAdvancedOpen: false,
    isGuidedMode: false,
    guidedTarget: 60,
    isAutoAdvance: false,
    samplingTier: 0,
    strobeGear: 1,
    temperamentIdx: 0,
    pitchRaiseState: 0, // 0 = OFF, 1 = PRE-SWEEP, 2 = OVER-PULL
    isPure12th: false,
    isFrozen: false,
    floatCents: 0.0,
    stretchMultiplier: 1.0,
    displayConfidenceLimit: 3,
    maxOverpullLimit: 25.0,
    userHasInteracted: false,
    calibratedNotes: {},
    initialTensionMap: {},
    currentTuning: {},
    fullTensionMap: new Float32Array(128),
    confidenceBuckets: new Float32Array(128),
    keyMap: {},
    keyW: 1.0 / 52.0
};

export const Globals = {
    audioCtx: null,
    micStream: null,
    activeSource: null,
    gainNode: null,
    workletNode: null,
    tunerWorker: null,
    uiSab: null,
    uiI32: null,
    uiF32: null,
    ringSab: null,
    sabSlots: null,
    isWorkerReady: false,
    isInitializing: false,
    isLooping: false,
    loopFrameId: null,
    doorbellStop: null,
    forceGraphRedraw: true,
    displayConfidence: 0,
    candidateMidiDisplay: null,
    lastUiFrame: -1,
    lastCurveVersion: -1,
    fpsFrameCount: 0,
    fpsLastTime: 0,
    workerFramesCompleted: 0,
    wasmExecTimeTotal: 0,
    workerWatchdogTime: 0,
    hasWarnedSampleRate: false,
    sCanvas: null,
    sCtx: null,
    cachedDPR: 1,
    lastMenuScrollTime: 0,
    globalActiveSlider: null,
    globalMouseDown: false,
    globalActiveUpdate: null,
    needleCents: 0,
    strobePhase: 0,
    cachedColors: {
        bg: '#121212',
        border: '#333333',
        hist: '#222222',
        zeroLine: '#666666',
        spline: '#ffffff',
        beam: '#222222',
        meterBg: '#1a1a1a',
        calibratedNotes: '#00ff00',
        currentTuning: '#ffffff',
        needleCal: '#ffff00',
        active: '#00ccff',
        cal: '#ff0000',
        rawWave: '#444444',
        specLive: '#00ff00',
        pulseGold: '#ffcc00',
        frozen: '#00ffff'
    }
};

export const SettingsManager = {
    defaults: {
        gain: 1.0,
        prom: 12.0,
        clarity: 0.85,
        subTol: 25.0,
        bassSnr: 10.0,
        strobe: 1.0,
        grace: 30,
        transThresh: 15.0,
        trebleComp: 0.25,
        envReset: 6.0,
        refPitch: 440,
        nAtt: 0.001,
        nRel: 0.02,
        nHold: 0.0005,
        gAtt: 0.02,
        gRel: 0.15,
        conf: 3,
        opLimit: 25.0,
        stretchMult: 1.0,
        fps: false,
        adv: false,
        guided: false,
        guidedNote: 60,
        pure12: false,
        autoAdvance: false,
        samplingTier: 0,
        strobeGear: 1,
        temperamentIdx: 0,
        customTemperament: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    },
    load(saved) {
        if (!saved || typeof saved !== 'object') return { ...SettingsManager.defaults };
        return { ...SettingsManager.defaults, ...saved };
    }
};
