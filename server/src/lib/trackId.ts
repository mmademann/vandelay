/**
 * Which track ids the server will accept in a path.
 *
 * These ids become filesystem paths (`cache/<id>.wav`, `stems/htdemucs/<id>/`), so this stays
 * a strict allowlist rather than a sanitiser. Three shapes are legal: a YouTube video id, an
 * uploaded file's content hash from `ingestUpload`, and a Bandcamp track's URL hash from
 * `resolveSource`.
 */
const YOUTUBE_ID = /^[a-zA-Z0-9_-]{11}$/;
const UPLOAD_ID = /^up-[0-9a-f]{12}$/;
const BANDCAMP_ID = /^bc-[0-9a-f]{12}$/;

export function isValidTrackId(id: string): boolean {
  return YOUTUBE_ID.test(id) || UPLOAD_ID.test(id) || BANDCAMP_ID.test(id);
}

/**
 * Whether this id can be turned back into the page it came from.
 *
 * Only a YouTube id carries its own source. An upload never had a page, and a Bandcamp id is
 * a hash, so for those the id is all there is and nothing can go looking for a title.
 */
export function isReversibleTrackId(id: string): boolean {
  return YOUTUBE_ID.test(id);
}
