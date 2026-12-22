// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Layer 2 module: imports strictly from leaf modules (storage, state, utils, wasm)
export { StorageDB, StorageCache } from './storage.js';
import { StorageDB, StorageCache, syncChannel } from './storage.js';
import { AppState } from './state.js';
import { $, showInfoToast, handleTwoClickConfirm, sp, escapeHtml } from './utils.js';
import { syncStretchToWasm, syncMapToWasm, interpolateTensionMap } from './wasm.js';

let libSortMode = 'date';
let libVirtualLimit = 50;

export async function initCRM() {
    try {
        const gpsActive = StorageCache.get('activeLat') != null;
        if (!gpsActive && typeof navigator !== 'undefined' && navigator.geolocation) {
            navigator.geolocation.getCurrentPosition((pos) => {
                StorageCache.set('activeLat', pos.coords.latitude);
                StorageCache.set('activeLng', pos.coords.longitude);
                if (typeof window !== 'undefined' && window.updateChecklistUI) window.updateChecklistUI();
            }, () => {}, { timeout: 10000 });
        }
    } catch (e) {}
}

export function toggleLibrary(e) {
    if (e) sp(e);
    const o = $('library-overlay');
    if (!o) return;
    if (o.classList.contains('visible')) {
        o.classList.remove('visible');
    } else {
        if (typeof window !== 'undefined' && window.closeAllOverlays) window.closeAllOverlays('library-overlay');
        o.classList.add('visible');
        renderLibrary();
        populateDatalist();
    }
}

export function toggleLibSort() {
    libSortMode = libSortMode === 'date' ? 'distance' : 'date';
    const b = $('lib-sort-btn');
    if (b) b.innerText = libSortMode === 'date' ? 'SORT: DATE' : 'SORT: DISTANCE';
    renderLibrary();
}

export function getDistance(lat1, lon1, lat2, lon2) {
    if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
    const R = 6371e3;
    const p1 = (lat1 * Math.PI) / 180;
    const p2 = (lat2 * Math.PI) / 180;
    const dp = ((lat2 - lat1) * Math.PI) / 180;
    const dl = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    const ac = Math.min(1, Math.max(0, a));
    return R * 2 * Math.atan2(Math.sqrt(ac), Math.sqrt(1 - ac));
}

export function formatDistance(m, forceImperial) {
    if (m == null) return '';
    const isImperial = forceImperial !== undefined
        ? forceImperial
        : (typeof navigator !== 'undefined' && navigator.language === 'en-US');
    if (isImperial) {
        const ft = m * 3.28084;
        if (ft < 1000) return `${Math.round(ft)} ft`;
        return `${(ft / 5280).toFixed(1)} mi`;
    }
    if (m < 1000) return `${Math.round(m)} m`;
    return `${(m / 1000).toFixed(1)} km`;
}

async function populateDatalist() {
    const dl = $('lib-inst-list');
    if (!dl) return;
    try {
        const profiles = await StorageDB.getLibraryMetadata();
        const uniqueNames = [...new Set(profiles.filter((p) => p.type === 'named' && p.name).map((p) => p.name))];
        dl.innerHTML = '';
        uniqueNames.forEach((n) => {
            const opt = document.createElement('option');
            opt.value = n;
            dl.appendChild(opt);
        });
    } catch (e) { console.error(e); }
}

