import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";
import { CACHE_DIR, audioDurationSec, cacheTargetPath, cachedAudioPath } from "./cachedAudio.js";
import ffmpeg from "fluent-ffmpeg";

if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

// Re-exported so the routes that import it from here keep working; it is defined in
// cachedAudio.ts, which owns everything about where cached audio lives and what shape it
// is in.
export { CACHE_DIR } from "./cachedAudio.js";

const MAX_DURATION_SECONDS = 30 * 60;

export interface TrackInfo {
  id: string;
  title: string;
  duration: number;
  path: string;
}

/**
 * Fetch a track by id, downloading it if it is not already cached.
 *
 * `sourceUrl` is the page to fetch from. It is optional only because a YouTube id rebuilds
 * its own watch URL; every other source (Bandcamp) carries an id that cannot be reversed, so
 * the caller has to hand the URL over — see `resolveSource`.
 */
export async function extractAudio(trackId: string, sourceUrl?: string): Promise<TrackInfo> {
  const url = sourceUrl ?? `https://www.youtube.com/watch?v=${trackId}`;

  const meta = await fetchMetadata(url);
  if (meta.duration > MAX_DURATION_SECONDS) {
    throw new Error(`Track too long (${meta.duration}s). Max ${MAX_DURATION_SECONDS}s.`);
  }

  // Either format counts as cached, so an existing WAV is never re-downloaded just because
  // new downloads are MP3 now.
  const already = cachedAudioPath(trackId);
  if (already) {
    return { id: trackId, title: meta.title, duration: meta.duration, path: already };
  }

  const outPath = cacheTargetPath(trackId);
  await downloadAndTranscode(url, outPath);
  return { id: trackId, title: meta.title, duration: meta.duration, path: outPath };
}

interface YtDlpMeta {
  title: string;
  duration: number;
}

/**
 * Borrow the browser's YouTube cookies.
 *
 * YouTube now answers an anonymous request with "Sign in to confirm you're not a bot" for
 * a growing share of videos, and no amount of retrying gets past it — it is an auth check,
 * not a rate limit. Upgrading yt-dlp is the first thing to try when downloads start failing
 * (the extractors are patched within days of each change), but once YouTube asks for a
 * session, only a real one will do.
 *
 * Reads the logged-in profile straight from Chrome, so there is no cookie file to export or
 * keep fresh. macOS will ask for Keychain access the first time. Override the browser with
 * YTDLP_COOKIES_FROM_BROWSER (any value yt-dlp accepts: firefox, safari, brave, …), or set
 * it empty to go back to anonymous requests.
 *
 * Only YouTube asks, so only YouTube pays for it — handing a Bandcamp fetch the browser's
 * whole cookie jar buys nothing and costs a Keychain prompt.
 */
const COOKIE_BROWSER = process.env.YTDLP_COOKIES_FROM_BROWSER ?? "chrome";

function cookieArgs(url: string): string[] {
  if (!COOKIE_BROWSER) return [];
  let host = "";
  try { host = new URL(url).hostname; } catch { return []; }
  const isYouTube = /(^|\.)(youtube\.com|youtu\.be)$/i.test(host);
  return isYouTube ? ["--cookies-from-browser", COOKIE_BROWSER] : [];
}

function fetchMetadata(url: string): Promise<YtDlpMeta> {
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", [...cookieArgs(url), "--dump-json", "--no-playlist", url]);
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d.toString()));
    proc.stderr.on("data", (d) => (err += d.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(`yt-dlp metadata failed: ${err}`));
      try {
        const json = JSON.parse(out);
        resolve({ title: json.title ?? "Untitled", duration: Number(json.duration ?? 0) });
      } catch (e) {
        reject(new Error(`Failed to parse yt-dlp output: ${(e as Error).message}`));
      }
    });
  });
}

/**
 * YouTube rate-limits repeated requests with HTTP 403. yt-dlp's own --retries doesn't cover it
 * (it treats 403 as fatal, not transient), so retry the whole download with a backoff.
 * Observed ~50% failure rate on rapid repeats; a few spaced attempts get through reliably.
 */

/**
 * Transcode an uploaded file into the same thing the download path produces.
 *
 * Everything downstream — demucs, /api/audio, the browser decode — reads the cache through
 * `cachedAudioPath`, so an upload only has to land in one of the formats that resolver
 * knows. It writes the current one, MP3, for the same reasons downloads do.
 */
