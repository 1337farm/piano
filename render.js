// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Layer 2 module: Canvas / Strobe / Graph rendering (strictly no app.js import)
// Preserves Dan's organic 0.11344 needle easing physics.
import { AppState, Globals } from './state.js';
import { sabIdx } from './wasm.js';
import { GraphMath, UiPhysics } from './math.js';
import { $, midiToName } from './utils.js';

let strobeCanvas = null;
let strobeCtx = null;
let strobeBgCanvas = null;
let strobeBgKey = '';
let noteEl = null;
let centsEl = null;
let freqEl = null;
let lastNoteText = '';
let lastCentsText = '';
let lastFreqText = '';
let idleDrawn = false;

export function refreshCanvasElements() {
    if (typeof document === 'undefined') return;
    Globals.sCanvas = $('stretch-canvas');
    if (Globals.sCanvas && Globals.sCanvas.getContext) Globals.sCtx = Globals.sCanvas.getContext('2d');
    strobeCanvas = $('strobe-canvas');
    if (strobeCanvas && strobeCanvas.getContext) strobeCtx = strobeCanvas.getContext('2d');
    noteEl = $('note');
    centsEl = $('cents-display');
    freqEl = $('freq-display');
    strobeBgKey = '';
}

export function updateMaestroUI(dtScale = 1.0, reducedMotion = false) {
    if (!Globals.uiF32 || !Globals.uiI32) return;
    const s = sabIdx(1, 0);
    const pitch = Globals.uiF32[s] || 0;
    const cents = Globals.uiF32[s + 1] || 0;
    const midi = Globals.uiI32[s + 3] || 0;
    const status = Globals.uiI32[s + 7] || 0;
    const pllRe = Number.isFinite(Globals.uiF32[s + 8]) ? Globals.uiF32[s + 8] : 1;
    const pllIm = Number.isFinite(Globals.uiF32[s + 9]) ? Globals.uiF32[s + 9] : 0;
    const unisonWidth = Number.isFinite(Globals.uiF32[s + 11]) ? Globals.uiF32[s + 11] : 0;

    // Organic 0.11344 needle easing
    if (status > 0 && pitch > 10) {
        Globals.needleCents = UiPhysics.stepNeedle(Globals.needleCents, cents, dtScale);
    } else {
        Globals.needleCents = UiPhysics.stepNeedle(Globals.needleCents, 0, dtScale);
    }

    const isSettledIdle = status === 0 && Math.abs(Globals.needleCents) < 0.01;
    if (isSettledIdle && idleDrawn) return false;

    if (typeof document !== 'undefined') {
        if (!noteEl) noteEl = $('note');
        if (!centsEl) centsEl = $('cents-display');
        if (!freqEl) freqEl = $('freq-display');
    }
    const noteText = status > 0 && midi >= 21 ? midiToName(midi) : '--';
    if (noteEl && noteText !== lastNoteText) { noteEl.innerText = noteText; lastNoteText = noteText; }
    const c = Globals.needleCents;
    const centsText = status > 0 ? `${c >= 0 ? '+' : ''}${c.toFixed(1)} c` : '0.0 c';
    if (centsEl && centsText !== lastCentsText) { centsEl.innerText = centsText; lastCentsText = centsText; }
    const freqText = status > 0 && pitch > 10 ? `${pitch.toFixed(2)} Hz` : '---.-- Hz';
    if (freqEl && freqText !== lastFreqText) { freqEl.innerText = freqText; lastFreqText = freqText; }

    if (isSettledIdle) {
        drawStrobe(status, 0, pllRe, pllIm, 0);
        idleDrawn = true;
        return false;
    }
    idleDrawn = false;
    drawStrobe(status, Globals.needleCents, pllRe, pllIm, unisonWidth, dtScale, reducedMotion);
    return true;
}

