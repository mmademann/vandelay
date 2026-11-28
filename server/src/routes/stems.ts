import { Router } from "express";
import { existsSync, statSync, createReadStream, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { resolveSource } from "../lib/source.js";
import { extractAudio } from "../lib/extract.js";
import { cachedAudioPath } from "../lib/cachedAudio.js";
import { recordHistory, readHistory } from "../lib/history.js";
import { isValidTrackId, isReversibleTrackId } from "../lib/trackId.js";
import { separateStems, stemsReady, stemMp3Path, transcodeStems, STEMS_DIR, STEM_NAMES, type StemName } from "../lib/stems.js";

const router = Router();

// Either a URL to fetch (YouTube or Bandcamp), or the id of a track already on disk — which
// is what an upload is by the time it gets here.
const PostBody = z.object({ url: z.string().url().optional(), id: z.string().min(1).optional() })
  .refine((b) => b.url !== undefined || b.id !== undefined, { message: "url or id required" });

/** POST /api/stems — download WAV (blocking), then separate in background. Returns 202 immediately after download. */
router.post("/stems", async (req, res) => {
  const parsed = PostBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid body" });

  const source = parsed.data.url ? resolveSource(parsed.data.url) : null;
  const id = parsed.data.id ?? source?.id ?? null;
  if (!id) return res.status(400).json({ error: "Unsupported link — paste a YouTube video or a Bandcamp track URL" });
  // The id reaches this route straight from the request body, and below it is interpolated
  // into cache/<id>.wav and stems/htdemucs/<id>/. Every other id-taking route runs this
  // check; the upload path added `id` here and skipped it. CORS is wide open, so any page
  // the user visits can post an arbitrary one.
  if (!isValidTrackId(id)) return res.status(400).json({ error: "Invalid id" });

  try {
    // Download WAV first — demucs needs it on disk before it can start. An uploaded track is
    // already there, and has no page to fetch metadata from, so take its title from history
    // instead of sending yt-dlp after an id that was never a video.
    // ...unless there is no history row either. A track whose separation was interrupted
    // leaves a cached WAV and nothing else, and falling straight through to the cache named
    // it after its own id forever — the library showed `7sV_u5Q9REw` instead of a title.
    // A YouTube id can still be asked; an upload or a Bandcamp hash cannot, so for those the
    // id really is all there is.
    // Either cached format. This used to name `${id}.wav` directly, which would have made
    // every MP3-cached track look uncached the moment downloads switched format — a
    // re-download on every stems request, and a hard failure whenever YouTube said no.
    const cached = cachedAudioPath(id);
    // A row whose title is just the id is a row that already lost this argument, so it counts
    // as no title and the next request heals it.
    const row = readHistory().find((h) => h.id === id);
    const known = row && row.title !== id ? row : undefined;
    const offline = !!parsed.data.id && cached !== null && (known !== undefined || !isReversibleTrackId(id));
    const fromCache = { id, title: known?.title ?? id, duration: row?.duration ?? 0, path: cached ?? "" };
    const info = offline
      ? fromCache
      // Going to look for a title must not be able to fail the request. The audio is already
      // on disk and demucs needs nothing else, so a yt-dlp that cannot reach YouTube today —
      // a broken n-challenge solver, an expired cookie jar — should cost a nice title and
      // nothing more. Without this, asking for a better name turned a request that used to
      // succeed into a 500.
      : await extractAudio(id, source?.url).catch((e: unknown) => {
          if (!cached) throw e;
          console.warn(`[stems] metadata lookup failed for ${id}, using the cached audio:`, e instanceof Error ? e.message.split("\n")[0] : e);
          return fromCache;
        });

    // Already fully done — return 200 immediately
    if (stemsReady(id)) {
      recordHistory({ id: info.id, title: info.title, duration: info.duration });
      return res.json({ id, title: info.title, duration: info.duration, stems: STEM_NAMES, cached: true });
    }

    // Fire-and-forget separation; browser polls GET /api/stems/:id/status for completion
    Promise.resolve()
      .then(() => separateStems(id))
      // Record the title before the transcode, not after. /stems/:id/status only reports
      // ready once the mp3s exist, and the client refetches the library at that moment —
      // writing history later would make that refetch fall back to `titleMap.get(id) ?? id`
      // (the raw id).
      .then(() => recordHistory({ id: info.id, title: info.title, duration: info.duration }))
      .then(() => transcodeStems(id))
      .catch((e) => console.error(`[stems] background separation failed for ${id}:`, e instanceof Error ? e.message : e));

    return res.status(202).json({ id, title: info.title });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    res.status(500).json({ error: message });
  }
});

/** GET /api/stems/library — list all track IDs with separated stems, joined with history for titles */
router.get("/stems/library", (_req, res) => {
  const htdemucsDir = join(STEMS_DIR, "htdemucs");
  let ids: string[] = [];
  try {
    ids = readdirSync(htdemucsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    // Directory doesn't exist yet — return empty list
  }

  const history = readHistory();
  const titleMap = new Map(history.map((e) => [e.id, e.title]));

  const results = ids.map((id) => ({ id, title: titleMap.get(id) ?? id }));
  res.setHeader("Cache-Control", "public, max-age=10");
  res.json(results);
});

/** GET /api/stems/:id/status — check if stems are already separated (no processing) */
router.get("/stems/:id/status", (req, res) => {
  const { id } = req.params;
  if (!isValidTrackId(id)) return res.status(400).json({ error: "Invalid id" });
  res.json({ ready: stemsReady(id) });
});

/** GET /api/stems/:id/:stem — stream a stem as MP3 (falls back to WAV if MP3 not ready) */
router.get("/stems/:id/:stem", (req, res) => {
  const { id, stem } = req.params;
  if (!isValidTrackId(id)) return res.status(400).json({ error: "Invalid id" });
  if (!(STEM_NAMES as readonly string[]).includes(stem)) {
    return res.status(400).json({ error: `Invalid stem. Must be one of: ${STEM_NAMES.join(", ")}` });
  }

  const mp3 = stemMp3Path(id, stem as StemName);
  const path = existsSync(mp3) ? mp3 : null;
  if (!path) return res.status(404).json({ error: "Stem not found" });

  const stat = statSync(path);
  const range = req.headers.range;

  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

  if (!range) {
    res.setHeader("Content-Length", stat.size);
    return createReadStream(path).pipe(res);
  }

  const match = /bytes=(\d+)-(\d*)/.exec(range);
  if (!match) {
    res.setHeader("Content-Length", stat.size);
    return createReadStream(path).pipe(res);
  }

  const start = parseInt(match[1], 10);
  const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
  res.status(206);
  res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  res.setHeader("Content-Length", end - start + 1);
  createReadStream(path, { start, end }).pipe(res);
});

export default router;
