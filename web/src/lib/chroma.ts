/**
 * Chroma analysis — "have the chords stopped moving?"
 *
 * This is the measurement behind IDM mode (docs/idm-mode.md). The aim is to find the windows
 * in a stem where the harmony sits still, because you cannot make a recording stop cadencing
 * but you can find the bars where it already has.
 *
 * Every number in here was validated against the real library before it was written, over 66
 * separated tracks (`scripts/idm-gate-*.py`). Four of those results are load-bearing and all
 * four are things that look like details and are not:
 *
 *  1. **Blocks, not frames.** Measuring chroma movement between adjacent ~190ms frames
 *     separates NOTHING: a gap of +0.002 between a static track and a Romantic piano
 *     concerto, with the concerto scoring marginally stiller. Frame-to-frame distance
 *     measures texture jitter, which every recording has in equal amount. Averaging into
 *     ~1.5s blocks first took that gap to +0.173. Harmony moves over seconds.
 *  2. **The spectrum must be whitened.** Summing raw magnitude gives a near-flat 12-bin
 *     vector — concentration 0.028 on a track whose chord is unambiguous. The right notes are
 *     on top but barely above the floor, and every later stage then compares mush. Log,
 *     subtract the per-frame median, then sharpen. Plain log WITHOUT the median subtraction is
 *     worse than raw (concentration 0.005, and the ranking inverts).
 *  3. **Counting distinct chords is a drone detector, not a stasis measure.** It looked like
 *     the best signal on a small sample and that was an artefact of having no two-chord vamp
 *     in it. Across 66 tracks it is effectively binary — 1-2 states for drones, 6-7 for
 *     everything else including a two-chord vamp, which is the target material. A sweep of
 *     the sharpening exponent showed the boundary is a cliff, not a gradient. There is no
 *     tuning that separates a vamp from a song, so the continuous stasis term is primary and
 *     there is no chord counter in here at all.
 *  4. **Stillness is a BAND, not a maximum.** Drones legitimately score highest (0.88+), a
 *     two-chord vamp sits at ~0.68, songs with progressions at ~0.57. Scoring the maximum
 *     optimises for drone, which gives Pulse no attacks to re-trigger and the rack nothing to
 *     chew on. See STILL_BAND.
 *
 * Deliberately NOT here: a cadence detector. A V-I test on block-level chords fired on zero
 * windows across all 66 tracks, including music that cadences every few bars — block matching
 * is far too coarse to catch root motion by fifth.
 */

/** Analysis rate. The validated pipeline ran here, and the band limit below is well inside it. */
const ANALYSIS_SR = 11025;
const FRAME = 4096;
const HOP = 2048;
/** Harmony moves over seconds — finding 1. About a half-bar at the tempos this app plays at. */
const BLOCK_SEC = 1.5;
/** Pitch range folded into the 12 bins: A1 to roughly C7. */
const LO_HZ = 55;
const HI_HZ = 2100;
/** Sharpening exponent applied to the chroma after mean subtraction — finding 2. */
const SHARPEN = 1.5;
/**
 * Top of the bass band, which is tracked as its own 12-bin chroma.
 *
 * A pitch collection cannot tell you the mode. C Lydian and E natural minor are the SAME
 * seven notes; which one you hear depends entirely on where home is, and nothing in a
 * folded chroma says where home is. Fitting templates to the collection alone picked E minor
 * for a C Lydian pentad, which is not a wrong answer so much as an unanswerable question.
 *
 * What settles it on a real record is the bass. So the low band gets its own chroma and the
 * mode fit takes the note sitting underneath as a prior — soft, because a vocal stem has no
 * bass at all and a wrong prior must not be able to override a clear reading.
 */
