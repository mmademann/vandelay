import { nearestZeroCrossing } from "./loopSnap";
/**
 * Pulse mode — the pattern data, and every pure function over it.
 *
 * A pulse turns a sustained stem into a rhythmic part by re-attacking it on the anchor's
 * grid. Two step types: a HIT fires a slice of the stem into its own voice, which is where
 * the attack comes from; a GATE opens the slot's own playhead, which is a tremolo and only
 * sounds percussive on material that already has attacks under the steps.
 *
 * Everything here is pure and side-effect free, so the engine, the offline render and the
 * tests can all share it rather than each deriving the same arithmetic — the mistake this
 * area of the app has made repeatedly (see "Three tempo props, three time domains" in
 * CLAUDE.md). The engine owns the nodes; this file owns the numbers.
 *
 * See docs/pulse-mode.md for why it is shaped like this.
 */

export type PulseStepMode = "hit" | "gate";

/** Where a hit's slice is taken from. */
export type PulseSliceSource =
  /** The step's own position in the loop — the stem plays straight, but re-attacked. */
  | "straight"
  /** Each step names the slice it plays, so the cell is rearranged into a new figure. */
  | "figure"
  /** Every step plays one chosen slice. The most "sequenced instrument" of the three. */
  | "fixed";

export interface PulseStep {
  on: boolean;
  mode: PulseStepMode;
  /** Accent, 0–1. Levels, not just on/off: in Reich the melody you hear is the resultant. */
  level: number;
  /** How many steps it sounds for before the release starts. */
  lengthSteps: number;
  /** `figure` mode only: which step of the loop this step plays. */
  sliceStep?: number;
  /** Scale-degree offset for a hit, or undefined for no transpose. */
  degree?: number;
}

export interface PulseSettings {
  on: boolean;
  /** Pattern length is `steps.length` and is deliberately NOT tied to the loop length. */
  steps: PulseStep[];
  stepsPerBar: PulseResolution;
  /** Pattern rate — see PULSE_RATES. 1 = one step per grid division. */
  rateMul: number;
  sliceSource: PulseSliceSource;
  /** Which step of the loop `fixed` plays. */
  fixedSliceStep: number;
  /** Nudge slice starts onto detected attacks, so a hit begins on the pluck. */
  snapToOnsets: boolean;
  /** Seconds. A click guard, not a swell. */
  attack: number;
  /**
   * Seconds. The tail of one note.
   *
   * Capped at PULSE_RELEASE_MAX because the voice pool is finite: sixteenths with a 3s
   * release would need dozens of simultaneous players and stealing would cut the tails
   * anyway. Long tails are the reverb and delay's job — they sit after the pulse, so a
   * 0.25s note through a 6s reverb rings for 6s on one voice.
   */
  release: number;
  /**
   * The main player's floor, 0–1 — ONE number for two jobs that are the same job.
   *
   * It is the bed: the untouched stem playing quietly under the hits, which is the
   * difference between a part with body and a bare clicking figure. It is also the level a
   * gate step closes to. Those are the same node and the same question, so they are one
   * control; giving them separate dials left any pattern mixing both step types ambiguous
   * about which one owned the gain.
   */
  bedLevel: number;
  /** Whole steps the pattern is rotated by — how voices interlock instead of coinciding. */
  rotate: number;
  /** Rotate one more step every N bars, so the figure itself evolves. 0 = never. */
  rotateEveryBars: number;
  /**
   * Steps of displacement per bar, signed. Piano Phase. 0 = off.
   *
   * It moves the PATTERN, not the audio: the figure slides earlier or later against every
   * other slot and eventually comes back round, which is the effect those records are built
   * on. Drifting the playhead instead was the other option and it is a different thing —
   * that resamples where the slot is in its loop, and the whole rack is already matched to
   * sit together there.
   */
  drift: number;
  /** Slow swell over `bars`, offset per slot so voices breathe at different times. */
  breathe: { bars: number; depth: number; offsetBars: number } | null;
  /** Bars after the transport starts before this slot enters. 0 = immediately. */
  enterAtBar: number;
  /** Micro-timing and level humanise, 0–1. Deterministic — see `seed`. */
  jitter: number;
  /**
   * Fixed per slot and persisted, so jitter is identical live and in an export.
   *
   * Re-rolling it would make the render differ from what was heard, which breaks the one
   * hard audio rule this app has (invariant 2).
   */
  seed: number;
}

