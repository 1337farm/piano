// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Layer 2 module: AudioContext, AudioWorklet, Worker orchestration, and
// Coalesced Edge-Triggered Atomics.waitAsync Doorbell (replaces setInterval polling).
import { AppState, Globals } from './state.js';
import { Watchdog, createFrameGovernor } from './math.js';
import { $, showInfoToast } from './utils.js';
import { syncSettingsToWasm, syncStretchToWasm, syncMapToWasm, verifyMemoryHealth, sabIdx, UI_SAB_BYTES } from './wasm.js';
import { refreshCanvasElements, updateMaestroUI, drawGraph } from './render.js';

let cachedTelEl = null;
let cachedFpsEl = null;
let stalledShown = false;
let lifecycleInstalled = false;
let suspendedForHide = false;
let lastDataVersionCb = null;
let lastTickMs = 0;
const prefersReducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
const frameGov = createFrameGovernor({ initialHz: 90, reducedMotion: prefersReducedMotion });

export function installLifecycleGuards(onDataVersion, targetDoc, targetWin) {
    if (onDataVersion) lastDataVersionCb = onDataVersion;
    const doc = targetDoc || (typeof document !== 'undefined' ? document : null);
    const win = targetWin || (typeof window !== 'undefined' ? window : null);
    if (!doc && !win) return false;
    if (lifecycleInstalled && !targetDoc && !targetWin) return true;

    const onHide = () => {
        if (Globals.activeSource) {
            suspendedForHide = true;
            stopAudio();
        }
    };
    const onVisibility = () => {
        if (doc && doc.hidden) {
            onHide();
        } else if (suspendedForHide && !Globals.activeSource && !Globals.isInitializing) {
            suspendedForHide = false;
            Promise.resolve(bootAudioPipeline(lastDataVersionCb)).catch(() => {});
        }
    };
    if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibility);
    }
    if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('pagehide', onHide);
    }
    if (!targetDoc && !targetWin) lifecycleInstalled = true;
    return true;
}

export function wakeMainLoop() {
    if (Globals.isLooping && !Globals.loopFrameId) {
        Globals.loopFrameId = setTimeout(tickMain, 0);
    }
}

export function startDoorbellListener(onDataVersion) {
    if (!Globals.uiI32) return () => {};
    let active = true;
    // Independent version cursor so scheduled UI tickMain can never steal a frame
    // and suppress onDataVersion (telemetry, calibration, pitch-raise, auto-advance).
    const dVer = () => sabIdx(2, 100);
    const dBell = () => sabIdx(3, 101);
    let lastDoorbellVer = Atomics.load(Globals.uiI32, dVer());

    const listen = async () => {
        while (active && Globals.uiI32) {
            if (typeof Atomics.waitAsync === 'function') {
                const res = Atomics.waitAsync(Globals.uiI32, dBell(), 0);
                if (res.async) await res.value;
            } else {
                await new Promise((r) => setTimeout(r, 16));
            }
            if (!active || !Globals.uiI32) break;

            // Re-arm doorbell BEFORE draining so concurrent worker writes never get missed
            Atomics.store(Globals.uiI32, dBell(), 0);

            const ver = Atomics.load(Globals.uiI32, dVer());
            if (ver !== lastDoorbellVer) {
                lastDoorbellVer = ver;
                if (ver !== Globals.lastUiFrame) {
                    Globals.lastUiFrame = ver;
                    Globals.workerFramesCompleted++;
                }
                Globals.workerWatchdogTime = performance.now();
                if (typeof onDataVersion === 'function') onDataVersion(ver);
                wakeMainLoop();
            }
        }
    };

    listen();
    return () => {
        active = false;
        if (Globals.uiI32) {
            const bIdx = dBell();
            Atomics.store(Globals.uiI32, bIdx, 1);
            Atomics.notify(Globals.uiI32, bIdx, 1);
        }
    };
}

export function spawnWorker(sampleRate = 44100) {
    return new Promise((resolve, reject) => {
        if (typeof SharedArrayBuffer === 'undefined') {
            return reject(new Error('SharedArrayBuffer unavailable. Enable COOP/COEP headers.'));
        }
        // Exact packed RSAB v1 UI SAB size (21 live slots, 0B padding, -65.2% vs legacy 4 KB)
        Globals.uiSab = new SharedArrayBuffer(UI_SAB_BYTES);
        Globals.uiI32 = new Int32Array(Globals.uiSab);
        Globals.uiF32 = new Float32Array(Globals.uiSab);
        Globals.ringSab = new SharedArrayBuffer(64 + 65536 * 4);

        const worker = new Worker('./worker.js', { type: 'module' });
        Globals.tunerWorker = worker;

        worker.onmessage = (e) => {
            if (e.data.type === 'READY') {
                Globals.isWorkerReady = true;
                Globals.workerWatchdogTime = performance.now();
                Globals.wasmVariant = e.data.wasmVariant || 'scalar';
                if (e.data.sabSlots) Globals.sabSlots = e.data.sabSlots;
                const build = $('wasm-build');
                if (build) build.innerText = `WASM v${e.data.buildVersion}${Globals.wasmVariant === 'simd' ? ' SIMD' : ''}`;
                syncSettingsToWasm();
                syncStretchToWasm();
                syncMapToWasm();
                resolve(worker);
            } else if (e.data.type === 'ERROR') {
                reject(new Error(e.data.error));
            }
        };
        worker.onerror = (err) => reject(new Error(err.message || 'Worker boot failed'));
        worker.postMessage({ type: 'INIT', uiSab: Globals.uiSab, ringSab: Globals.ringSab, sampleRate, wasmUrl: './engine.wasm' });
    });
}