const BASS_HI_HZ = 200;
/**
 * Pitchedness a stem needs before its leading-tone reading is believed at full weight.
 *
 * A claim about one scale degree needs concentrated chroma to stand on. In the 66-track run
 * an archetypal dub techno track lost 24 places to a leading-tone reading that was really its
 * reverb smearing broadband energy into every bin; weighting by this recovered it.
 *
 * Measured against PRE-sharpen concentration, so the scale is small: white noise sits at
 * 0.008, ordinary tonal material at 0.07 and a sustained triad at 0.16. The weight is squared
 * so the gap between noise and music is decisive rather than gradual — unsquared, noise still
 * kept a sixth of its (entirely fictional) pull.
 */
const PULL_CONFIDENCE_CONC = 0.06;

/**
 * The stillness window worth looping — finding 4.
 *
 * Measured medians: drones and minimalism 0.88, a two-chord vamp 0.68, songs with real
 * progressions 0.57. The target is the vamp, so the score plateaus across the band and falls
 * away on BOTH sides. A near-1.0 window is a drone and scores down, not up.
 *
 * This is the one constant here that is a reasoned guess rather than a measured result: the
 * numbers establish the three bands and say nothing about which is better to listen to.
 * Revise it on first listen; nothing else depends on its value.
 */
export const STILL_BAND = {
  /** Below this there is a progression going on. */
  floor: 0.45,
  /** Full marks from here... */
  lo: 0.65,
  /** ...to here. */
  hi: 0.80,
  /** Past here it is a drone; score decays towards droneFloor by `ceil`. */
  ceil: 0.95,
  /** A drone still scores something — it is static, just not useful on its own. */
  droneFloor: 0.35,
} as const;

export interface ChromaProfile {
  /** `count * 12` L1-normalised chroma, one row per block. */
  blocks: Float64Array;
  /** Same shape as `blocks`, but from the bass band only — the tonic prior. See BASS_HI_HZ. */
  bass: Float64Array;
  count: number;
  blockSec: number;
  /**
   * How pitched the material is: 0 = flat/broadband, 1 = a single pitch class.
   *
   * Measured on the chroma BEFORE sharpening, which matters more than it looks. Sharpening
   * subtracts the mean and clamps, so it manufactures peaks out of whatever happened to be
   * above average — including pure noise, which came out at 0.34 and read as more pitched
   * than real music. Pre-sharpen it is honest: noise lands near 0.
   */
  concentration: number;
}

const cache = new WeakMap<AudioBuffer, ChromaProfile>();

/**
 * In-place iterative Cooley-Tukey. Length must be a power of two.
 *
 * Written here rather than pulled in: the only consumer is this file, it needs one size, and
 * Essentia — which has an FFT — runs in a worker and is deliberately not on this path.
 */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + (len >> 1)] * cr - im[i + k + (len >> 1)] * ci;
        const vi = re[i + k + (len >> 1)] * ci + im[i + k + (len >> 1)] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + (len >> 1)] = ur - vr;
        im[i + k + (len >> 1)] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Which pitch class each usable FFT bin belongs to, or -1 for bins outside the range. */
function binPitchClasses(sr: number, nfft: number): Int8Array {
  const out = new Int8Array(nfft / 2 + 1).fill(-1);
  for (let k = 0; k <= nfft / 2; k++) {
    const hz = (k * sr) / nfft;
    if (hz < LO_HZ || hz > HI_HZ) continue;
    const midi = 69 + 12 * Math.log2(hz / 440);
    out[k] = ((Math.round(midi) % 12) + 12) % 12;
  }
  return out;
}

/** Normalised inverse entropy: 0 = flat across all 12, 1 = one pitch class. */
export function concentrationOf(v: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Math.max(0, v[i]);
  if (!(sum > 0)) return 0;
  let h = 0;
  for (let i = 0; i < 12; i++) {
    const p = Math.max(1e-12, v[i] / sum);
    h -= p * Math.log(p);
  }
  return Math.max(0, 1 - h / Math.log(12));
}

