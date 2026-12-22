#!/usr/bin/env node
// Copyright (c) 2026 Daniel White (1337farm) — All Rights Reserved
// SPDX-License-Identifier: LicenseRef-DanielWhite-Mandatory-Attribution-1.0
// Canonical terms: https://github.com/1337farm/licensing
// PUBLIC SOURCE CODE IS NOT OPEN SOURCE. Human-only non-blanket permission required;
// unanswered requests equal denial. See LICENSE-ATTRIBUTION.md.

// Multi-piano corpus downloader for Maestro Piano Tuner.
// Downloads and normalizes real acoustic piano recordings to 44.1 kHz mono 16-bit PCM WAV.
//
// Usage:
//   node scripts/fetch_corpus.mjs
//   node scripts/fetch_corpus.mjs --packs salamander,kawai_upright,steinway_b,meta_piano,splendid_grand
//   node scripts/fetch_corpus.mjs --limit-per-pack 20 --out tests/corpus
//   node scripts/fetch_corpus.mjs --dry-run

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const UA = 'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';

function parseArgs(argv) {
  const opts = {
    packs: ['salamander', 'kawai_upright', 'steinway_b', 'meta_piano', 'splendid_grand'],
    out: path.join(ROOT, 'tests', 'corpus'),
    tmp: path.join(ROOT, '.tmp_corpus_dl'),
    concurrency: 4,
    limitPerPack: 0,
    durationSec: 1.5,
    dryRun: false,
    force: false,
    keepRaw: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--packs' && argv[i + 1]) {
      opts.packs = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (a === '--tmp' && argv[i + 1]) {
      opts.tmp = path.resolve(argv[++i]);
    } else if (a === '--concurrency' && argv[i + 1]) {
      opts.concurrency = Math.max(1, parseInt(argv[++i], 10) || 4);
    } else if (a === '--limit-per-pack' && argv[i + 1]) {
      opts.limitPerPack = Math.max(0, parseInt(argv[++i], 10) || 0);
    } else if (a === '--duration' && argv[i + 1]) {
      opts.durationSec = Math.max(0.5, parseFloat(argv[++i]) || 1.5);
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--force') {
      opts.force = true;
    } else if (a === '--keep-raw') {
      opts.keepRaw = true;
    } else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/fetch_corpus.mjs [options]
  --packs list          Comma-separated packs: salamander,kawai_upright,steinway_b,meta_piano,splendid_grand
  --out dir             Output directory (default: tests/corpus)
  --limit-per-pack N    Max samples to fetch per pack (0 = all)
  --concurrency N       Parallel downloads (default: 4)
  --duration SEC        Output WAV length in seconds (default: 1.5)
  --dry-run             List discovered samples without downloading
  --force               Re-download and overwrite existing WAVs
  --keep-raw            Keep original compressed downloads in .tmp_corpus_dl`);
      process.exit(0);
    }
  }
  return opts;
}

const NOTE_MAP = {
  C: 0, Cs: 1, Db: 1, D: 2, Ds: 3, Eb: 3, E: 4, F: 5,
  Fs: 6, Gb: 6, G: 7, Gs: 8, Ab: 8, A: 9, As: 10, Bb: 10, B: 11,
};

function sanitizeName(s) {
  return s.replace(/#/g, 's').replace(/[^A-Za-z0-9_.-]/g, '_');
}

async function fetchJson(url) {
  const { stdout } = await execFileAsync('curl', ['-fsSL', '--retry', '3', '-A', UA, url], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function buildTasks(pack) {
  const tasks = [];

  if (pack === 'salamander') {
    const items = await fetchJson('https://api.github.com/repos/Tonejs/audio/contents/salamander');
    for (const item of items) {
      if (!item.name.endsWith('.mp3')) continue;
      const note = item.name.slice(0, -4);
      tasks.push({
        pack,
        outName: `${note}_v01.wav`,
        url: `https://tonejs.github.io/audio/salamander/${item.name}`,
        trimSilence: false,
      });
    }
  } else if (pack === 'kawai_upright') {
    // Both velocity layers (vH = forte, vL = piano) -> 66 recordings
    const items = await fetchJson('https://api.github.com/repos/freepats/upright-piano-KW/contents/samples');
    for (const item of items) {
      if (!item.name.endsWith('.flac')) continue;
      const stem = sanitizeName(item.name.slice(0, -5));
      tasks.push({
        pack,
        outName: `${stem}.wav`,
        url: `https://raw.githubusercontent.com/freepats/upright-piano-KW/master/samples/${encodeURIComponent(item.name)}`,
        trimSilence: true,
      });
    }
  } else if (pack === 'steinway_b') {
    // UIowa MIS Steinway Model B — 3 dynamic layers (pp, mf, ff) across representative keys
    const dynamics = ['pp', 'mf', 'ff'];
    const notes = ['C1', 'A1', 'C2', 'A2', 'C3', 'A3', 'C4', 'A4', 'C5', 'A5', 'C6', 'A6', 'C7', 'A7', 'C8'];
    for (const dyn of dynamics) {
      for (const note of notes) {
        tasks.push({
          pack,
          outName: `${note}_${dyn}.wav`,
          url: `https://theremin.music.uiowa.edu/sound%20files/MIS/Piano_Other/piano/Piano.${dyn}.${note}.aiff`,
          trimSilence: true,
        });
      }
    }
  } else if (pack === 'meta_piano') {
    // Meta Open Sound Studio Piano (CC0) — up to 352 multi-velocity OGG recordings
    const items = await fetchJson('https://api.github.com/repos/facebookincubator/Meta-open-sound/contents/systems/instruments/meta-piano/ogg');
    for (const item of items) {
      if (!item.name.endsWith('.ogg')) continue;
      const stem = sanitizeName(item.name.slice(0, -4));
      tasks.push({
        pack,
        outName: `${stem}.wav`,
        url: `https://raw.githubusercontent.com/facebookincubator/Meta-open-sound/main/systems/instruments/meta-piano/ogg/${encodeURIComponent(item.name)}`,
        trimSilence: true,
      });
    }
  } else if (pack === 'splendid_grand') {
    // AKAI Splendid Grand Piano (Steinway, 4 velocity layers, Public Domain FLAC)
    const items = await fetchJson('https://api.github.com/repos/sfzinstruments/SplendidGrandPiano/contents/Samples');
    for (const item of items) {
      if (!item.name.endsWith('.flac')) continue;
      // Skip pedal/release/noise files or invalid negative octaves like "B-1"
      if (!/^(PP|MP|MF|FF)\s+[A-G]#?[0-8]\.flac$/i.test(item.name)) continue;
      const stem = sanitizeName(item.name.slice(0, -5).replace(/\s+/g, '_'));
      tasks.push({
        pack,
        outName: `${stem}.wav`,
        url: `https://raw.githubusercontent.com/sfzinstruments/SplendidGrandPiano/master/Samples/${encodeURIComponent(item.name)}`,
        trimSilence: true,
      });
    }
  } else {
    throw new Error(`Unknown pack: ${pack}`);
  }

  // Deterministic order across octaves
  tasks.sort((a, b) => a.outName.localeCompare(b.outName));
  return tasks;
}