/**
 * Steps per bar. 12, 24 and 48 are the triplet grids.
 *
 * Up to 64 — a 64th-note grid — because the top of this range is where the interesting
 * failures are. At a slowed tempo a 64/bar figure is a blur rather than a rhythm, which is
 * a legitimate sound and not something to protect anyone from; the only real limits are the
 * voice pool and the step floor, and both of those are set where the audio actually breaks
 * rather than where a conservative guess would put them.
 */
export type PulseResolution = 8 | 12 | 16 | 24 | 32 | 48 | 64;
export const PULSE_RESOLUTIONS: PulseResolution[] = [8, 12, 16, 24, 32, 48, 64];

/**
 * Pattern rate: a multiplier on how fast the figure plays, independent of its grid.
 *
 * This exists because changing steps-per-bar is NOT a speed control, which is how it was
 * first built and it was wrong: the generator re-spread the same hit count over the new
 * grid, so five hits a bar at 16/bar became five hits a bar at 24/bar and nothing about it
 * sounded faster. Rate divides the step itself, in both time domains at once, so the same
 * figure plays twice or eight times as fast with every hit landing where it should.
 */
export const PULSE_RATES = [0.25, 0.5, 1, 2, 4, 8];

/**
 * Loop lengths, in beats of the anchor's bar, for the cell buttons.
 *
 * The odd ones are the point. Three beats against four at the SAME tempo slide apart and
 * realign after twelve, which is the phasing in Music for 18 Musicians — and unlike the 3:4
 * tempo relation it costs no stretch and no pitch change, because nothing is being
 * resampled. Both loops play at their natural speed and simply disagree about where the bar
 * ends.
 *
 * Beats, not bars, so 4 is one bar and 64 is sixteen. The long end matters as much as the
 * odd one: a sixteen-bar loop is long enough that you hear the SOURCE develop — a chord
 * change, a phrase — under a figure that repeats every bar, which is the difference between
 * a loop and a piece of music. The short end is where the phasing lives.
 */
export const PULSE_CELL_BEATS = [2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];

/** Rack-level defaults a newly pulsified slot starts from. */
export interface PulseDefaults {
  stepsPerBar: PulseResolution;
  /** Euclidean figure: `k` hits spread over `n` steps. */
  k: number;
  n: number;
}

export const DEFAULT_PULSE_DEFAULTS: PulseDefaults = { stepsPerBar: 16, k: 5, n: 16 };

/** Voices per slot. Oldest stolen first. */
export const PULSE_VOICES = 24;
/**
 * Trim on the voice bus.
 *
 * The hits sum ON TOP of the bed — the main player never stops — so a pulsing slot is
 * louder than the same slot playing straight, and several of them together walked into the
 * master limiter and came back distorted. That was heard as "pulse adds gain", which it
 * did. Shared with the offline render so an export cannot be louder than playback.
 *
 * 0.45 rather than something gentler because of where the voices go: into the slot's own
 * chain, which means into its reverb. A reverb fed five hits a second from eight voices
 * plus a bed accumulates far more energy than the same stem playing straight, and the tail
 * is what distorted — heard as "the reverb is distorting it", which it was.
 */
export const PULSE_BUS_TRIM = 0.45;

/**
 * The trim a pattern actually gets, which falls as the pattern gets busier.
 *
 * A fixed trim is only correct at one density. Eight hits a second with a 300ms tail means
 * two or three voices sounding at once; sixty-four hits a second means twenty, all summing
 * into the same reverb, and the tail distorts long before the dry signal does. Rather than
 * making that another knob to get wrong, the trim divides by the square root of the voices
 * expected to overlap — square root because voices sum incoherently, so doubling them is
 * about 3dB, not 6.
 *
 * Shared with the offline render, so an export of a dense pattern cannot be louder than
 * what was heard.
 */