function drawStrobe(status, cents, pllRe, pllIm, unisonWidth = 0, dtScale = 1.0, reducedMotion = false) {
    if (!strobeCtx || !strobeCanvas) return;
    const w = strobeCanvas.width;
    const h = strobeCanvas.height;
    const cx = w / 2;
    const cy = h / 2;
    const r = Math.min(cx, cy) - 14;

    strobeCtx.clearRect(0, 0, w, h);

    // Cached static outer track + 0c notch (avoids re-stroking static bezel every frame)
    const borderCol = Globals.cachedColors.border;
    const notchCol = Globals.cachedColors.textMuted || '#8b95a8';
    const bgKey = `${w}x${h}:${borderCol}:${notchCol}`;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        if (!strobeBgCanvas) strobeBgCanvas = document.createElement('canvas');
        if (strobeBgKey !== bgKey) {
            strobeBgCanvas.width = w;
            strobeBgCanvas.height = h;
            const bgCtx = strobeBgCanvas.getContext('2d');
            if (bgCtx) {
                bgCtx.clearRect(0, 0, w, h);
                bgCtx.strokeStyle = borderCol;
                bgCtx.lineWidth = 6;
                bgCtx.beginPath();
                bgCtx.arc(cx, cy, r, 0, Math.PI * 2);
                bgCtx.stroke();
                bgCtx.strokeStyle = notchCol;
                bgCtx.lineWidth = 2;
                bgCtx.beginPath();
                bgCtx.moveTo(cx, cy - r - 3);
                bgCtx.lineTo(cx, cy - r + 7);
                bgCtx.stroke();
                strobeBgKey = bgKey;
            }
        }
        strobeCtx.drawImage(strobeBgCanvas, 0, 0);
    } else {
        strobeCtx.strokeStyle = borderCol;
        strobeCtx.lineWidth = 6;
        strobeCtx.beginPath();
        strobeCtx.arc(cx, cy, r, 0, Math.PI * 2);
        strobeCtx.stroke();
    }

    // Software PLL rotating strobe segments (scaled by strobeGear)
    const segments = 12 * (AppState.strobeGear || 1);
    const phase = Math.atan2(pllIm, pllRe);
    if (status > 0) {
        const arcStep = (Math.PI * 2) / segments;
        const dPhase = UiPhysics.clampStrobeStep(cents, AppState.strobeGear || 1, dtScale, reducedMotion);
        const twoPi = Math.PI * 2;
        const nextPhase = ((Number.isFinite(Globals.strobePhase) ? Globals.strobePhase : 0) + dPhase) % twoPi;
        Globals.strobePhase = nextPhase < 0 ? nextPhase + twoPi : nextPhase;
        const angleBase = Globals.strobePhase + phase * 0.25;
        const atClamp = Math.abs(dPhase) >= arcStep * (reducedMotion ? 0.119 : 0.249);
        strobeCtx.globalAlpha = reducedMotion ? 0.45 : (atClamp ? 0.65 : 1.0);
        strobeCtx.strokeStyle = Math.abs(cents) < 1.5 ? Globals.cachedColors.calibratedNotes : Globals.cachedColors.active;
        strobeCtx.lineWidth = 8;
        const sr = r - 12;
        strobeCtx.beginPath();
        for (let i = 0; i < segments; i++) {
            const a0 = angleBase + i * arcStep;
            strobeCtx.moveTo(cx + Math.cos(a0) * sr, cy + Math.sin(a0) * sr);
            strobeCtx.arc(cx, cy, sr, a0, a0 + arcStep * 0.45);
        }
        strobeCtx.stroke();
        strobeCtx.globalAlpha = 1.0;
    }

    // Center deviation needle (-50c .. +50c mapped to -60° .. +60°)
    const clamped = Math.max(-50, Math.min(50, cents));
    const needleAngle = -Math.PI / 2 + (clamped / 50) * (Math.PI / 3);

    // Live unison-beating spread arc (collapses as trichord/bichord unisons align)
    if (status > 0 && unisonWidth >= 1.0) {
        const halfSpread = (Math.min(unisonWidth, 25) / 50) * (Math.PI / 3);
        strobeCtx.globalAlpha = 0.45;
        strobeCtx.strokeStyle = unisonWidth >= 1.5 ? Globals.cachedColors.pulseGold : Globals.cachedColors.calibratedNotes;
        strobeCtx.lineWidth = 6;
        strobeCtx.beginPath();
        strobeCtx.arc(cx, cy, r - 24, needleAngle - halfSpread, needleAngle + halfSpread);
        strobeCtx.stroke();
        strobeCtx.globalAlpha = 1.0;
    }
    if (!strobeBgKey) {
        // Fallback when offscreen canvas is unavailable
        strobeCtx.strokeStyle = Globals.cachedColors.textMuted || '#8b95a8';
        strobeCtx.lineWidth = 2;
        strobeCtx.beginPath();
        strobeCtx.moveTo(cx, cy - r - 3);
        strobeCtx.lineTo(cx, cy - r + 7);
        strobeCtx.stroke();
    }

    // Draw needle strictly in the outer bezel so it never crosses the center note readout
    strobeCtx.strokeStyle = Math.abs(cents) < 1.5 ? Globals.cachedColors.calibratedNotes : Globals.cachedColors.pulseGold;
    strobeCtx.lineWidth = 4;
    strobeCtx.lineCap = 'round';
    strobeCtx.beginPath();
    strobeCtx.moveTo(cx + Math.cos(needleAngle) * (r * 0.60), cy + Math.sin(needleAngle) * (r * 0.60));
    strobeCtx.lineTo(cx + Math.cos(needleAngle) * (r - 18), cy + Math.sin(needleAngle) * (r - 18));
    strobeCtx.stroke();
    strobeCtx.lineCap = 'butt';
}

