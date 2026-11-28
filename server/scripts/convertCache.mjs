#!/usr/bin/env node
/**
 * Convert the WAV source cache to MP3, one track at a time.
 *
 * The server reads either format (see `cachedAudio.ts`), so this is purely about disk: the
 * cache was 6.3GB of PCM for 107 tracks, which is more than every separated stem in the
 * library put together. At 320k the same audio is 1.4GB — a 4.4x saving, since WAV here is
 * 1411kbps. Lower the bitrate if you want more; this is the point where it stays unarguable.
 *
 * Deliberately conservative, because it is the only copy of audio that may no longer be
 * downloadable:
 *
 *  - Encodes to a temp file and only renames it into place once ffmpeg exits cleanly, so an
 *    interrupted run can never leave a half-written MP3 where a whole WAV used to be.
 *  - Checks the MP3's duration against the WAV's before deleting anything. A truncated
 *    encode is the one failure that would otherwise pass unnoticed, and it is unrecoverable.
 *  - Deletes the WAV only with --delete. Without it you get both copies and can listen
 *    first; run it again with the flag to reclaim the space.
 *  - Stops on nothing. One unreadable file is skipped and reported at the end.
 *
 * Usage:
 *   node server/scripts/convertCache.mjs            # convert, keep the WAVs
 *   node server/scripts/convertCache.mjs --delete   # convert and remove each WAV
 *   node server/scripts/convertCache.mjs --dry-run  # list what it would do
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static");
const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "cache");

const DELETE = process.argv.includes("--delete");
const DRY = process.argv.includes("--dry-run");

const MB = 1024 * 1024;
const fmt = (b) => `${(b / MB).toFixed(0)}MB`;

function wavDurationSec(p) {
  return Math.max(0, (statSync(p).size - 44) / (44100 * 2 * 2));
}

function probeDurationSec(p) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ["-hide_banner", "-i", p, "-f", "null", "-"]);
    let err = "";
    proc.stderr.on("data", (c) => { err += c.toString(); });
    proc.on("close", () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
    proc.on("error", () => resolve(0));
  });
}

function encode(src, dst) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, [
      "-hide_banner", "-v", "error", "-y",
      "-i", src,
      "-ar", "44100", "-ac", "2",
      "-codec:a", "libmp3lame", "-b:a", "320k",
      dst,
    ]);
    let err = "";
    proc.stderr.on("data", (c) => { err += c.toString(); });
    proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exit ${code}`))));
    proc.on("error", reject);
  });
}

const wavs = readdirSync(CACHE_DIR).filter((f) => f.endsWith(".wav"));
console.log(`${wavs.length} WAVs in ${CACHE_DIR}${DRY ? "  (dry run)" : ""}`);

let before = 0;
let after = 0;
let converted = 0;
let skipped = 0;
const failed = [];

for (const [i, name] of wavs.entries()) {
  const id = name.slice(0, -4);
  const wav = join(CACHE_DIR, name);
  const mp3 = join(CACHE_DIR, `${id}.mp3`);
  const tmp = join(CACHE_DIR, `${id}.converting.mp3`);
  const wavSize = statSync(wav).size;
  before += wavSize;

  const tag = `[${String(i + 1).padStart(3)}/${wavs.length}] ${id}`;

  if (existsSync(mp3)) {
    after += statSync(mp3).size;
    skipped++;
    if (DELETE && !DRY) { try { unlinkSync(wav); } catch { /* best effort */ } }
    console.log(`${tag}  already converted${DELETE && !DRY ? ", WAV removed" : ""}`);
    continue;
  }
  if (DRY) { console.log(`${tag}  would convert (${fmt(wavSize)})`); continue; }

  try {
    const want = wavDurationSec(wav);
    await encode(wav, tmp);
    const got = await probeDurationSec(tmp);
    // A truncated encode is the only failure that looks like success, and it is the one
    // that cannot be undone once the WAV is gone. One second of slack covers frame padding.
    if (!(got > 0) || Math.abs(got - want) > 1) {
      try { unlinkSync(tmp); } catch { /* best effort */ }
      throw new Error(`length mismatch: wav ${want.toFixed(1)}s vs mp3 ${got.toFixed(1)}s`);
    }
    renameSync(tmp, mp3);
    const mp3Size = statSync(mp3).size;
    after += mp3Size;
    converted++;
    if (DELETE) unlinkSync(wav);
    console.log(`${tag}  ${fmt(wavSize)} -> ${fmt(mp3Size)}${DELETE ? "  (wav removed)" : ""}`);
  } catch (e) {
    failed.push(`${id}: ${e.message}`);
    console.warn(`${tag}  FAILED: ${e.message}`);
  }
}

console.log(`\n${converted} converted, ${skipped} already done, ${failed.length} failed`);
if (!DRY) console.log(`${fmt(before)} of WAV -> ${fmt(after)} of MP3`);
if (!DELETE && !DRY) console.log("WAVs kept. Re-run with --delete to reclaim the space.");
for (const f of failed) console.log(`  ${f}`);