export function busTrimFor(pulse: PulseSettings, stepHeardSec: number): number {
  if (!(stepHeardSec > 0) || pulse.steps.length === 0) return PULSE_BUS_TRIM;
  const onSteps = pulse.steps.filter((s) => s.on).length;
  if (onSteps === 0) return PULSE_BUS_TRIM;
  const hitsPerSec = (onSteps / pulse.steps.length) / stepHeardSec;
  const overlap = Math.max(1, hitsPerSec * pulse.release);
  /**
   * Divided by the overlap, not its square root.
   *
   * The square root is the textbook answer and it is wrong here, because it assumes the
   * voices are unrelated. They are not: at a fast rate consecutive slices advance only a
   * fraction of a bar, so what overlaps is nearly the SAME audio a few milliseconds apart,
   * and near-identical signals sum coherently — twice the voices is twice the amplitude,
   * not 1.4x. That gap is exactly what a x4 pattern was overdriving the slot with while
   * every effect on it read zero.
   */
  return PULSE_BUS_TRIM / overlap;
}

/** Ceiling on a slot's pulse bus, in dB — see the limiter in the engine. */
export const PULSE_CEILING_DB = -3;

/**
 * The loudest sample in a buffer, memoised per buffer.
 *
 * Needed because a decoded stem is NOT guaranteed to peak at 1.0. Demucs separation can
 * return samples above it, and a SoundTouch time-stretch overshoots routinely — so a
 * stretched slot's voices can be several dB hotter than the same pattern on an unstretched
 * one, with nothing on screen to say why. Measured once, not per note: it is a full scan of
 * the buffer.
 *
 * Sampled every 16th frame. A peak missed by that stride is one sample wide and inaudible,
 * and a full scan of a four-minute stereo buffer is ten million comparisons.
 */
const peaks = new WeakMap<AudioBuffer, number>();

export function bufferPeak(buffer: AudioBuffer): number {
  const known = peaks.get(buffer);
  if (known !== undefined) return known;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i += 16) {
      const v = data[i] < 0 ? -data[i] : data[i];
      if (v > peak) peak = v;
    }
  }
  const out = peak > 0 ? peak : 1;
  peaks.set(buffer, out);
  return out;
}

/**
 * The gain a slot's voice bus should sit at: the density trim, divided by how hot its audio
 * actually is. Shared so an export cannot normalise differently from playback.
 */
export function busGainFor(pulse: PulseSettings, stepHeardSec: number, buffer?: AudioBuffer | null): number {
  const peak = buffer ? bufferPeak(buffer) : 1;
  return busTrimFor(pulse, stepHeardSec) / Math.max(1, peak);
}

/**
 * One step in file seconds, rate folded in — the ONE place that division happens.
 *
 * Both the engine and the offline render need this and the matching heard value, and the
 * rate multiplier has to divide BOTH or a doubled pattern plays twice as fast while its
 * slices still advance at the old speed, which sounds like the figure skipping.
 */
export function stepFileSeconds(barFileSec: number, pulse: PulseSettings): number {
  const rate = pulse.rateMul > 0 ? pulse.rateMul : 1;
  return barFileSec / (pulse.stepsPerBar * rate);
}
export const PULSE_RELEASE_MAX = 1.2;
/**
 * The shortest step the scheduler will honour.
 *
 * 8ms, which is about a 64th note at 470bpm — past the point where a pattern is a rhythm
 * and into where it is a tone. It is a guard against a divide-by-something-absurd producing
 * thousands of events a second, not a taste limit: everything up to it is reachable on
 * purpose.
 */