/**
 * Per-block chroma for a buffer, cached per buffer.
 *
 * Follows `frameProfile` in suggestSetup.ts: a WeakMap keyed on the AudioBuffer, so a stem is
 * analysed once however many windows get scored against it. Never call this in a render path
 * — it is the same shape of cost as `estimateBpm`.
 */
export function chromaProfile(buffer: AudioBuffer): ChromaProfile {
  const hit = cache.get(buffer);
  if (hit) return hit;

  // Decimate to the analysis rate. Averaging the dropped samples is a crude lowpass, which is
  // all that is needed given everything above HI_HZ is discarded anyway.
  const src = buffer.getChannelData(0);
  const factor = Math.max(1, Math.round(buffer.sampleRate / ANALYSIS_SR));
  const sr = buffer.sampleRate / factor;
  const n = Math.floor(src.length / factor);
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < factor; k++) s += src[i * factor + k];
    x[i] = s / factor;
  }

  const pc = binPitchClasses(sr, FRAME);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));

  const frameCount = n >= FRAME ? 1 + Math.floor((n - FRAME) / HOP) : 0;
  const perBlock = Math.max(1, Math.round((BLOCK_SEC * sr) / HOP));
  const blockCount = Math.floor(frameCount / perBlock);
  if (blockCount < 1) {
    const empty: ChromaProfile = {
      blocks: new Float64Array(0), bass: new Float64Array(0), count: 0,
      blockSec: (perBlock * HOP) / sr, concentration: 0,
    };
    cache.set(buffer, empty);
    return empty;
  }

  const blocks = new Float64Array(blockCount * 12);
  const bass = new Float64Array(blockCount * 12);
  /** Pre-sharpen mean, for `concentration` — see the note on that field. */
  const flatMean = new Float64Array(12);
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const mags = new Float64Array(FRAME / 2 + 1);
  const scratch = new Float64Array(FRAME / 2 + 1);
  const acc = new Float64Array(12);
  const bacc = new Float64Array(12);
  // Highest FFT bin still in the bass band. Raw magnitude there, not whitened: the point is
  // which note is loudest down low, and the median subtraction is there to stop a broadband
  // floor dominating a WIDE band, which this one is not.
  const bassTop = Math.min(FRAME / 2, Math.floor((BASS_HI_HZ * FRAME) / sr));

  for (let b = 0; b < blockCount; b++) {
    acc.fill(0);
    bacc.fill(0);
    for (let f = 0; f < perBlock; f++) {
      const off = (b * perBlock + f) * HOP;
      for (let i = 0; i < FRAME; i++) { re[i] = x[off + i] * win[i]; im[i] = 0; }
      fft(re, im);

      // Log-compress, then whiten by subtracting the frame's own median. Finding 2: without
      // the subtraction the broadband floor dominates every bin and the chroma is mush.
      let used = 0;
      for (let k = 0; k <= FRAME / 2; k++) {
        mags[k] = Math.log1p(Math.hypot(re[k], im[k]) * 50);
        if (pc[k] >= 0) scratch[used++] = mags[k];
      }
      if (used === 0) continue;
      const sorted = scratch.subarray(0, used).slice().sort();
      const median = sorted[used >> 1];
      for (let k = 0; k <= FRAME / 2; k++) {
        const cls = pc[k];
        if (cls >= 0) acc[cls] += Math.max(0, mags[k] - median);
        if (cls >= 0 && k <= bassTop) bacc[cls] += Math.hypot(re[k], im[k]);
      }
    }

    let bsum = 0;
    for (let c = 0; c < 12; c++) bsum += bacc[c];
    if (bsum > 0) for (let c = 0; c < 12; c++) bass[b * 12 + c] = bacc[c] / bsum;

    // Normalise, then sharpen around the block's own mean — finding 2's second half.
    let sum = 0;
    for (let c = 0; c < 12; c++) sum += acc[c];
    if (sum > 0) for (let c = 0; c < 12; c++) acc[c] /= sum;
    for (let c = 0; c < 12; c++) flatMean[c] += acc[c];
    let sharp = 0;
    for (let c = 0; c < 12; c++) {
      acc[c] = Math.pow(Math.max(0, acc[c] - 1 / 12), SHARPEN);
      sharp += acc[c];
    }
    for (let c = 0; c < 12; c++) blocks[b * 12 + c] = sharp > 0 ? acc[c] / sharp : 0;
  }

  for (let c = 0; c < 12; c++) flatMean[c] /= blockCount;

  const out: ChromaProfile = {
    blocks,
    bass,
    count: blockCount,
    blockSec: (perBlock * HOP) / sr,
    concentration: concentrationOf(flatMean),
  };
  cache.set(buffer, out);
  return out;
}

