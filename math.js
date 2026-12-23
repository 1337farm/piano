// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Leaf math & physics module: zero internal imports
// Preserves Dan's organic 0.11344 needle easing constant.

export const NEEDLE_EASING = 0.11344;

export const AcousticMath = {
    midiToFreq(midi, refPitch = 440) {
        return refPitch * Math.pow(2, (midi - 69) / 12);
    },

    freqToMidi(freq, refPitch = 440) {
        if (!freq || freq <= 0) return 0;
        return 69 + 12 * Math.log2(freq / refPitch);
    },

    centsBetween(actualHz, targetHz) {
        if (!actualHz || !targetHz || actualHz <= 0 || targetHz <= 0) return 0;
        return 1200 * Math.log2(actualHz / targetHz);
    },

    getOverpullMultiplier(midi) {
        if (midi < 40) return 0.18;       // Bass wound strings
        if (midi <= 80) return 0.25;      // Midrange / tenor
        return 0.30;                      // Treble high-tension
    },

    calculateRawOverpull(measuredCents, midi, maxLimit = 25.0) {
        const mult = AcousticMath.getOverpullMultiplier(midi);
        const raw = -measuredCents * mult;
        return Math.max(-maxLimit, Math.min(maxLimit, raw));
    },

    // Bridge-sectional pitch-raise overpull: soundboard crown drop is driven primarily by
    // the aggregate tension change of neighboring strings on the same bridge section
    // (bass < 42, tenor 42..68, treble > 68), plus a smaller local string-elasticity term.
    calculateSectionalOverpull(measuredCents, midi, sectionDeficitsCents = null, maxLimit = 25.0) {
        const mult = AcousticMath.getOverpullMultiplier(midi);
        let effectiveDeficit = measuredCents;
        if (sectionDeficitsCents && typeof sectionDeficitsCents === 'object') {
            const sec = midi < 42 ? 0 : (midi <= 68 ? 1 : 2);
            let sum = 0, cnt = 0;
            for (const [kStr, cVal] of Object.entries(sectionDeficitsCents)) {
                const k = Number(kStr);
                if (!Number.isFinite(cVal)) continue;
                const kSec = k < 42 ? 0 : (k <= 68 ? 1 : 2);
                if (kSec === sec) { sum += cVal; cnt++; }
            }
            if (cnt >= 2) {
                const secMean = sum / cnt;
                // 70% bridge-section average deficit + 30% local string deficit
                effectiveDeficit = 0.70 * secMean + 0.30 * measuredCents;
            }
        }
        const raw = -effectiveDeficit * mult;
        return Math.max(-maxLimit, Math.min(maxLimit, raw));
    },

    smoothCurve(arr, passes = 2) {
        const out = Float32Array.from(arr);
        const n = out.length;
        for (let p = 0; p < passes; p++) {
            const prev = Float32Array.from(out);
            for (let i = 1; i < n - 1; i++) {
                out[i] = 0.25 * prev[i - 1] + 0.5 * prev[i] + 0.25 * prev[i + 1];
            }
        }
        return out;
    },

    validateAnchors(calibratedNotes) {
        const warnings = [];
        if (!calibratedNotes || typeof calibratedNotes !== 'object') return warnings;
        const keys = Object.keys(calibratedNotes).map(Number).filter((k) => k >= 21 && k <= 108).sort((a, b) => a - b);
        for (let i = 1; i < keys.length; i++) {
            const prev = calibratedNotes[keys[i - 1]];
            const curr = calibratedNotes[keys[i]];
            if (typeof prev === 'number' && typeof curr === 'number' && Math.abs(curr - prev) > 20) {
                warnings.push(`Large jump between MIDI ${keys[i - 1]} and ${keys[i]}`);
            }
        }
        return warnings;
    },

    // Computes expected aural verification beat rate (Hz) for the traditional check
    // interval of `midi` using the active stretched-ET curve and B(m) profile.
    getIntervalCheck(midi, refPitch = 440, stretchArr = null, bArr = null) {
        if (midi < 21 || midi > 108) return null;
        const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
        const label = (m) => `${names[m % 12]}${Math.floor(m / 12) - 1}`;
        const partial = (m, n) => {
            const st = stretchArr ? (stretchArr[m] || 0) : 0;
            const b = (bArr && bArr[m] > 0) ? bArr[m] : InharmonicityMath.defaultB(m);
            const f0 = refPitch * Math.pow(2, (m - 69) / 12) * Math.pow(2, st / 1200);
            return f0 * n * Math.sqrt(1 + b * n * n);
        };
        if (midi <= 48) {
            const other = midi + 12;
            const beats = Math.abs(partial(midi, 4) - partial(other, 2));
            return { type: '8ve 4:2', otherMidi: other, otherName: label(other), beatsHz: beats };
        }
        if (midi <= 64) {
            const other = midi + 4;
            const beats = Math.abs(partial(midi, 5) - partial(other, 4));
            return { type: 'M3 5:4', otherMidi: other, otherName: label(other), beatsHz: beats };
        }
        if (midi <= 96) {
            const other = midi + 12;
            const beats = Math.abs(partial(midi, 2) - partial(other, 1));
            return { type: '8ve 2:1', otherMidi: other, otherName: label(other), beatsHz: beats };
        }
        const other = midi - 12;
        const beats = Math.abs(partial(other, 2) - partial(midi, 1));
        return { type: '8ve 2:1', otherMidi: other, otherName: label(other), beatsHz: beats };
    }
};