export const PULSE_MIN_STEP_SEC = 0.008;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const DEFAULT_PULSE: PulseSettings = {
  on: false,
  steps: [],
  stepsPerBar: 16,
  rateMul: 1,
  sliceSource: "straight",
  fixedSliceStep: 0,
  snapToOnsets: true,
  attack: 0.004,
  release: 0.25,
  bedLevel: 0.25,
  rotate: 0,
  rotateEveryBars: 0,
  drift: 0,
  breathe: null,
  enterAtBar: 0,
  jitter: 0,
  seed: 1,
};

/**
 * Euclidean rhythm: `k` hits spread as evenly as possible over `n` steps.
 *
 * E(3,8), E(5,16) and their rotations are the interlocking figures this music is built from,
 * which is why the generator offers these rather than a blank grid — a hand-drawn 16-step
 * pattern is almost always less even than it means to be.
 *
 * Bresenham rather than Bjorklund: for every input they agree up to rotation, and this is
 * four lines instead of forty.
 */
export function euclid(k: number, n: number): boolean[] {
  const total = Math.max(1, Math.round(n));
  const hits = clamp(Math.round(k), 0, total);
  const out: boolean[] = [];
  let acc = 0;
  for (let i = 0; i < total; i++) {
    acc += hits;
    if (acc >= total) { acc -= total; out.push(true); } else out.push(false);
  }
  return out;
}

/**
 * Rotate a pattern by whole steps, positively or negatively.
 *
 * This is how voices are made to interlock: every slot gets the SAME figure at a different
 * rotation, which is the Reich canon. Independent patterns per slot collide and sound
 * arbitrary; the same figure displaced sounds composed.
 */
export function rotatedSteps<T>(steps: T[], rotate: number): T[] {
  const n = steps.length;
  if (n === 0) return steps;
  const r = ((Math.round(rotate) % n) + n) % n;
  if (r === 0) return steps;
  return [...steps.slice(n - r), ...steps.slice(0, n - r)];
}

/** A fresh pattern from an Euclidean figure, every hit in `hit` mode. */
export function makePulse(opts: Partial<PulseDefaults> & Partial<PulseSettings> = {}): PulseSettings {
  const d = { ...DEFAULT_PULSE_DEFAULTS, ...opts };
  const figure = euclid(d.k, d.n);
  return {
    ...DEFAULT_PULSE,
    on: true,
    stepsPerBar: d.stepsPerBar,
    steps: figure.map((on) => ({ on, mode: "hit" as PulseStepMode, level: 1, lengthSteps: 1 })),
    seed: Math.floor(Math.random() * 1e6) + 1,
    ...opts,
  };
}

/**
 * Rearrange a figure's slices into a shape the source never played.
 *
 * Each ON step is given a slice taken from a DIFFERENT step of the loop, chosen from the
 * detected attacks where there are any. This is the line between a pattern that articulates
 * a track and an instrument playing it: `straight` re-attacks the music where it already
 * is, `figure` plays the same material in another order.
 *
 * Seeded off the pattern, so pressing it twice on the same figure gives the same answer and
 * an export matches what was heard.
 */
export function makeFigure(pulse: PulseSettings, hitCount = 5): PulseSettings {
  const n = pulse.steps.length;
  if (n === 0) return pulse;
  const pool = Math.max(1, Math.min(n, hitCount));
  return {
    ...pulse,
    sliceSource: "figure",
    steps: pulse.steps.map((st, i) => {
      if (!st.on) return st;
      // A small set of slices reused across the bar, not a different one per step: a figure
      // is a few notes in an order, and sixteen unrelated slices is a shuffle.
      const pick = Math.abs(Math.round(stepJitter(pulse.seed, i, 3) * pool)) % pool;
      /**
       * Each note sounds for several steps, not one.
       *
       * A step at x4 is about thirty milliseconds of tape. Playing one step's worth per
       * note turns "the same material in another order" into a stutter of fragments too
       * short to be notes — which is exactly how it came out. Four steps is long enough to
       * hear WHAT was picked, and the pattern's own spacing still decides when the next
       * note lands, so this lengthens the notes without making them any denser.
       */
      return { ...st, sliceStep: Math.floor((pick * n) / pool), lengthSteps: 4 };
    }),
  };
}