function blockRange(p: ChromaProfile, fromSec: number, toSec: number): [number, number] {
  const a = Math.max(0, Math.floor(fromSec / p.blockSec));
  const b = Math.min(p.count, Math.ceil(toSec / p.blockSec));
  return [a, b];
}

/**
 * How little the harmony moves across a window. 1 = frozen, 0 = a different chord every block.
 *
 * Mean L1 distance between consecutive blocks, halved so it lands in 0..1, then inverted.
 * Returns null when the window holds too few blocks to say anything — three blocks is two
 * transitions, which is the floor at which this means anything.
 */
export function stillnessIn(p: ChromaProfile, fromSec: number, toSec: number): number | null {
  const [a, b] = blockRange(p, fromSec, toSec);
  if (b - a < 3) return null;
  let total = 0;
  for (let i = a + 1; i < b; i++) {
    let d = 0;
    for (let c = 0; c < 12; c++) d += Math.abs(p.blocks[i * 12 + c] - p.blocks[(i - 1) * 12 + c]);
    total += d / 2;
  }
  return Math.max(0, 1 - total / (b - a - 1));
}

/**
 * Krumhansl-Schmuckler key profiles, major and minor.
 *
 * Needed because the tonic is NOT the loudest pitch class. In a C-major-to-G7 alternation G
 * sounds in both chords and wins on raw energy, so an argmax root looks for the leading tone
 * of G — F sharp, which is not there — and reports no pull from a textbook dominant. These
 * profiles weight scale function rather than loudness, which is the whole point of them.
 */
const KRUMHANSL_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KRUMHANSL_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** Best-correlating tonic for a mean chroma vector, by the profiles above. */
function tonicOfChroma(mean: ArrayLike<number>): number {
  let best = -Infinity;
  let tonic = 0;
  for (let rot = 0; rot < 12; rot++) {
    for (const prof of [KRUMHANSL_MAJOR, KRUMHANSL_MINOR]) {
      let dot = 0;
      let norm = 0;
      for (let c = 0; c < 12; c++) {
        const w = prof[(c - rot + 12) % 12];
        dot += mean[c] * w;
        norm += w * w;
      }
      const score = dot / Math.sqrt(norm);
      if (score > best) { best = score; tonic = rot; }
    }
  }
  return tonic;
}

/**
 * How much the window pulls towards a resolution. 0 = nothing pulls, 1 = a leading tone
 * throughout.
 *
 * Measures prominence of the note a semitone below the window's own root — the one that wants
 * to resolve up to it. Weighted by chroma concentration, because a claim about one scale
 * degree needs concentrated chroma to stand on: finding 4 in the wide run was that dense
 * reverb smears broadband energy into every bin including this one, which cost an archetypal
 * dub techno track 24 places until the weighting went in.
 *
 * This is the WEAK half of the measurement — corroboration, never a primary signal.
 */