export const InharmonicityMath = {
    defaultB(midi) {
        const clamped = Math.max(21, Math.min(108, midi));
        if (clamped < 42) return 0.00008 * Math.pow(2, (42 - clamped) * 0.105);
        return 0.00008 * Math.pow(2, (clamped - 42) * 0.095);
    },

    calculateStretchProfile(calibratedNotes = {}, isPure12th = false, stretchMultiplier = 1.0) {
        const bArray = new Float32Array(128);
        const keys = Object.keys(calibratedNotes || {})
            .map(Number)
            .filter((k) => k >= 21 && k <= 108 && calibratedNotes[k] > 0)
            .sort((a, b) => a - b);

        for (let m = 21; m <= 108; m++) {
            let b;
            if (keys.length === 0) {
                b = InharmonicityMath.defaultB(m);
            } else if (keys.length === 1) {
                const k0 = keys[0];
                const scale = calibratedNotes[k0] / InharmonicityMath.defaultB(k0);
                b = InharmonicityMath.defaultB(m) * scale;
            } else if (m <= keys[0]) {
                const k0 = keys[0];
                const scale = calibratedNotes[k0] / InharmonicityMath.defaultB(k0);
                b = InharmonicityMath.defaultB(m) * scale;
            } else if (m >= keys[keys.length - 1]) {
                const kl = keys[keys.length - 1];
                const scale = calibratedNotes[kl] / InharmonicityMath.defaultB(kl);
                b = InharmonicityMath.defaultB(m) * scale;
            } else {
                let k1 = keys[0], k2 = keys[keys.length - 1];
                for (let i = 0; i < keys.length - 1; i++) {
                    if (keys[i] <= m && keys[i + 1] >= m) {
                        k1 = keys[i];
                        k2 = keys[i + 1];
                        break;
                    }
                }
                if (k1 === k2) b = calibratedNotes[k1];
                else {
                    const pct = (m - k1) / (k2 - k1);
                    b = Math.exp(Math.log(calibratedNotes[k1]) + pct * (Math.log(calibratedNotes[k2]) - Math.log(calibratedNotes[k1])));
                }
            }
            const pureScale = isPure12th ? 1.12 : 1.0;
            bArray[m] = b * pureScale * stretchMultiplier;
        }
        return bArray;
    }
};

