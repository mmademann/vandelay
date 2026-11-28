import { spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";

// Defined here rather than in extract.ts, which is where it used to live: extract now reads
// the cache through this module, and leaving the constant there would make the two import
// each other.
const __dirname = dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = join(__dirname, "..", "..", "cache");
if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });

/**
 * Where a track's source audio lives, whatever format it is in.
 *
 * The cache used to be WAV and only WAV, with `join(CACHE_DIR, `${id}.wav`)` written out at
 * four separate call sites. That was 6.3GB for 107 tracks — larger than every separated
 * stem in the library put together, and the stems are the thing the app actually plays
 * most. At 320k the same audio came to 1.4GB: WAV here is 1411kbps, so the ratio is 4.4x,
 * not the 9x a first guess suggests.
 *
 * The quality argument against it is weaker than it looks: this file is demucs's input, but
 * demucs's OUTPUT is already stored as MP3 (the stem WAVs are deleted after transcode), so
 * the chain is lossy either way — and everything here is then slowed, pitched down and
 * buried in reverb.
 *
 * Both formats are read, forever. Nothing has to be converted for this to work, a
 * conversion can stop halfway, and a WAV that is never converted keeps playing. New
 * downloads simply land as MP3.
 */

/** The format new downloads and uploads are written in. */
export const CACHE_EXT = "mp3";

/** Where to WRITE this track's audio. */
export function cacheTargetPath(id: string): string {
  return join(CACHE_DIR, `${id}.${CACHE_EXT}`);
}

/**
 * Where to READ it from, or null if it is not cached.
 *
 * MP3 first so a converted track stops reading the WAV it was converted from — which is
 * what lets a conversion delete the WAV afterwards without a restart.
 */
export function cachedAudioPath(id: string): string | null {
  for (const ext of [CACHE_EXT, "wav"]) {
    const p = join(CACHE_DIR, `${id}.${ext}`);
    if (existsSync(p) && statSync(p).size > 0) return p;
  }
  return null;
}

export function contentTypeFor(path: string): string {
  return path.endsWith(".wav") ? "audio/wav" : "audio/mpeg";
}

/**
 * Duration in seconds.
 *
 * A WAV is arithmetic — the header is fixed and the byte count divides out. An MP3 is not:
 * it is frames of varying size, so the only honest answer comes from decoding it.
 *
 * No ffprobe here. It is a separate binary this project does not depend on, and `ffmpeg -i`
 * prints the same `Duration:` line on stderr before it does anything, so the one binary
 * already installed answers the question.
 */
export async function audioDurationSec(path: string): Promise<number> {
  if (path.endsWith(".wav")) {
    const bytesPerSecond = 44100 * 2 * 2; // 44.1kHz, stereo, 16-bit
    return Math.max(0, (statSync(path).size - 44) / bytesPerSecond);
  }
  return await probeDurationSec(path);
}

function probeDurationSec(path: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath as string, ["-hide_banner", "-i", path, "-f", "null", "-"]);
    let err = "";
    proc.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    const done = () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      // Zero rather than a throw: a duration is a display value here, and failing the whole
      // request over one is worse than showing 0:00 beside audio that plays fine.
      if (!m) return resolve(0);
      resolve(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    };
    proc.on("close", done);
    proc.on("error", () => resolve(0));
  });
}
