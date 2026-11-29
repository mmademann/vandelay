import { analyzeAudio } from "./audioAnalysis";
import { computeStemViability } from "./autoGain";
import { transientDensity } from "./loopSnap";
import { getTrackMeta, putTrackMeta } from "./trackMetaCache";
import type { StemName } from "../audio/dubEngine";

/**
 * Measure every stem in the library once, instead of one at a time as they happen to load.
 *
 * Key and BPM are already detected on the decode path and cached per stem forever, so the
 * library heals itself — but only for stems you have actually played. Most of a library
 * this size has never been loaded, which is the root of Generate's worst behaviour: it picks
 * on cached metadata, and `pairCost` prices an unknown key and tempo as a middling penalty,
 * so with almost everything unknown almost every pick is a guess between equals. It also
 * leaves `bestLoop` with no tempo, and its answer to no tempo is the whole track.
 *
 * Viability comes along for free, since the buffer is already decoded: a stem measured as
 * near-silent is dropped from Generate's pools, which is what stops it handing you a bass
 * stem that is three minutes of inaudible sub.
 *
 * Deliberately one stem at a time. The worker holds one WASM heap and a parallel sweep
 * across hundreds of stems is how `RhythmExtractor2013` ran it out of memory in the first
 * place; this is a background chore, not something anyone is waiting on.
 */

const STEMS: StemName[] = ["drums", "bass", "vocals", "other"];

/** Long enough to recognise, short enough not to stretch the button it is printed on. */
function shortLabel(title: string, stem: string): string {
  const t = title.length > 24 ? `${title.slice(0, 23)}\u2026` : title;
  return `${t} \u00b7 ${stem}`;
}

export interface BackfillProgress {
  done: number;
  total: number;
  /** What it is working on right now, for a status line. */
  label: string;
  analysed: number;
  skipped: number;
  failed: number;
}

export interface BackfillResult {
  analysed: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
}

/**
 * A stem is done when it has a BPM *and* a transient density.
 *
 * Both halves, deliberately. The library was swept before transient density existed, so
 * every one of those records has a key and a BPM and no density — and gating on the BPM
 * alone would report the whole library as already measured while Pulse had nothing to rank
 * on. Same rule as the key-without-BPM case before it: a partial record is incomplete, so
 * old tracks heal on the next sweep instead of staying stale behind a cache hit.
 */
function alreadyMeasured(
  meta: Awaited<ReturnType<typeof getTrackMeta>>,
  stem: StemName,
): boolean {
  const got = meta?.stemAnalysis?.[stem];
  return got !== undefined && got.bpm !== undefined && meta?.stemTransients?.[stem] !== undefined;
}

export async function backfillLibraryAnalysis(
  library: { id: string; title: string }[],
  opts: {
    onProgress?: (p: BackfillProgress) => void;
    shouldStop?: () => boolean;
  } = {},
): Promise<BackfillResult> {
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const total = library.length * STEMS.length;
  let done = 0;
  let analysed = 0;
  let skipped = 0;
  let failed = 0;

  for (const track of library) {
    for (const stem of STEMS) {
      if (opts.shouldStop?.()) {
        return { analysed, skipped, failed, cancelled: true };
      }
      done++;
      // Re-read per stem rather than once per track: four stems of one record write back to
      // the same row, and a stale copy held in a variable would drop the other three.
      const meta = await getTrackMeta(track.id);
      if (alreadyMeasured(meta, stem)) {
        skipped++;
        opts.onProgress?.({ done, total, label: shortLabel(track.title, stem), analysed, skipped, failed });
        continue;
      }
      opts.onProgress?.({ done, total, label: shortLabel(track.title, stem), analysed, skipped, failed });
      try {
        const res = await fetch(`/api/stems/${track.id}/${stem}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = await res.arrayBuffer();
        const buffer = await ctx.decodeAudioData(bytes);
        /**
         * Bounded, because `analyzeAudio` has no failure path.
         *
         * It resolves from a pending-callback map keyed on a request id; if the worker dies
         * or never answers, that callback is never called and the promise simply never
         * settles. On the decode path that costs one slot its key. Here it would park the
         * whole sweep on stem 40 of 256 with the counter frozen and no way to tell a hang
         * from a slow stem.
         */
        const result = await Promise.race([
          analyzeAudio(buffer),
          new Promise<null>((r) => setTimeout(() => r(null), 60000)),
        ]);
        const viable = computeStemViability(buffer);
        const density = transientDensity(buffer);
        /**
         * `addedAt: 0`, not `Date.now()` — this is not a track anyone just added.
         *
         * Most of what this sweep touches has no metadata row yet, so it creates one, and
         * `getAllTrackMeta` sorts by `addedAt` descending to build Recent. Stamping the
         * current time would march every one of those old records to the top and label it
         * "just now", permanently scrambling the one ordering that list has. Zero sorts
         * them below everything genuinely recent, which is where a track nobody has loaded
         * belongs.
         */
        const fresh = (await getTrackMeta(track.id)) ?? {
          id: track.id,
          title: track.title,
          duration: buffer.duration,
          addedAt: 0,
        };
        await putTrackMeta({
          ...fresh,
          stemAnalysis: {
            ...(fresh.stemAnalysis ?? {}),
            [stem]: { key: result?.key ?? null, bpm: result?.bpm },
          },
          stemViability: { ...(fresh.stemViability ?? {}), [stem]: viable },
          stemTransients: { ...(fresh.stemTransients ?? {}), [stem]: density },
        });
        analysed++;
      } catch (err) {
        // One unreadable stem must not end the sweep — a library this old has a few.
        console.warn(`[backfill] ${track.title} · ${stem} failed:`, err);
        failed++;
      }
      // Yield between stems so a long sweep never makes the page feel hung.
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  return { analysed, skipped, failed, cancelled: false };
}