export const TensionMath = {
    interpolate(sparseMap = {}) {
        const out = new Float32Array(128);
        const keys = Object.keys(sparseMap || {})
            .map(Number)
            .filter((k) => k >= 21 && k <= 108 && Number.isFinite(sparseMap[k]))
            .sort((a, b) => a - b);

        if (keys.length === 0) return out;
        for (let m = 21; m <= 108; m++) {
            if (m <= keys[0]) out[m] = sparseMap[keys[0]];
            else if (m >= keys[keys.length - 1]) out[m] = sparseMap[keys[keys.length - 1]];
            else {
                let k1 = keys[0], k2 = keys[keys.length - 1];
                for (let i = 0; i < keys.length - 1; i++) {
                    if (keys[i] <= m && keys[i + 1] >= m) {
                        k1 = keys[i];
                        k2 = keys[i + 1];
                        break;
                    }
                }
                const pct = k2 === k1 ? 0 : (m - k1) / (k2 - k1);
                out[m] = sparseMap[k1] + pct * (sparseMap[k2] - sparseMap[k1]);
            }
        }
        return out;
    }
};

export const GraphMath = {
    getMaxCents(dataset = [], floor = 30) {
        let maxAbs = floor;
        for (let i = 0; i < dataset.length; i++) {
            const v = Math.abs(dataset[i] || 0);
            if (Number.isFinite(v) && v > maxAbs) maxAbs = v;
        }
        return Math.ceil((maxAbs * 1.15) / 5) * 5;
    },

    centsToY(cents, height, maxCents = 50) {
        const safeMax = maxCents > 0 ? maxCents : 50;
        const clamped = Math.max(-safeMax, Math.min(safeMax, cents || 0));
        return (height / 2) * (1 - clamped / safeMax);
    }
};

export const UiPhysics = {
    easing: NEEDLE_EASING,
    stepNeedle(currentCents, targetCents, dtScale = 1.0) {
        if (!Number.isFinite(targetCents)) return currentCents;
        const s = (Number.isFinite(dtScale) && dtScale > 0) ? Math.min(dtScale, 3.0) : 1.0;
        const alpha = s === 1.0 ? NEEDLE_EASING : (1 - Math.pow(1 - NEEDLE_EASING, s));
        return currentCents + (targetCents - currentCents) * alpha;
    },
    // Anti-aliasing / photosensitive-safe strobe step clamp:
    // Caps angular advance strictly below the 0.5 * arcStep Nyquist wagon-wheel limit
    // (0.25 normal, 0.12 reduced-motion) so high gear or large cents detune never flashes
    // backward or flickers, regardless of 60 / 90 / 120 Hz refresh cadence.
    clampStrobeStep(cents, gear = 1, dtScale = 1.0, reducedMotion = false) {
        const g = Math.max(1, gear || 1);
        const arcStep = (Math.PI * 2) / (12 * g);
        const s = (Number.isFinite(dtScale) && dtScale > 0) ? Math.min(dtScale, 3.0) : 1.0;
        const raw = (Number.isFinite(cents) ? cents : 0) * 0.008 * g * s;
        const maxStep = arcStep * (reducedMotion ? 0.12 : 0.25);
        return Math.max(-maxStep, Math.min(maxStep, raw));
    }
};

// Pure Zero-rAF adaptive refresh governor (60 / 90 / 120 Hz ladder).
// Measures actual frame workMs & inter-frame dt during active strobe/needle motion,
// stepping up to 90/120 Hz only with ample headroom and stepping down promptly on throttling.
export const REFRESH_TIERS_HZ = Object.freeze([60, 90, 120]);
const _TIER_BUDGET_MS = Object.freeze([1000 / 60, 1000 / 90, 1000 / 120]);
const _SLOW_WORK_MS = Object.freeze([_TIER_BUDGET_MS[0] * 0.55, _TIER_BUDGET_MS[1] * 0.55, _TIER_BUDGET_MS[2] * 0.55]);
const _SLOW_DT_MS = Object.freeze([_TIER_BUDGET_MS[0] * 1.35, _TIER_BUDGET_MS[1] * 1.35, _TIER_BUDGET_MS[2] * 1.35]);
const _PROMOTE_WORK_MS = Object.freeze([_TIER_BUDGET_MS[1] * 0.35, _TIER_BUDGET_MS[2] * 0.35, 0]);
const _PROMOTE_DT_MS = Object.freeze([_TIER_BUDGET_MS[0] * 1.2, _TIER_BUDGET_MS[1] * 1.2, 0]);

