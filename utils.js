// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Leaf utility module: zero internal imports

export const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

export const sp = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
};

export const M = Math;

export const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToName(midi) {
    const m = Math.max(0, Math.min(127, Math.round(midi)));
    const oct = Math.floor(m / 12) - 1;
    return `${noteNames[m % 12]}${oct}`;
}

export function getRgb(colorStr) {
    if (!colorStr || typeof colorStr !== 'string') return [0, 0, 0];
    const c = colorStr.trim();
    if (c.startsWith('#')) {
        let hex = c.slice(1);
        if (hex.length === 3) hex = hex.split('').map((ch) => ch + ch).join('');
        if (hex.length === 6) {
            return [
                parseInt(hex.slice(0, 2), 16) / 255,
                parseInt(hex.slice(2, 4), 16) / 255,
                parseInt(hex.slice(4, 6), 16) / 255
            ];
        }
    }
    const m = c.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (m) return [+m[1] / 255, +m[2] / 255, +m[3] / 255];
    return [0.1, 0.1, 0.1];
}

export function handleTwoClickConfirm(btn, confirmText, defaultText, onConfirm) {
    if (!btn) {
        if (typeof onConfirm === 'function') onConfirm();
        return;
    }
    if (btn.dataset && btn.dataset.confirmPending === '1') {
        btn.dataset.confirmPending = '0';
        if (btn._confirmTimer) clearTimeout(btn._confirmTimer);
        btn.innerText = defaultText;
        btn.classList.remove('confirm-armed');
        if (typeof onConfirm === 'function') onConfirm();
    } else {
        if (btn.dataset) btn.dataset.confirmPending = '1';
        btn.innerText = confirmText;
        btn.classList.add('confirm-armed');
        btn._confirmTimer = setTimeout(() => {
            if (btn.dataset) btn.dataset.confirmPending = '0';
            btn.innerText = defaultText;
            btn.classList.remove('confirm-armed');
        }, 3000);
    }
}

export function showInfoToast(title, message, duration = 3000, isError = false) {
    if (typeof document === 'undefined') return;
    let cont = $('toast-container');
    if (!cont) {
        cont = document.createElement('div');
        cont.id = 'toast-container';
        document.body.appendChild(cont);
    }
    const el = document.createElement('div');
    el.className = `toast ${isError ? 'toast-error' : 'toast-info'}`;
    el.innerHTML = `<strong>${escapeHtml(String(title || ''))}</strong><span>${escapeHtml(String(message || ''))}</span>`;
    cont.appendChild(el);
    setTimeout(() => {
        if (el.parentNode) el.parentNode.removeChild(el);
    }, duration || 3000);
}

export function showEngineAlert(title, message, isWarning = false) {
    showInfoToast(title, message, 2200, isWarning);
}

export function escapeHtml(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
