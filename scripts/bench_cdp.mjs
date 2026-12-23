#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Zero-dependency headless Chrome/Chromium CDP E2E & zero-rAF metrics harness
// Runtime: Node.js v18+ (raw node:net RFC 6455 WebSocket client; zero npm deps)
// Usage:   node scripts/bench_cdp.mjs

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_ROOT, 'server.js');

const IDLE_MS = Number(process.env.IDLE_MS || 800);
const CDP_TIMEOUT_MS = Number(process.env.CDP_TIMEOUT_MS || 10000);
const ALLOW_FAVICON_404 = process.env.ALLOW_FAVICON_404 !== '0';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function assert(cond, message) {
    if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeBinary() {
    const candidates = [
        process.env.CHROME_BIN,
        '/usr/bin/chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome-stable'
    ].filter(Boolean);
    for (const bin of candidates) {
        if (fs.existsSync(bin)) return bin;
    }
    throw new Error(`No Chromium/Chrome binary found. Checked: ${candidates.join(', ')}`);
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

function isSandboxBlockedError(text) {
    return /CHROME_HTTP_BLOCKED_BY_SANDBOX_POLICY|ERR_ACCESS_DENIED|No usable sandbox|Operation not permitted|chrome_crashpad_handler|EACCES|EPERM/i.test(
        String(text || '')
    );
}

class MinimalWebSocket {
    constructor(url) {
        const parsed = new URL(url);
        if (parsed.protocol !== 'ws:') throw new Error(`Only ws:// supported, got: ${url}`);
        this.host = parsed.hostname;
        this.port = Number(parsed.port || 80);
        this.path = `${parsed.pathname}${parsed.search}`;
        this.socket = null;
        this.buffer = Buffer.alloc(0);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.closed = false;
        this.onMessage = () => {};
        this.onClose = () => {};
        this.onError = () => {};
    }

    connect(timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const key = crypto.randomBytes(16).toString('base64');
            const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this.close();
                    reject(new Error(`WebSocket handshake timed out after ${timeoutMs}ms`));
                }
            }, timeoutMs);

            const socket = net.createConnection({ host: this.host, port: this.port });
            this.socket = socket;
            let headerBuf = Buffer.alloc(0);
            let upgraded = false;

            const onHandshakeData = (chunk) => {
                headerBuf = Buffer.concat([headerBuf, chunk]);
                const marker = headerBuf.indexOf('\r\n\r\n');
                if (marker === -1) return;
                const headerText = headerBuf.subarray(0, marker).toString('utf8');
                const leftover = headerBuf.subarray(marker + 4);
                socket.off('data', onHandshakeData);

                const statusLine = headerText.split('\r\n')[0] || '';
                if (!/\s101\b/.test(statusLine)) {
                    clearTimeout(timer);
                    settled = true;
                    this.close();
                    return reject(new Error(`WebSocket upgrade failed: ${statusLine}`));
                }
                const acceptMatch = headerText.match(/sec-websocket-accept:\s*([^\r\n]+)/i);
                const actualAccept = acceptMatch ? acceptMatch[1].trim() : '';
                if (actualAccept !== expectedAccept) {
                    clearTimeout(timer);
                    settled = true;
                    this.close();
                    return reject(new Error(`Invalid Sec-WebSocket-Accept: ${actualAccept}`));
                }

                upgraded = true;
                clearTimeout(timer);
                socket.on('data', (d) => this._handleData(d));
                if (leftover.length > 0) this._handleData(leftover);
                settled = true;
                resolve();
            };

            socket.on('connect', () => {
                socket.write([
                    `GET ${this.path} HTTP/1.1`,
                    `Host: ${this.host}:${this.port}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Sec-WebSocket-Key: ${key}`,
                    'Sec-WebSocket-Version: 13',
                    '', ''
                ].join('\r\n'));
            });
            socket.on('data', onHandshakeData);
            socket.on('error', (err) => {
                clearTimeout(timer);
                if (!settled) { settled = true; reject(err); }
                else this.onError(err);
            });
            socket.on('close', () => {
                clearTimeout(timer);
                this.closed = true;
                if (!upgraded && !settled) { settled = true; reject(new Error('WebSocket closed before upgrade')); }
                this.onClose();
            });
        });
    }

    _sendFrame(opcode, payloadBuf) {
        if (this.closed || !this.socket) return;
        const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
        const len = payload.length;
        let header;
        if (len < 126) {
            header = Buffer.alloc(2);
            header[1] = 0x80 | len;
        } else if (len < 65536) {
            header = Buffer.alloc(4);
            header[1] = 0x80 | 126;
            header.writeUInt16BE(len, 2);
        } else {
            header = Buffer.alloc(10);
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(len), 2);
        }
        header[0] = 0x80 | (opcode & 0x0f);
        const mask = crypto.randomBytes(4);
        const masked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
        this.socket.write(Buffer.concat([header, mask, masked]));
    }

    sendText(text) { this._sendFrame(0x1, Buffer.from(text, 'utf8')); }

    close() {
        if (this.closed) return;
        this.closed = true;
        try {
            if (this.socket && !this.socket.destroyed) {
                this._sendFrame(0x8, Buffer.alloc(0));
                this.socket.end();
                this.socket.destroy();
            }
        } catch {}
    }

    _handleData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length >= 2) {
            const b0 = this.buffer[0], b1 = this.buffer[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let payloadLen = b1 & 0x7f;
            let offset = 2;
            if (payloadLen === 126) {
                if (this.buffer.length < 4) return;
                payloadLen = this.buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this.buffer.length < 10) return;
                payloadLen = Number(this.buffer.readBigUInt64BE(2));
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (this.buffer.length < offset + maskLen + payloadLen) return;
            let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
            if (masked) {
                const mask = this.buffer.subarray(offset, offset + 4);
                const unmasked = Buffer.allocUnsafe(payloadLen);
                for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
                payload = unmasked;
            } else {
                payload = Buffer.from(payload);
            }
            this.buffer = this.buffer.subarray(offset + maskLen + payloadLen);

            if (opcode === 0x8) { this.close(); return; }
            if (opcode === 0x9) { this._sendFrame(0xa, payload); continue; }
            if (opcode === 0xa) continue;

            if (opcode === 0x0) {
                this.fragments.push(payload);
                if (fin) {
                    const full = Buffer.concat(this.fragments);
                    const fullOp = this.fragmentOpcode;
                    this.fragments = [];
                    this.fragmentOpcode = 0;
                    if (fullOp === 0x1) this.onMessage(full.toString('utf8'));
                }
            } else if (fin) {
                if (opcode === 0x1) this.onMessage(payload.toString('utf8'));
            } else {
                this.fragmentOpcode = opcode;
                this.fragments = [payload];
            }
        }
    }
}

