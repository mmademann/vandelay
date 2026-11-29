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

/**
 * The shapes a rack can take. One role per slot, so no shape can return three drum stems.
 *
 * The drumless shape exists because a rack does not need a beat to work — bass under two
 * melodic stems is a different and often better thing than the same three with drums on top,
 * and with only the first shape you could never get there by pressing the button.
 *
 * Weighted by repetition rather than a probability table: listing a shape twice makes it
 * twice as likely, which keeps the odds visible instead of hidden in a number.
 */
const ROLE_SHAPES: StemName[][][] = [
  // "other" is the workhorse: demucs puts chords, pads, keys and most of the arrangement
  // there, so it is what a stem sounds like when you imagine one.
  [["drums"], ["other"], ["vocals", "other"]],
  [["drums"], ["vocals"], ["other"]],
  // Only one shape in four takes a bass stem. A demucs bass stem is usually sub and little
  // else — on its own it is a barely audible low tone, not a part, and a rack built around
  // one sounds like two stems and a rumble. Worth having, not worth having every time.
  [["drums"], ["bass"], ["other"]],
  // Without a beat.
  [["other"], ["vocals"], ["other"]],
];

/**
 * Shapes for a PULSE rack, which is a different kind of rack and so needs its own.
 *
 * No drums, ever. The whole premise of Pulse mode is that the rhythm comes from re-attacking
 * pitched material, the way six marimbas or an autoharp do it — a drum stem added to that
 * does not reinforce the pulse, it replaces it, and then you are listening to a beat with
 * some pads over it.
 *
 * Weighted toward `other` because that is where demucs puts the plucked and struck
 * instruments this works on. One shape in four takes a bass for the low register, and no
 * shape takes two — a demucs bass stem is mostly sub, and sub has no attack to re-trigger.
 *
 * The shapes get the material into the right family; `densityPenalty` then prefers the ones
 * with attacks in them, which is what separates a marimba part from a tremolo on a drone.
 */
const PULSE_SHAPES: StemName[][][] = [
  [["other"], ["other"], ["vocals"]],
  [["other"], ["other"], ["other"]],
  [["other"], ["vocals"], ["other"]],
  [["other"], ["other"], ["bass"]],
];

export interface GenerateSlot {
  trackId: string;
  stemName: StemName;
}

interface Candidate {
  trackId: string;
  stemName: StemName;
  key: string | null;
  bpm: number | undefined;
  /** Attacks per second, or undefined when never measured — see transientDensity. */
  density: number | undefined;
}

function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Cached key/BPM for one stem, falling back to the whole-track figures. */
function analysisFor(meta: CachedTrackMeta, stemName: StemName): { key: string | null; bpm: number | undefined } {
  const perStem = meta.stemAnalysis?.[stemName];
  if (perStem) return { key: perStem.key, bpm: perStem.bpm };
  return { key: meta.detectedKey ?? null, bpm: meta.detectedBpm };
}

/**
 * How badly two stems disagree. Lower is better; both halves are already the units Suggest
 * ranks whole racks in, so a Generate pick and a Suggest ranking cannot contradict each other.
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

export function buildGenerateSlots(
  library: { id: string; title: string }[],
  metas: CachedTrackMeta[],
  viabilityMap: Map<string, boolean> = new Map(),
  maxTrackSec?: number,
): GenerateSlot[] | null {
  return buildSlots(library, metas, viabilityMap, ROLE_SHAPES, false, maxTrackSec);
}

/**
 * How much a stem's own character counts against it, before any pairing.
 *
 * Only Pulse uses this, and it is the difference between the feature working and not: a
 * pattern on a stem with no attacks is a tremolo on a drone, and no amount of key and tempo
 * agreement rescues it. Attacks per second is the measurement (`transientDensity`), and it
 * saturates around 3 — past that the stem is busy enough, and a dense stem is not twice as
 * good as a moderate one.
 *
 * Unmeasured scores as the middle, for the same reason pairCost prices an unknown key that
 * way: most of the library has never been measured, and excluding the unknown collapses the
 * pool to the handful of records that have, which is how the old picker kept returning the
 * same two.
 */
function densityPenalty(c: Candidate): number {
  if (c.density === undefined) return 1.2;
  return Math.max(0, 3 - Math.min(3, c.density)) * 1.1;
}

/** The same pick, from the drumless shapes a pulse rack needs. */
export function buildPulseSlots(
  library: { id: string; title: string }[],
  metas: CachedTrackMeta[],
  viabilityMap: Map<string, boolean> = new Map(),
  maxTrackSec?: number,
): GenerateSlot[] | null {
  return buildSlots(library, metas, viabilityMap, PULSE_SHAPES, true, maxTrackSec);
}

