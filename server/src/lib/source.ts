import { createHash } from "node:crypto";
import { extractVideoId } from "./youtube.js";

export interface Source {
  /** The track id everything downstream is keyed on — cache file, stems folder, history. */
  id: string;
  /** The page yt-dlp is pointed at. */
  url: string;
}

/**
 * Turn a pasted link into the id + URL pair the rest of the pipeline runs on.
 *
 * A YouTube id rides in the URL, so it survives a round trip — hand the id back and the watch
 * URL rebuilds itself. Bandcamp's numeric track id does not; it only appears in the page's
 * metadata, which would cost a yt-dlp call just to name the thing. So the id here is a hash
 * of the canonical URL instead. That keeps resolution synchronous and offline, and re-pasting
 * the same link still lands on the same cached WAV and the same separated stems, which is the
 * only thing an id has to guarantee.
 */
export function resolveSource(input: string): Source | null {
  const videoId = extractVideoId(input);
  if (videoId) return { id: videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
  return resolveBandcamp(input);
}

function resolveBandcamp(input: string): Source | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (!/(^|\.)bandcamp\.com$/i.test(url.hostname)) return null;
  // Albums are playlists, and this pipeline is one track to one id to one set of stems.
  if (!/^\/track\/[^/]+\/?$/.test(url.pathname)) return null;

  // The query string on a Bandcamp link is a referral tag, so it is dropped before hashing —
  // otherwise the same track arriving from two places separates twice under two ids.
  const canonical = `${url.hostname}${url.pathname.replace(/\/$/, "")}`.toLowerCase();
  const hash = createHash("sha1").update(canonical).digest("hex").slice(0, 12);
  return { id: `bc-${hash}`, url: `https://${canonical}` };
}