class CdpClient {
    constructor(wsUrl) {
        this.ws = new MinimalWebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
    }

    async connect() {
        this.ws.onMessage = (raw) => {
            let msg;
            try { msg = JSON.parse(raw); } catch { return; }
            if (typeof msg.id === 'number') {
                const entry = this.pending.get(msg.id);
                if (!entry) return;
                clearTimeout(entry.timer);
                this.pending.delete(msg.id);
                if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
                else entry.resolve(msg.result);
            } else if (msg.method) {
                const key = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method;
                for (const fn of this.listeners.get(key) || []) fn(msg.params || {});
            }
        };
        this.ws.onClose = () => {
            for (const entry of this.pending.values()) {
                clearTimeout(entry.timer);
                entry.reject(new Error(`CDP closed awaiting ${entry.method}`));
            }
            this.pending.clear();
        };
        await this.ws.connect(CDP_TIMEOUT_MS);
    }

    on(method, fn, sessionId = null) {
        const key = sessionId ? `${sessionId}:${method}` : method;
        if (!this.listeners.has(key)) this.listeners.set(key, []);
        this.listeners.get(key).push(fn);
    }

    waitForEvent(method, sessionId = null, timeoutMs = CDP_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const key = sessionId ? `${sessionId}:${method}` : method;
            const timer = setTimeout(() => {
                this.listeners.set(key, (this.listeners.get(key) || []).filter((f) => f !== handler));
                reject(new Error(`Timed out waiting for CDP event ${method}`));
            }, timeoutMs);
            const handler = (params) => {
                clearTimeout(timer);
                this.listeners.set(key, (this.listeners.get(key) || []).filter((f) => f !== handler));
                resolve(params);
            };
            this.on(method, handler, sessionId);
        });
    }

    send(method, params = {}, sessionId = null, timeoutMs = CDP_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer, method });
            const payload = { id, method, params };
            if (sessionId) payload.sessionId = sessionId;
            this.ws.sendText(JSON.stringify(payload));
        });
    }

    async eval(expression, sessionId, { awaitPromise = true } = {}) {
        const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId);
        if (res.exceptionDetails) {
            const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval exception';
            throw new Error(`Runtime.evaluate exception: ${desc}`);
        }
        return res.result?.value;
    }

    close() { this.ws.close(); }
}