export async function startSystem(onDataVersion) {
    installLifecycleGuards(onDataVersion);
    return bootAudioPipeline(onDataVersion);
}

async function bootAudioPipeline(onDataVersion) {
    if (Globals.isInitializing || Globals.activeSource) return;
    Globals.isInitializing = true;
    try {
        if (!Globals.audioCtx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            Globals.audioCtx = new Ctx({ latencyHint: 'interactive' });
        }
        if (Globals.audioCtx.state === 'suspended') await Globals.audioCtx.resume();

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        });
        Globals.micStream = stream;

        await spawnWorker(Globals.audioCtx.sampleRate);
        await Globals.audioCtx.audioWorklet.addModule('./worklet.js');

        const source = Globals.audioCtx.createMediaStreamSource(stream);
        const gain = Globals.audioCtx.createGain();
        const gainSl = $('gainSlider');
        gain.gain.value = gainSl ? (parseFloat(gainSl.value) || 1.0) : 1.0;

        const worklet = new AudioWorkletNode(Globals.audioCtx, 'maestro-capture-processor', {
            processorOptions: { ringSab: Globals.ringSab }
        });

        // Strictly NO connection to audioCtx.destination (never plays mic to speaker)
        source.connect(gain);
        gain.connect(worklet);

        Globals.activeSource = source;
        Globals.gainNode = gain;
        Globals.workletNode = worklet;

        refreshCanvasElements();
        Globals.doorbellStop = startDoorbellListener(onDataVersion);
        Globals.isLooping = true;
        Globals.fpsLastTime = performance.now();
        Globals.loopFrameId = setTimeout(tickMain, 0);
    } catch (err) {
        showInfoToast('AUDIO INIT FAILED', err.message || String(err), 4000, true);
        stopAudio();
        throw err;
    } finally {
        Globals.isInitializing = false;
    }
}

export function stopAudio() {
    Globals.isLooping = false;
    lastTickMs = 0;
    frameGov.reset();
    if (Globals.loopFrameId) {
        clearTimeout(Globals.loopFrameId);
        Globals.loopFrameId = null;
    }
    if (typeof Globals.doorbellStop === 'function') {
        Globals.doorbellStop();
        Globals.doorbellStop = null;
    }
    if (Globals.activeSource) { try { Globals.activeSource.disconnect(); } catch (e) {} Globals.activeSource = null; }
    if (Globals.gainNode) { try { Globals.gainNode.disconnect(); } catch (e) {} Globals.gainNode = null; }
    if (Globals.workletNode) { try { Globals.workletNode.disconnect(); } catch (e) {} Globals.workletNode = null; }
    if (Globals.micStream) {
        try { Globals.micStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
        Globals.micStream = null;
    }
    if (Globals.tunerWorker) {
        try { Globals.tunerWorker.postMessage({ type: 'STOP' }); Globals.tunerWorker.terminate(); } catch (e) {}
        Globals.tunerWorker = null;
    }
    Globals.isWorkerReady = false;
}

export function tickMain(now = performance.now()) {
    Globals.loopFrameId = null;
    let needsAnim = false;
    let dtMs = frameGov.budgetMs;
    if (Globals.uiI32 && Globals.uiF32) {
        const frameVer = Atomics.load(Globals.uiI32, sabIdx(2, 100));
        if (frameVer !== Globals.lastUiFrame) {
            Globals.lastUiFrame = frameVer;
            Globals.workerFramesCompleted++;
            Globals.workerWatchdogTime = now;
        }

        const curveVer = Atomics.exchange(Globals.uiI32, sabIdx(4, 102), 0);
        if (curveVer > 0 && curveVer !== Globals.lastCurveVersion) {
            Globals.lastCurveVersion = curveVer;
            Globals.forceGraphRedraw = true;
        }


        dtMs = lastTickMs > 0 ? Math.min(50, Math.max(1, now - lastTickMs)) : frameGov.budgetMs;
        lastTickMs = now;
        const dtScale = dtMs / 16.6667;
        needsAnim = updateMaestroUI(dtScale, prefersReducedMotion) === true;
        var didRedrawGraph = !!Globals.forceGraphRedraw;
        if (didRedrawGraph) drawGraph();

        if (AppState.isFpsEnabled) {
            needsAnim = true;
            Globals.fpsFrameCount++;
            if (now - Globals.fpsLastTime >= 1000) {
                if (!cachedFpsEl && typeof document !== 'undefined') cachedFpsEl = $('fps-display');
                const health = verifyMemoryHealth();
                if (cachedFpsEl) cachedFpsEl.innerText = `${Globals.fpsFrameCount} FPS | HC: ${health.ok ? 'PASS' : health.reason}`;
                Globals.fpsFrameCount = 0;
                Globals.fpsLastTime = now;
            }
        }

        if (Globals.activeSource && Watchdog.isStalled(Globals.workerWatchdogTime, now, 4000)) {
            if (!stalledShown) {
                if (!cachedTelEl && typeof document !== 'undefined') cachedTelEl = $('telemetry-overlay');
                if (cachedTelEl) cachedTelEl.innerText = '[WATCHDOG: WORKER HEARTBEAT STALLED]';
                stalledShown = true;
            }
        } else if (stalledShown) {
            stalledShown = false;
        }
    }

    // Zero-rAF event-driven adaptive cadence (60/90/120 Hz): sleep completely when idle.
    if (Globals.isLooping && (needsAnim || Globals.forceGraphRedraw)) {
        const elapsed = performance.now() - now;
        const isTransient = typeof didRedrawGraph !== 'undefined' && didRedrawGraph;
        frameGov.record(elapsed, dtMs, now, isTransient);
        Globals.loopFrameId = setTimeout(tickMain, frameGov.nextDelayMs(elapsed));
    } else {
        lastTickMs = 0;
    }
}
