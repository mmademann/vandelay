import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
// @ts-ignore — ffmpeg-static has no types
import ffmpegPath from "ffmpeg-static";
import { CACHE_DIR, audioDurationSec, cachedAudioPath } from "./cachedAudio.js";
import { readHistory } from "./history.js";
import { isValidTrackId } from "./trackId.js";

export const STEMS_DIR = join(CACHE_DIR, "..", "stems");
if (!existsSync(STEMS_DIR)) mkdirSync(STEMS_DIR, { recursive: true });

function getDemucsPath(): string {
  return join(homedir(), ".local", "bin", "demucs");
}

export const STEM_NAMES = ["drums", "bass", "vocals", "other"] as const;
export type StemName = (typeof STEM_NAMES)[number];

/** Returns the directory containing the 4 stem WAVs for a given video id. */
export function stemDir(id: string): string {
  // demucs outputs to <STEMS_DIR>/htdemucs/<id>/
  return join(STEMS_DIR, "htdemucs", id);
}

export function stemPath(id: string, stem: StemName): string {
  return join(stemDir(id), `${stem}.wav`);
}

export function stemMp3Path(id: string, stem: StemName): string {
  return join(stemDir(id), `${stem}.mp3`);
}

/**
 * Whether this track is separated, meaning: whether the app can play it.
 *
 * The mp3s are the artifact. `/api/stems/:id/:stem` serves them and the browser never
 * receives anything else, so they are what "ready" has to mean — this used to check the WAVs
 * instead, which made a track look ready in the window between demucs finishing and the
 * transcode, and a slot loaded then got a 404. It also quietly pinned 12GB of WAVs in place,
 * because deleting the copy nothing serves would have made every track look unseparated.
 */
export function stemsReady(id: string): boolean {
  return STEM_NAMES.every((s) => existsSync(stemMp3Path(id, s)));
}

/**
 * Whether demucs's own output is still on disk.
 *
 * Only the transcode and the work-skipping checks care. A folder in this state is mid-flight,
 * not finished: it has been separated but cannot be played yet.
 */
export function stemWavsPresent(id: string): boolean {
  return STEM_NAMES.every((s) => existsSync(stemPath(id, s)));
}

export function transcodeStems(id: string): Promise<void> {
  if (stemsReady(id)) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    // Build ffmpeg args: convert all 4 WAVs to MP3 in one pass using multiple outputs
    const args: string[] = [];
    for (const stem of STEM_NAMES) {
      args.push("-i", stemPath(id, stem));
    }
    STEM_NAMES.forEach((stem, i) => {
      args.push(`-map`, `${i}:a`, "-codec:a", "libmp3lame", "-q:a", "2", stemMp3Path(id, stem));
    });

    const proc = spawn(ffmpegPath as string, args);
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    proc.on("error", reject);
    proc.on("close", (code: number) => {
      if (code !== 0) return reject(new Error(`ffmpeg transcode failed (code ${code}): ${stderr.slice(-500)}`));
      dropStemWavs(id);
      resolve();
    });
  });
}

/**
 * Delete demucs's WAVs once the mp3s exist.
 *
 * Every track was stored twice and the big copy was never served — 12GB against 1.4GB of
 * mp3s across the library. It was never a decision: demucs writes WAVs, the mp3 step was
 * added later for load speed, and nothing was changed to clean up after it.
 *
 * Re-checks the mp3s itself rather than trusting the caller, because the failure mode here
 * is deleting the only copy. Best effort otherwise: a WAV that will not delete costs disk,
 * and failing the separation over it would cost the track.
 */
function dropStemWavs(id: string): void {
  if (!stemsReady(id)) return;
  for (const stem of STEM_NAMES) {
    const wav = stemPath(id, stem);
    if (!existsSync(wav)) continue;
    try {
      rmSync(wav, { force: true });
    } catch (e) {
      console.warn(`[stems] could not remove ${wav}:`, e);
    }
  }
}

/**
 * Every track id the user's own state still refers to — saved sessions and per-slot settings.
 *
 * `history.json` is a 50-entry recent list, not a record of what you own. Separating a 51st
 * track pushed the oldest row off the end, and the next server start then deleted that
 * track's stems as orphaned — so a session built months ago came back as "Stem not found"
 * with its audio silently gone. Fourteen tracks across a dozen sessions were lost that way
 * before anyone noticed, because nothing connects a restart to a session breaking.
 *
 * The sessions are the authority on what is still wanted, so they get consulted too. On any
 * trouble reading them this returns null and cleanup skips the orphan sweep entirely —
 * deleting stems because a file would not parse is the exact failure this exists to stop.
 */