function startStaticServer(port) {
    return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [SERVER_PATH], {
            cwd: REPO_ROOT,
            env: { ...process.env, PORT: String(port) },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let settled = false;
        let stderr = '';
        const timer = setTimeout(() => {
            if (!settled) { settled = true; proc.kill('SIGTERM'); reject(new Error(`server.js start timeout: ${stderr}`)); }
        }, 5000);
        proc.stdout.on('data', (c) => {
            if (!settled && /running at http/i.test(c.toString('utf8'))) {
                settled = true; clearTimeout(timer); resolve(proc);
            }
        });
        proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
        proc.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
        proc.on('exit', (code) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`server.js exited (${code}): ${stderr}`)); } });
    });
}

function launchChrome(chromeBin, profileDir) {
    const flags = [
        '--headless=new', '--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu',
        '--disable-dev-shm-usage', '--disable-software-rasterizer', '--disable-extensions',
        '--disable-background-networking', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        '--allow-file-access-from-files', '--mute-audio', '--no-first-run', '--no-default-browser-check',
        '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'
    ];
    return new Promise((resolve, reject) => {
        const proc = spawn(chromeBin, flags, { stdio: ['ignore', 'pipe', 'pipe'] });
        let settled = false;
        let stderr = '';
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true; proc.kill('SIGKILL');
                const tag = isSandboxBlockedError(stderr) ? '[SANDBOX_POLICY] ' : '';
                reject(new Error(`${tag}Timed out waiting for DevTools WebSocket URL.\n${stderr.slice(0, 800)}`));
            }
        }, 10000);
        proc.stderr.on('data', (c) => {
            if (settled) return;
            stderr += c.toString('utf8');
            const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (m) { settled = true; clearTimeout(timer); resolve({ proc, wsUrl: m[1] }); }
        });
        proc.on('error', (err) => {
            if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        });
        proc.on('exit', (code, sig) => {
            if (!settled) {
                settled = true; clearTimeout(timer);
                const tag = isSandboxBlockedError(stderr) ? '[SANDBOX_POLICY] ' : '';
                reject(new Error(`${tag}Chrome exited early (code=${code}, sig=${sig}).\n${stderr.slice(0, 800)}`));
            }
        });
    });
}

function metricsToMap(list = []) {
    const out = {};
    for (const m of list) out[m.name] = m.value;
    return out;
}

