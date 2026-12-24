// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

/**
 * Maestro Piano Tuner — Root Orchestrator (Strict DAG: no internal module imports app.js).
 * WebAssembly (engine.wasm) handles all DSP & acoustic physics; JS orchestrates UI,
 * SharedArrayBuffer Atomics.waitAsync synchronization, and IndexedDB CRM storage.
 */
import * as CRM from './crm.js';
import { AcousticMath, TensionMath, InharmonicityMath, GraphMath, UiPhysics, Watchdog } from './math.js';
import { $, sp, noteNames, handleTwoClickConfirm, showInfoToast, showEngineAlert } from './utils.js';
import { AppState, Globals, SettingsManager, Temperaments } from './state.js';
import { syncSettingsToWasm, syncTensionToWasm, interpolateTensionMap, syncStretchToWasm, syncMapToWasm, verifyMemoryHealth, sabIdx } from './wasm.js';
import { spawnWorker, startSystem, stopAudio, tickMain, startDoorbellListener } from './audio.js';
import { refreshCanvasElements, updateMaestroUI, drawGraph, drawInhGraph, updateChecklistUI, updateGuidedUI } from './render.js';
import { StorageDB, StorageCache, syncChannel } from './storage.js';

export {
    StorageDB, StorageCache, syncChannel,
    AcousticMath, TensionMath, InharmonicityMath, GraphMath, UiPhysics, Watchdog,
    $, sp, noteNames, handleTwoClickConfirm, showInfoToast, showEngineAlert,
    AppState, Globals, Temperaments, SettingsManager,
    syncSettingsToWasm, syncTensionToWasm, interpolateTensionMap, syncStretchToWasm, syncMapToWasm, verifyMemoryHealth
};

let autoAdvanceFrames = 0;

const TIER_SEQUENCES = [
    [],
    [21, 28, 36, 40, 44, 48, 57, 69, 81, 93],
    [24, 29, 36, 41, 48, 53, 60, 65, 72, 77, 84, 89, 96, 101, 108],
    Array.from({ length: 88 }, (_, i) => i + 21)
];

let sessionSaveTimeout = null;
function triggerShadowSave() {
    if (sessionSaveTimeout) clearTimeout(sessionSaveTimeout);
    sessionSaveTimeout = setTimeout(() => {
        try {
            StorageCache.set('activeSession', {
                tensionMap: AppState.initialTensionMap,
                currentTuning: AppState.currentTuning,
                timestamp: Date.now()
            });
        } catch (e) {}
    }, 1500);
}

const bindLongPress = () => {
    const strobe = $('ph-strobe');
    if (!strobe || strobe.dataset.bound === '1') return;
    strobe.dataset.bound = '1';
    let timer;
    const clearNote = () => {
        if (!AppState.isGuidedMode) return;
        const target = AppState.guidedTarget;
        if (!AppState.confidenceBuckets) AppState.confidenceBuckets = new Float32Array(128);
        AppState.confidenceBuckets[target] = 0;
        delete AppState.initialTensionMap[target];
        if (AppState.currentTuning) delete AppState.currentTuning[target];
        syncMapToWasm();
        triggerShadowSave();
        if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([50, 50, 50]);
        showEngineAlert('CLEARED', `Measurements for ${noteNames[target % 12]} erased.`, true);
        const ring = $('snr-fill');
        if (ring) ring.style.stroke = 'var(--border)';
    };
    const start = (e) => { if (e.touches && e.touches.length > 1) return; timer = setTimeout(clearNote, 800); };
    const cancel = () => { if (timer) clearTimeout(timer); };
    strobe.addEventListener('touchstart', start, { passive: true });
    strobe.addEventListener('touchend', cancel);
    strobe.addEventListener('touchcancel', cancel);
    strobe.addEventListener('mousedown', start);
    strobe.addEventListener('mouseup', cancel);
    strobe.addEventListener('mouseleave', cancel);
};

export function toggleAutoAdvance(e) {
    if (e) sp(e);
    AppState.isAutoAdvance = !AppState.isAutoAdvance;
    const b = $('auto-advance-btn');
    if (b) {
        b.classList.toggle('active-frozen', AppState.isAutoAdvance);
        b.innerText = AppState.isAutoAdvance ? 'AUTO-ADVANCE: ON' : 'AUTO-ADVANCE: OFF';
    }
    showInfoToast(AppState.isAutoAdvance ? 'HANDS-FREE MODE' : 'MANUAL MODE', AppState.isAutoAdvance ? 'App will jump to next note in map when stable.' : 'Tap arrows to navigate notes.', null, false);
    saveSettings();
}

export function cycleSamplingTier(e) {
    if (e) sp(e);
    AppState.samplingTier = (AppState.samplingTier + 1) % 4;
    const b = $('sampling-tier-btn');
    if (b) {
        const labels = ['MAP: OFF', 'MAP: QUICK-10', 'MAP: STRUCTURAL', 'MAP: HD (88)'];
        b.innerText = labels[AppState.samplingTier];
        b.classList.toggle('active-adv', AppState.samplingTier > 0);
    }
    saveSettings();
}

export function cycleStrobeGear(e) {
    if (e) sp(e);
    const gears = [1, 2, 4, 6];
    const idx = gears.indexOf(AppState.strobeGear);
    AppState.strobeGear = gears[(idx + 1) % gears.length];
    const gb = $('gear-btn');
    if (gb) gb.innerText = `GEAR: ${AppState.strobeGear}x`;
    showInfoToast('STROBE ZOOM', `Visualizer now tracking partial ${AppState.strobeGear}`, null, false);
    saveSettings();
}