/**
 * Give a figure a melody, in scale degrees.
 *
 * Degrees rather than semitones, the same choice the hardware sequencer makes (invariant
 * 38): the figure follows the key anchor wherever it goes and no step can be a wrong note,
 * which matters because these are slices of someone else's record and the "right" note is
 * not something you can dial by ear mid-pattern.
 */
export function makeMelody(pulse: PulseSettings, spread = 4): PulseSettings {
  return {
    ...pulse,
    steps: pulse.steps.map((st, i) => {
      if (!st.on) return st;
      // Weighted toward the lower indices, which are the unison and the octaves: a figure
      // where every note is transposed is not a melody, it is a different track.
      const r = Math.abs(stepJitter(pulse.seed, i, 11));
      const d = Math.floor(Math.pow(r, 1.6) * Math.min(spread, 7));
      return { ...st, degree: d };
    }),
  };
}

/** Clear every step's transpose, back to the source's own pitch. */
export function clearMelody(pulse: PulseSettings): PulseSettings {
  return {
    ...pulse,
    steps: pulse.steps.map(({ degree: _drop, ...st }) => st),
  };
}

/** Merge a stored pattern with the defaults and clamp it — invariant 3. */
export function sanitizePulse(raw: unknown): PulseSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Partial<PulseSettings>;
  const steps = Array.isArray(p.steps) ? p.steps : [];
  const res = PULSE_RESOLUTIONS.includes(p.stepsPerBar as PulseResolution)
    ? (p.stepsPerBar as PulseResolution)
    : DEFAULT_PULSE.stepsPerBar;
  const breathe = p.breathe && typeof p.breathe === "object"
    ? {
        bars: clamp(p.breathe.bars ?? 16, 1, 64),
        depth: clamp(p.breathe.depth ?? 1, 0, 1),
        offsetBars: clamp(p.breathe.offsetBars ?? 0, 0, 64),
      }
    : null;
  return {
    ...DEFAULT_PULSE,
    ...p,
    stepsPerBar: res,
    rateMul: PULSE_RATES.includes(p.rateMul as number) ? (p.rateMul as number) : 1,
    steps: steps.map((s) => ({
      on: !!s?.on,
      mode: s?.mode === "gate" ? "gate" : "hit",
      level: clamp(s?.level ?? 1, 0, 1),
      lengthSteps: clamp(Math.round(s?.lengthSteps ?? 1), 1, 32),
      ...(s?.sliceStep !== undefined ? { sliceStep: Math.max(0, Math.round(s.sliceStep)) } : {}),
      ...(s?.degree !== undefined ? { degree: Math.round(s.degree) } : {}),
    })),
    sliceSource: p.sliceSource === "figure" || p.sliceSource === "fixed" ? p.sliceSource : "straight",
    fixedSliceStep: Math.max(0, Math.round(p.fixedSliceStep ?? 0)),
    snapToOnsets: p.snapToOnsets !== false,
    attack: clamp(p.attack ?? DEFAULT_PULSE.attack, 0.002, 0.05),
    release: clamp(p.release ?? DEFAULT_PULSE.release, 0.01, PULSE_RELEASE_MAX),
    bedLevel: clamp(p.bedLevel ?? DEFAULT_PULSE.bedLevel, 0, 1),
    rotate: Math.round(p.rotate ?? 0),
    rotateEveryBars: clamp(Math.round(p.rotateEveryBars ?? 0), 0, 64),
    drift: clamp(p.drift ?? 0, -0.5, 0.5),
    breathe,
    enterAtBar: clamp(Math.round(p.enterAtBar ?? 0), 0, 256),
    jitter: clamp(p.jitter ?? 0, 0, 1),
    seed: Math.max(1, Math.round(p.seed ?? 1)),
  };
}