export function pullIn(p: ChromaProfile, fromSec: number, toSec: number): number | null {
  const [a, b] = blockRange(p, fromSec, toSec);
  if (b - a < 3) return null;
  const mean = new Float64Array(12);
  for (let i = a; i < b; i++) for (let c = 0; c < 12; c++) mean[c] += p.blocks[i * 12 + c];
  // The note a semitone below the TONIC, which is not the loudest note — see tonicOfChroma.
  // In a minor key the pull note is the raised 7th, which is the same pitch class.
  const lead = (tonicOfChroma(mean) + 11) % 12;

  let events = 0;
  for (let i = a; i < b; i++) {
    let avg = 0;
    for (let c = 0; c < 12; c++) avg += p.blocks[i * 12 + c];
    avg /= 12;
    if (avg > 0 && p.blocks[i * 12 + lead] / avg > 1.15) events++;
  }
  const raw = events / (b - a);
  // Weighted by the STEM's pre-sharpen pitchedness, not by this window's sharpened chroma.
  // Sharpening manufactures peaks from noise — recomputing here reported noise at 0.32 and
  // trusted its leading tone completely. A stem is pitched or it is not; that is a property of
  // the material, so the profile's own figure is both more robust and the right question.
  const conf = Math.min(1, p.concentration / PULL_CONFIDENCE_CONC);
  return raw * conf * conf;
}

/**
 * Turn a stillness reading into a score contribution — the band of finding 4.
 *
 * Plateaus across [lo, hi], ramps up from `floor`, and decays towards `droneFloor` above
 * `ceil`. A drone is static but gives the rest of the app nothing to work with, so it scores
 * below a two-chord vamp rather than above it.
 */
export function stillnessScore(stillness: number): number {
  const { floor, lo, hi, ceil, droneFloor } = STILL_BAND;
  if (stillness <= floor) return 0;
  if (stillness < lo) return (stillness - floor) / (lo - floor);
  if (stillness <= hi) return 1;
  if (stillness >= ceil) return droneFloor;
  return 1 - ((stillness - hi) / (ceil - hi)) * (1 - droneFloor);
}

/**
 * Scale character — the "alien" half of IDM mode.
 *
 * Stillness and pull between them say the harmony does not MOVE. They say nothing about what
 * the harmony IS, and that is the part you actually hear as the sound of these records: a
 * scale that is neither plainly happy nor plainly sad, and a chord that refuses to say which.
 *
 * Two numbers, because they are two different tricks that arrive at the same place:
 *
 *  - **colour** — the characteristic degree that makes a mode sound like itself rather than
 *    like major or minor. Lydian's raised 4th, Phrygian's flat 2nd, Dorian's natural 6th over
 *    a minor 3rd, Mixolydian's flat 7th over a major 3rd. This is a PRESENCE test: the note
 *    that is there and should not be.
 *  - **withheld** — the opposite route. The mode-deciding degree is simply absent, so the
 *    music never declares itself. No 3rd at all is the strongest form (it is also what makes
 *    quartal and sus voicings float); a 3rd with no 6th is the weaker one, and is exactly what
 *    EKT's *Paperclip* does for its whole length.
 *
 * Deliberately NOT a mode classifier. An earlier draft scored "is this Lydian", which is one
 * route to the effect sold as the rule, and it would reject Paperclip — same sound, opposite
 * mechanism. `colour` takes the strongest modal reading present and does not care which it is.
 *
 * Deliberately NOT including "no 7th" in `withheld`. It fires on every triad-only recording
 * ever made, which is most of them, so it is noise rather than signal. For the same reason
 * `withheld` is scaled by how populated the scale is at all — see `fill` below.
 *
 * Gated on pitchedness exactly like `pullIn`, and for the same reason: a drum stem's twelve
 * bins are broadband noise, and every degree test over noise returns a confident number about
 * nothing.
 */