export function cycleTemperament(e) {
    if (e) sp(e);
    AppState.temperamentIdx = (AppState.temperamentIdx + 1) % Temperaments.length;
    const b = $('temperament-btn');
    if (b) {
        b.innerText = 'TEMP: ' + Temperaments[AppState.temperamentIdx].name;
        b.classList.toggle('active-frozen', AppState.temperamentIdx > 0);
    }
    saveSettings();
    Globals.forceGraphRedraw = true;
}

// Cached DOM refs & pre-allocated scratch buffers for zero-GC doorbell updates
const _xrayDbs = new Float32Array(12);
const _xrayLastScale = new Float32Array(12);
const _xrayLastColor = new Array(12).fill('');
let _telEl = null;
let _lastTelText = '';
let _lastTelDisplay = '';
let _lastTelColor = '';
let _xrayContEl = null;
let _xrayStatusEl = null;
let _lastXrayStatus = '';

export function processPassiveLearningAndAdvance() {
    if (!Globals.uiF32 || !Globals.uiI32) return;

    const s = sabIdx(1, 0);
    const rawPitch = Globals.uiF32[s] || 0;
    const confidence = Globals.uiF32[s + 2] || 0;
    const snr = Globals.uiF32[s + 4] || 0;
    const bVal = Globals.uiF32[s + 5] || 0;
    const startupFrames = Globals.uiI32[s + 6] || 0;
    const status = Globals.uiI32[s + 7] || 0;

    if (!_telEl && typeof document !== 'undefined') _telEl = $('telemetry-overlay');
    if (_telEl) {
        if (Globals.activeSource && startupFrames > 0 && startupFrames < 60) {
            const calibPct = Math.floor((startupFrames / 60) * 100);
            const txt = `[CALIBRATING ROOM NOISE: ${calibPct}%]`;
            if (txt !== _lastTelText) { _telEl.innerText = txt; _lastTelText = txt; }
            if (_lastTelDisplay !== 'block') { _telEl.style.display = 'block'; _lastTelDisplay = 'block'; }
            if (_lastTelColor !== '#ffcc00') { _telEl.style.color = '#ffcc00'; _lastTelColor = '#ffcc00'; }
        } else if (Globals.activeSource) {
            const confPct = Math.min(100, Math.max(0, confidence * 10)).toFixed(0);
            const unisonWidth = Number.isFinite(Globals.uiF32[s + 11]) ? Globals.uiF32[s + 11] : 0;
            const uniTag = unisonWidth >= 1.5 ? ` | UNI: ${unisonWidth.toFixed(1)}c!` : ` | UNI: ${unisonWidth.toFixed(1)}c`;
            const txt = `[TELEMETRY] PITCH: ${rawPitch.toFixed(1)}Hz | SNR: ${snr.toFixed(1)}dB | FIT: ${confPct}%${uniTag} | GEAR: ${AppState.strobeGear}x`;
            const col = status > 0 ? 'var(--calibrated-notes, #00ff00)' : '#ffcc00';
            if (txt !== _lastTelText) { _telEl.innerText = txt; _lastTelText = txt; }
            if (_lastTelDisplay !== 'block') { _telEl.style.display = 'block'; _lastTelDisplay = 'block'; }
            if (_lastTelColor !== col) { _telEl.style.color = col; _lastTelColor = col; }
        } else if (_lastTelDisplay !== 'none') {
            _telEl.style.display = 'none';
            _lastTelDisplay = 'none';
        }
    }

    if (AppState.isAdvancedOpen) {
        if (!_xrayContEl && typeof document !== 'undefined') _xrayContEl = $('xray-container');
        if (!_xrayStatusEl && typeof document !== 'undefined') _xrayStatusEl = $('xray-status');
        if (_xrayContEl) {
            let maxDb = -150;
            let maxSnr = 0;
            const hBase = sabIdx(19, 800);
            for (let i = 0; i < 12; i++) {
                const hDb = Globals.uiF32[hBase + i * 4 + 1];
                const hSnr = Globals.uiF32[hBase + i * 4 + 2] || 0;
                const d = Number.isFinite(hDb) ? hDb : -150;
                _xrayDbs[i] = d;
                if (d > maxDb) maxDb = d;
                if (hSnr > maxSnr) maxSnr = hSnr;
            }
            const activeSignal = status > 0 && maxDb > -110;
            const children = _xrayContEl.children;
            for (let i = 0; i < 12; i++) {
                const bar = children[i];
                if (!bar) continue;
                let scale = 0.04;
                let color = '#333';
                if (activeSignal && _xrayDbs[i] > -120) {
                    const relDb = _xrayDbs[i] - maxDb;
                    scale = Math.min(1, Math.max(0.04, (relDb + 48) / 48));
                    color = relDb > -18 ? 'var(--spec-live)' : (relDb > -34 ? 'var(--frozen)' : '#475569');
                }
                if (Math.abs(scale - _xrayLastScale[i]) > 0.005) {
                    bar.style.transform = `scaleY(${scale.toFixed(3)})`;
                    _xrayLastScale[i] = scale;
                }
                if (color !== _xrayLastColor[i]) {
                    bar.style.background = color;
                    _xrayLastColor[i] = color;
                }
            }
            if (_xrayStatusEl) {
                let sTxt;
                if (status === 1) {
                    if (bVal === 0.0 && rawPitch > 10) sTxt = 'PURE TONE (B=0) - STRETCH BYPASSED';
                    else if (confidence < 3) sTxt = 'LOW CONFIDENCE - WAITING TO SETTLE...';
                    else if (maxSnr < 5.0) sTxt = 'REJECTED: LOW HARMONIC DENSITY';
                    else sTxt = 'CALCULATING INHARMONICITY...';
                } else if (status === 2) {
                    sTxt = bVal === 0.0 ? 'REFERENCE FREQUENCY LOCKED (B=0)' : `STRING VERIFIED: B = ${bVal.toFixed(6)}`;
                } else {
                    sTxt = 'AWAITING SIGNAL...';
                }
                if (sTxt !== _lastXrayStatus) { _xrayStatusEl.innerText = sTxt; _lastXrayStatus = sTxt; }
            }
        }
    }

    if (!AppState.isGuidedMode) {
        autoAdvanceFrames = 0;
        return;
    }

    if (!AppState.confidenceBuckets) AppState.confidenceBuckets = new Float32Array(128);
    const target = AppState.guidedTarget;
    const targetDisp = $('target-display');
    const ring = $('snr-fill');

    if (AppState.confidenceBuckets[target] > 0) {
        AppState.confidenceBuckets[target] = Math.max(0, AppState.confidenceBuckets[target] - 0.5);
    }

    if (status === 2 && rawPitch > 10.0) {
        // Globals.uiF32[sabIdx(6, 200) + target] (WASM MEM.stretch[target]) already includes the active
        // temperament offset; compute directly from ET so temperament is never double-counted.
        const etPitch = AppState.referencePitch * Math.pow(2, (target - 69) / 12);
        const stretchCents = Globals.uiF32[sabIdx(6, 200) + target] || 0;
        const finalTarget = etPitch * Math.pow(2, stretchCents / 1200);

        let overpullCents = 0;
        if (!AppState.currentTuning) AppState.currentTuning = {};

        if (AppState.pitchRaiseState === 1 && snr > 5.0) {
            AppState.currentTuning[target] = rawPitch;
            const measCents = 1200 * Math.log2(rawPitch / finalTarget);
            if (targetDisp) {
                targetDisp.innerText = `MEASURED: ${measCents > 0 ? '+' : ''}${measCents.toFixed(1)}c`;
                targetDisp.style.color = '#ffaa00';
            }
        } else if (AppState.pitchRaiseState === 2 && AppState.currentTuning[target]) {
            const measPitch = AppState.currentTuning[target];
            const measCents = 1200 * Math.log2(measPitch / finalTarget);
            const secDeficits = {};
            for (const [kStr, pHz] of Object.entries(AppState.currentTuning)) {
                const km = Number(kStr);
                if (km >= 21 && km <= 108 && pHz > 10) {
                    const kEt = AppState.referencePitch * Math.pow(2, (km - 69) / 12);
                    const kTgt = kEt * Math.pow(2, (Globals.uiF32[sabIdx(6, 200) + km] || 0) / 1200);
                    secDeficits[km] = 1200 * Math.log2(pHz / kTgt);
                }
            }
            overpullCents = AcousticMath.calculateSectionalOverpull(measCents, target, secDeficits, AppState.maxOverpullLimit);
            if (targetDisp) {
                targetDisp.innerText = `OVERPULL: ${overpullCents > 0 ? '+' : ''}${overpullCents.toFixed(1)}c`;
                targetDisp.style.color = 'var(--frozen)';
            }
        } else if (targetDisp) {
            const stBase = sabIdx(6, 200);
            const stretchSlice = Globals.uiF32 ? Globals.uiF32.subarray(stBase, stBase + 128) : null;
            const chk = AcousticMath.getIntervalCheck(target, AppState.referencePitch, stretchSlice, AppState.fullTensionMap);
            if (chk) {
                targetDisp.innerText = `CHK ${chk.type} ${chk.otherName}: ${chk.beatsHz.toFixed(1)} Hz`;
                targetDisp.style.color = 'var(--frozen)';
            } else {
                targetDisp.innerText = '';
            }
        }

        const compensatedTarget = finalTarget * Math.pow(2, overpullCents / 1200);
        const cents = 1200 * Math.log2(rawPitch / compensatedTarget);

        if (Math.abs(cents) < 1.0 && snr > 3.0) {
            let points = (confidence * snr) / 5.0;
            if (rawPitch > 1000) points *= 3.0;
            else if (rawPitch < 150) points *= 0.5;
            AppState.confidenceBuckets[target] = Math.min(100, AppState.confidenceBuckets[target] + points + 0.5);
        }

        let isValidStrike = true;
        const existingB = AppState.initialTensionMap[target];
        if (existingB && existingB > 0.000001 && bVal > 0.0) {
            const deviation = Math.abs(bVal - existingB) / existingB;
            if (deviation > 0.25) {
                isValidStrike = false;
                if (_xrayStatusEl && AppState.isAdvancedOpen) _xrayStatusEl.innerText = 'REJECTED: INHARMONICITY JITTER (>25% DEVIATION)';
            }
        }

        // Decoupled robust median B learning: inharmonicity B is a geometric string property
        // valid even when a piano is up to +-65c out of tune (e.g. during Pitch-Raise Pass 1).
        if (isValidStrike && bVal > 0.000005 && bVal < 0.025 && snr > 12.0 && Math.abs(cents) < 65.0) {
            if (!AppState.bSamples) AppState.bSamples = {};
            if (!AppState.bSamples[target]) AppState.bSamples[target] = [];
            const buf = AppState.bSamples[target];
            buf.push(bVal);
            if (buf.length > 7) buf.shift();
            if (buf.length >= 3) {
                const sorted = buf.slice().sort((a, b) => a - b);
                const medB = sorted[Math.floor(sorted.length / 2)];
                if (!existingB || Math.abs(medB - existingB) / existingB > 0.02) {
                    AppState.initialTensionMap[target] = medB;
                    syncMapToWasm();
                    triggerShadowSave();
                }
            }
        }

        if (isValidStrike && bVal > 0.0000001 && bVal < 0.02 && AppState.confidenceBuckets[target] >= 100) {
            if (!AppState.initialTensionMap[target]) {
                AppState.initialTensionMap[target] = bVal;
                syncMapToWasm();
                triggerShadowSave();
            }
        }
    }

    if (ring) {
        const pct = AppState.confidenceBuckets[target] / 100.0;
        ring.style.strokeDashoffset = 1005.3 - 1005.3 * pct;

        const noteDisp = $('note');
        const centsDisp = $('cents-display');

        if (bVal === 0.0 && status === 2) {
            ring.style.stroke = '#00ccff';
            if (noteDisp) noteDisp.style.color = '#00ccff';
            if (centsDisp) centsDisp.style.color = '#00ccff';
            autoAdvanceFrames = 0;
        } else if (pct >= 1.0) {
            ring.style.stroke = 'var(--calibrated-notes)';
            if (noteDisp) noteDisp.style.color = 'var(--calibrated-notes)';
            if (centsDisp) centsDisp.style.color = 'var(--calibrated-notes)';

            if (AppState.isAutoAdvance) {
                autoAdvanceFrames++;
                if (autoAdvanceFrames > 15) {
                    autoAdvanceFrames = 0;
                    AppState.confidenceBuckets[target] = 0;
                    if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([30, 50, 30]);
                    showEngineAlert('LOCKED', `Note ${noteNames[target % 12]} mapped.`);

                    if (AppState.samplingTier > 0) {
                        const seq = TIER_SEQUENCES[AppState.samplingTier];
                        const currentIndex = seq.indexOf(target);
                        if (currentIndex !== -1 && currentIndex < seq.length - 1) setGuidedNoteFromList(seq[currentIndex + 1]);
                        else { showEngineAlert('MAP COMPLETE', 'All target notes sampled.'); toggleAutoAdvance(); }
                    } else {
                        shiftGuided(1);
                    }
                }
            }
        } else {
            ring.style.stroke = 'var(--pulse-gold)';
            if (noteDisp) noteDisp.style.color = '';
            if (centsDisp) centsDisp.style.color = '';
            autoAdvanceFrames = 0;
        }
    }
}

