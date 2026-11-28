import type { StemName } from "../audio/dubEngine";
import type { CachedTrackMeta } from "./trackMetaCache";
import { keyDistance, stretchCost } from "./suggestSetup";

/**
 * Pick three stems from the library that already fit each other.
 *
 * The difference from `buildRandomSlots`, which this replaces: that one shuffled. It knew
 * nothing about key or tempo, so the rack it handed you was a coin flip and most of them
 * needed throwing away. Everything needed to do better was already measured and cached —
 * `trackMetaCache` holds a detected key and BPM per stem from the last time it was loaded —
 * it just was not being read.
 *
 * Three slots, not four. A four-stem rack from four different records is almost always one
 * stem too many; the fourth is the one you end up muting.
 *
 * This only scores what is objectively computable — key distance and how far a stem has to
 * stretch. Whether the result is any *good* is a listening question, and the Suggest
 * pipeline that runs afterwards picks the loops, phases and tone the same way.
 */

/** One rhythm part, one low part, one voice. A rack of three drum stems is not a rack. */
const ROLE_SLOTS: StemName[][] = [
  ["drums"],
  ["bass"],
  ["vocals", "other"],
];

export interface ConjureSlot {
  trackId: string;
  stemName: StemName;
}

interface Candidate {
  trackId: string;
  stemName: StemName;
  key: string | null;
  bpm: number | undefined;
}

/** Cached key/BPM for one stem, falling back to the whole-track figures. */
function analysisFor(meta: CachedTrackMeta, stemName: StemName): { key: string | null; bpm: number | undefined } {
  const perStem = meta.stemAnalysis?.[stemName];
  if (perStem) return { key: perStem.key, bpm: perStem.bpm };
  return { key: meta.detectedKey ?? null, bpm: meta.detectedBpm };
}

/**
 * How badly two stems disagree. Lower is better; both halves are already the units Suggest
 * ranks whole racks in, so a Conjure pick and a Suggest ranking cannot contradict each other.
 *
 * An unknown key or tempo scores as a middling penalty rather than as a free pass. Treating
 * "not measured" as "perfect" made unanalysed stems win every time, which is the opposite of
 * informed.
 */
function pairCost(a: Candidate, b: Candidate): number {
  const kd = keyDistance(a.key, b.key);
  const keyPart = kd === null ? 3 : kd;
  const tempoPart = a.bpm && b.bpm ? stretchCost(a.bpm, b.bpm) * 6 : 2;
  return keyPart + tempoPart;
}

export function buildConjureSlots(
  library: { id: string; title: string }[],
  metas: CachedTrackMeta[],
  viabilityMap: Map<string, boolean> = new Map(),
): ConjureSlot[] | null {
  if (library.length < 2) return null;
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const inLibrary = new Set(library.map((e) => e.id));

  // One pool per role slot. A stem explicitly measured as silent is dropped; one that has
  // never been checked stays in, because absence of evidence is not evidence here.
  const pools: Candidate[][] = ROLE_SLOTS.map((roles) => {
    const out: Candidate[] = [];
    for (const id of inLibrary) {
      const meta = metaById.get(id);
      for (const stemName of roles) {
        if (viabilityMap.get(`${id}:${stemName}`) === false) continue;
        if (meta?.stemViability?.[stemName] === false) continue;
        const { key, bpm } = meta ? analysisFor(meta, stemName) : { key: null, bpm: undefined };
        out.push({ trackId: id, stemName, key, bpm });
      }
    }
    return out;
  });
  if (pools.some((p) => p.length === 0)) return null;

  /**
   * Search from a seeded first pick rather than exhaustively.
   *
   * The full product is |drums| x |bass| x |tops|, which on a library this size is tens of
   * thousands of triples — fine to compute, but it would hand back the same single best rack
   * every time, and a button you press twice should not give you the same answer twice.
   * Seeding on a random drum stem and choosing the best partners for *it* keeps every result
   * defensible while leaving room for a different one next press.
   */
  const seed = pools[0][Math.floor(Math.random() * pools[0].length)];
  const chosen: Candidate[] = [seed];

  for (const pool of pools.slice(1)) {
    let best: Candidate | null = null;
    let bestCost = Infinity;
    for (const cand of pool) {
      // One record contributing two stems defeats the point of combining different records.
      if (chosen.some((c) => c.trackId === cand.trackId)) continue;
      const cost = chosen.reduce((sum, c) => sum + pairCost(c, cand), 0);
      if (cost < bestCost) { bestCost = cost; best = cand; }
    }
    // A pool with nothing left is a library too small for three distinct records, not a
    // reason to repeat one — fall back to two slots rather than doubling up.
    if (best) chosen.push(best);
  }

  if (chosen.length < 2) return null;
  return chosen.map((c) => ({ trackId: c.trackId, stemName: c.stemName }));
}