/**
 * The step a slot should be playing at `elapsed` seconds after the transport started.
 *
 * Fractional on purpose: the caller needs both the index and how far past it we are, and
 * returning two numbers from two functions is how they drift apart.
 */
export function stepPositionAt(elapsedSec: number, stepSec: number): number {
  if (!(stepSec > 0)) return 0;
  return elapsedSec / stepSec;
}

/** Positive modulo into a pattern of `len` steps. */
export function wrapStep(index: number, len: number): number {
  if (len <= 0) return 0;
  return ((Math.round(index) % len) + len) % len;
}

/**
 * The step actually sounding at pattern index `i`, with rotation and bar-stepped rotation
 * folded in. One place, because the scheduler, the UI lane and the offline render all need
 * the same answer and the UI is the one most likely to be written twice.
 */
export function stepAt(pulse: PulseSettings, index: number, bar = 0): PulseStep | null {
  const len = pulse.steps.length;
  if (len === 0) return null;
  const extra = pulse.rotateEveryBars > 0 ? Math.floor(bar / pulse.rotateEveryBars) : 0;
  const rotated = rotatedSteps(pulse.steps, pulse.rotate + extra);
  return rotated[wrapStep(index, len)] ?? null;
}

/**
 * Deterministic jitter in [-1, 1] for one step of one slot.
 *
 * A hash rather than a random generator so it needs no state: the live scheduler and the
 * offline render visit the same steps in the same order but not at the same times, and a
 * stateful sequence would diverge the moment one of them skipped a step.
 */
export function stepJitter(seed: number, index: number, salt = 0): number {
  let h = (seed * 374761393 + index * 668265263 + salt * 2246822519) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = (h * 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h / 0xffffffff) * 2 - 1;
}

/**
 * Broad EQ tilts that give each voice its own register.
 *
 * Three voices of similar material in the same band is the mud, and it is the single
 * biggest clarity problem in this kind of rack — each marimba in Reich sits in a different
 * octave, which is why you can hear all six. Tilts, not surgical cuts: these are written
 * onto the slot's visible EQ dials, so they have to be values a person would plausibly have
 * dialled themselves and can see and undo.
 */
export function bandTiltFor(voiceIndex: number): { eqLow: number; eqMid: number; eqHigh: number } {
  const bands = [
    { eqLow: 3, eqMid: -2, eqHigh: -5 },
    { eqLow: -4, eqMid: 2, eqHigh: -2 },
    { eqLow: -6, eqMid: -1, eqHigh: 3 },
  ];
  return bands[((voiceIndex % bands.length) + bands.length) % bands.length];
}

/**
 * Semitone offset for a step's degree.
 *
 * Octaves, fifths and fourths only — NOT a scale.
 *
 * A scale works when you are playing single notes, which is what the hardware sequencer
 * does (invariant 38) and why it stores degrees. These are slices of a finished record:
 * whatever is in them is already a chord in the track's key, and moving a chord by a scale
 * step moves it to a different chord — a C major slice up three semitones is E flat major,
 * which is out of key against every other stem and against the slices either side of it.
 * That is why the first version sounded dissonant on everything.
 *
 * An octave is always safe because it is the same pitch class. A fifth up and a fourth down
 * are the same interval in opposite directions, and both land on scale tones for major and
 * minor alike — they are what a dub producer reaches for when pitching a stab, for the same
 * reason.
 */
const DEGREE_SHIFTS = [0, 12, -12, 7, -5, 24, -24];

export function degreeSemitones(degree: number): number {
  const n = DEGREE_SHIFTS.length;
  const idx = ((Math.round(degree) % n) + n) % n;
  return DEGREE_SHIFTS[idx];
}

/**
 * Slow swell, 0-1, for the step at pattern index `i`.
 *
 * A raised cosine over `bars`, offset per slot so voices breathe at different times. This is
 * the long pulse in Music for 18 Musicians — without it a rack is propulsive but static,
 * because a pattern on its own repeats exactly.
 */