export function toggleTheme(e) {
    sp(e);
    if (typeof document === 'undefined') return;
    document.body.classList.toggle('light-mode');
    try { StorageCache.set('theme', document.body.classList.contains('light-mode') ? 'light' : 'dark'); } catch (E) {}
    if (typeof window !== 'undefined' && window.updateColorCache) window.updateColorCache();
}

export function updateColorBtnUI(themeClass) {
    const btn = $('color-btn');
    if (!btn) return;
    const tc = themeClass || StorageCache.get('colorTheme') || 'theme-purple';
    if (tc === 'theme-green') btn.innerText = 'COLOR: GREEN';
    else if (tc === 'theme-cyan') btn.innerText = 'COLOR: CYAN';
    else btn.innerText = 'COLOR: PURP';
}

export function cycleColorTheme(e) {
    sp(e);
    if (typeof document === 'undefined') return;
    const classes = ['theme-purple', 'theme-green', 'theme-cyan'];
    const current = classes.find((c) => document.body.classList.contains(c)) || 'theme-purple';
    const nextClass = classes[(classes.indexOf(current) + 1) % classes.length];
    document.body.classList.remove(...classes);
    if (nextClass !== 'theme-purple') document.body.classList.add(nextClass);
    try { StorageCache.set('colorTheme', nextClass); } catch (E) {}
    updateColorBtnUI(nextClass);
    if (typeof window !== 'undefined' && window.updateColorCache) window.updateColorCache();
}

