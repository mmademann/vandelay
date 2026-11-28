import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = join(__dirname, "..", "..", "history.json");
/**
 * No cap.
 *
 * There was one, at 50, to keep the Recent sidebar short — a list that now only exists on
 * `/single`, `/mix` and `/stems`, routes nothing links to any more. Meanwhile stem cleanup
 * had started treating this file as the record of what the user owns, so separating a 51st
 * track pushed the oldest row off the end and the next server start deleted that track's
 * stems. Fourteen tracks across a dozen saved sessions went that way.
 *
 * Cleanup no longer reads this file alone, so the cap is not load-bearing any more — but a
 * few hundred rows of metadata cost nothing, and a list that forgets is what started it.
 */

export interface HistoryEntry {
  id: string;
  title: string;
  duration: number;
  addedAt: number;
}

export function readHistory(): HistoryEntry[] {
  if (!existsSync(HISTORY_PATH)) return [];
  try {
    const raw = readFileSync(HISTORY_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function recordHistory(entry: Omit<HistoryEntry, "addedAt">): HistoryEntry[] {
  const current = readHistory().filter((e) => e.id !== entry.id);
  const next: HistoryEntry[] = [{ ...entry, addedAt: Date.now() }, ...current];
  writeFileSync(HISTORY_PATH, JSON.stringify(next, null, 2));
  return next;
}

export function removeHistory(id: string): HistoryEntry[] {
  const next = readHistory().filter((e) => e.id !== id);
  writeFileSync(HISTORY_PATH, JSON.stringify(next, null, 2));
  return next;
}