/**
 * One picker, two sets of shapes.
 *
 * Generate and Pulse want different material and identical arithmetic: the same key/tempo
 * cost, the same seeded search, the same "measurement breaks ties, it does not decide who
 * plays" rule. Copying it for the second caller is how the two would end up scoring fit
 * differently, which is exactly the class of bug this file's comments are mostly about.
 */
function buildSlots(
  library: { id: string; title: string }[],
  metas: CachedTrackMeta[],
  viabilityMap: Map<string, boolean>,
  shapes: StemName[][][],
  preferDense = false,
  /**
   * Longest track the picker may choose, in seconds. Undefined means no limit.
   *
   * A test hook, and the only one in this file. The headless driver presses these buttons
   * on a real library, so a run's length is decided by whatever they happen to pick — an
   * eight-minute track is eight minutes of fetch and decode before anything can be
   * asserted. Capping the pool keeps a run near a minute without faking the path being
   * tested: the picker still ranks and still chooses, just from the short end.
   */
  maxTrackSec?: number,
): GenerateSlot[] | null {
  if (library.length < 2) return null;
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const inLibrary = new Set(library.map((e) => e.id));

  // One pool per role slot. A stem explicitly measured as silent is dropped; one that has
  // never been checked stays in, because absence of evidence is not evidence here.
  const shape = shapes[Math.floor(Math.random() * shapes.length)];
  const pools: Candidate[][] = shape.map((roles) => {
    const out: Candidate[] = [];
    for (const id of inLibrary) {
      const meta = metaById.get(id);
      if (maxTrackSec !== undefined && (metaById.get(id)?.duration ?? 0) > maxTrackSec) continue;
      for (const stemName of roles) {
        if (viabilityMap.get(`${id}:${stemName}`) === false) continue;
        if (meta?.stemViability?.[stemName] === false) continue;
        const { key, bpm } = meta ? analysisFor(meta, stemName) : { key: null, bpm: undefined };
        out.push({ trackId: id, stemName, key, bpm, density: meta?.stemTransients?.[stemName] });
      }
    }
    return out;
  });
  if (pools.some((p) => p.length === 0)) return null;

  /**
   * Measurement breaks ties; it does not decide who gets to play.
   *
   * This used to drop every unmeasured stem from the pool. Most of the library has never
   * been loaded, so the pool collapsed to the few tracks that had — and Generate returned
   * the same two or three records on every press, which is worse than the shuffle it
   * replaced. A stem nobody has analysed is an unknown, not a reject.
   *
   * So the whole library competes, and `pairCost` already prices the unknown as a middling
   * penalty: a measured stem that genuinely fits wins, a measured stem that clashes loses to
   * an unknown, and nothing is excluded for never having been played.
   */

  /**
   * Search from a seeded first pick rather than exhaustively.
   *
   * The full product is |drums| x |bass| x |tops|, which on a library this size is tens of
   * thousands of triples — fine to compute, but it would hand back the same single best rack
   * every time, and a button you press twice should not give you the same answer twice.
   * Seeding on a random drum stem and choosing the best partners for *it* keeps every result
   * defensible while leaving room for a different one next press.
   */
  /**
   * The seed is random within the best half, not random outright, when density matters.
   *
   * A pulse rack is built around its first pick, so seeding on a drone poisons the whole
   * search — every partner is then chosen to fit something that cannot pulse. Random within
   * the top half keeps two presses from giving the same rack while keeping the seed playable.
   */
  const seedPool = preferDense
    ? [...pools[0]].sort((a, b) => densityPenalty(a) - densityPenalty(b))
        .slice(0, Math.max(1, Math.ceil(pools[0].length / 2)))
    : pools[0];
  const seed = seedPool[Math.floor(Math.random() * seedPool.length)];
  const chosen: Candidate[] = [seed];

  for (const pool of pools.slice(1)) {
    let best: Candidate | null = null;
    let bestCost = Infinity;
    /**
     * Shuffled, so ties break differently each press.
     *
     * Most of the library has no measured key or tempo, so most candidates score exactly the
     * same middling penalty — and a strict `<` keeps whichever came first, which is library
     * order. That is why the same two records kept coming back: not because they fit best,
     * but because they sort first among equals.
     */
    for (const cand of shuffle(pool)) {
      // One record contributing two stems defeats the point of combining different records.
      if (chosen.some((c) => c.trackId === cand.trackId)) continue;
      const cost = chosen.reduce((sum, c) => sum + pairCost(c, cand), 0)
        + (preferDense ? densityPenalty(cand) : 0);
      if (cost < bestCost) { bestCost = cost; best = cand; }
    }
    // A pool with nothing left is a library too small for three distinct records, not a
    // reason to repeat one — fall back to two slots rather than doubling up.
    if (best) chosen.push(best);
  }

  if (chosen.length < 2) return null;
  return chosen.map((c) => ({ trackId: c.trackId, stemName: c.stemName }));
}