/**
 * Mode templates, one weight per scale degree from the tonic.
 *
 * Krumhansl cannot do this job and it fails in a way that looks like a working feature. Its
 * two profiles are major and minor, so a C Lydian collection — which is the G major
 * collection — comes back as G major, and every test for Lydian's raised 4th then asks about
 * C sharp instead of F sharp and returns a confident zero. Dorian passed while Lydian and
 * Phrygian scored EXACTLY 0.000, which is the signature of asking about the wrong note
 * rather than of material that lacks the right one.
 *
 * So the mode is found by fitting all six templates at all twelve rotations and asking how
 * much better the best modal reading is than the best plain major-or-minor one. That is the
 * question anyway: "is this more interesting than major or minor" rather than "is this
 * Lydian". Weights by role — tonic, fifth, third, the characteristic degree that names the
 * mode, other scale tones, and everything out of key.
 */
const T = 6.0, F = 4.5, TH = 4.0, CH = 4.2, SC = 2.6, OUT = 1.4;
function template(degrees: number[], third: number, char: number | null): number[] {
  const w = new Array(12).fill(OUT);
  for (const d of degrees) w[d] = SC;
  w[0] = T; w[7] = F; w[third] = TH;
  if (char !== null) w[char] = CH;
  return w;
}
/**
 * The two that ARE plain major and minor — the baseline the modes have to beat.
 *
 * They get a characteristic degree too, and must: without one their weight multiset differs
 * from the four below, so their norm is smaller and they win ties they should lose. Phrygian
 * scored 4.70 against Aeolian's 4.71 on a textbook flat-2nd voicing — the flat 2nd carried
 * less energy than the 4.2 weight cost in the norm, so DECLARING the mode made it fit worse.
 * Every template now has identical weights in a different order, and the comparison is
 * between readings rather than between template shapes.
 *
 * Which degree gets it matters, and the obvious choice is wrong. Line the six modes up by
 * brightness — Lydian, Ionian, Mixolydian, Dorian, Aeolian, Phrygian — and each differs from
 * its neighbour by exactly one note. That note is the characteristic one. Ionian's is the
 * NATURAL 4th, the note Lydian raises; giving it the major 7th instead was tried and it
 * made every maj7 chord read as plain Ionian, which collapsed Lydian from 0.35 to 0.03,
 * because a Lydian voicing has a major 7th in it too.
 */
const PLAIN_MODES = [
  template([0, 2, 4, 5, 7, 9, 11], 4, 5),  // Ionian — natural 4th, the note Lydian raises
  template([0, 2, 3, 5, 7, 8, 10], 3, 8),  // Aeolian — flat 6th, the note Dorian raises
];
/** The four with a characteristic degree, and the degree that names each one. */
const COLOUR_MODES: { w: number[]; char: number }[] = [
  { w: template([0, 2, 4, 6, 7, 9, 11], 4, 6), char: 6 },   // Lydian — raised 4th
  { w: template([0, 2, 4, 5, 7, 9, 10], 4, 10), char: 10 }, // Mixolydian — flat 7th
  { w: template([0, 2, 3, 5, 7, 9, 10], 3, 9), char: 9 },   // Dorian — natural 6th
  { w: template([0, 1, 3, 5, 7, 8, 10], 3, 1), char: 1 },   // Phrygian — flat 2nd
];

/** Cosine-ish fit of one template at one rotation. Normalised, so templates may differ. */
function fit(mean: ArrayLike<number>, w: number[], rot: number): number {
  let dot = 0, norm = 0;
  for (let c = 0; c < 12; c++) {
    const v = w[(c - rot + 12) % 12];
    dot += mean[c] * v;
    norm += v * v;
  }
  return dot / Math.sqrt(norm);
}

/**
 * How much more modal than plain the window is, and the tonic that reading implies.
 *
 * `advantage` is the best modal fit over the best plain one, relative — an absolute
 * difference is meaningless because the fits scale with how loud the window is. Ten percent
 * is full marks: six templates over one pitch collection are close by construction, since
 * they share five or six of their seven notes, so the usable range is small and sits low.
 * The figure sets the term's scale and nothing else; SCALE_WEIGHTS is where its importance
 * is decided.
 */
