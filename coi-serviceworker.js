// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Cross-Origin Isolation Service Worker for static hosting (e.g. GitHub Pages).
// Injects COOP/COEP/CORP headers so SharedArrayBuffer + AudioWorklet + WASM DSP
// run identically on GitHub Pages without a custom HTTP server.

if (typeof window === 'undefined') {
    self.addEventListener('install', () => self.skipWaiting());
    self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

    self.addEventListener('fetch', (event) => {
        const req = event.request;
        if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res.status === 0) return res;
                    const headers = new Headers(res.headers);
                    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
                    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
                    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
                    return new Response(res.body, {
                        status: res.status,
                        statusText: res.statusText,
                        headers,
                    });
                })
                .catch((err) => Promise.reject(err))
        );
    });
} else {
    (() => {
        if (window.crossOriginIsolated) {
            try { sessionStorage.removeItem('maestro_coi_reloaded'); } catch (e) {}
            return;
        }
        if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
        navigator.serviceWorker.register('./coi-serviceworker.js').then((reg) => {
            const triggerReload = () => {
                try {
                    if (sessionStorage.getItem('maestro_coi_reloaded') === '1') return;
                    sessionStorage.setItem('maestro_coi_reloaded', '1');
                } catch (e) {}
                window.location.reload();
            };
            if (reg.active && !navigator.serviceWorker.controller) {
                triggerReload();
                return;
            }
            const worker = reg.installing || reg.waiting;
            if (worker) {
                worker.addEventListener('statechange', () => {
                    if (worker.state === 'activated' && !window.crossOriginIsolated) {
                        triggerReload();
                    }
                });
            }
        }).catch(() => {});
    })();
}