export function createFrameGovernor({ initialHz = 90, reducedMotion = false } = {}) {
    let tierIdx = reducedMotion ? 0 : Math.max(0, REFRESH_TIERS_HZ.indexOf(initialHz));
    let hz = REFRESH_TIERS_HZ[tierIdx];
    let budget = _TIER_BUDGET_MS[tierIdx];
    let slowWork = _SLOW_WORK_MS[tierIdx];
    let slowDt = _SLOW_DT_MS[tierIdx];
    let promoteWork = _PROMOTE_WORK_MS[tierIdx];
    let promoteDt = _PROMOTE_DT_MS[tierIdx];
    let lastChangeMs = -Infinity;
    let lastDelay = budget;
    let emaWork = 0;
    let emaOvershoot = 0;
    let slowCount = 0;
    let promoteStreak = 0;

    function setTier(idx, nowMs) {
        tierIdx = idx;
        hz = REFRESH_TIERS_HZ[idx];
        budget = _TIER_BUDGET_MS[idx];
        slowWork = _SLOW_WORK_MS[idx];
        slowDt = _SLOW_DT_MS[idx];
        promoteWork = _PROMOTE_WORK_MS[idx];
        promoteDt = _PROMOTE_DT_MS[idx];
        lastChangeMs = nowMs;
        slowCount = 0;
        promoteStreak = 0;
        emaOvershoot = 0;
        lastDelay = budget;
    }

    return {
        get targetHz() { return hz; },
        get budgetMs() { return budget; },
        get emaWorkMs() { return emaWork; },
        get emaOvershootMs() { return emaOvershoot; },
        // O(1), zero-allocation hot path: EWMA work + damped timer overshoot + asymmetric spike immunity.
        record(workMs, dtMs, nowMs = 0, transient = false) {
            if (reducedMotion) return 60;
            const w = workMs > 0 ? workMs : 0;
            const dt = dtMs > 0 ? dtMs : budget;

            // Track damped OS timer overshoot (clamped to [0, 20] ms so background stalls never poison it)
            const rawOv = dt - lastDelay;
            if (rawOv > 0) {
                const ov = rawOv < 20 ? rawOv : 20;
                emaOvershoot += (ov - emaOvershoot) * 0.125;
            } else {
                emaOvershoot *= 0.875;
            }

            // Transient UI work (e.g., graph redraw / overlay open) must not demote a healthy display tier
            if (transient) return hz;

            emaWork += (w - emaWork) * 0.125;

            const workOver = w > slowWork;
            const dtOver = dt > slowDt;
            if (workOver || dtOver) {
                slowCount++;
                promoteStreak = promoteStreak > 3 ? promoteStreak - 3 : 0;
                const sustained = (slowCount >= 6 && emaWork > slowWork) || slowCount >= 8;
                if (sustained && tierIdx > 0 && (nowMs - lastChangeMs) >= 1500) {
                    setTier(tierIdx - 1, nowMs);
                }
                return hz;
            }

            if (slowCount > 0) slowCount--;
            if (tierIdx < 2) {
                if (emaWork <= promoteWork && dt <= promoteDt) {
                    promoteStreak++;
                    if (promoteStreak >= 24 && (nowMs - lastChangeMs) >= 3000) {
                        setTier(tierIdx + 1, nowMs);
                    }
                } else if (promoteStreak > 3) {
                    promoteStreak -= 3;
                } else {
                    promoteStreak = 0;
                }
            }
            return hz;
        },
        nextDelayMs(elapsedMs = 0) {
            const e = elapsedMs > 0 ? elapsedMs : 0;
            const d = budget - e - emaOvershoot * 0.5;
            const clamped = d > 2 ? (d + 0.5) | 0 : 2;
            lastDelay = clamped;
            return clamped;
        },
        reset() {
            lastChangeMs = -Infinity;
            lastDelay = budget;
            emaWork = 0;
            emaOvershoot = 0;
            slowCount = 0;
            promoteStreak = 0;
        }
    };
}

export const Watchdog = {
    isStalled(lastHeartbeatMs, nowMs, timeoutMs = 2500) {
        return (nowMs - lastHeartbeatMs) > timeoutMs;
    }
};