function modalReading(
  mean: ArrayLike<number>,
  /** The note sitting underneath, or -1. A soft prior — see BASS_HI_HZ. */
  bassRoot = -1,
): { tonic: number; char: number; advantage: number } {
  // 10% is enough to break a near-tie between two readings of one collection and nowhere near
  // enough to impose a mode on material that does not fit it. A hard restriction to the bass
  // note would be wrong: plenty of stems have no bass in them at all.
  const prior = (rot: number) => (rot === bassRoot ? 1.10 : 1);
  let bestPlain = 0;
  for (let rot = 0; rot < 12; rot++) for (const w of PLAIN_MODES) bestPlain = Math.max(bestPlain, fit(mean, w, rot) * prior(rot));
  let best = -Infinity, tonic = 0, char = 6;
  for (let rot = 0; rot < 12; rot++) {
    for (const m of COLOUR_MODES) {
      const v = fit(mean, m.w, rot) * prior(rot);
      if (v > best) { best = v; tonic = rot; char = (rot + m.char) % 12; }
    }
  }
  if (!(bestPlain > 0)) return { tonic, char, advantage: 0 };
  const advantage = Math.max(0, Math.min(1, ((best - bestPlain) / bestPlain) / 0.10));
  // The tonic of the best reading overall, which is the plain one when nothing is modal.
  if (best < bestPlain) {
    let bp = -Infinity;
    for (let rot = 0; rot < 12; rot++) for (const w of PLAIN_MODES) {
      const v = fit(mean, w, rot) * prior(rot);
      if (v > bp) { bp = v; tonic = rot; }
    }
  }
  return { tonic, char, advantage };
}

export interface ScaleCharacter {
  /** Strongest modal colour present — the note that is there and should not be. 0..1 */
  colour: number;
  /** The mode-deciding note is missing, so nothing commits. 0..1 */
  withheld: number;
}

export function scaleCharacterIn(p: ChromaProfile, fromSec: number, toSec: number): ScaleCharacter | null {
  const [a, b] = blockRange(p, fromSec, toSec);
  if (b - a < 3) return null;

  const mean = new Float64Array(12);
  for (let i = a; i < b; i++) for (let c = 0; c < 12; c++) mean[c] += p.blocks[i * 12 + c];

  // Rotate so index 0 is the tonic and the index IS the scale degree. The tonic comes from
  // the modal reading, not from Krumhansl: see the note on the templates for why that
  // distinction is the difference between this working and silently returning zeros.
  // Strongest pitch class in the bass across the window, if there is a bass at all.
  const bmean = new Float64Array(12);
  let btot = 0;
  for (let i = a; i < b; i++) for (let c = 0; c < 12; c++) { bmean[c] += p.bass[i * 12 + c]; btot += p.bass[i * 12 + c]; }
  let bassRoot = -1;
  if (btot > 0) {
    let bestB = 0;
    for (let c = 0; c < 12; c++) if (bmean[c] > bestB) { bestB = bmean[c]; bassRoot = c; }
    // A flat bass chroma is a kick drum, not a root. Needs to be clearly the loudest note.
    if (bestB / btot < 1.6 / 12) bassRoot = -1;
  }

  const { tonic, char, advantage } = modalReading(mean, bassRoot);
  const rel = new Float64Array(12);
  let total = 0;
  for (let c = 0; c < 12; c++) total += mean[c];
  if (total <= 0) return null;
  // Relative to a flat distribution, so 1.0 means "exactly its share" whatever the material.
  for (let d = 0; d < 12; d++) rel[d] = (mean[(tonic + d) % 12] / total) * 12;

  const prom = (d: number) => Math.max(0, Math.min(1, (rel[d] - 0.8) / 0.7));
  const gone = (d: number) => Math.max(0, Math.min(1, (0.9 - rel[d]) / 0.5));

  // Two conditions, and both are needed. The template fit says this reads as a mode rather
  // than as plain major or minor; the second asks whether the degree that NAMES that mode is
  // actually sounding. The fit alone is a comparison between two near-ties on ambiguous
  // material, and would hand out a mode to anything; the degree alone is what the Krumhansl
  // version did, and it cannot find the degree without first knowing the tonic.
  // Gentler than `prom` above, deliberately. The degree that names a mode is a colour tone,
  // not a structural one — it sits under the root and the fifth in every real voicing, and
  // at the `prom` threshold a textbook flat-2nd chord read as having no flat 2nd. Noise is
  // already excluded by the concentration gate at the end, so this does not need to do that
  // job as well.
  const relAbs = (pc: number) => (mean[pc] / total) * 12;
  const charHeard = Math.max(0, Math.min(1, (relAbs(char) - 0.4) / 0.8));
  const colour = advantage * charHeard;

  // How much of a scale is actually sounding, 0 at a bare triad and 1 by about five degrees.
  //
  // Without this the withheld test is worthless, and worthless in the direction that looks
  // like success: a sustained three-note pad withholds its 6th the way a two-word sentence
  // withholds a verb. Nothing is being avoided, there is just nothing there. Every held chord
  // in the library would have scored full marks. Withholding is only a choice once the rest
  // of the scale has shown up and declined to include that one note.
  let populated = 0;
  for (let d = 0; d < 12; d++) populated += prom(d);
  const fill = Math.max(0, Math.min(1, (populated - 3) / 2));

  const noThird = gone(3) * gone(4);
  const noSixth = Math.max(prom(3), prom(4)) * gone(8) * gone(9);
  const withheld = Math.max(noThird, noSixth * 0.9) * fill;

  const conf = Math.min(1, p.concentration / PULL_CONFIDENCE_CONC);
  const w = conf * conf;
  return { colour: colour * w, withheld: withheld * w };
}

