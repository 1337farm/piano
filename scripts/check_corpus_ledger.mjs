#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Zero-wildcard, 1-to-1 pinned manifest validator for the 715-file piano regression corpus.
// Mirrors Urtext Studio's check_lp226_ledger.py pattern: zero globs, zero wildcards,
// zero dangling refs, exact byte-size + SHA-256 pinning.
//
// Usage:
//   node scripts/check_corpus_ledger.mjs              # Verify tests/corpus against tests/corpus_ledger.json
//   node scripts/check_corpus_ledger.mjs --generate   # (Re)generate tests/corpus_ledger.json from tests/corpus

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_DIR = path.join(ROOT, 'tests', 'corpus');
const DEFAULT_LEDGER = path.join(ROOT, 'tests', 'corpus_ledger.json');

const KNOWN_MISSES = [
  { path: 'kawai_upright/B0vH.wav', reason: 'physically tuned -91.0c flat (29.29 Hz)' },
  { path: 'kawai_upright/C8vL.wav', reason: 'ultra-short 0.39s clip' },
  { path: 'steinway_b/C1_pp.wav', reason: 'physically tuned -99.0c flat (30.89 Hz)' },
  { path: 'steinway_b/C8_pp.wav', reason: 'decays below -86 dB at sample 16384' },
];

const WILDCARD_RE = /[*?\[\]\\]|\.\./;