export async function ingestUpload(bytes: Buffer, filename: string): Promise<TrackInfo> {
  // Stable id from the content, so re-uploading the same file reuses its cache and its stems
  // rather than separating it again under a new name. Prefixed to keep it distinguishable
  // from an 11-character YouTube id at a glance.
  const hash = createHash("sha1").update(bytes).digest("hex").slice(0, 12);
  const id = `up-${hash}`;
  const title = filename.replace(/\.[^.]+$/, "").trim() || id;

  // An upload cached as a WAV from before the switch still counts — it is the same audio.
  const already = cachedAudioPath(id);
  if (already) {
    return { id, title, duration: await audioDurationSec(already), path: already };
  }

  const outPath = cacheTargetPath(id);
  const tmpPath = join(CACHE_DIR, `${id}.upload`);
  writeFileSync(tmpPath, bytes);
  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(tmpPath)
        .audioFrequency(44100)
        .audioChannels(2)
        .audioCodec("libmp3lame")
        .audioBitrate(320)
        .format("mp3")
        .on("error", (e) => {
          try { if (existsSync(outPath)) unlinkSync(outPath); } catch { /* best effort */ }
          reject(new Error(`ffmpeg: ${e.message}`));
        })
        .on("end", () => resolve())
        .save(outPath);
    });
  } finally {
    try { unlinkSync(tmpPath); } catch { /* best effort */ }
  }

  const duration = await audioDurationSec(outPath);
  if (duration > MAX_DURATION_SECONDS) {
    try { unlinkSync(outPath); } catch { /* best effort */ }
    throw new Error(`Audio too long (${Math.round(duration)}s). Max ${MAX_DURATION_SECONDS}s.`);
  }
  return { id, title, duration, path: outPath };
}

/**
 * Duration from the file size rather than ffprobe — ffmpeg-static ships no ffprobe binary,
 * and the format above is fixed, so the arithmetic is exact bar the 44-byte header.
 */
function wavDurationSec(wavPath: string): number {
  const bytesPerSecond = 44100 * 2 * 2;
  return Math.max(0, (statSync(wavPath).size - 44) / bytesPerSecond);
}

async function downloadAndTranscode(url: string, outPath: string): Promise<void> {
  const MAX_ATTEMPTS = 4;
  let lastErr: Error | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await attemptDownload(url, outPath);
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      const is403 = /403|forbidden/i.test(lastErr.message);
      if (!is403 || attempt === MAX_ATTEMPTS) throw lastErr;
      const backoffMs = attempt * 1500;
      console.warn(`[extract] 403 on attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${backoffMs}ms`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastErr ?? new Error("Download failed");
}

function attemptDownload(url: string, outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ytdlp = spawn("yt-dlp", [
      ...cookieArgs(url),
      // Prefer m4a — the opus (251) path 403s more often when piped to stdout. Bandcamp's
      // free stream is mp3 only, so it falls through to the second branch.
      "-f",
      "bestaudio[ext=m4a]/bestaudio",
      "--no-playlist",
      // YouTube rate-limits repeated requests; back off and retry instead of failing outright.
      "--retries",
      "5",
      "--fragment-retries",
      "10",
      "-o",
      "-",
      url,
    ]);

    let ytdlpErr = "";
    ytdlp.stderr.on("data", (d) => (ytdlpErr += d.toString()));
    ytdlp.on("error", reject);

    ffmpeg(ytdlp.stdout)
      .audioFrequency(44100)
      .audioChannels(2)
      // 320k CBR rather than PCM. See cachedAudio.ts for why the quality argument does not
      // bite here; 1411kbps down to 320 is a 4.4x saving across the whole cache.
      .audioCodec("libmp3lame")
      .audioBitrate(320)
      .format("mp3")
      .on("error", (e) => {
        // ffmpeg may have written a truncated file before dying — drop it so a retry starts clean.
        try { if (existsSync(outPath)) unlinkSync(outPath); } catch { /* best effort */ }
        reject(new Error(`ffmpeg: ${e.message} | yt-dlp: ${ytdlpErr}`));
      })
      .on("end", () => resolve())
      .save(outPath);
  });
}