export async function saveToLibrary(type = 'named') {
    try {
        let name = $('lib-inst-name') ? $('lib-inst-name').value.trim() : '';
        const notes = $('lib-save-notes') ? $('lib-save-notes').value.trim() : '';
        if (type === 'named' && !name) name = 'Unnamed Piano';

        const id = `${type}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        const lat = StorageCache.get('activeLat');
        const lng = StorageCache.get('activeLng');

        const profile = {
            id,
            type,
            name,
            notes,
            date: Date.now(),
            lat,
            lng,
            calibratedNotes: JSON.parse(JSON.stringify(AppState.calibratedNotes || {})),
            initialTensionMap: JSON.parse(JSON.stringify(AppState.initialTensionMap || {})),
            currentTuning: JSON.parse(JSON.stringify(AppState.currentTuning || {}))
        };

        await StorageDB.saveProfile(profile);

        if (type === 'named') {
            if ($('lib-inst-name')) $('lib-inst-name').value = '';
            if ($('lib-save-notes')) $('lib-save-notes').value = '';
        } else if (type === 'auto' || type === 'quick') {
            await enforceQuota();
        }

        if (syncChannel) syncChannel.postMessage('sync_trigger');
        showInfoToast('SAVED', 'Profile saved to library.', null, false);
        await renderLibrary();
        await populateDatalist();
        return profile;
    } catch (e) {
        showInfoToast('SAVE FAILED', e.message, null, true);
        return null;
    }
}

async function enforceQuota() {
    try {
        const all = await StorageDB.getLibraryMetadata();
        const autos = all.filter((p) => p.type === 'auto' || p.type === 'quick');
        if (autos.length > 100) {
            const toDelete = autos.slice(100);
            for (const p of toDelete) await StorageDB.deleteProfile(p.id);
        }
    } catch (e) { console.error('Quota cleanup failed:', e); }
}

export function selectAllLibrary(type, isChecked) {
    const container = $(`library-list-${type}`);
    if (!container) return;
    container.querySelectorAll('.lib-cb').forEach((cb) => { cb.checked = isChecked; });
}

export function updateMasterCheckbox(type) {
    const container = $(`library-list-${type}`);
    const masterCb = $(`cb-all-${type}`);
    if (!container || !masterCb) return;
    const cbs = Array.from(container.querySelectorAll('.lib-cb'));
    masterCb.checked = cbs.length > 0 && cbs.every((cb) => cb.checked);
}

export async function deleteSelectedLibrary(e) {
    sp(e);
    if (typeof document === 'undefined') return;
    const cbs = document.querySelectorAll('.lib-cb:checked');
    if (cbs.length === 0) return;
    handleTwoClickConfirm(e && e.target, 'SURE?', 'DELETE', async () => {
        try {
            for (const cb of cbs) await StorageDB.deleteProfile(cb.dataset.id);
            if (syncChannel) syncChannel.postMessage('sync_trigger');
            if ($('cb-all-named')) $('cb-all-named').checked = false;
            if ($('cb-all-auto')) $('cb-all-auto').checked = false;
            await renderLibrary();
            await populateDatalist();
        } catch (err) { showInfoToast('DELETE FAILED', err.message, null, true); }
    });
}

export function filterProfiles(profiles, searchQ) {
    if (!searchQ || !searchQ.trim()) return profiles;
    const terms = searchQ.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return profiles.filter((p) => {
        const txt = `${p.name || ''} ${p.notes || ''}`.toLowerCase();
        return terms.every((term) => {
            if (term.startsWith('-') && term.length > 1) return !txt.includes(term.slice(1));
            return txt.includes(term);
        });
    });
}

export async function renderLibrary() {
    const nCont = $('library-list-named');
    const aCont = $('library-list-auto');
    if (!nCont || !aCont) return;

    try {
        let profiles = await StorageDB.getLibraryMetadata();
        const searchQ = $('lib-search-input') ? $('lib-search-input').value : '';
        const myLat = StorageCache.get('activeLat');
        const myLng = StorageCache.get('activeLng');

        profiles.forEach((p) => { p.dist = getDistance(myLat, myLng, p.lat, p.lng); });
        profiles = filterProfiles(profiles, searchQ);

        if (libSortMode === 'distance' && myLat != null) {
            profiles.sort((a, b) => {
                if (a.dist == null) return 1;
                if (b.dist == null) return -1;
                return a.dist - b.dist;
            });
        }

        const renderType = (type, cont, masterCbId) => {
            cont.innerHTML = '';
            let items = profiles.filter((p) => (type === 'auto' ? (p.type === 'auto' || p.type === 'quick') : p.type === type));
            if (items.length > libVirtualLimit) items = items.slice(0, libVirtualLimit);

            if (items.length === 0) {
                cont.innerHTML = '<div class="lib-empty">NO PROFILES FOUND</div>';
                const m = $(masterCbId);
                if (m) m.checked = false;
                return;
            }

            items.forEach((p) => {
                const dStr = new Date(p.date).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
                const distStr = p.dist != null ? `<span class="lib-dist">${escapeHtml(formatDistance(p.dist))}</span>` : '';
                const nStr = escapeHtml(p.type === 'named' ? (p.name || 'Unnamed Piano') : (p.type === 'quick' ? 'QUICK SAVE' : 'AUTO-SAVE'));
                const safeNotes = p.notes ? `<div class="lib-notes">${escapeHtml(p.notes)}</div>` : '';

                const item = document.createElement('div');
                item.className = 'lib-item';
                const groupKey = type === 'auto' ? 'auto' : 'named';
                item.innerHTML = `
                    <input type="checkbox" class="lib-cb">
                    <div class="lib-item-body">
                        <div class="lib-item-name">${nStr}</div>
                        <div class="lib-item-meta"><span>${escapeHtml(dStr)}</span> ${distStr}</div>
                        ${safeNotes}
                    </div>
                    ${p.type === 'named' ? '<button class="btn icon-btn">✎</button>' : ''}
                `;
                const cb = item.querySelector('.lib-cb');
                if (cb) {
                    cb.dataset.id = p.id;
                    cb.addEventListener('change', () => updateMasterCheckbox(groupKey));
                }
                const body = item.querySelector('.lib-item-body');
                if (body) body.addEventListener('click', () => loadProfile(p.id));
                const editBtn = item.querySelector('.icon-btn');
                if (editBtn) editBtn.addEventListener('click', () => openEditProfile(p.id));
                cont.appendChild(item);
            });
            updateMasterCheckbox(type === 'auto' ? 'auto' : 'named');
        };

        renderType('named', nCont, 'cb-all-named');
        renderType('auto', aCont, 'cb-all-auto');
    } catch (e) { console.error('Render Library Error:', e); }
}

export function loadMoreLibrary() {
    const q = $('lib-search-input');
    if (q && q.value.trim().length > 0) return;
    libVirtualLimit += 50;
    renderLibrary();
}

export async function loadProfile(id) {
    try {
        const p = await StorageDB.getProfile(id);
        if (!p) throw new Error('Profile not found in database.');
        const el = typeof document !== 'undefined' ? Array.from(document.querySelectorAll('.lib-cb')).find((c) => c.dataset.id === id) || null : null;
        handleTwoClickConfirm(el ? el.nextElementSibling : null, 'SURE?', 'LOAD', () => {
            AppState.calibratedNotes = p.calibratedNotes || {};
            AppState.initialTensionMap = p.initialTensionMap || {};
            AppState.currentTuning = p.currentTuning || {};
            interpolateTensionMap();
            syncStretchToWasm();
            syncMapToWasm();
            if (typeof window !== 'undefined') {
                if (window.updateChecklistUI) window.updateChecklistUI();
                if (window.closeOverlay) window.closeOverlay('library-overlay');
                if (window.drawGraph) window.drawGraph();
            }
            showInfoToast('PROFILE LOADED', `${p.type === 'named' ? (p.name || 'Unnamed') : 'Auto-Save'} active.`, null, false);
        });
    } catch (e) {
        showInfoToast('LOAD FAILED', e.message, null, true);
    }
}

export async function openEditProfile(id) {
    try {
        const p = await StorageDB.getProfile(id);
        if (!p) throw new Error('Profile not found.');
        if ($('edit-id')) $('edit-id').value = p.id;
        if ($('edit-inst-name')) $('edit-inst-name').value = p.name || '';
        if ($('edit-notes')) $('edit-notes').value = p.notes || '';
        if ($('lib-edit-bg')) $('lib-edit-bg').style.display = 'block';
        if ($('lib-edit-modal')) $('lib-edit-modal').style.display = 'flex';
    } catch (e) { showInfoToast('EDIT ERROR', e.message, null, true); }
}

export function closeEditProfile() {
    if ($('lib-edit-bg')) $('lib-edit-bg').style.display = 'none';
    if ($('lib-edit-modal')) $('lib-edit-modal').style.display = 'none';
}

export async function saveEditProfile() {
    try {
        const id = $('edit-id') ? $('edit-id').value : '';
        const p = await StorageDB.getProfile(id);
        if (!p) throw new Error('Profile not found.');
        p.name = ($('edit-inst-name') ? $('edit-inst-name').value.trim() : '') || 'Unnamed Piano';
        p.notes = $('edit-notes') ? $('edit-notes').value.trim() : '';
        await StorageDB.saveProfile(p);
        if (syncChannel) syncChannel.postMessage('sync_trigger');
        closeEditProfile();
        await renderLibrary();
        await populateDatalist();
        showInfoToast('UPDATED', 'Profile changes saved.', null, false);
    } catch (e) { showInfoToast('UPDATE FAILED', e.message, null, true); }
}

export async function updateSnapshotGps() {
    const id = $('edit-id') ? $('edit-id').value : '';
    if (!id) return;
    try {
        const p = await StorageDB.getProfile(id);
        if (!p) return;
        const lat = StorageCache.get('activeLat');
        const lng = StorageCache.get('activeLng');
        if (lat != null && lng != null) {
            p.lat = lat;
            p.lng = lng;
            await StorageDB.saveProfile(p);
            if (syncChannel) syncChannel.postMessage('sync_trigger');
            showInfoToast('GPS UPDATED', 'Snapshot location pinned to current coordinates.', null, false);
            await renderLibrary();
        } else {
            showInfoToast('NO GPS', 'Waiting for location services...', null, true);
        }
    } catch (e) {}
}

export async function exportLibrary() {
    if (typeof document === 'undefined') return;
    const cbs = document.querySelectorAll('.lib-cb:checked');
    if (cbs.length === 0) return showInfoToast('EXPORT', 'No profiles selected.', null, true);
    try {
        const toExport = [];
        for (const cb of cbs) {
            const p = await StorageDB.getProfile(cb.dataset.id);
            if (p) toExport.push(p);
        }
        const blob = new Blob([JSON.stringify(toExport)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Maestro_Export_${new Date().toISOString().slice(0, 10)}.maestro`;
        a.click();
        URL.revokeObjectURL(url);
    } catch (e) { showInfoToast('EXPORT ERROR', e.message, null, true); }
}