function sessionTrackIds(): Set<string> | null {
  const statePath = join(CACHE_DIR, "..", "..", "multi-state.json");
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    const sessions = Array.isArray(state?.namedSessions)
      ? state.namedSessions
      : Object.values(state?.namedSessions ?? {});
    const ids = new Set<string>();
    for (const session of sessions as { slots?: { trackId?: string }[] }[]) {
      for (const slot of session?.slots ?? []) {
        if (slot?.trackId) ids.add(slot.trackId);
      }
    }
    // Per-slot autosave too, keyed `trackId` or `trackId:stemName`. A named session is not
    // the only evidence a track is wanted.
    //
    // Most rows are keyed by slot UUID instead and carry no trackId at all, so this reaches
    // far fewer tracks than the row count suggests — the shape check keeps those UUIDs out
    // of the set rather than letting them sit there looking like protection. The real reason
    // nothing goes missing now is that `history.json` no longer forgets.
    for (const key of Object.keys(state?.slotSettings ?? {})) {
      const trackId = key.split(":")[0];
      if (trackId && isValidTrackId(trackId)) ids.add(trackId);
    }
    return ids;
  } catch (e) {
    console.warn("[stems] could not read multi-state.json; skipping orphan cleanup:", e);
    return null;
  }
}

export function cleanupStems(): void {
  const htdemucsDir = join(STEMS_DIR, "htdemucs");
  if (!existsSync(htdemucsDir)) return;

  const inSessions = sessionTrackIds();
  const knownIds = new Set(readHistory().map((e) => e.id));
  let removed = 0;

  for (const entry of readdirSync(htdemucsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const dir = join(htdemucsDir, id);
    // Playable, or separated and waiting to be transcoded — either way it is not wreckage.
    // Checking only `stemsReady` here would delete a folder caught between demucs finishing
    // and the transcode starting, which is a window a restart lands in easily.
    const isPartial = !stemsReady(id) && !stemWavsPresent(id);
    // Orphaned only if nothing wants it: not in the recent list AND not in a saved session.
    // A null set means the sessions could not be read, so nothing counts as orphaned.
    const isOrphaned = inSessions !== null && !knownIds.has(id) && !inSessions.has(id);

    if (isPartial || isOrphaned) {
      try {
        rmSync(dir, { recursive: true, force: true });
        removed++;
        console.log(`[stems] cleaned up ${isPartial ? "partial" : "orphaned"} stem dir: ${id}`);
      } catch (e) {
        console.warn(`[stems] failed to remove ${dir}:`, e);
      }
    }
  }

  if (removed === 0) console.log("[stems] cleanup: nothing to remove");
}

const inFlight = new Map<string, Promise<void>>();

export async function separateStems(id: string): Promise<void> {
  // Already playable, or already split and only waiting on the transcode — demucs is the
  // expensive half, so neither state is worth paying for again.
  if (stemsReady(id) || stemWavsPresent(id)) return;

  // Return existing promise if already running — prevents double-spawning on refresh
  const existing = inFlight.get(id);
  if (existing) return existing;

  const sourcePath = cachedAudioPath(id);
  if (!sourcePath) throw new Error(`Source audio not found for ${id}`);

  /**
   * Scale the cap with the track rather than fixing it in wall-clock minutes.
   *
   * Demucs runs at roughly real time on this machine and slower when two separations share
   * the CPU, so a flat ten minutes killed a ten-minute track at 79% — the cap fired while it
   * was still working, which is the same failure the client's poll limit used to have. Three
   * times the audio's own length leaves room for a second job alongside it, and the floor
   * keeps short tracks on the old budget.
   *
   * Duration is MEASURED, not inferred from the file size. It used to divide the byte
   * count by the WAV bitrate, which silently became nonsense the moment the cache started
   * holding MP3s: a 320k file is about a ninth the size, so every track read as a ninth of
   * its length, every timeout collapsed to the ten-minute floor, and demucs would be killed
   * mid-separation on exactly the long tracks that need the headroom.
   */
  const audioSeconds = await audioDurationSec(sourcePath);
  const TIMEOUT_MS = Math.max(10 * 60 * 1000, Math.round(audioSeconds * 3) * 1000);

  const promise = new Promise<void>((resolve, reject) => {
    const proc = spawn(getDemucsPath(), [
      "-n", "htdemucs",
      "-o", STEMS_DIR,
      sourcePath,
    ], { env: { ...process.env, TORCHAUDIO_BACKEND: "soundfile" }, detached: true });

    // detach so demucs survives server restarts (tsx watch)
    proc.unref();

    const timer = setTimeout(() => {
      try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
      reject(new Error(`demucs timed out after ${Math.round(TIMEOUT_MS / 60000)} minutes`));
    }, TIMEOUT_MS);

    let stderr = "";
    proc.stderr.on("data", (d) => { const s = d.toString(); stderr += s; process.stderr.write(s); });
    proc.stdout.on("data", (d) => { process.stdout.write(d); });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`demucs failed (code ${code}): ${stderr}`));
      // Its own output, not the mp3s — the transcode has not run yet at this point.
      if (!stemWavsPresent(id)) return reject(new Error("demucs finished but stems not found"));
      resolve();
    });
  }).finally(() => {
    inFlight.delete(id);
  });

  inFlight.set(id, promise);
  return promise;
}
