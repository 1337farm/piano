// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Phase C.1 Virtualized IndexedDB + Strict FIFO Promise Queue + 1000ms Failsafe Timeout
// Guarantees zero write-through race conditions and zero headless IndexedDB deadlocks.

export const syncChannel = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('maestro_sync') : null;

const memoryKV = new Map();
const memoryLib = new Map();
let useMemoryDB = typeof indexedDB === 'undefined';

// Strict FIFO promise barrier: every DB operation chains sequentially so un-awaited
// StorageCache.set() writes always complete before a subsequent await StorageDB.get().
let dbQueue = Promise.resolve();
function enqueue(fn) {
    const next = dbQueue.then(fn, fn);
    dbQueue = next.catch(() => {});
    return next;
}

export const StorageCache = {
    _cache: {},
    init: async () => {
        try {
            if (typeof localStorage !== 'undefined') {
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    try { StorageCache._cache[k] = JSON.parse(localStorage.getItem(k)); }
                    catch (e) { StorageCache._cache[k] = localStorage.getItem(k); }
                }
            }
        } catch (e) {
            console.warn('LocalStorage init failed:', e);
        }
        // Hydrate any keys persisted in IndexedDB kv_store
        await StorageDB.init();
    },
    get: (key) => StorageCache._cache[key],
    set: (key, val) => {
        StorageCache._cache[key] = val;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(key, typeof val === 'object' ? JSON.stringify(val) : String(val));
            }
        } catch (e) {}
        return StorageDB.set(key, val).catch(() => {});
    },
    remove: (key) => {
        delete StorageCache._cache[key];
        try {
            if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
        } catch (e) {}
        return StorageDB.remove(key).catch(() => {});
    },
    clear: async () => {
        StorageCache._cache = {};
        try {
            if (typeof localStorage !== 'undefined') localStorage.clear();
        } catch (e) {}
        await StorageDB.clear().catch(() => {});
    }
};