async function fileExistsNonEmpty(p) {
  try {
    const st = await fs.stat(p);
    return st.size > 4096;
  } catch {
    return false;
  }
}

async function downloadAndDecode(task, opts) {
  const packDir = path.join(opts.out, task.pack);
  await fs.mkdir(packDir, { recursive: true });
  const wavPath = path.join(packDir, task.outName);

  if (!opts.force && (await fileExistsNonEmpty(wavPath))) {
    return { status: 'CACHED', task };
  }

  const ext = path.extname(new URL(task.url).pathname) || '.bin';
  const rawPath = path.join(opts.tmp, `${task.pack}_${task.outName}${ext}`);

  try {
    await execFileAsync(
      'curl',
      ['-fsSL', '--retry', '3', '--retry-delay', '1', '-m', '30', '-A', UA, task.url, '-o', rawPath],
      { stdout: 'ignore', stderr: 'ignore' }
    );
    const ffArgs = ['-y', '-loglevel', 'error', '-i', rawPath];
    if (task.trimSilence) {
      ffArgs.push('-af', 'silenceremove=start_periods=1:start_duration=0:start_threshold=-55dB');
    }
    ffArgs.push('-ac', '1', '-ar', '44100', '-t', String(opts.durationSec), '-c:a', 'pcm_s16le', wavPath);
    await execFileAsync('ffmpeg', ffArgs);
    if (task.trimSilence) {
      const st = await fs.stat(wavPath);
      if (st.size < 4096) {
        const plainArgs = ['-y', '-loglevel', 'error', '-i', rawPath, '-ac', '1', '-ar', '44100', '-t', String(opts.durationSec), '-c:a', 'pcm_s16le', wavPath];
        await execFileAsync('ffmpeg', plainArgs);
      }
    }

    if (!opts.keepRaw) {
      await fs.unlink(rawPath).catch(() => {});
    }
    return { status: 'OK', task };
  } catch (err) {
    if (!opts.keepRaw) {
      await fs.unlink(rawPath).catch(() => {});
    }
    return { status: 'ERR', task, error: err.message };
  }
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`=== Maestro Corpus Downloader ===`);
  console.log(`Packs: ${opts.packs.join(', ')}`);
  console.log(`Output: ${opts.out}\n`);

  const allTasks = [];
  for (const pack of opts.packs) {
    try {
      let tasks = await buildTasks(pack);
      if (opts.limitPerPack > 0 && tasks.length > opts.limitPerPack) {
        // Evenly stride across the full keyboard so small limits cover bass, mid, and treble
        const picked = [];
        const step = tasks.length / opts.limitPerPack;
        for (let i = 0; i < opts.limitPerPack; i++) {
          picked.push(tasks[Math.floor(i * step)]);
        }
        tasks = picked;
      }
      console.log(`  [${pack}] discovered ${tasks.length} sample(s)`);
      allTasks.push(...tasks);
    } catch (err) {
      console.error(`  [${pack}] discovery failed: ${err.message}`);
    }
  }

  if (opts.dryRun) {
    console.log(`\nDry run complete. Total samples discovered: ${allTasks.length}`);
    return;
  }

  if (allTasks.length === 0) {
    console.log('Nothing to download.');
    return;
  }

  await fs.mkdir(opts.tmp, { recursive: true });
  console.log(`\nDownloading & decoding ${allTasks.length} sample(s) (concurrency=${opts.concurrency})...`);

  const results = await runPool(allTasks, opts.concurrency, (t) => downloadAndDecode(t, opts));
  const summary = {};
  const errors = [];
  for (const r of results) {
    const p = r.task.pack;
    summary[p] ||= { ok: 0, cached: 0, err: 0 };
    if (r.status === 'OK') summary[p].ok++;
    else if (r.status === 'CACHED') summary[p].cached++;
    else {
      summary[p].err++;
      errors.push(`${p}/${r.task.outName}: ${r.error}`);
    }
  }

  console.log('\nSummary:');
  for (const [p, s] of Object.entries(summary)) {
    console.log(`  ${p.padEnd(16)} ${s.ok} downloaded, ${s.cached} cached, ${s.err} failed`);
  }
  if (errors.length > 0) {
    console.log('\nFailures (first 10):');
    for (const e of errors.slice(0, 10)) console.log(`  - ${e}`);
  }

  if (!opts.keepRaw) {
    await fs.rm(opts.tmp, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
