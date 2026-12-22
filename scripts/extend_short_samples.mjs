#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Sustain-loop extender for short real piano WAV recordings.
// Preserves ONE real attack, loops the middle sustain region with zero-crossing
// alignment + equal-power raised-cosine crossfades, and applies ONE smooth decay tail.
// Non-destructive: writes extended files to --out without modifying originals.
//
// Usage:
//   node scripts/extend_short_samples.mjs
//   node scripts/extend_short_samples.mjs --dir tests/corpus --out tests/corpus_extended --min-sec 2.5

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    dir: path.join(ROOT, 'tests', 'corpus'),
    out: path.join(ROOT, 'tests', 'corpus_extended'),
    minSec: 2.5,
    decaySec: 0.45,
    xfadeMs: 35,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === '--min-sec' && argv[i + 1]) opts.minSec = Math.max(1.0, parseFloat(argv[++i]) || 2.5);
    else if (a === '--decay-sec' && argv[i + 1]) opts.decaySec = Math.max(0.1, parseFloat(argv[++i]) || 0.45);
    else if (a === '--xfade-ms' && argv[i + 1]) opts.xfadeMs = Math.max(5, parseFloat(argv[++i]) || 35);
  }
  return opts;
}

function loadWav(buf) {
  let offset = 12;
  let sampleRate = 44100;
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') sampleRate = buf.readUInt32LE(offset + 12);
    if (id === 'data') { dataOffset = offset + 8; dataSize = size; break; }
    offset += 8 + size;
  }
  const n = Math.floor(Math.min(dataSize, buf.length - dataOffset) / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  return { samples, sampleRate };
}

function writeWav(samples, sampleRate) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

function findRisingZeroCrossing(samples, target, radius = 512) {
  const lo = Math.max(1, target - radius);
  const hi = Math.min(samples.length - 1, target + radius);
  let best = target;
  let bestDist = Infinity;
  for (let i = lo; i <= hi; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      const d = Math.abs(i - target);
      if (d < bestDist) { bestDist = d; best = i; }
    }
  }
  return best;
}

function computeRms(samples, start, end) {
  let e = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) e += samples[i] * samples[i];
  return Math.sqrt(e / n);
}