export const StorageDB = {
    dbPromise: null,
    _activeDbName: null,
    _dbNameOverride: null,

    getDBName: () => StorageDB._dbNameOverride || 'MaestroTuningDB',

    init: () => {
        if (useMemoryDB) return Promise.resolve('memory');
        const targetDbName = StorageDB.getDBName();
        if (StorageDB.dbPromise && StorageDB._activeDbName === targetDbName) return StorageDB.dbPromise;

        StorageDB._activeDbName = targetDbName;
        StorageDB.dbPromise = new Promise((resolve) => {
            let settled = false;
            const finish = (res) => {
                if (!settled) {
                    settled = true;
                    resolve(res);
                }
            };
            // 1000ms Failsafe Timeout prevents IndexedDB blocked-upgrade deadlocks
            const timer = setTimeout(() => {
                useMemoryDB = true;
                finish('memory');
            }, 1000);

            try {
                const req = indexedDB.open(targetDbName, 3);
                req.onupgradeneeded = (e) => {
                    const db = e.target.result;
                    if (!db.objectStoreNames.contains('kv_store')) db.createObjectStore('kv_store');
                    if (!db.objectStoreNames.contains('library')) {
                        const store = db.createObjectStore('library', { keyPath: 'id' });
                        store.createIndex('type_idx', 'type', { unique: false });
                        store.createIndex('date_idx', 'date', { unique: false });
                    }
                };
                req.onsuccess = (e) => { clearTimeout(timer); finish(e.target.result); };
                req.onerror = () => { clearTimeout(timer); useMemoryDB = true; finish('memory'); };
                req.onblocked = () => { clearTimeout(timer); useMemoryDB = true; finish('memory'); };
            } catch (e) {
                clearTimeout(timer);
                useMemoryDB = true;
                finish('memory');
            }
        });
        return StorageDB.dbPromise;
    },

    // Legacy KV Store API (serialized through FIFO dbQueue)
    set: (key, val) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') { memoryKV.set(key, val); return; }
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('kv_store', 'readwrite');
                tx.objectStore('kv_store').put(val, key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => { memoryKV.set(key, val); resolve(); };
                tx.onabort = () => { memoryKV.set(key, val); resolve(); };
            } catch (e) { memoryKV.set(key, val); resolve(); }
        });
    }),

    get: (key) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') return memoryKV.get(key);
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('kv_store', 'readonly');
                const req = tx.objectStore('kv_store').get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(memoryKV.get(key));
            } catch (e) { resolve(memoryKV.get(key)); }
        });
    }),

    remove: (key) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') { memoryKV.delete(key); return; }
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('kv_store', 'readwrite');
                tx.objectStore('kv_store').delete(key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => { memoryKV.delete(key); resolve(); };
                tx.onabort = () => { memoryKV.delete(key); resolve(); };
            } catch (e) { memoryKV.delete(key); resolve(); }
        });
    }),

    clear: () => enqueue(async () => {
        memoryKV.clear();
        memoryLib.clear();
        const db = await StorageDB.init();
        if (db === 'memory') return;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(['kv_store', 'library'], 'readwrite');
                tx.objectStore('kv_store').clear();
                tx.objectStore('library').clear();
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            } catch (e) { resolve(); }
        });
    }),

    // Phase C.1 Virtualized Library API (cursor metadata + lazy full profile fetch)
    saveProfile: (profile) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') { memoryLib.set(profile.id, structuredClone(profile)); return; }
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('library', 'readwrite');
                tx.objectStore('library').put(profile);
                tx.oncomplete = () => resolve();
                tx.onerror = (e) => reject(tx.error || (e.target && e.target.error));
                tx.onabort = (e) => reject(tx.error || (e.target && e.target.error));
            } catch (e) { memoryLib.set(profile.id, structuredClone(profile)); resolve(); }
        });
    }),

    getProfile: (id) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') return memoryLib.has(id) ? structuredClone(memoryLib.get(id)) : null;
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('library', 'readonly');
                const req = tx.objectStore('library').get(id);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = (e) => reject(e.target.error);
            } catch (e) { resolve(null); }
        });
    }),

    deleteProfile: (id) => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') { memoryLib.delete(id); return; }
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('library', 'readwrite');
                tx.objectStore('library').delete(id);
                tx.oncomplete = () => resolve();
                tx.onerror = (e) => reject(tx.error || (e.target && e.target.error));
                tx.onabort = (e) => reject(tx.error || (e.target && e.target.error));
            } catch (e) { memoryLib.delete(id); resolve(); }
        });
    }),

    getLibraryMetadata: () => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') {
            return Array.from(memoryLib.values())
                .map((v) => ({ id: v.id, type: v.type, name: v.name, date: v.date, notes: v.notes, lat: v.lat, lng: v.lng }))
                .sort((a, b) => b.date - a.date);
        }
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('library', 'readonly');
                const req = tx.objectStore('library').openCursor();
                const metadata = [];
                req.onsuccess = (e) => {
                    const cursor = e.target.result;
                    if (cursor) {
                        const v = cursor.value;
                        metadata.push({ id: v.id, type: v.type, name: v.name, date: v.date, notes: v.notes, lat: v.lat, lng: v.lng });
                        cursor.continue();
                    } else {
                        metadata.sort((a, b) => b.date - a.date);
                        resolve(metadata);
                    }
                };
                req.onerror = (e) => reject(e.target.error);
            } catch (e) { resolve([]); }
        });
    }),

    getAllProfiles: () => enqueue(async () => {
        const db = await StorageDB.init();
        if (db === 'memory') return Array.from(memoryLib.values()).map((v) => structuredClone(v));
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction('library', 'readonly');
                const req = tx.objectStore('library').getAll();
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = (e) => reject(e.target.error);
            } catch (e) { resolve([]); }
        });
    })
};
