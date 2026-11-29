import { openDB, HISTORY_STORE } from "./audioCache";

export interface CachedTrackMeta {
  id: string;
  title: string;
  duration: number;
  addedAt: number;
  detectedKey?: string | null;  // undefined = not run; null = ran, failed/low-confidence; string = success
  detectedBpm?: number;
  stemViability?: Record<string, boolean>; // key = stemName | "full"; undefined = not yet checked
  /**
   * Per-stem analysis, keyed like stemViability (stemName | "full"). The flat detectedKey/
   * detectedBpm above are whole-track only: every stem of a track shares one record, so
   * writing them per stem let drums overwrite vocals. Those two are kept for older records.
   */
  stemAnalysis?: Record<string, { key: string | null; bpm?: number }>;
  /**
   * Attacks per second per stem, keyed like the two above — see `transientDensity`.
   *
   * Separate from stemAnalysis because it comes from a different measurement (the onset
   * envelope, not Essentia) and because a record written before this existed must read as
   * "not measured" rather than as "zero": an unknown stem stays in Pulse's pool, a stem
   * measured at zero is a drone and is ranked last.
   */
  stemTransients?: Record<string, number>;
}

export async function putTrackMeta(meta: CachedTrackMeta): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(HISTORY_STORE, "readwrite");
      tx.objectStore(HISTORY_STORE).put(meta);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    /* quota or disabled — fall through */
  }
}

export async function getAllTrackMeta(): Promise<CachedTrackMeta[]> {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(HISTORY_STORE, "readonly");
      const req = tx.objectStore(HISTORY_STORE).getAll();
      req.onsuccess = () => {
        const entries = (req.result as CachedTrackMeta[]).sort((a, b) => b.addedAt - a.addedAt);
        resolve(entries);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function getTrackMeta(id: string): Promise<CachedTrackMeta | null> {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(HISTORY_STORE, "readonly");
      const req = tx.objectStore(HISTORY_STORE).get(id);
      req.onsuccess = () => resolve((req.result as CachedTrackMeta | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function deleteTrackMeta(id: string): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(HISTORY_STORE, "readwrite");
      tx.objectStore(HISTORY_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    /* ignore */
  }
}