export function extendSample(samples, sampleRate, targetSamples, decaySec = 0.45, xfadeMs = 35) {
  if (samples.length >= targetSamples) return samples;
  const xfade = Math.min(Math.floor((xfadeMs / 1000) * sampleRate), Math.floor(samples.length * 0.10));

  // Energy-aware high-volume sustain plateau (skips hammer transient AND deep decay):
  const win = Math.min(1024, Math.max(256, Math.floor(samples.length * 0.04)));
  let peakRms = 0;
  let peakPos = 0;
  for (let p0 = 0; p0 + win <= samples.length; p0 += win) {
    const r = computeRms(samples, p0, p0 + win);
    if (r > peakRms) { peakRms = r; peakPos = p0; }
  }
  const sustainThresh = peakRms * Math.pow(10, -12 / 20);
  const minAfterAttack = Math.min(Math.floor(samples.length * 0.35), Math.max(peakPos + win * 2, Math.floor(samples.length * 0.22)));
  let rawEnd = minAfterAttack;
  const maxEnd = Math.floor(samples.length * 0.65);
  for (let p0 = minAfterAttack; p0 + win <= maxEnd; p0 += win) {
    if (computeRms(samples, p0, p0 + win) >= sustainThresh) {
      rawEnd = p0 + win;
    } else if (rawEnd > minAfterAttack + win * 2) {
      break;
    }
  }
  if (rawEnd - minAfterAttack < Math.floor(sampleRate * 0.08)) {
    rawEnd = Math.min(maxEnd, minAfterAttack + Math.floor(samples.length * 0.28));
  }
  const loopStart = findRisingZeroCrossing(samples, minAfterAttack, Math.min(512, Math.floor(samples.length * 0.05)));
  const loopEnd = findRisingZeroCrossing(samples, rawEnd, Math.min(512, Math.floor(samples.length * 0.05)));
  const loopLen = loopEnd - loopStart;
  if (loopLen <= xfade * 2) return samples;

  const naturalTail = samples.subarray(loopEnd);
  const sustainTargetLen = Math.max(loopEnd, targetSamples - naturalTail.length);
  const loopRms = computeRms(samples, loopStart, loopEnd) || 1e-6;
  const body = samples.subarray(loopStart, loopEnd);
  const out = new Float32Array(sustainTargetLen + naturalTail.length);

  // 1. Real attack + first high-volume sustain body (verbatim)
  out.set(samples.subarray(0, loopEnd), 0);
  let writePos = loopEnd;

  // 2. Splice equal-power crossfaded loops of the high-volume sustain section
  while (writePos < sustainTargetLen) {
    const tailStart = Math.max(0, writePos - xfade);
    const tailRms = computeRms(out, tailStart, writePos) || loopRms;
    const gain = Math.min(1.5, Math.max(0.65, tailRms / loopRms));
    const cfStart = Math.max(0, writePos - xfade);
    const cfLen = writePos - cfStart;
    for (let i = 0; i < cfLen; i++) {
      const t = i / Math.max(1, cfLen - 1);
      out[cfStart + i] = out[cfStart + i] * Math.cos(t * Math.PI * 0.5) + body[i] * gain * Math.sin(t * Math.PI * 0.5);
    }
    const rem = Math.min(body.length - cfLen, sustainTargetLen - writePos);
    for (let i = 0; i < rem; i++) {
      out[writePos + i] = body[cfLen + i] * gain;
    }
    writePos += rem;
  }

  // 3. Crossfade into the REAL natural decay tail verbatim (as if sustain pedal was held)
  if (naturalTail.length > 0) {
    const tailInRms = computeRms(naturalTail, 0, Math.min(naturalTail.length, Math.max(xfade, win))) || loopRms;
    const prevRms = computeRms(out, Math.max(0, writePos - xfade), writePos) || loopRms;
    const tGain = Math.min(1.5, Math.max(0.5, prevRms / tailInRms));
    const cfLen = Math.min(xfade, naturalTail.length, writePos);
    const cfStart = writePos - cfLen;
    for (let i = 0; i < cfLen; i++) {
      const t = i / Math.max(1, cfLen - 1);
      out[cfStart + i] = out[cfStart + i] * Math.cos(t * Math.PI * 0.5) + naturalTail[i] * tGain * Math.sin(t * Math.PI * 0.5);
    }
    for (let i = cfLen; i < naturalTail.length; i++) {
      out[writePos + (i - cfLen)] = naturalTail[i] * tGain;
    }
    return out.subarray(0, writePos + (naturalTail.length - cfLen));
  }

  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const entries = await fs.readdir(opts.dir, { withFileTypes: true });
  const packs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  let extendedCount = 0;
  let totalCount = 0;
  const extendedList = [];

  for (const pack of packs) {
    const pDir = path.join(opts.dir, pack);
    const files = (await fs.readdir(pDir)).filter((f) => f.toLowerCase().endsWith('.wav')).sort();
    for (const file of files) {
      totalCount++;
      const fullPath = path.join(pDir, file);
      const buf = await fs.readFile(fullPath);
      const { samples, sampleRate } = loadWav(buf);
      const targetSamples = Math.floor(opts.minSec * sampleRate);
      if (samples.length < targetSamples) {
        const outDir = path.join(opts.out, pack);
        await fs.mkdir(outDir, { recursive: true });
        const ext = extendSample(samples, sampleRate, targetSamples, opts.decaySec, opts.xfadeMs);
        await fs.writeFile(path.join(outDir, file), writeWav(ext, sampleRate));
        extendedCount++;
        extendedList.push(`${pack}/${file} (${(samples.length / sampleRate).toFixed(2)}s -> ${opts.minSec.toFixed(2)}s)`);
      }
    }
  }

  console.log(`=== Maestro Short-Sample Sustain Extender ===`);
  console.log(`Scanned: ${totalCount} WAVs | Extended (< ${opts.minSec}s): ${extendedCount} WAVs -> ${opts.out}`);
  for (const item of extendedList.slice(0, 20)) console.log(`  + ${item}`);
  if (extendedList.length > 20) console.log(`  ... and ${extendedList.length - 20} more`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