async function main() {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cdp-'));
    let serverProc = null, chromeProc = null, cdp = null;
    const exceptions = [], consoleErrors = [], logErrors = [];

    try {
        const chromeBin = findChromeBinary();
        const port = await getFreePort();
        const appUrl = `http://localhost:${port}/`;

        console.log(`=== Maestro Headless Chrome CDP E2E & Zero-rAF Gate ===`);
        serverProc = await startStaticServer(port);
        const launched = await launchChrome(chromeBin, profileDir);
        chromeProc = launched.proc;

        cdp = new CdpClient(launched.wsUrl);
        await cdp.connect();

        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

        await Promise.all([
            cdp.send('Page.enable', {}, sessionId),
            cdp.send('Runtime.enable', {}, sessionId),
            cdp.send('Log.enable', {}, sessionId),
            cdp.send('Performance.enable', {}, sessionId)
        ]);

        await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `(() => {
                let c = 0;
                const orig = window.requestAnimationFrame.bind(window);
                window.__cdpRafCount = () => c;
                window.__cdpRafReset = () => { c = 0; };
                window.requestAnimationFrame = (cb) => { c++; return orig(cb); };
            })();`
        }, sessionId);

        cdp.on('Runtime.exceptionThrown', (p) => {
            exceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
        }, sessionId);
        cdp.on('Runtime.consoleAPICalled', (p) => {
            if (p.type === 'error') consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
        }, sessionId);
        cdp.on('Log.entryAdded', (p) => {
            const e = p.entry || {};
            if (e.level === 'error') {
                if (ALLOW_FAVICON_404 && /favicon\.ico/i.test(e.url || e.text || '')) return;
                logErrors.push(`${e.source || 'log'}: ${e.text} (${e.url || ''})`);
            }
        }, sessionId);

        let fileMode = false;
        let loadPromise = cdp.waitForEvent('Page.loadEventFired', sessionId, CDP_TIMEOUT_MS);
        let navRes = await cdp.send('Page.navigate', { url: appUrl }, sessionId);
        if (navRes.errorText && /ERR_BLOCKED_BY_ADMINISTRATOR/i.test(navRes.errorText)) {
            fileMode = true;
            console.log('  [INFO] CHROME_HTTP_BLOCKED_BY_SANDBOX_POLICY — falling back to file:// (--allow-file-access-from-files)');
            loadPromise.catch(() => {});
            loadPromise = cdp.waitForEvent('Page.loadEventFired', sessionId, CDP_TIMEOUT_MS);
            navRes = await cdp.send('Page.navigate', { url: `file://${path.join(REPO_ROOT, 'index.html')}` }, sessionId);
        }
        if (navRes.errorText) {
            const tag = isSandboxBlockedError(navRes.errorText) ? '[SANDBOX_POLICY] ' : '';
            throw new Error(`${tag}Navigation failed: ${navRes.errorText}`);
        }
        await loadPromise;
        await sleep(250);

        // 1. Cross-Origin Isolation & SharedArrayBuffer (HTTP mode)
        if (!fileMode) {
            const iso = await cdp.eval(`({ coi: window.crossOriginIsolated, sab: typeof SharedArrayBuffer === 'function' })`, sessionId);
            assert(iso.coi === true, `Expected crossOriginIsolated=true, got ${iso.coi}`);
            assert(iso.sab === true, 'SharedArrayBuffer must be available');
            console.log('  [PASS] Cross-Origin Isolation (COOP/COEP) & SharedArrayBuffer active');

            // 2. Worker + RSAB v1 (1424 B, 21 slots) boot verification
            const workerCheck = await cdp.eval(`(async () => {
                const { spawnWorker, stopAudio } = await import('./audio.js');
                const { Globals } = await import('./state.js');
                const { UI_SAB_BYTES } = await import('./wasm.js');
                await spawnWorker(48000);
                const res = {
                    ready: Globals.isWorkerReady,
                    variant: Globals.wasmVariant,
                    sabBytes: Globals.uiSab ? Globals.uiSab.byteLength : 0,
                    expectedBytes: UI_SAB_BYTES,
                    slotCount: Globals.sabSlots ? Object.keys(Globals.sabSlots).length : 0,
                    buildText: document.getElementById('wasm-build')?.innerText || ''
                };
                stopAudio();
                return res;
            })()`, sessionId);
            assert(workerCheck.ready === true, 'Worker must reach READY');
            assert(workerCheck.sabBytes === 1424 && workerCheck.sabBytes === workerCheck.expectedBytes, `uiSab bytes ${workerCheck.sabBytes} != 1424`);
            assert(workerCheck.slotCount === 21, `RSAB slotCount ${workerCheck.slotCount} != 21`);
            console.log(`  [PASS] Worker READY (${workerCheck.buildText}, variant=${workerCheck.variant}, RSAB v1 ${workerCheck.slotCount} slots / ${workerCheck.sabBytes} B)`);
        } else {
            const booted = await cdp.eval(`typeof window.toggleTempEditor === 'function' && typeof window.toggleFreeze === 'function'`, sessionId);
            assert(booted === true, 'ES modules failed to boot under file://');
            console.log('  [PASS] ES modules booted cleanly under file:// (COOP/COEP + SAB verified via server.js/Node tests)');
        }

        // 3. Interactive UI checks (FREEZE, Float Pitch, EDIT TEMP, APPLY CUSTOM, Escape)
        await cdp.eval(`document.getElementById('menu-btn-desktop')?.click();`, sessionId);
        const freezeBefore = await cdp.eval(`document.getElementById('freeze-btn')?.innerText.trim()`, sessionId);
        assert(freezeBefore === 'FREEZE: OFF', `Initial freeze btn "${freezeBefore}"`);
        await cdp.eval(`document.getElementById('freeze-btn')?.click();`, sessionId);
        const freezeAfter = await cdp.eval(`document.getElementById('freeze-btn')?.innerText.trim()`, sessionId);
        assert(freezeAfter === 'FREEZE: ON', `Toggled freeze btn "${freezeAfter}"`);

        const floatText = await cdp.eval(`(() => {
            const sl = document.getElementById('floatSlider');
            sl.value = '12.5';
            sl.dispatchEvent(new Event('input', { bubbles: true }));
            return document.getElementById('floatVal')?.innerText.trim();
        })()`, sessionId);
        assert(floatText === '+12.5 c', `Expected "+12.5 c", got "${floatText}"`);

        const tempOpen = await cdp.eval(`(() => {
            window.toggleTempEditor();
            const ov = document.getElementById('temp-overlay');
            const inputs = document.querySelectorAll('#temp-grid input[id^="ctemp-"]').length;
            const c0 = document.getElementById('ctemp-0');
            if (c0) c0.value = '4.5';
            window.applyCustomTemp();
            const tempBtn = document.getElementById('temperament-btn')?.innerText.trim();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            const closedAfterEsc = !ov.classList.contains('visible');
            return { hadVisibleBefore: true, inputs, tempBtn, closedAfterEsc };
        })()`, sessionId);
        assert(tempOpen.inputs === 12, `Expected 12 custom temp inputs, got ${tempOpen.inputs}`);
        assert(tempOpen.tempBtn === 'TEMP: CUSTOM', `Expected "TEMP: CUSTOM", got "${tempOpen.tempBtn}"`);
        assert(tempOpen.closedAfterEsc === true, 'Escape must close #temp-overlay');
        // Close settings menu cleanly via toggle button
        await cdp.eval(`document.getElementById('menu-btn-desktop')?.click();`, sessionId);
        console.log('  [PASS] UI E2E: FREEZE toggle, Float Pitch (+12.5 c), EDIT TEMP (12 inputs, APPLY CUSTOM, Escape)');

        // 4. Zero-rAF idle settle & CDP Performance.getMetrics()
        await cdp.eval(`window.__cdpRafReset();`, sessionId);
        const mBefore = metricsToMap((await cdp.send('Performance.getMetrics', {}, sessionId)).metrics);
        await sleep(IDLE_MS);
        const mAfter = metricsToMap((await cdp.send('Performance.getMetrics', {}, sessionId)).metrics);
        const idleState = await cdp.eval(`(async () => {
            const { Globals } = await import('./state.js');
            return { isLooping: Globals.isLooping, rafCalls: window.__cdpRafCount() };
        })()`, sessionId);
        assert(idleState.isLooping === false, `Expected isLooping=false, got ${idleState.isLooping}`);
        assert(idleState.rafCalls === 0, `Expected 0 idle rAF calls over ${IDLE_MS}ms, got ${idleState.rafCalls}`);

        const dStyle = (mAfter.RecalcStyleCount || 0) - (mBefore.RecalcStyleCount || 0);
        const dLayout = (mAfter.LayoutCount || 0) - (mBefore.LayoutCount || 0);
        const heapMb = ((mAfter.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2);
        console.log(
            `  [PASS] Zero-rAF idle (${IDLE_MS}ms): rafCalls=0 | RecalcStyleDelta=${dStyle} | LayoutDelta=${dLayout} | Nodes=${mAfter.Nodes} | JSHeap=${heapMb} MB`
        );

        assert(exceptions.length === 0, `Uncaught exceptions: ${exceptions.join('; ')}`);
        assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join('; ')}`);
        assert(logErrors.length === 0, `Browser log errors: ${logErrors.join('; ')}`);
        console.log('  [PASS] Zero uncaught exceptions, zero console errors, zero log errors');
        console.log('=== CDP E2E & Zero-rAF Gate: PASS ===');
    } finally {
        if (cdp) cdp.close();
        if (chromeProc && !chromeProc.killed) chromeProc.kill('SIGKILL');
        if (serverProc && !serverProc.killed) serverProc.kill('SIGTERM');
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
}

main().catch((err) => {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
});