export function setGuidedNoteFromList(m) {
    AppState.guidedTarget = Math.max(21, Math.min(108, m));
    if (!AppState.isGuidedMode) {
        AppState.isGuidedMode = true;
        const b = $('guided-btn');
        if (b) { b.classList.add('active-frozen'); b.innerText = 'GUIDED: ON'; }
        const c = $('guided-controls');
        if (c) c.style.display = 'flex';
    }
    updateGuidedUI();
    if ($('list-overlay') && $('list-overlay').classList.contains('visible')) updateChecklistUI();
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function loadSettings() {
    const s = SettingsManager.load(StorageCache.get('tunerSettings'));
    const r = s.refPitch;
    const refSl = $('refSlider');
    if (refSl) { refSl.value = { 432: 0, 440: 1, 442: 2 }[r] ?? 1; const rv = $('refVal'); if (rv) rv.innerText = r + ' Hz'; }
    AppState.referencePitch = r;
    AppState.isFpsEnabled = s.fps;
    if ($('fps-display')) $('fps-display').style.display = AppState.isFpsEnabled ? 'block' : 'none';
    if ($('fps-btn')) { $('fps-btn').innerText = AppState.isFpsEnabled ? 'FPS: ON' : 'FPS: OFF'; $('fps-btn').classList.toggle('active-adv', AppState.isFpsEnabled); }
    AppState.isAdvancedOpen = s.adv;
    if ($('advanced-panel')) $('advanced-panel').style.display = AppState.isAdvancedOpen ? 'flex' : 'none';
    if ($('toggle-advanced-btn')) $('toggle-advanced-btn').classList.toggle('active-adv', AppState.isAdvancedOpen);

    AppState.isGuidedMode = s.guided;
    const gn = Number(s.guidedNote);
    AppState.guidedTarget = Number.isFinite(gn) ? Math.max(21, Math.min(108, Math.round(gn))) : 60;
    AppState.isAutoAdvance = Boolean(s.autoAdvance);
    const st = Number(s.samplingTier);
    AppState.samplingTier = (Number.isInteger(st) && st >= 0 && st < TIER_SEQUENCES.length) ? st : 0;
    const sg = Number(s.strobeGear);
    AppState.strobeGear = (sg === 1 || sg === 2 || sg === 4 || sg === 6) ? sg : 1;
    if (Array.isArray(s.customTemperament) && s.customTemperament.length === 12) {
        const dst = Temperaments[Temperaments.length - 1].offsets;
        for (let i = 0; i < 12; i++) {
            const v = Number(s.customTemperament[i]);
            dst[i] = Number.isFinite(v) ? Math.max(-50, Math.min(50, v)) : 0;
        }
    }
    AppState.temperamentIdx = (s.temperamentIdx >= 0 && s.temperamentIdx < Temperaments.length) ? s.temperamentIdx : 0;

    if ($('guided-btn')) { $('guided-btn').classList.toggle('active-frozen', AppState.isGuidedMode); $('guided-btn').innerText = AppState.isGuidedMode ? 'GUIDED: ON' : 'GUIDED: OFF'; }
    if ($('guided-controls')) $('guided-controls').style.display = AppState.isGuidedMode ? 'flex' : 'none';
    if (AppState.isGuidedMode) updateGuidedUI();

    if ($('auto-advance-btn')) { $('auto-advance-btn').classList.toggle('active-frozen', AppState.isAutoAdvance); $('auto-advance-btn').innerText = AppState.isAutoAdvance ? 'AUTO-ADVANCE: ON' : 'AUTO-ADVANCE: OFF'; }
    if ($('sampling-tier-btn')) { $('sampling-tier-btn').innerText = ['MAP: OFF', 'MAP: QUICK-10', 'MAP: STRUCTURAL', 'MAP: HD (88)'][AppState.samplingTier]; $('sampling-tier-btn').classList.toggle('active-adv', AppState.samplingTier > 0); }
    if ($('gear-btn')) $('gear-btn').innerText = `GEAR: ${AppState.strobeGear}x`;
    if ($('temperament-btn')) { $('temperament-btn').innerText = 'TEMP: ' + Temperaments[AppState.temperamentIdx].name; $('temperament-btn').classList.toggle('active-frozen', AppState.temperamentIdx > 0); }

    AppState.displayConfidenceLimit = s.conf;
    AppState.maxOverpullLimit = s.opLimit;
    AppState.isPure12th = s.pure12;
    if ($('pure12-btn')) {
        $('pure12-btn').innerText = AppState.isPure12th ? 'PURE 12TH: ON' : 'PURE 12TH: OFF';
        $('pure12-btn').classList.toggle('active-frozen', AppState.isPure12th);
    }
    AppState.stretchMultiplier = s.stretchMult;

    [['gain', 3, 'x'], ['opLimit', 1, ' c'], ['stretchMult', 2, 'x']].forEach(([k, dec, unit]) => {
        const v = s[k];
        const sl = $(`${k}Slider`);
        if (sl) {
            sl.value = v;
            const sv = $(`${k}Val`);
            if (sv) sv.innerText = (+v).toFixed(dec) + unit;
        }
    });
    if ($('freeze-btn')) { $('freeze-btn').innerText = AppState.isFrozen ? 'FREEZE: ON' : 'FREEZE: OFF'; $('freeze-btn').classList.toggle('active-frozen', AppState.isFrozen); }
    if ($('floatSlider')) $('floatSlider').value = AppState.floatCents || 0;
    if ($('floatVal')) { const fc = AppState.floatCents || 0; $('floatVal').innerText = `${fc > 0 ? '+' : ''}${fc.toFixed(1)} c`; }
    if ($('pr-off')) updatePRUI();
    updateColorBtnUI();
    try { if (Globals.gainNode && $('gainSlider')) Globals.gainNode.gain.value = parseFloat($('gainSlider').value) || 1.0; } catch (e) {}
    syncSettingsToWasm();
}

export function saveSettings() {
    const getV = (id, fb) => { const el = $(id); return el ? +el.value : fb; };
    const refSl = $('refSlider');
    const r = refSl ? ([432, 440, 442][+refSl.value] ?? AppState.referencePitch) : AppState.referencePitch;

    const s = {
        ...SettingsManager.defaults,
        gain: getV('gainSlider', 1.0),
        refPitch: r,
        opLimit: getV('opLimitSlider', 25.0),
        stretchMult: getV('stretchMultSlider', 1.0),
        fps: AppState.isFpsEnabled,
        adv: AppState.isAdvancedOpen,
        guided: AppState.isGuidedMode,
        guidedNote: AppState.guidedTarget,
        pure12: AppState.isPure12th,
        autoAdvance: AppState.isAutoAdvance,
        samplingTier: AppState.samplingTier,
        strobeGear: AppState.strobeGear,
        temperamentIdx: AppState.temperamentIdx,
        customTemperament: [...Temperaments[Temperaments.length - 1].offsets]
    };
    StorageCache.set('tunerSettings', s);
    AppState.referencePitch = r;
    AppState.displayConfidenceLimit = s.conf;
    AppState.maxOverpullLimit = s.opLimit;
    AppState.stretchMultiplier = s.stretchMult;
    try { if (Globals.gainNode) Globals.gainNode.gain.value = s.gain || 1.0; } catch (e) {}
    syncSettingsToWasm();
    syncStretchToWasm();
}

export async function initApp() {
    await StorageCache.init();
    const activeSession = StorageCache.get('activeSession');
    if (activeSession && activeSession.tensionMap) {
        const ageHours = (Date.now() - activeSession.timestamp) / (1000 * 60 * 60);
        if (ageHours < 24) {
            AppState.initialTensionMap = activeSession.tensionMap || {};
            AppState.currentTuning = activeSession.currentTuning || {};
            showInfoToast('SESSION RESTORED', 'Recovered previous tuning session.', null, false);
        }
    }

    if (typeof document !== 'undefined') {
        const t = StorageCache.get('theme');
        if (t === 'light') document.body.classList.add('light-mode');
        const c = StorageCache.get('colorTheme');
        if (c) document.body.classList.add(c);
    }

    const svCal = StorageCache.get('calibratedNotes');
    if (svCal && Object.keys(AppState.initialTensionMap).length === 0) Object.assign(AppState.calibratedNotes, svCal);

    await CRM.initCRM();
    refreshCanvasElements();
    syncStretchToWasm();
    interpolateTensionMap();
    syncMapToWasm();
    drawGraph();
    loadSettings();
    bindControlListeners();
    bindLongPress();
}

export function bindControlListeners() {
    if (typeof document === 'undefined') return;
    const bindSlider = (id, onUpdate) => {
        const el = $(id);
        if (!el || el.dataset.bound === '1') return;
        el.dataset.bound = '1';
        el.addEventListener('input', () => {
            onUpdate(+el.value);
            saveSettings();
            Globals.forceGraphRedraw = true;
        });
    };
    bindSlider('refSlider', (v) => {
        const hz = [432, 440, 442][v] ?? 440;
        const rv = $('refVal');
        if (rv) rv.innerText = `${hz} Hz`;
        AppState.referencePitch = hz;
    });
    bindSlider('gainSlider', (v) => {
        const gv = $('gainVal');
        if (gv) gv.innerText = `${v.toFixed(3)}x`;
        try { if (Globals.gainNode) Globals.gainNode.gain.value = v || 1.0; } catch (e) {}
    });
    bindSlider('stretchMultSlider', (v) => {
        const sv = $('stretchMultVal');
        if (sv) sv.innerText = `${v.toFixed(2)}x`;
        AppState.stretchMultiplier = v;
    });
    bindSlider('opLimitSlider', (v) => {
        const ov = $('opLimitVal');
        if (ov) ov.innerText = `${v.toFixed(1)} c`;
        AppState.maxOverpullLimit = v;
    });
    bindSlider('floatSlider', (v) => {
        const fv = $('floatVal');
        if (fv) fv.innerText = `${v > 0 ? '+' : ''}${v.toFixed(1)} c`;
        AppState.floatCents = v;
    });
}

export function closeOverlay(id) {
    const el = $(id);
    if (el) el.classList.remove('visible');
}

export function closeAllOverlays(except) {
    ['inh-overlay', 'list-overlay', 'library-overlay', 'temp-overlay'].forEach((id) => {
        if (id !== except) closeOverlay(id);
    });
    const menu = $('dropdown-menu');
    if (menu) menu.classList.remove('show');
}

export function closeMenu(e) { if (e) sp(e); const m = $('dropdown-menu'); if (m) m.classList.remove('show'); }
export function toggleMenu(e) { sp(e); const m = $('dropdown-menu'); if (m) m.classList.toggle('show'); }
export function toggleInhGraph(e) { sp(e); const o = $('inh-overlay'); if (!o) return; if (o.classList.contains('visible')) o.classList.remove('visible'); else { closeAllOverlays('inh-overlay'); o.classList.add('visible'); drawInhGraph(); } }
export function toggleList(e) { sp(e); const o = $('list-overlay'); if (!o) return; if (o.classList.contains('visible')) o.classList.remove('visible'); else { closeAllOverlays('list-overlay'); o.classList.add('visible'); updateChecklistUI(); } }

export function toggleFps(e) {
    sp(e);
    AppState.isFpsEnabled = !AppState.isFpsEnabled;
    if ($('fps-display')) $('fps-display').style.display = AppState.isFpsEnabled ? 'block' : 'none';
    if ($('fps-btn')) { $('fps-btn').innerText = AppState.isFpsEnabled ? 'FPS: ON' : 'FPS: OFF'; $('fps-btn').classList.toggle('active-adv', AppState.isFpsEnabled); }
    saveSettings();
}

export function togglePure12(e) {
    sp(e);
    AppState.isPure12th = !AppState.isPure12th;
    const b = $('pure12-btn');
    if (b) {
        b.innerText = AppState.isPure12th ? 'PURE 12TH: ON' : 'PURE 12TH: OFF';
        b.classList.toggle('active-frozen', AppState.isPure12th);
    }
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function toggleTempEditor(e) {
    sp(e);
    const ov = $('temp-overlay');
    if (!ov) return;
    const grid = $('temp-grid');
    if (grid) {
        const cur = Temperaments[Temperaments.length - 1].offsets;
        grid.innerHTML = noteNames.map((n, i) =>
            `<label style="display:flex;justify-content:space-between;gap:6px;font-size:12px;">${n}<input id="ctemp-${i}" type="number" step="0.1" min="-50" max="50" value="${cur[i]}" style="width:62px;"></label>`
        ).join('');
    }
    closeAllOverlays('temp-overlay');
    ov.classList.add('visible');
}

export function applyCustomTemp(e) {
    sp(e);
    const dst = Temperaments[Temperaments.length - 1].offsets;
    for (let i = 0; i < 12; i++) {
        const el = $(`ctemp-${i}`);
        const v = el ? parseFloat(el.value) : dst[i];
        dst[i] = Number.isFinite(v) ? Math.max(-50, Math.min(50, v)) : 0;
    }
    AppState.temperamentIdx = Temperaments.length - 1;
    const b = $('temperament-btn');
    if (b) { b.innerText = 'TEMP: CUSTOM'; b.classList.add('active-frozen'); }
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function resetCustomTemp(e) {
    sp(e);
    const dst = Temperaments[Temperaments.length - 1].offsets;
    dst.fill(0);
    for (let i = 0; i < 12; i++) {
        const el = $(`ctemp-${i}`);
        if (el) el.value = '0';
    }
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function toggleFreeze(e) {
    sp(e);
    AppState.isFrozen = !AppState.isFrozen;
    const b = $('freeze-btn');
    if (b) {
        b.innerText = AppState.isFrozen ? 'FREEZE: ON' : 'FREEZE: OFF';
        b.classList.toggle('active-frozen', AppState.isFrozen);
    }
    syncSettingsToWasm();
}

export function toggleAdvanced(e) {
    sp(e);
    AppState.isAdvancedOpen = !AppState.isAdvancedOpen;
    if ($('advanced-panel')) $('advanced-panel').style.display = AppState.isAdvancedOpen ? 'flex' : 'none';
    if ($('toggle-advanced-btn')) $('toggle-advanced-btn').classList.toggle('active-adv', AppState.isAdvancedOpen);
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function setPitchRaise(e, state) {
    if (typeof e === 'number') { state = e; e = null; }
    sp(e);
    if (AppState.pitchRaiseState === state) return;
    AppState.pitchRaiseState = state;
    updatePRUI();
    syncSettingsToWasm();
    syncTensionToWasm();
    Globals.forceGraphRedraw = true;
}

function updatePRUI() {
    if (!$('pr-off')) return;
    $('pr-off').classList.toggle('active', AppState.pitchRaiseState === 0);
    $('pr-meas').classList.toggle('active', AppState.pitchRaiseState === 1);
    $('pr-app').classList.toggle('active', AppState.pitchRaiseState === 2);
}

export function toggleGuided(e) {
    sp(e);
    AppState.isGuidedMode = !AppState.isGuidedMode;
    if ($('guided-btn')) { $('guided-btn').classList.toggle('active-frozen', AppState.isGuidedMode); $('guided-btn').innerText = AppState.isGuidedMode ? 'GUIDED: ON' : 'GUIDED: OFF'; }
    if ($('guided-controls')) $('guided-controls').style.display = AppState.isGuidedMode ? 'flex' : 'none';
    if (AppState.isGuidedMode) updateGuidedUI();
    syncSettingsToWasm();
    saveSettings();
}

export function shiftGuided(dir) {
    const target = AppState.guidedTarget + (dir || 0);
    if (target > 108) {
        showEngineAlert('TUNING COMPLETE', 'End of piano reached.');
        AppState.isGuidedMode = false;
        return;
    }
    AppState.guidedTarget = Math.max(21, Math.min(108, target));
    updateGuidedUI();
    syncSettingsToWasm();
    saveSettings();
    Globals.forceGraphRedraw = true;
}

export function clearAll(e) {
    sp(e);
    const b = $('clear-all-btn');
    handleTwoClickConfirm(b, 'SURE?', 'CLEAR ALL (NEW PIANO)', () => {
        AppState.calibratedNotes = {};
        AppState.initialTensionMap = {};
        AppState.currentTuning = {};
        AppState.fullTensionMap = new Float32Array(128);
        AppState.isGuidedMode = false;
        AppState.guidedTarget = 60;
        StorageCache.remove('calibratedNotes');
        StorageCache.remove('tensionMap');
        StorageCache.remove('activeSession');
        syncStretchToWasm();
        syncMapToWasm();
        Globals.forceGraphRedraw = true;
    });
}

export function quickSave(e) {
    sp(e);
    CRM.saveToLibrary('quick');
}

export function resetDefaults(e) {
    sp(e);
    handleTwoClickConfirm(e ? e.target : null, 'SURE?', 'RESET DEFAULTS', () => {
        const wf = { isGuided: AppState.isGuidedMode, guidedTarget: AppState.guidedTarget, prState: AppState.pitchRaiseState };
        AppState.isFrozen = false;
        AppState.floatCents = 0.0;
        StorageCache.remove('tunerSettings');
        loadSettings();
        AppState.isGuidedMode = wf.isGuided;
        AppState.guidedTarget = wf.guidedTarget;
        AppState.pitchRaiseState = wf.prState;
        saveSettings();
    });
}

export const __TEST_API__ = {
    initApp, AcousticMath, TensionMath, InharmonicityMath, GraphMath, SettingsManager, UiPhysics, Watchdog,
    interpolateTensionMap, syncStretchToWasm, drawInhGraph, updateChecklistUI, updateGuidedUI,
    saveSettings, loadSettings, syncSettingsToWasm, stopAudio, quickSave, handleTwoClickConfirm,
    showInfoToast, showEngineAlert, drawGraph, tickMain, startDoorbellListener, verifyMemoryHealth,
    updateLayout: () => tickMain(performance.now()),
    syncTensionToWasm, updateMaestroUI, refreshCanvasElements,
    get StorageDB() { return StorageDB; },
    get StorageCache() { return StorageCache; },
    setGuidedNoteFromList,
    get syncChannel() { return syncChannel; },
    toggleTheme, cycleColorTheme, setPitchRaise, toggleGuided, shiftGuided, clearAll, resetDefaults,
    toggleFps, togglePure12, toggleFreeze, toggleTempEditor, applyCustomTemp, resetCustomTemp, bindControlListeners, toggleAdvanced, toggleMenu, closeMenu, closeOverlay, closeAllOverlays, toggleInhGraph, toggleList,
    toggleAutoAdvance, cycleSamplingTier, processPassiveLearningAndAdvance, syncMapToWasm, cycleStrobeGear, cycleTemperament,
    get isWorkerReady() { return Globals.isWorkerReady; }, set isWorkerReady(v) { Globals.isWorkerReady = v; },
    get uiI32() { return Globals.uiI32; }, set uiI32(v) { Globals.uiI32 = v; },
    get uiF32() { return Globals.uiF32; }, set uiF32(v) { Globals.uiF32 = v; },
    get uiSab() { return Globals.uiSab; }, set uiSab(v) { Globals.uiSab = v; },
    get forceGraphRedraw() { return Globals.forceGraphRedraw; }, set forceGraphRedraw(v) { Globals.forceGraphRedraw = v; },
    get workerFramesCompleted() { return Globals.workerFramesCompleted; }, set workerFramesCompleted(v) { Globals.workerFramesCompleted = v; },
    __resetInternalState: async () => {
        stopAudio();
        Globals.lastUiFrame = -1;
        Globals.lastCurveVersion = -1;
        Globals.workerFramesCompleted = 0;
        Globals.workerWatchdogTime = performance.now();
        await StorageCache.clear();
        StorageDB.dbPromise = null;
        StorageDB._activeDbName = null;
        StorageDB._dbNameOverride = null;
    }
};

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.updateColorCache = () => {
        const s = getComputedStyle(document.body);
        Globals.cachedColors.bg = s.getPropertyValue('--bg').trim() || '#121212';
        Globals.cachedColors.border = s.getPropertyValue('--border').trim() || '#333333';
        Globals.cachedColors.calibratedNotes = s.getPropertyValue('--calibrated-notes').trim() || '#00ff00';
        Globals.cachedColors.active = s.getPropertyValue('--active').trim() || '#00ccff';
        Globals.cachedColors.pulseGold = s.getPropertyValue('--pulse-gold').trim() || '#ffcc00';
        syncSettingsToWasm();
        Globals.forceGraphRedraw = true;
    };

    Object.assign(window, {
        toggleTheme, cycleColorTheme, setPitchRaise, toggleGuided, shiftGuided,
        clearAll, quickSave, resetDefaults, toggleFps, togglePure12, toggleFreeze, toggleTempEditor, applyCustomTemp, resetCustomTemp, toggleAdvanced, toggleMenu,
        closeMenu, closeOverlay, closeAllOverlays, toggleInhGraph, toggleList, toggleAutoAdvance,
        cycleSamplingTier, cycleStrobeGear, cycleTemperament, setGuidedNoteFromList
    });

    if (!window.__TEST_MODE__) {
        const boot = () => initApp().catch((err) => showInfoToast('BOOT ERROR', err.message, 4000, true));
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
        else boot();

        if (!window.crossOriginIsolated && typeof SharedArrayBuffer === 'undefined') {
            const tp = $('tap-prompt');
            if (tp) {
                tp.innerText = window.isSecureContext
                    ? 'ENABLING CROSS-ORIGIN ISOLATION — RELOADING...'
                    : 'REQUIRES HTTPS OR LOCALHOST FOR SHAREDARRAYBUFFER';
            }
        }

        const startHandler = async (e) => {
            if (e && e.target && e.target.closest && e.target.closest('button, a, input, select, .overlay, .dropdown-content')) return;
            if (Globals.activeSource || Globals.isInitializing) return;
            if (typeof SharedArrayBuffer === 'undefined') {
                showInfoToast(
                    'ACTIVATING ISOLATION',
                    window.isSecureContext
                        ? 'Cross-origin isolation is initializing; page will reload automatically.'
                        : 'Open over HTTPS or localhost to enable SharedArrayBuffer.',
                    3000,
                    false
                );
                return;
            }
            const tp = $('tap-prompt');
            if (tp) tp.style.display = 'none';
            await startSystem(processPassiveLearningAndAdvance);
        };
        const uiActions = {
            crmDeleteSelected: (e) => CRM.deleteSelectedLibrary(e),
            crmExport: () => CRM.exportLibrary(),
            crmSaveNamed: () => CRM.saveToLibrary('named'),
            crmToggleSort: () => CRM.toggleLibSort(),
            crmToggleLibrary: (e) => CRM.toggleLibrary(e),
            applyCustomTemp: (e) => applyCustomTemp(e),
            clearAll: (e) => clearAll(e),
            closeOverlay: (_e, arg) => closeOverlay(arg),
            cycleColorTheme: (e) => cycleColorTheme(e),
            cycleSamplingTier: (e) => cycleSamplingTier(e),
            cycleStrobeGear: (e) => cycleStrobeGear(e),
            cycleTemperament: (e) => cycleTemperament(e),
            quickSave: (e) => quickSave(e),
            resetCustomTemp: (e) => resetCustomTemp(e),
            resetDefaults: (e) => resetDefaults(e),
            setPitchRaise: (e, arg) => setPitchRaise(e, Number(arg)),
            shiftGuided: (_e, arg) => shiftGuided(Number(arg)),
            toggleAdvanced: (e) => toggleAdvanced(e),
            toggleAutoAdvance: (e) => toggleAutoAdvance(e),
            toggleFps: (e) => toggleFps(e),
            toggleFreeze: (e) => toggleFreeze(e),
            toggleGuided: (e) => toggleGuided(e),
            toggleInhGraph: (e) => toggleInhGraph(e),
            toggleList: (e) => toggleList(e),
            toggleMenu: (e) => toggleMenu(e),
            togglePure12: (e) => togglePure12(e),
            toggleTempEditor: (e) => toggleTempEditor(e),
            toggleTheme: (e) => toggleTheme(e),
        };
        document.addEventListener('click', (e) => {
            const el = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
            if (!el) return;
            const fn = uiActions[el.dataset.action];
            if (fn) fn(e, el.dataset.arg);
        });
        document.addEventListener('input', (e) => {
            const el = e.target;
            if (el && el.dataset && el.dataset.inputAction === 'crmRenderLibrary') {
                CRM.renderLibrary();
            }
        });
        document.addEventListener('change', (e) => {
            const el = e.target;
            if (el && el.dataset && el.dataset.changeAction === 'crmSelectAll') {
                CRM.selectAllLibrary(el.dataset.arg, el.checked);
            }
        });
        window.addEventListener('click', (e) => {
            const target = e && e.target;
            let dismissed = false;
            const menu = $('dropdown-menu');
            if (menu && menu.classList.contains('show')) {
                const insideMenu = target && target.closest && target.closest('#dropdown-menu, #menu-btn, #menu-btn-desktop');
                if (!insideMenu) {
                    menu.classList.remove('show');
                    dismissed = true;
                }
            }
            if (target && target.classList && target.classList.contains('overlay') && target.classList.contains('visible')) {
                target.classList.remove('visible');
                dismissed = true;
            }
            if (!dismissed) startHandler(e);
        });
        window.addEventListener('keydown', (e) => {
            if (e && e.key === 'Escape') closeAllOverlays();
        });
    }
}
