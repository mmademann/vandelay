import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { STEM_NAMES, type StemName } from "../../audio/dubEngine";

interface LibraryEntry {
  id: string;
  title: string;
}

const STEM_LABELS: Record<StemName, string> = {
  drums: "Drums",
  bass: "Bass",
  vocals: "Vocals",
  other: "Other",
};

interface Props {
  library?: LibraryEntry[];
  onConfirm: (trackId: string, stemName: StemName | null) => void;
  onClose: () => void;
  onLibraryUpdated?: (library: LibraryEntry[]) => void;
}

/**
 * What to send the server.
 *
 * A link goes through untouched: the server decides what it is, and a Bandcamp track's id
 * lives in the page rather than the URL, so there is nothing to pull out here. This used to
 * parse the YouTube id out and rebuild a watch URL around it, which quietly made every other
 * host impossible. A bare word is still taken as a YouTube id, which is how the box has
 * always worked.
 */
function sourceUrl(input: string): string {
  try {
    const url = new URL(input);
    if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
  } catch {
    // not a URL — fall through
  }
  return `https://www.youtube.com/watch?v=${input}`;
}

export function SlotPicker({ library: libraryProp, onConfirm, onClose, onLibraryUpdated }: Props) {
  const [library, setLibrary] = useState<LibraryEntry[]>(libraryProp ?? []);
  const [libraryLoading, setLibraryLoading] = useState(libraryProp === undefined);
  const [search, setSearch] = useState("");
  const [selectedTrack, setSelectedTrack] = useState<LibraryEntry | null>(null);

  const [urlInput, setUrlInput] = useState("");
  const [separating, setSeparating] = useState(false);
  const [urlError, setUrlError] = useState("");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  function fetchLibrary(signal?: AbortSignal) {
    // no-store: the endpoint sets max-age=10, so a refetch right after separation would
    // otherwise be served from cache and still be missing the track that just finished.
    return fetch("/api/stems/library", { signal, cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("Failed to load library");
        return r.json() as Promise<LibraryEntry[]>;
      });
  }

  // Always refetch on open (the picker remounts each time). The prop is only a first paint —
  // it can be stale if a track was separated elsewhere or after this page mounted.
  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve()
      .then(() => fetchLibrary(controller.signal))
      .then((data) => {
        if (controller.signal.aborted) return;
        setLibrary(data);
        setLibraryLoading(false);
        // Push upward so slot title resolution sees the fresh titles too.
        onLibraryUpdated?.(data);
      })
      .catch((e) => {
        if (e instanceof Error && e.name === "AbortError") return;
        if (controller.signal.aborted) return;
        setLibraryLoading(false);
      });
    return () => { controller.abort(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  /**
   * Heal a row that is showing a raw YouTube id instead of a title.
   *
   * The server falls back to the id when history has no entry for a separated track, which
   * is a real window: the stems appear (so /status says ready and the client refetches)
   * slightly before the title is recorded. Whatever the client read in that window then sits
   * in state until a reload, and a raw id is unusable — you cannot tell which track it is.
   *
   * Bounded, because the fallback is also what a genuinely history-less track looks like
   * forever; retrying that on a timer would be an infinite poll for a title that is never
   * coming.
   */
  const titleRetriesRef = useRef(0);
  useEffect(() => {
    if (!library.some((e) => e.title === e.id)) return;
    if (titleRetriesRef.current >= 3) return;
    const t = setTimeout(() => {
      titleRetriesRef.current += 1;
      fetchLibrary()
        .then((data) => { setLibrary(data); onLibraryUpdated?.(data); })
        .catch(() => { /* transient; the next render may schedule another */ });
    }, 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library]);

  /**
   * Kick off separation and poll until the stems land.
   *
   * Shared by both entry points: a pasted link and an uploaded file differ only in how the
   * WAV reaches the server's cache. Once it is there the rest is identical, and duplicating
   * this poll was how the two would drift apart.
   */
  async function separateAndWait(body: Record<string, string>, fallbackId: string, fallbackTitle: string) {
    const res = await fetch("/api/stems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json() as { id?: string; title?: string; error?: string };
    if (!res.ok) throw new Error(data.error ?? "Server error");
    // The server resolves the id, because a Bandcamp link does not carry one the way a
    // YouTube URL does. Everything below — the status poll, the library lookup — keys on it.
    const id = data.id ?? fallbackId;
    const title = data.title ?? fallbackTitle;

    let retries = 0;
      // 20 min at 2s. Demucs runs roughly 1:3 against track length, plus mp3 transcode after —
      // a 25-min track takes ~8 min, so the old 6-min cap fired while it was still working.
      const MAX_RETRIES = 600;
      pollRef.current = setInterval(async () => {
        if (++retries > MAX_RETRIES) {
          if (pollRef.current) clearInterval(pollRef.current);
          setSeparating(false);
          setUrlError("Still separating — it may finish shortly; reopen this panel to check");
          return;
        }
        try {
          const statusRes = await fetch(`/api/stems/${id}/status`);
          if (!statusRes.ok) return;
          const { ready } = await statusRes.json() as { ready: boolean };
          if (!ready) return;

          if (pollRef.current) clearInterval(pollRef.current);

          const updatedLibrary = await fetchLibrary();
          setLibrary(updatedLibrary);
          onLibraryUpdated?.(updatedLibrary);
          setSeparating(false);
          setUrlInput("");

          const entry = updatedLibrary.find((e) => e.id === id) ?? { id, title };
          setSelectedTrack(entry);
        } catch {
          // poll errors are transient — keep polling
        }
      }, 2000);
  }

  async function handleUrlSubmit() {
    const trimmed = urlInput.trim();
    if (!trimmed || separating) return;
    setUrlError("");
    setSeparating(true);
    try {
      await separateAndWait({ url: sourceUrl(trimmed) }, trimmed, trimmed);
    } catch (e) {
      setSeparating(false);
      setUrlError(e instanceof Error ? e.message : "Unknown error");
    }
  }

  /**
   * Upload a local file, then separate it exactly like a downloaded track.
   *
   * Two steps rather than one: the server needs the audio on disk before demucs can run, and
   * everything downstream — the library, stem picking, sessions — is keyed on a track id. So
   * the upload's only job is to become one.
   */
  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || separating) return;
    setUrlError("");
    setSeparating(true);
    try {
      const res = await fetch("/api/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          // encodeURIComponent: a header cannot carry the non-ASCII characters that turn up
          // in real filenames, and the server decodes it back.
          "x-filename": encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await res.json() as { id?: string; title?: string; error?: string };
      if (!res.ok || !data.id) throw new Error(data.error ?? "Upload failed");
      await separateAndWait({ id: data.id }, data.id, data.title ?? file.name);
    } catch (err) {
      setSeparating(false);
      setUrlError(err instanceof Error ? err.message : "Upload failed");
    }
  }

  const filtered = search.trim()
    ? library.filter((e) => e.title.toLowerCase().includes(search.trim().toLowerCase()))
    : library;

  return (
    <div className="flex h-[420px] flex-col gap-3 overflow-hidden rounded-md border border-border bg-muted/30 p-4">
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium uppercase tracking-wide text-foreground/70">Add a stem or track</div>
        <button type="button" onClick={onClose} className="text-foreground/48 hover:text-foreground/86 text-xs px-1">✕</button>
      </div>

      {/* URL submit */}
      <div className="flex flex-col gap-1">
        <div className="flex gap-2">
          <input
            type="text"
            value={urlInput}
            onChange={(e) => { setUrlInput(e.target.value); setUrlError(""); }}
            onKeyDown={(e) => { if (e.key === "Enter") handleUrlSubmit(); }}
            disabled={separating}
            placeholder="Paste YouTube or Bandcamp URL…"
            className="min-w-0 flex-1 rounded-md border border-border bg-muted/30 px-3 py-1.5 text-sm text-foreground placeholder:text-foreground/60 disabled:opacity-50"
          />
          <button
            type="button"
            onClick={handleUrlSubmit}
            disabled={separating || !urlInput.trim()}
            className="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-sm text-foreground transition hover:bg-muted/70 disabled:opacity-40"
          >
            {separating ? "…" : "Add"}
          </button>
          {/* A local file takes the same path once the server has it on disk, so it sits
              beside the URL box rather than in a mode of its own. */}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={separating}
            title="Separate a local audio or video file into stems"
            className="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-sm text-foreground transition hover:bg-muted/70 disabled:opacity-40"
          >
            Upload file
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/*,.mp4,.m4a,.flac,.wav,.mp3"
            className="hidden"
            onChange={handleFile}
          />
        </div>
        {separating && <div className="text-xs text-foreground/70">Separating… a few min (longer for long tracks)</div>}
        {urlError && <div className="text-xs text-red-400">{urlError}</div>}
      </div>

      {/* Search */}
      <input
        type="text"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search tracks…"
        className="rounded-md border border-border bg-muted/30 px-3 py-1.5 text-sm text-foreground placeholder:text-foreground/60"
      />

      {/* Track list */}
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        {libraryLoading && (
          <div className="py-6 text-center text-sm text-foreground/70">Loading…</div>
        )}
        {!libraryLoading && library.length === 0 && (
          <div className="py-6 text-center text-sm text-foreground/70">
            Paste a YouTube or Bandcamp URL above to separate your first track
          </div>
        )}
        {!libraryLoading && library.length > 0 && filtered.length === 0 && (
          <div className="py-6 text-center text-sm text-foreground/70">No results</div>
        )}
        {!libraryLoading && filtered.map((entry) => (
          <div key={entry.id} className="flex flex-col">
            <button
              type="button"
              onClick={() => setSelectedTrack(selectedTrack?.id === entry.id ? null : entry)}
              className={cn(
                "w-full truncate rounded-md px-3 py-2 text-left text-sm transition",
                selectedTrack?.id === entry.id
                  ? "bg-accent/15 text-foreground"
                  : "text-foreground/86 hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {entry.title}
            </button>
            {selectedTrack?.id === entry.id && (
              <div className="mb-1 mt-1 px-3 pb-2">
                <div className="grid grid-cols-5 gap-2">
                  {STEM_NAMES.map((stem) => (
                    <button
                      key={stem}
                      type="button"
                      onClick={() => {
                        onConfirm(entry.id, stem);
                        onClose();
                      }}
                      className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-medium text-foreground transition hover:border-accent/50 hover:bg-accent/10 hover:text-accent"
                    >
                      {STEM_LABELS[stem]}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      onConfirm(entry.id, null);
                      onClose();
                    }}
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-medium text-foreground/86 transition hover:border-accent/50 hover:bg-accent/10 hover:text-accent"
                  >
                    Full track
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