export function breatheLevel(pulse: PulseSettings, i: number): number {
  const b = pulse.breathe;
  if (!b || !(b.bars > 0) || b.depth <= 0) return 1;
  const bars = i / pulse.stepsPerBar + b.offsetBars;
  const phase = (((bars / b.bars) % 1) + 1) % 1;
  /**
   * Starts at the TOP of the swell, not the bottom.
   *
   * A cosine that begins at its trough means a stem with a swell on it fades in from near
   * silence every time the transport starts — which, on a rack where the bed is at zero and
   * all you hear is the pattern, reads as Play All not working. Starting full and breathing
   * downward is the same shape and the same effect, and it begins when you press play.
   */
  const swell = 0.5 + 0.5 * Math.cos(phase * Math.PI * 2);
  return 1 - b.depth + b.depth * swell;
}

/** One scheduled note, in the pattern's own timebase. */
export interface PulseStepPlan {
  mode: PulseStepMode;
  /** Seconds after the pattern's origin — the rack's downbeat live, zero offline. */
  at: number;
  level: number;
  /** Heard seconds the note sounds before its release begins. */
  heardLen: number;
  /** Buffer seconds a hit's slice starts at. Unused by a gate. */
  pos: number;
  /** Playback-rate multiplier from the step's scale degree. 1 when it has none. */
  rateMul: number;
}

/**
 * Everything about one step, in one place, for both the live scheduler and the export.
 *
 * This exists because of invariant 2 and the history behind it: every bug in this area came
 * from a formula that was individually correct but duplicated into two surfaces that then
 * drifted. The live engine schedules these one horizon at a time off a clock, the offline
 * render plans the whole span up front, and both must land every note at the same instant
 * with the same slice — so the arithmetic lives here and neither of them owns a copy.
 *
 * `stepHeardSec` is the step in the room, `stepFileSec` the same step in buffer seconds.
 * Both are passed in rather than derived: the caller knows the playback rate, and deriving
 * one from the other in here is how the heard/file domains get confused (see the three
 * tempo domains in CLAUDE.md).
 */