function parseArgs(argv) {
  const opts = { dir: DEFAULT_DIR, ledger: DEFAULT_LEDGER, generate: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--generate') opts.generate = true;
    else if (a === '--dir' && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === '--ledger' && argv[i + 1]) opts.ledger = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/check_corpus_ledger.mjs [--generate] [--dir path] [--ledger file.json]`);
      process.exit(0);
    }
  }
  return opts;
}

function assertCleanRelPath(rel, label) {
  if (typeof rel !== 'string' || rel.length === 0) {
    throw new Error(`Invalid empty path in ${label}`);
  }
  if (rel.startsWith('/') || WILDCARD_RE.test(rel)) {
    throw new Error(`Forbidden wildcard, absolute, or traversal path in ${label}: ${rel}`);
  }
}

const MAX_WALK_DEPTH = 32;

async function walkFiles(baseDir) {
  const out = [];
  const stack = [{ dir: baseDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > MAX_WALK_DEPTH) {
      throw new Error(`Directory nesting exceeded MAX_WALK_DEPTH (${MAX_WALK_DEPTH}) at ${dir}`);
    }
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (d.isFile()) {
        const rel = path.relative(baseDir, full).split(path.sep).join('/');
        out.push({ rel, full });
      }
    }
  }
  return out;
}

async function hashFile(fullPath) {
  const data = await fs.readFile(fullPath);
  return {
    bytes: data.byteLength,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
  };
}

async function generateLedger(opts) {
  const files = await walkFiles(opts.dir);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const packs = {};
  const entries = [];
  for (const f of files) {
    assertCleanRelPath(f.rel, 'corpus scan');
    const pack = f.rel.includes('/') ? f.rel.split('/')[0] : '_root';
    packs[pack] = (packs[pack] || 0) + 1;
    const { bytes, sha256 } = await hashFile(f.full);
    entries.push({ path: f.rel, bytes, sha256 });
  }
  const entrySet = new Set(entries.map((e) => e.path));
  for (const km of KNOWN_MISSES) {
    assertCleanRelPath(km.path, 'knownMisses');
    if (!entrySet.has(km.path)) {
      throw new Error(`Known miss not present in corpus: ${km.path}`);
    }
  }
  const sortedPacks = Object.fromEntries(Object.keys(packs).sort().map((k) => [k, packs[k]]));
  const ledger = {
    version: 1,
    expectedTotal: entries.length,
    expectedPassed: entries.length - KNOWN_MISSES.length,
    packs: sortedPacks,
    knownMisses: KNOWN_MISSES,
    entries,
  };
  await fs.writeFile(opts.ledger, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  console.log(`Generated ${path.relative(ROOT, opts.ledger)}: ${entries.length} entries (${Object.keys(sortedPacks).length} packs, ${KNOWN_MISSES.length} known misses)`);
}

async function verifyLedger(opts) {
  let raw;
  try {
    raw = await fs.readFile(opts.ledger, 'utf8');
  } catch (err) {
    throw new Error(`Ledger file missing or unreadable: ${opts.ledger} (${err.message})`);
  }
  const ledger = JSON.parse(raw);
  const errors = [];

  if (ledger.version !== 1) errors.push(`Expected ledger version 1, got ${ledger.version}`);
  if (!Array.isArray(ledger.entries)) throw new Error('ledger.entries must be an array');
  if (!Array.isArray(ledger.knownMisses)) throw new Error('ledger.knownMisses must be an array');

  const ledgerMap = new Map();
  const packCounts = {};
  for (const entry of ledger.entries) {
    try {
      assertCleanRelPath(entry.path, 'entries');
    } catch (e) {
      errors.push(e.message);
      continue;
    }
    if (ledgerMap.has(entry.path)) {
      errors.push(`Duplicate ledger entry: ${entry.path}`);
      continue;
    }
    if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) {
      errors.push(`Invalid byte size for ${entry.path}: ${entry.bytes}`);
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      errors.push(`Invalid SHA-256 hex for ${entry.path}`);
    }
    ledgerMap.set(entry.path, entry);
    const pack = entry.path.includes('/') ? entry.path.split('/')[0] : '_root';
    packCounts[pack] = (packCounts[pack] || 0) + 1;
  }

  if (ledger.expectedTotal !== ledger.entries.length) {
    errors.push(`expectedTotal (${ledger.expectedTotal}) != entries.length (${ledger.entries.length})`);
  }
  if (ledger.packs && typeof ledger.packs === 'object') {
    const allPacks = new Set([...Object.keys(ledger.packs), ...Object.keys(packCounts)]);
    for (const p of allPacks) {
      if ((ledger.packs[p] || 0) !== (packCounts[p] || 0)) {
        errors.push(`Pack count mismatch for ${p}: ledger=${ledger.packs[p] || 0}, entries=${packCounts[p] || 0}`);
      }
    }
  }

  const seenMiss = new Set();
  for (const km of ledger.knownMisses) {
    try {
      assertCleanRelPath(km.path, 'knownMisses');
    } catch (e) {
      errors.push(e.message);
      continue;
    }
    if (seenMiss.has(km.path)) errors.push(`Duplicate knownMiss: ${km.path}`);
    seenMiss.add(km.path);
    if (!ledgerMap.has(km.path)) errors.push(`Dangling knownMiss not in entries: ${km.path}`);
    if (typeof km.reason !== 'string' || km.reason.trim().length === 0) {
      errors.push(`Empty reason for knownMiss: ${km.path}`);
    }
  }

  let diskFiles;
  try {
    diskFiles = await walkFiles(opts.dir);
  } catch (err) {
    throw new Error(`Corpus directory missing or unreadable: ${opts.dir} (${err.message})`);
  }

  const diskSet = new Set();
  for (const f of diskFiles) {
    diskSet.add(f.rel);
    const expected = ledgerMap.get(f.rel);
    if (!expected) {
      errors.push(`Extra untracked file on disk (not in ledger): ${f.rel}`);
      continue;
    }
    const { bytes, sha256 } = await hashFile(f.full);
    if (bytes !== expected.bytes) {
      errors.push(`Byte size mismatch for ${f.rel}: disk=${bytes}, ledger=${expected.bytes}`);
    } else if (sha256 !== expected.sha256) {
      errors.push(`SHA-256 mismatch for ${f.rel}: disk=${sha256}, ledger=${expected.sha256}`);
    }
  }
  for (const rel of ledgerMap.keys()) {
    if (!diskSet.has(rel)) {
      errors.push(`Missing file from disk (listed in ledger): ${rel}`);
    }
  }

  if (errors.length > 0) {
    console.error(`=== Corpus Ledger Check: FAIL (${errors.length} issue(s)) ===`);
    for (const e of errors.slice(0, 25)) console.error(`  [FAIL] ${e}`);
    if (errors.length > 25) console.error(`  ... and ${errors.length - 25} more`);
    process.exit(1);
  }

  const packSummary = Object.keys(packCounts).sort().map((k) => `${k}=${packCounts[k]}`).join(', ');
  console.log(`=== Corpus Ledger Check: PASS ===`);
  console.log(`  1-to-1 verified: ${ledger.entries.length}/${ledger.expectedTotal} files | zero wildcards | zero dangling refs`);
  console.log(`  Known misses: ${ledger.knownMisses.length} (expected ${ledger.expectedPassed}/${ledger.expectedTotal} = ${((ledger.expectedPassed / ledger.expectedTotal) * 100).toFixed(1)}%)`);
  console.log(`  Packs: ${packSummary}`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.generate) await generateLedger(opts);
else await verifyLedger(opts);