export async function importLibrary(e) {
    const files = e && e.target && e.target.files;
    if (!files || files.length === 0) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
        try {
            const data = JSON.parse(ev.target.result);
            if (!Array.isArray(data)) throw new Error('Invalid format.');
            let count = 0;
            for (const item of data) {
                if (item.id && item.type) {
                    await StorageDB.saveProfile(item);
                    count++;
                }
            }
            if (syncChannel) syncChannel.postMessage('sync_trigger');
            showInfoToast('IMPORT SUCCESS', `${count} profiles loaded.`, null, false);
            await renderLibrary();
            await populateDatalist();
        } catch (err) {
            showInfoToast('IMPORT ERROR', 'File is corrupted or invalid.', null, true);
        }
    };
    reader.readAsText(files[0]);
    e.target.value = '';
}

if (typeof window !== 'undefined') {
    Object.assign(window.CRM = window.CRM || {}, {
        initCRM, toggleLibrary, toggleLibSort, renderLibrary, loadProfile,
        saveToLibrary, selectAllLibrary, updateMasterCheckbox, deleteSelectedLibrary,
        openEditProfile, closeEditProfile, saveEditProfile, updateSnapshotGps,
        exportLibrary, importLibrary, loadMoreLibrary
    });
}

export const __CRM_TEST_API__ = {
    get libSortMode() { return libSortMode; },
    set libSortMode(v) { libSortMode = v; },
    get libVirtualLimit() { return libVirtualLimit; },
    set libVirtualLimit(v) { libVirtualLimit = v; },
    formatDistance,
    filterProfiles,
    populateDatalist,
    enforceQuota,
    get StorageDB() { return StorageDB; }
};