export function planPulseStep(opts: {
  pulse: PulseSettings;
  index: number;
  stepHeardSec: number;
  stepFileSec: number;
  loopStart: number;
  loopEnd: number;
  /** The slot's phase displacement in buffer seconds — slices must carry it. */
  phaseOffset: number;
  /** Detected attack times in buffer seconds, for snapToOnsets. */
  hits?: number[];
  /** The buffer, so a slice can start on a zero crossing — see `edgeFor`. */
  buffer?: AudioBuffer | null;
}): PulseStepPlan | null {
  const { pulse, index: i, stepHeardSec, stepFileSec, loopStart, loopEnd, phaseOffset } = opts;
  if (!(stepHeardSec > 0) || !(stepFileSec > 0)) return null;
  const loopDur = loopEnd - loopStart;
  if (!(loopDur > 0)) return null;

  const bar = Math.floor(i / pulse.stepsPerBar);
  /**
   * Entry delays are not honoured. Play All means play, now.
   *
   * `enterAtBar` is still stored, because a pattern saved with one must not lose it, but
   * nothing acts on it: a stem silent for twenty seconds after the transport starts is
   * indistinguishable from a broken Play All, and at these tempos — a bar is six seconds at
   * 0.68 master speed — even one bar is long enough to read that way. The arrangement value
   * never came close to paying for that.
   */
  const step = stepAt(pulse, i, bar);
  if (!step?.on) return null;

  // Deterministic: the offline render visits the same steps in a different order and at
  // different wall-clock times, and a stateful random sequence would diverge the moment one
  // of them skipped a step. A seeded hash cannot.
  const timing = pulse.jitter > 0 ? stepJitter(pulse.seed, i) * pulse.jitter * stepHeardSec * 0.12 : 0;
  const levelJit = pulse.jitter > 0 ? 1 + stepJitter(pulse.seed, i, 7) * pulse.jitter * 0.25 : 1;

  /**
   * `figure` rearranges WITHIN the bar; the bar itself still travels through the loop.
   *
   * Without the bar offset the picked slices are absolute positions, so the pattern sits on
   * the same four fragments of the loop forever and the source never develops — the one
   * thing that makes a loop sound like a loop. Adding the bar keeps the rearrangement and
   * lets the window move at the same rate straight playback moves, so a chord change under
   * the figure still arrives.
   */
  const idx = pulse.sliceSource === "fixed"
    ? pulse.fixedSliceStep
    : pulse.sliceSource === "figure"
      ? (step.sliceStep ?? i % pulse.stepsPerBar) + bar * pulse.stepsPerBar
      : i;

  const raw = phaseOffset + idx * stepFileSec;
  let pos = loopStart + (((raw % loopDur) + loopDur) % loopDur);
  if (pulse.snapToOnsets && opts.hits?.length) {
    // Onto the pluck, not a hair before it — but only within half a step, so a sparse stem
    // is never dragged a beat off the grid it is meant to be playing on.
    const window = stepFileSec * 0.5;
    let best: number | null = null;
    for (const h of opts.hits) {
      const d = Math.abs(h - pos);
      if (d <= window && (best === null || d < Math.abs(best - pos))) best = h;
    }
    if (best !== null) pos = best;
  }

  /**
   * Start on a zero crossing.
   *
   * A slice begins wherever the grid lands, which is mid-waveform almost every time, and
   * starting a player at a non-zero sample is a step discontinuity — a click. At x1 the
   * attack mostly hides it; at x4 you are restarting fifteen times a second and the clicks
   * ARE the sound, heard as the slot distorting. The correction is under a millisecond, so
   * it cannot move a hit off the beat.
   */
  const snapped = opts.buffer ? nearestZeroCrossing(opts.buffer, pos) : pos;
  if (snapped > loopStart && snapped < loopEnd) pos = snapped;

  /**
   * Drift accumulates with the bar count, so the displacement grows and the figure walks.
   *
   * A constant offset would just be rotation, which already has its own control. The slide
   * is the point: at 0.05 steps a bar a voice takes twenty bars to move one step and a full
   * pattern length to come back to where it started.
   */
  /**
   * The walk WRAPS. Without that it grows forever and the pattern eventually breaks.
   *
   * Drift is a tempo ratio, so the displacement is proportional to how long the transport
   * has been running: at 0.5 steps a bar that is 3%, which after an hour is nearly two
   * minutes. Notes were being scheduled two minutes into the future — and with a negative
   * drift, two minutes into the past, where every one of them clamped to `now` and the
   * pattern collapsed into a buzz. Nobody would have found that in a five-minute test.
   *
   * Wrapping into one pattern length is also what the control actually promises: the voice
   * slides out of alignment, comes all the way round, and starts again.
   */
  const patternSec = pulse.steps.length * stepHeardSec;
  const walk = pulse.drift !== 0 && patternSec > 0
    ? (((i * stepHeardSec * (pulse.drift / pulse.stepsPerBar)) % patternSec) + patternSec) % patternSec
    : 0;
  const drifted = i * stepHeardSec + walk;

  return {
    mode: step.mode,
    at: drifted + timing,
    level: clamp(step.level * levelJit * breatheLevel(pulse, i), 0, 1),
    heardLen: Math.max(0.02, step.lengthSteps * stepHeardSec),
    pos: Math.max(loopStart, Math.min(loopEnd - 0.005, pos)),
    rateMul: step.degree !== undefined ? Math.pow(2, degreeSemitones(step.degree) / 12) : 1,
  };
}

/**
 * The attack a step gets, which can never be shorter than the step can hide.
 *
 * A flat 4ms is right at x1 and far too abrupt at x8, where it is a larger fraction of the
 * step than the step has room for. Scaled to the step and clamped, so the same pattern
 * stays clean as the rate goes up without anyone reaching for a knob.
 */
export function attackFor(pulse: PulseSettings, stepHeardSec: number): number {
  return Math.min(0.02, Math.max(pulse.attack, stepHeardSec * 0.08));
}