/**
 * The STILL ←→ MODAL balance, and the weights it produces.
 *
 * These started as three hardcoded constants, which was the wrong shape for them. They are not
 * measurements — the library sweep established that the degrees are readable and says nothing
 * about how much they should be worth — and six listening rounds at the midpoint came out
 * consistently listenable and consistently *ambient techno* rather than IDM. Static harmony is
 * what the stasis half asks for and is exactly what ambient techno is; IDM is odd-scaled
 * melody that still moves. That is a taste question with no right answer, and the user's own
 * objection to burying it was the decisive one: a number nobody can see is a number nobody
 * will remember to revisit.
 *
 * So it is one dial. 0 is all stasis, 1 is all scale, and 0.5 reproduces the three constants
 * exactly — rounds 3 to 6 are reproducible at the midpoint.
 *
 * One dial rather than three, because three would be the decision fatigue the user ruled out,
 * and because the three only ever moved against each other anyway.
 */
export const IDM_BALANCE_DEFAULT = 0.5;

export interface IdmWeights { stillness: number; colour: number; withheld: number }

/** Endpoints of the dial. The midpoint of each pair is the constant it replaced. */
const W_STILLNESS: [number, number] = [2.6, 0.4];
const W_COLOUR: [number, number] = [0.6, 3.4];
const W_WITHHELD: [number, number] = [0.4, 2.0];

export function idmWeights(balance: number): IdmWeights {
  const b = Math.max(0, Math.min(1, Number.isFinite(balance) ? balance : IDM_BALANCE_DEFAULT));
  const at = ([lo, hi]: [number, number]) => lo + (hi - lo) * b;
  return { stillness: at(W_STILLNESS), colour: at(W_COLOUR), withheld: at(W_WITHHELD) };
}

/** The whole scale contribution as one number, so callers cannot weight the halves wrongly. */
export function scaleScore(sc: ScaleCharacter, w: IdmWeights): number {
  return sc.colour * w.colour + sc.withheld * w.withheld;
}