export function drawGraph() {
    const ctx = Globals.sCtx;
    const canvas = Globals.sCanvas;
    if (!ctx || !canvas) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Zero line
    ctx.strokeStyle = Globals.cachedColors.zeroLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const stBase = sabIdx(6, 200);
    const stretchSlice = Globals.uiF32 ? Globals.uiF32.subarray(stBase + 21, stBase + 109) : new Float32Array(88);
    const maxCents = GraphMath.getMaxCents(stretchSlice, 30);

    ctx.strokeStyle = Globals.cachedColors.spline;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < 88; i++) {
        const x = (i / 87) * w;
        const y = GraphMath.centsToY(stretchSlice[i], h, maxCents);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.stroke();
    Globals.forceGraphRedraw = false;
}

export function drawInhGraph() {
    const c = $('inh-canvas');
    if (!c || !c.getContext) return;
    const ctx = c.getContext('2d');
    const w = c.width;
    const h = c.height;
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = Globals.cachedColors.active;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let m = 21; m <= 108; m++) {
        const b = AppState.fullTensionMap[m] || 0.00018;
        const x = ((m - 21) / 87) * w;
        const logNorm = Math.max(0, Math.min(1, (Math.log10(Math.max(b, 1e-6)) + 5) / 3));
        const y = h - logNorm * (h - 20) - 10;
        if (m === 21) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.stroke();
}

export function updateGuidedUI() {
    const lbl = $('guided-note-label');
    if (lbl) lbl.innerText = midiToName(AppState.guidedTarget);
}

let cachedChecklistContainer = null;
let cachedChecklistButtons = null;

function ensureChecklistPool(list) {
    if (cachedChecklistContainer === list && cachedChecklistButtons && cachedChecklistButtons.length === 88 && cachedChecklistButtons[0].isConnected !== false) return cachedChecklistButtons;
    const html = [];
    for (let m = 21; m <= 108; m++) {
        html.push(`<button type="button" class="key-chip" data-midi="${m}">${midiToName(m)}</button>`);
    }
    list.innerHTML = html.join('');
    if (!list._checklistBound) {
        list.onclick = (ev) => {
            const btn = ev && ev.target && typeof ev.target.closest === 'function'
                ? ev.target.closest('button[data-midi]')
                : null;
            if (!btn) return;
            const midi = parseInt(btn.getAttribute('data-midi'), 10);
            if (Number.isFinite(midi) && typeof window !== 'undefined' && window.setGuidedNoteFromList) {
                window.setGuidedNoteFromList(midi);
            }
        };
        list._checklistBound = true;
    }
    cachedChecklistContainer = list;
    cachedChecklistButtons = typeof list.querySelectorAll === 'function'
        ? Array.from(list.querySelectorAll('button[data-midi]'))
        : null;
    return cachedChecklistButtons;
}

export function updateChecklistUI() {
    const list = $('checklist-grid');
    if (!list) return;
    const buttons = ensureChecklistPool(list);
    if (!buttons || buttons.length !== 88) return;
    for (let i = 0; i < 88; i++) {
        const m = 21 + i;
        const mapped = AppState.initialTensionMap && AppState.initialTensionMap[m] > 0;
        const isTarget = AppState.isGuidedMode && AppState.guidedTarget === m;
        const cls = `key-chip ${mapped ? 'mapped' : ''} ${isTarget ? 'active-target' : ''}`;
        if (buttons[i].className !== cls) buttons[i].className = cls;
        const pressed = isTarget ? 'true' : 'false';
        if (typeof buttons[i].setAttribute === 'function' && buttons[i].getAttribute('aria-pressed') !== pressed) {
            buttons[i].setAttribute('aria-pressed', pressed);
        }
    }
}
