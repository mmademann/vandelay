import * as Tone from "tone";

// Request a larger OS audio buffer and longer look-ahead to reduce CPU-overload glitches.
// Must run before any Tone nodes are created (module-level).
Tone.setContext(new Tone.Context({ latencyHint: "playback", lookAhead: 0.3, updateInterval: 0.08 }));

import { disposeDualReverb, synthesizeSpringImpulse } from "./reverbSlot";
import { createMultiEffectsChain, applyMultiEffectsChain, type MultiEffectsChain } from "./multiChain";
import type { MultiSlot, MultiMasterSettings, ThrowSettings, ChopMode } from "../lib/multiSettings";
import { DEFAULT_THROW_SETTINGS, DEFAULT_CHOP_SETTINGS } from "../lib/multiSettings";
import {
  PULSE_VOICES,
  PULSE_BUS_TRIM,
  PULSE_MIN_STEP_SEC,
  attackFor,
  busGainFor,
  planPulseStep,
  PULSE_CEILING_DB,
  stepFileSeconds,
  type PulseSettings,
} from "../lib/pulse";

/**
 * Ceiling on the master bus, in dB.
 *
 * Duplicated in renderMulti.ts, like every other number the two share — an export that
 * limits at a different point from playback is not the same recording (invariant 2).
 */
export const MASTER_CEILING_DB = -0.5;

function slotPlaybackRate(slot: MultiSlot, masterSpeed = 1): number {
  const base = slot.linkPitch ? slot.speed : slot.speed * Math.pow(2, slot.pitch / 12);
  // Scaling every slot by the same factor shifts them all by the same interval, so the
  // intervals between slots — the key matching — survive a master speed change untouched.
  return slot.bypassMasterSpeed ? base : base * masterSpeed;
}

/**
 * Seconds a slot is displaced from its loop start by Phase.
 *
 * Duplicated character-for-character in renderMulti.ts so export and playback cannot drift;
 * surfaceCoverage enforces that they stay identical.
 */
function phaseOffsetSec(phase: number, barSec: number, loopDur: number): number {
  if (phase <= 0 || barSec <= 0 || loopDur <= 0) return 0;
  return (((phase * barSec) % loopDur) + loopDur) % loopDur;
}

interface RuntimeSlot extends MultiSlot {
  /** Anchor bar length in this slot's buffer seconds — set by the UI, used for Phase. */
  phaseBarSec?: number;
  /** Whether the spring send is currently wired to master — see MultiEngine.setSend. */
  springLive?: boolean;
  /** Same, for the throw send's reverb tail. */
  throwLive?: boolean;
  /** Pending disconnect of that tail, once the echoes have rung out. */
  throwTailTimer?: ReturnType<typeof setTimeout> | null;
  /** Percussive hit times in buffer seconds, ascending — see setHits. */
  hits?: number[];
  /** Tone time an armed throw will fire at, or 0. The UI reads it to light the button. */
  throwArmedAt?: number;
  player: Tone.Player;
  chain: MultiEffectsChain;
  volume: Tone.Volume;
  // Spring reverb (Big Knob)
  springConvolver: ConvolverNode;
  springWet: Tone.Gain;
  // Throw parallel send
  throwSend: Tone.Gain;
  throwFilter: Tone.Filter;
  throwDelay: Tone.FeedbackDelay;
  throwReverb: Tone.Reverb;
  throwActive: boolean;
  throwTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Chop — a second player over the same buffer, and the two gates that cross between them.
   *
   * The main player NEVER stops while chopping; it is only muted. That is the whole reason
   * for a second player rather than seeking the real one: when the chop ends the slot is
   * already exactly where it should be, still on the grid and still in phase with every
   * other slot, with nothing to resync. Seeking the main player would hand us a drift
   * problem to solve on every release.
   *
   * Built lazily on the first chop, so a rack nobody chops pays nothing for this.
   */
  mainGate: Tone.Gain;
  chopGate: Tone.Gain;
  chopPlayer: Tone.Player | null;
  chopActive: boolean;
  /** Halving timer for roll mode. */
  chopTimer: ReturnType<typeof setInterval> | null;
  /** When the current chop was scheduled, so its release cannot be ordered before it. */
  chopStartedAt?: number;
  /** Where the current chop is slicing from, and how long the slice is. Both buffer seconds. */
  chopStart?: number;
  chopSliceLen?: number;
  /** Known chop position and the Tone time it was true, so the live position is exact
   *  across a rate change mid-chop. */
  chopAnchorPos?: number;
  chopAnchorAt?: number;
  /** Whether this chop should put the playhead back on release — see ChopSettings.holdSong. */
  chopHold?: boolean;
  // Independent playback tracking
  startedAt: number;
  /** Tone time the current fade ends; volume writes before this would cancel the ramp. */
  fadeUntil: number;
  /** dB the in-flight fade is heading toward, so a redundant reschedule can be skipped. */
  fadeTarget: number;
  /** Bumped on each seek so stopped slots know to repaint their playhead. */
  seekNonce: number;
  /**
   * Pulse pattern, or undefined for a slot that has none.
   *
   * The pattern is DATA, not a gesture: unlike Chop it is scheduled from stored steps, so it
   * survives a reload and the offline render can reproduce it note for note.
   */
  pulse?: PulseSettings;
  /** Parallel bus the pulse voices meet at. Built on the first pattern, like chopPlayer. */
  pulseBus?: Tone.Gain;
  pulseVoices?: PulseVoice[];
  /** Brick wall on the voice bus — see ensurePulseNodes. */
  pulseLimiter?: Tone.Limiter;
  /**
   * Next step this slot owes, counted from the transport's pulse anchor.
   *
   * undefined means "work it out from the clock on the next tick" — which is how a slot
   * joins a running pattern on the grid rather than at step 0: after a chop, a mute, or
   * being added to a playing rack.
   */
  pulseNextStep?: number;
  /**
   * What mainGate returns to when nothing is chopping.
   *
   * 1 normally; the pattern's bedLevel while one is running. It exists because the chop
   * crossfade used to hard-code 1 on release, which would have wiped the bed every time a
   * chop ended on a pulsing slot.
   */
  mainLevel: number;
  startOffset: number;
  playing: boolean;
}

/**
 * One pulse voice: a player and its own envelope.
 *
 * Eight per slot, reused. One player per step was the obvious shape and is the one real
 * performance trap in this feature — a sixteenth-note pattern creates sixteen players a
 * second, each with a buffer reference and a GC cost, and a long release means several are
 * alive at once anyway.
 */
/**
 * One sounding note: a source and its envelope, both disposed when it ends.
 *
 * This replaces a pool of reused Tone.Players, which is the obvious design and the one that
 * actually broke. A Player keeps a state timeline, and restarting one that is still
 * sounding — which happens constantly at speed — has to cancel the old source, the old
 * stop and the old envelope at exactly the right times. Any one of those that did not take
 * left a note playing on, and since nothing in the bookkeeping knew, the slot quietly
 * accumulated voices until it was a dozen copies of the track at once: clean for a few
 * seconds, then a wall of noise, with the meter reading +13dB from a source that peaks at
 * 0.45.
 *
 * A ToneBufferSource plays once and is gone. There is no state to get wrong, and a note
 * that somehow outlives its welcome is still bounded by its own stop time.
 */
interface PulseVoice {
  source: Tone.ToneBufferSource;
  gain: Tone.Gain;
  /** Tone time this note is done, for the concurrency cap and the diagnostic. */
  endsAt: number;
}

class MultiEngine {
  private slots = new Map<string, RuntimeSlot>();
  private master: Tone.Volume | null = null;
  private masterLimiter: Tone.Limiter | null = null;
  private masterSettings: MultiMasterSettings = {
    gain: 0,
    loopLengthOverride: null,
    chopSettings: DEFAULT_CHOP_SETTINGS,
    masterSpeed: 1,
    throwSettings: { ...DEFAULT_THROW_SETTINGS },
  };
  private running = false;
  /**
   * Tone time the rack's downbeat landed — the origin every pulse step is counted from.
   *
   * One clock for the whole rack, not one per slot: steps have to agree across slots or the
   * patterns do not interlock, and per-slot counters drift apart the moment one slot is
   * muted and restarted.
   */
  private pulseAnchorAt = 0;
  private pulseTimer: ReturnType<typeof setInterval> | null = null;
  private throwDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _disposed = false;

  isRunning() { return this.running || Array.from(this.slots.values()).some((s) => s.playing); }

  /** Seconds for a slot to ramp in on play and out on stop. */
  private static readonly FADE_SEC = 10;
  /** Bottom of the gain knob — at or below this a slot is silenced outright. */
  static readonly GAIN_FLOOR_DB = -60;
  private static readonly FADE_STEPS = 60;
  /**
   * Longest a throw will wait for a hit before firing anyway.
   *
   * A sparse stem — one hit per bar at half time — must not swallow the gesture: past this
   * the throw behaves the way it always did and fires immediately.
   */
  private static readonly THROW_MAX_WAIT_SEC = 1.2;

  /**
   * Pulse scheduling: a loose timer that schedules every step due in the next horizon.
   *
   * Firing a step from the timer itself would put every note where the event loop happened
   * to be — audibly loose at sixteenths. The same trick the MIDI clock uses (midiOut.ts)
   * and the same trick the Web Audio metronome has always used: a sloppy timer writing
   * precise timestamps.
   */
  private static readonly PULSE_TICK_MS = 25;
  private static readonly PULSE_HORIZON = 0.12;
  /** Entry and exit fade on a stolen voice. Short enough to be an attack, long enough not to click. */
  private static readonly PULSE_XFADE = 0.003;

  /**
   * Ramp a slot's volume so the change is spread evenly across the full duration.
   *
   * Amplitude and loudness are not proportional — amplitude 0.5 is only about -6 dB, already
   * subjectively most of the way up. A linear amplitude ramp therefore sounds finished early on
   * the way in, while sounding correct on the way out. Raising progress to a power biases the
   * curve so the audible change is spread evenly in both directions.
   */
  private static rampVolume(
    slot: RuntimeSlot,
    targetDb: number,
    startTime: number,
    seconds: number,
    fromSilence = true,
  ): void {
    const param = slot.volume.volume;
    param.cancelScheduledValues(startTime);
    // A floored target means silence, so ramp amplitude to a true 0 rather than -60 dB's 0.1%.
    const targetAmp = targetDb <= MultiEngine.GAIN_FLOOR_DB ? 0 : Tone.dbToGain(targetDb);
    const startAmp = fromSilence ? 0 : Tone.dbToGain(param.value);
    const rising = targetAmp > startAmp;
    param.setValueAtTime(fromSilence ? -60 : param.value, startTime);
    for (let i = 1; i <= MultiEngine.FADE_STEPS; i++) {
      const p = i / MultiEngine.FADE_STEPS;
      // Rising: hold low early so the top of the range gets real time. Falling: linear already
      // spends its length audibly, so leave it be.
      const shaped = rising ? Math.pow(p, 3) : p;
      const amp = startAmp + (targetAmp - startAmp) * shaped;
      // Floor at -60 dB — dbToGain(0) is -Infinity, which poisons the automation curve.
      const db = amp <= 0.001 ? -60 : Tone.gainToDb(amp);
      param.linearRampToValueAtTime(db, startTime + seconds * p);
    }
    slot.fadeUntil = startTime + seconds;
    slot.fadeTarget = targetDb;
  }

  /** Master output node — null until the first slot is added. Used by the recorder to tap output. */
  getMasterNode(): Tone.Volume | null { return this.master; }

  /**
   * The last node before the speakers — what a recording must tap.
   *
   * Tapping the master Volume instead records PRE-limiter, so a loud take would clip in the
   * file while playback in the room stayed clean, and nothing on screen would say why.
   */
  getRecordTap(): Tone.ToneAudioNode | null { return this.masterLimiter; }

  /** Fade length in seconds, so the UI can label it without keeping its own copy. */
  fadeSeconds(): number { return MultiEngine.FADE_SEC; }

  getMasterLoopLength(): number | null {
    if (this.masterSettings.loopLengthOverride != null) {
      return this.masterSettings.loopLengthOverride;
    }
    let max: number | null = null;
    for (const slot of this.slots.values()) {
      const len = (slot.loopEnd - slot.loopStart) / slotPlaybackRate(slot, this.masterSettings.masterSpeed);
      if (max === null || len > max) max = len;
    }
    return max;
  }

  async addSlot(slot: MultiSlot, buffer: AudioBuffer): Promise<void> {
    if (this.slots.has(slot.id)) return;

    if (!this.master) {
      // Brick wall between the mix and the speakers. Five stems summing, plus Grit's +9dB
      // net at full, will push past 0dBFS on their own; without this that arrives as hard
      // digital clipping in the room AND in every take. It is not a sound and has no knob —
      // at ordinary levels nothing touches it.
      this.masterLimiter = new Tone.Limiter(MASTER_CEILING_DB).toDestination();
      this.master = new Tone.Volume(this.masterSettings.gain).connect(this.masterLimiter);
    }

    const volume = new Tone.Volume(slot.gain).connect(this.master);
    const chain = await createMultiEffectsChain(volume);

    // Spring reverb (Big Knob) — taps from volume output
    const sampleRate = Tone.getContext().sampleRate;
    const springIR = synthesizeSpringImpulse(sampleRate);
    const springConvolver = Tone.getContext().rawContext.createConvolver();
    springConvolver.normalize = false;
    springConvolver.buffer = springIR;
    const springLp = Tone.getContext().rawContext.createBiquadFilter();
    springLp.type = "lowpass";
    springLp.frequency.value = 3200;
    springLp.Q.value = 0.5;
    const springWet = new Tone.Gain(0).connect(this.master);
    volume.connect(springConvolver);
    springConvolver.connect(springLp);
    springLp.connect(springWet.input);

    // Throw parallel send — gate at INPUT so echoes blast in and ring out naturally.
    // signal path: volume → throwSend (gate) → throwFilter (env sweep) → throwDelay → throwReverb → master
    const ts = this.masterSettings.throwSettings;
    const throwReverb = new Tone.Reverb({ decay: ts.reverbDecay, wet: ts.reverbWet }).connect(this.master);
    await throwReverb.generate();
    // Idle until thrown. A Tone.Reverb is a convolver, so leaving one connected per slot
    // costs full convolution for a send most slots never use.
    throwReverb.disconnect(this.master);
    const throwDelay = new Tone.FeedbackDelay({
      delayTime: ts.delayTime,
      feedback: ts.delayFeedback,
      wet: ts.delayWet,
      maxDelay: 5,
    }).connect(throwReverb);
    const throwFilter = new Tone.Filter({
      type: "lowpass",
      frequency: ts.filterFreq,
      rolloff: -24,
      Q: ts.filterSweep * 18,
    }).connect(throwDelay);
    const throwSend = new Tone.Gain(0).connect(throwFilter);
    volume.connect(throwSend);

    const channels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    const toneBuffer = new Tone.ToneAudioBuffer().fromArray(channels);
    const bufDur = buffer.duration;

    const safeLoopStart = Math.max(0, Math.min(slot.loopStart, bufDur - 0.01));
    const safeLoopEnd = Math.min(bufDur, slot.loopEnd > 0 ? slot.loopEnd : bufDur);

    // chain.drive, not chain.distortion: the grit drive sits in front of the shaper, so it
    // is now the chain's input node.
    //
    // Both players meet at the chain input, so a chop inherits the slot's whole voice — its
    // EQ, grit, delay and reverb. A chop routed anywhere else sounds like a separate box
    // bolted on beside the track rather than the track itself being chopped.
    const mainGate = new Tone.Gain(1).connect(chain.drive);
    const chopGate = new Tone.Gain(0).connect(chain.drive);
    const player = new Tone.Player(toneBuffer).connect(mainGate);
    player.loop = true;
    player.loopStart = safeLoopStart;
    player.loopEnd = safeLoopEnd;
    player.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);

    applyMultiEffectsChain(chain, slot.effects);
    const springOn = (slot.effects.bigKnobWet ?? 0) > 0;
    springWet.gain.value = slot.effects.bigKnobWet ?? 0;
    // Built connected, so drop it straight back out when the knob is at zero.
    if (!springOn) springWet.disconnect(this.master);
    const runtime: RuntimeSlot = {
      ...slot,
      springLive: springOn,
      throwLive: false,
      loopStart: safeLoopStart,
      loopEnd: safeLoopEnd,
      player,
      chain,
      volume,
      springConvolver,
      springWet,
      mainGate,
      chopGate,
      chopPlayer: null,
      chopActive: false,
      chopTimer: null,
      throwSend,
      throwFilter,
      throwDelay,
      throwReverb,
      throwActive: false,
      throwTimer: null,
      startedAt: 0,
      fadeUntil: 0,
      fadeTarget: 0,
      seekNonce: 0,
      mainLevel: 1,
      startOffset: safeLoopStart,
      playing: false,
    };
    this.slots.set(slot.id, runtime);
    this.recomputeAllVolumes();

    if (this.running) {
      const t = Tone.now() + 0.05;
      // Join the rack where it already is, not at the top of this slot's loop. Starting at
      // loopStart put a stem added mid-session on its own downbeat, wherever that happened
      // to fall against everything else, and only Rewind All recovered it. playSlot and
      // startSilencedSlots were both fixed to do this; addSlot was the third join path and
      // was missed. Falls back to loopStart when nothing else is playing. Invariant 26.
      const at = this.matchingLoopPosition(runtime) ?? slot.loopStart;
      player.start(t, at);
      runtime.startedAt = t;
      runtime.startOffset = at;
      runtime.playing = true;
    }

    // A restored pattern has to build its nodes and claim the main player's floor, or the
    // slot loads with the steps in its data and nothing audible to show for it.
    if (slot.pulse?.on) this.setPulse(slot.id, slot.pulse);
  }

  /**
   * Replace a slot's audio with a time-stretched copy.
   *
   * Stretching changes the buffer's timebase, so every value expressed in buffer seconds
   * has to move with it. Loop bounds are scaled by the same factor, and a playing slot is
   * re-anchored at its equivalent position — without that, getSlotPosition keeps deriving
   * position from a startedAt that belongs to the old timebase and the playhead drifts
   * outside the loop brackets.
   *
   * `ratio` is the new buffer's length relative to the one currently loaded.
   */
  swapBuffer(id: string, buffer: AudioBuffer, ratio: number): void {
    const slot = this.slots.get(id);
    if (!slot) return;

    // Where the slot is right now, in the OLD timebase, before anything changes.
    const wasPlaying = slot.playing;
    const oldPos = wasPlaying ? this.getSlotPosition(id) : slot.startOffset;

    const channels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    const toneBuffer = new Tone.ToneAudioBuffer().fromArray(channels);

    const dur = buffer.duration;
    const newStart = Math.max(0, Math.min(slot.loopStart * ratio, dur - 0.01));
    const newEnd = Math.min(dur, Math.max(newStart + 0.01, slot.loopEnd * ratio));
    const newPos = Math.max(newStart, Math.min(newEnd, oldPos * ratio));

    // Stop before swapping: a running player holding the old buffer will keep emitting.
    if (wasPlaying) slot.player.stop();

    slot.player.buffer = toneBuffer;
    slot.player.loopStart = newStart;
    slot.player.loopEnd = newEnd;
    slot.loopStart = newStart;
    slot.loopEnd = newEnd;
    slot.startOffset = newPos;
    slot.seekNonce++;

    if (wasPlaying) {
      // Restart in the FUTURE, from where the slot will be by then — not from where it was
      // when the position was read. `newPos` was sampled at "now"; starting it 50ms later
      // from that same offset drops the slot 50ms behind the rest of the rack on every
      // buffer swap (a sweet spot, a re-lock, auto re-lock). At 84bpm that is 7% of a beat,
      // which on drums is an audible flam. Advance by the lead time in FILE seconds, so the
      // playback rate has to be folded in, and wrap so a swap near the loop end stays inside.
      const lead = 0.05;
      const t = Tone.now() + lead;
      const rate = slot.player.playbackRate as number;
      const advanced = this.wrapIntoLoop(slot, newPos + lead * (Number.isFinite(rate) ? rate : 1));
      slot.player.start(t, advanced);
      slot.startOffset = advanced;
      slot.startedAt = t;
      slot.playing = true;
    } else {
      slot.startedAt = 0;
    }
  }

  /** Loop bounds after a swap rescaled them, so React state can follow the engine. */
  getLoopStart(id: string): number { return this.slots.get(id)?.loopStart ?? 0; }
  getLoopEnd(id: string): number { return this.slots.get(id)?.loopEnd ?? 0; }

  /**
   * The buffer the slot is actually playing, which after a stretch is not the one React
   * state holds until the next render. Callers that need to measure the live audio — loop
   * quantizing right after a stretch — must use this rather than the entry's copy.
   */
  getBuffer(id: string): AudioBuffer | null {
    const b = this.slots.get(id)?.player.buffer;
    return b?.get() ?? null;
  }

  removeSlot(id: string): void {
    // Removing the last pulsing slot leaves the scheduler ticking over an empty rack. It
    // costs almost nothing, but a timer with no work is the kind of thing that survives
    // into a session nobody is listening to.
    queueMicrotask(() => this.stopPulseClockIfIdle());
    const slot = this.slots.get(id);
    if (!slot) return;
    if (slot.throwTimer) clearTimeout(slot.throwTimer);
    if (slot.throwTailTimer) clearTimeout(slot.throwTailTimer);
    try { slot.player.stop(); } catch { /* already stopped */ }
    slot.player.disconnect();
    slot.player.dispose();
    slot.chain.drive.disconnect(); slot.chain.drive.dispose();
    slot.chain.distortion.disconnect(); slot.chain.distortion.dispose();
    slot.chain.makeup.disconnect(); slot.chain.makeup.dispose();
    slot.chain.eqLo.disconnect(); slot.chain.eqLo.dispose();
    slot.chain.eqMid.disconnect(); slot.chain.eqMid.dispose();
    slot.chain.eqHi.disconnect(); slot.chain.eqHi.dispose();
    slot.chain.phaser.disconnect(); slot.chain.phaser.dispose();
    slot.chain.chorus.disconnect(); slot.chain.chorus.dispose();
    slot.chain.bass.input.disconnect(); slot.chain.bass.input.dispose();
    slot.chain.bass.bassShelf.disconnect(); slot.chain.bass.bassShelf.dispose();
    slot.chain.bass.bassSubFilter.disconnect(); slot.chain.bass.bassSubFilter.dispose();
    slot.chain.bass.bassSubDist.disconnect(); slot.chain.bass.bassSubDist.dispose();
    slot.chain.bass.bassSubGain.disconnect(); slot.chain.bass.bassSubGain.dispose();
    slot.chain.delay.dispose();
    disposeDualReverb(slot.chain.reverbs);
    slot.chain.reverbBypass.disconnect(); slot.chain.reverbBypass.dispose();
    slot.chain.gain.disconnect(); slot.chain.gain.dispose();
    try { slot.springConvolver.disconnect(); } catch { /* ignore */ }
    slot.springWet.disconnect(); slot.springWet.dispose();
    slot.throwReverb.disconnect(); slot.throwReverb.dispose();
    slot.throwDelay.disconnect(); slot.throwDelay.dispose();
    slot.throwFilter.disconnect(); slot.throwFilter.dispose();
    if (slot.chopTimer) { clearInterval(slot.chopTimer); slot.chopTimer = null; }
    if (slot.chopPlayer) { slot.chopPlayer.disconnect(); slot.chopPlayer.dispose(); }
    this.disposePulseNodes(slot);
    slot.mainGate.disconnect(); slot.mainGate.dispose();
    slot.chopGate.disconnect(); slot.chopGate.dispose();
    slot.throwSend.disconnect(); slot.throwSend.dispose();
    slot.volume.disconnect(); slot.volume.dispose();
    this.slots.delete(id);
    this.recomputeAllVolumes();
  }

  /**
   * Slide this slot's playback earlier or later by `seconds`, without touching its loop.
   *
   * This is what makes Phase audible. Moving loop bounds alone does not shift anything:
   * updateSlot deliberately preserves the playhead when bounds change, so the audio keeps
   * reading from wherever it already was and only the region differs on the next wrap.
   * A phase offset has to move the read position itself — the equivalent of sliding the
   * audio inside a fixed clip, so this slot's material arrives against the anchor at a
   * different point in the bar.
   */
  nudgeSlot(id: string, seconds: number): void {
    const slot = this.slots.get(id);
    if (!slot || !Number.isFinite(seconds) || seconds === 0) return;
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return;

    const cur = slot.playing ? this.getSlotPosition(id) : slot.startOffset;
    // Positive modulo so a backwards nudge wraps to the end of the loop rather than
    // landing before its start.
    const rel = (((cur - slot.loopStart + seconds) % loopDur) + loopDur) % loopDur;
    const next = slot.loopStart + rel;

    slot.startOffset = next;
    slot.seekNonce++;
    if (slot.playing) {
      const now = Tone.now();
      slot.player.seek(next, now);
      slot.startedAt = now;
    }
  }

  /**
   * Write slot properties, and decide what happens to the playhead in ONE place.
   *
   * Loop bounds and the playhead are separate quantities, so every caller that moved bounds
   * had to remember whether to move the read position with them — Move carries it, Snap and
   * quantize do not, and quantize additionally has to fold a playhead the new loop no longer
   * contains. That was three call sites each remembering a different rule, and the one that
   * forgot (quantize, mid-playback) left slots running past their own loop.
   *
   * Now the rule is an argument. `carryPlayhead` slides the read position with the region,
   * which is what Move means; without it the position stays put, which is what Snap and
   * quantize mean. Either way the playhead is folded back inside the loop before returning,
   * because a player parked outside its loop region plays to the end of the buffer instead
   * of wrapping — that guarantee belongs here rather than at each call site.
   */
  updateSlot(id: string, patch: Partial<MultiSlot>, opts?: { carryPlayhead?: boolean; fadeSec?: number }): void {
    const slot = this.slots.get(id);
    if (!slot) return;

    const boundsMoved = patch.loopStart !== undefined || patch.loopEnd !== undefined;
    const startDelta = boundsMoved && patch.loopStart !== undefined
      ? patch.loopStart - slot.loopStart
      : 0;
    // Read the position against the OLD bounds. getSlotPosition folds into whatever loop the
    // slot currently has, so once the new bounds are assigned it can never report a position
    // outside them — which is why an earlier "fold the stranded playhead back in" check after
    // the assignment was dead code that could not fire. The comparison has to happen here.
    const posBefore = boundsMoved ? this.getSlotPosition(id) : 0;

    Object.assign(slot, patch);

    // A pattern is more than a field: it owns the main player's floor, the voice pool and
    // the scheduler. Routing it here rather than making every caller remember setPulse is
    // what lets the UI keep using the one update() path it already uses for every knob.
    if ("pulse" in patch) this.setPulse(id, patch.pulse);

    if (patch.pitch !== undefined || patch.speed !== undefined || patch.linkPitch !== undefined) {
      if (slot.playing) {
        const pos = this.getSlotPosition(id);
        slot.player.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
        slot.startOffset = pos;
        slot.startedAt = Tone.now();
      } else {
        slot.player.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
      }
      this.syncChopRate(slot);
    }
    if (boundsMoved) {
      slot.player.loopStart = slot.loopStart;
      slot.player.loopEnd = slot.loopEnd;
      if (slot.playing) {
        const pos = this.getSlotPosition(id);
        slot.startOffset = pos;
        slot.startedAt = Tone.now();
      }
      // Sliding the region without the playhead strands it behind — a large Move would put
      // it outside the loop entirely, which is why Move used to follow every bounds write
      // with its own nudge.
      if (opts?.carryPlayhead && startDelta !== 0) this.nudgeSlot(id, startDelta);
      // Whichever rule applied: if the slot was sitting outside its new loop — quantize can
      // shorten one past the playhead — fold it back in. Web Audio plays such a source to the
      // end of the buffer before it wraps, so it goes quiet and rejoins in the wrong place.
      // Folding by the loop duration preserves the position within the bar, because a
      // quantized loop is a whole number of bars.
      else this.reseatInLoop(id, posBefore);
    }
    if (patch.gain !== undefined || patch.muted !== undefined || patch.soloed !== undefined) {
      // A fade is only meaningful for mute/solo. Ramping a gain-knob drag would smear every
      // frame of the drag into a 10s ramp and the knob would feel disconnected from the sound.
      const fadeSec = patch.muted !== undefined || patch.soloed !== undefined ? opts?.fadeSec : undefined;
      this.recomputeAllVolumes(fadeSec);
      // play() skips silent slots, so a slot un-silenced mid-session has to start itself.
      // Solo changes can un-silence any slot, not just this one, so sweep them all.
      if (this.running && (patch.muted !== undefined || patch.soloed !== undefined)) {
        this.startSilencedSlots();
      }
    }
    if (patch.effects !== undefined) {
      applyMultiEffectsChain(slot.chain, slot.effects);
      const wet = slot.effects.bigKnobWet ?? 0;
      slot.springWet.gain.value = wet;
      if (this.master) {
        slot.springLive = MultiEngine.setSend(slot.springWet, this.master, wet > 0, slot.springLive ?? true);
      }
    }
  }

  getSlotPosition(id: string): number {
    const slot = this.slots.get(id);
    if (!slot) return 0;
    if (!slot.playing) return slot.startOffset;
    const elapsed = Math.max(0, Tone.now() - slot.startedAt) * slotPlaybackRate(slot, this.masterSettings.masterSpeed);
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return slot.startOffset;
    const clampedOffset = Math.max(slot.loopStart, Math.min(slot.loopEnd, slot.startOffset));
    const offsetInLoop = clampedOffset - slot.loopStart;
    return slot.loopStart + ((offsetInLoop + elapsed) % loopDur + loopDur) % loopDur;
  }

  /**
   * Keep a parallel send out of the render graph while it is silent.
   *
   * Web Audio processes every node reachable from the destination, so a convolver at 0% wet
   * costs exactly as much as one at 100%. Each slot carries a 3-second spring impulse and a
   * throw reverb it may never use; five slots was enough to blow the audio thread's budget
   * and the whole rack went silent while the transport kept running.
   *
   * The gain is already 0 either side of this, so connecting and disconnecting is inaudible.
   */
  private static setSend(
    node: Tone.ToneAudioNode,
    output: Tone.ToneAudioNode,
    live: boolean,
    was: boolean,
  ): boolean {
    if (live === was) return was;
    if (live) node.connect(output);
    else node.disconnect(output);
    return live;
  }

  /**
   * Seconds this slot is displaced from its loop start by Phase.
   *
   * Phase is a playhead offset, so unlike loop bounds it is not implicit in the slot's
   * geometry — every path that returns a slot to its start has to add it back, or the
   * displacement silently disappears the first time you press rewind.
   *
   * `phaseBarSec` is the anchor's bar length in this slot's own buffer seconds, pushed down
   * from the UI whenever the grid changes; the engine has no view of the tempo grid itself.
   */
  private phaseOffsetFor(slot: RuntimeSlot): number {
    return phaseOffsetSec(slot.phase ?? 0, slot.phaseBarSec ?? 0, slot.loopEnd - slot.loopStart);
  }

  /** Where a slot should sit when returned to the top of its loop, phase included. */
  startPositionFor(id: string): number {
    const slot = this.slots.get(id);
    if (!slot) return 0;
    return slot.loopStart + this.phaseOffsetFor(slot);
  }

  /** The UI owns the tempo grid, so it tells the engine how long a bar is for this slot. */
  setPhaseBarSec(id: string, barSec: number): void {
    const slot = this.slots.get(id);
    if (slot) slot.phaseBarSec = barSec;
  }

  /**
   * Bar length the UI last pushed down for this slot.
   *
   * The offline render needs it to reproduce the phase offset: loop bounds are un-phased,
   * so without the bar length an export plays every slot on the downbeat while live
   * playback is displaced.
   */
  getPhaseBarSec(id: string): number {
    return this.slots.get(id)?.phaseBarSec ?? 0;
  }

  /**
   * Return every slot to its loop start on one shared timestamp.
   *
   * Distinct from calling seekSlot per slot, which is what this replaced: each of those
   * calls reads Tone.now() separately, so the slots restart microseconds apart and the
   * downbeats smear. Re-syncing is the whole reason to press rewind, so it has to be one
   * instant for all of them.
   */
  rewindAll(): void {
    // Re-anchoring the pattern clock here is what makes Rewind All restart the figures with
    // the audio instead of leaving them mid-bar against a rewound rack.
    this.pulseAnchorAt = Tone.now();
    for (const s of this.slots.values()) {
      this.releasePulseVoices(s, this.pulseAnchorAt);
      s.pulseNextStep = undefined;
    }
    const now = Tone.now();
    for (const slot of this.slots.values()) {
      const target = slot.loopStart + this.phaseOffsetFor(slot);
      slot.startOffset = target;
      slot.seekNonce++;
      if (slot.playing) {
        slot.player.seek(target, now);
        slot.startedAt = now;
      }
    }
  }

  /**
   * `atTime` overrides WHEN the seek happens, and only Chop passes it.
   *
   * Everything else wants `Tone.now()` — a transport action sample-aligning a whole rack
   * can afford the lookahead and needs every slot to share one timestamp (invariant 22).
   * Chop cannot: it hands the slot back to its own playhead at `Tone.immediate()`, so a
   * seek scheduled 0.3s later means you hear the main player at whatever position it had
   * drifted to for a third of a second, and only then does it jump. That burst of the
   * wrong part of the song is audible as the chop picking up some other section.
   */
  /**
   * Keep a live chop at the slot's current rate.
   *
   * Four separate places write the main player's rate — a Speed or Pitch change, and the
   * master speed dial — and none of them know this player exists. Ride a dial while
   * holding Chop and the chop carries on at the rate it was started with: out of time and
   * out of tune with everything else until you let go.
   */
  private syncChopRate(slot: RuntimeSlot): void {
    if (!slot.chopActive || !slot.chopPlayer) return;
    // Re-anchor before the rate moves, or the position integral below is computed against
    // a rate the chop was never playing at.
    slot.chopAnchorPos = this.chopPositionNow(slot);
    slot.chopAnchorAt = Tone.immediate();
    slot.chopPlayer.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
  }

  /**
   * Where inside its slice the chop has got to, in buffer seconds.
   *
   * Tone.Player does not report a playback position, so this is the same integral
   * getSlotPosition uses — anchor plus elapsed times rate, wrapped into the slice.
   */
  private chopPositionNow(slot: RuntimeSlot): number {
    const start = slot.chopStart ?? 0;
    const len = slot.chopSliceLen ?? 0;
    if (!(len > 0)) return start;
    const rate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
    const elapsed = Math.max(0, Tone.immediate() - (slot.chopAnchorAt ?? 0)) * rate;
    const into = (slot.chopAnchorPos ?? start) - start + elapsed;
    return start + ((into % len) + len) % len;
  }

  seekSlot(id: string, time: number, atTime?: number): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    const clamped = Math.max(slot.loopStart, Math.min(slot.loopEnd - 0.01, time));
    slot.startOffset = clamped;
    slot.seekNonce++;
    if (slot.playing) {
      const when = atTime ?? Tone.now();
      slot.player.seek(clamped, when);
      // startedAt is the time the seek takes effect, so getSlotPosition stays correct
      // whichever clock the caller used.
      slot.startedAt = when;
    }
  }

  /** Increments on every seek. A stopped slot has no repaint loop, so the UI polls this to redraw. */
  getSeekNonce(id: string): number {
    return this.slots.get(id)?.seekNonce ?? 0;
  }

  isSlotPlaying(id: string): boolean {
    return this.slots.get(id)?.playing ?? false;
  }

  isThrowActive(id: string): boolean {
    return this.slots.get(id)?.throwActive ?? false;
  }

  /**
   * Percussive hit times for a slot, in buffer seconds. Supplied by the UI, which owns the
   * analysis; the engine only needs to know when the next one arrives.
   */
  /**
   * Start chopping a slot: replay one slice of it, over and over, at full level.
   *
   * `sliceSec` is in BUFFER seconds and the caller computes it, for the same reason
   * phaseBarSec is handed in rather than derived here — loop bounds are buffer positions,
   * so the slice has to come off the FILE-time grid, and the engine has no business knowing
   * about BPM. Using the heard tempo for this is wrong by exactly the playback rate, which
   * is the mistake this area has made twice before (see the three time domains in
   * CLAUDE.md).
   *
   * The slice is aligned to the grid rather than to the moment of the click: it starts at
   * the last slice boundary measured from loopStart, so a chop lands on the beat even when
   * your hand does not. You still hear it instantly, because that boundary is behind you.
   */
  startChop(id: string, sliceSec: number, mode: ChopMode = "stutter", holdSong = false): void {
    const slot = this.slots.get(id);
    if (!slot || !slot.playing) return;
    if (!(sliceSec > 0.01)) return;

    // Keydown auto-repeats about thirty times a second while a key is held, so a chop
    // already running is left alone rather than restarted.
    if (slot.chopActive) return;

    const buf = slot.player.buffer;
    if (!buf) return;

    const pos = this.audiblePosition(id);
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return;
    // Clamp to something that fits: a slice longer than the loop is not a chop.
    const len = Math.min(sliceSec, loopDur);

    // The slice that JUST PLAYED — it ENDS where you are, it does not start there.
    //
    // This is what a hand on a record does, and it is the only version that answers your
    // finger at the same speed every press. Anchoring the loop to the beat grid was tried
    // twice and both ways are wrong: starting at the boundary behind you rewinds by up to
    // a whole beat the instant you touch the button, and starting at the live position
    // makes the first repeat wait for the next boundary — so the response ranges from
    // immediate to a full beat depending on when you happened to press.
    //
    // The repeats line up with your hand rather than with the bar. That is how a chop
    // sounds, and nothing drifts from it: the main playhead is never touched.
    const chopEnd = Math.max(slot.loopStart + len, Math.min(pos, slot.loopEnd));
    const chopStart = chopEnd - len;

    if (!slot.chopPlayer) {
      // Shares the decoded buffer — Tone wraps the same AudioBuffer, nothing is copied.
      slot.chopPlayer = new Tone.Player(buf).connect(slot.chopGate);
    } else if (slot.chopPlayer.buffer !== buf) {
      // The slot has been stretched since the last chop. swapBuffer replaces the MAIN
      // player's buffer on every re-match and knows nothing about this one, so without
      // this the chop replays the pre-stretch audio at pre-stretch positions — it chops a
      // different part of the song, which is exactly how this was found.
      slot.chopPlayer.buffer = buf;
    }
    const cp = slot.chopPlayer;
    cp.loop = true;
    cp.loopStart = chopStart;
    cp.loopEnd = chopEnd;
    cp.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);

    // immediate(), NOT now(). Tone.now() is currentTime + lookAhead, and this engine runs a
    // 0.3s lookAhead (see the context config at the top of this file) — so every chop was
    // scheduled a third of a second into the future. A press and release shorter than that
    // collapsed the mute and the un-mute into a few milliseconds of audio: a click, not a
    // chop. Rapid presses produced a row of clicks, which is what a skipping CD is.
    //
    // A performance gesture has to be scheduled against the real clock. Every other
    // transport action in here uses now() on purpose, because they are sample-aligning a
    // whole rack and can afford the lead; this one is answering a finger.
    const t = Tone.immediate();
    // Chop wins. Both want to re-trigger the same slot, and Chop is answering a finger: the
    // pattern's voices are released and no new steps are scheduled while it is held. On
    // release pulseNextStep is cleared, so the pattern rejoins on the grid rather than at
    // the step it was interrupted on.
    if (slot.pulse?.on) this.releasePulseVoices(slot, t);
    this.crossToChop(slot, true, t);
    cp.start(t, chopStart);
    slot.chopActive = true;
    slot.chopStartedAt = t;
    slot.chopStart = chopStart;
    slot.chopSliceLen = len;
    slot.chopAnchorPos = chopStart;
    slot.chopAnchorAt = t;
    slot.chopHold = holdSong;

    if (mode === "roll") {
      // The slice halves as you hold it — the accelerating build. Driven by a timer rather
      // than sample-accurate scheduling on purpose: it only has to be right to within a
      // slice, because changing loopEnd takes effect at the next wrap either way.
      let cur = len;
      slot.chopTimer = setInterval(() => {
        if (!slot.chopActive || !slot.chopPlayer) return;
        cur = Math.max(len / 8, cur / 2);
        slot.chopPlayer.loopEnd = Math.min(chopStart + cur, slot.loopEnd);
      }, Math.max(60, (len / (cp.playbackRate || 1)) * 2 * 1000));
    }
  }

  /**
   * Stop chopping and hand the slot back to its own playhead.
   *
   * Nothing is resynced because nothing drifted: the main player has been running silently
   * the whole time, so it is already at the position the slot would have reached.
   */
  stopChop(id: string): void {
    const slot = this.slots.get(id);
    if (!slot || !slot.chopActive) return;

    this.endChop(slot);
  }

  private endChop(slot: RuntimeSlot): void {
    if (!slot.chopActive) return;
    slot.chopActive = false;
    // Rejoin the pattern where the grid has got to, not where it was interrupted.
    slot.pulseNextStep = undefined;
    if (slot.chopTimer) { clearInterval(slot.chopTimer); slot.chopTimer = null; }
    // Never un-mute before the chop has had a chance to be heard. A tap can arrive inside
    // the crossfade, and scheduling the release behind the start plays it backwards: the
    // slot ducks, un-ducks, and only then the slice begins, into a muted gate.
    const t = Math.max(Tone.immediate(), (slot.chopStartedAt ?? 0) + MultiEngine.CHOP_XFADE);
    this.crossToChop(slot, false, t);
    // Let the fade finish before the source goes, or the tail is cut to a click.
    slot.chopPlayer?.stop(t + MultiEngine.CHOP_XFADE);

    // Hold: the song waited, so hand the playhead back wherever the chop had got to —
    // which is exactly what lifting your hand off a record does. The repeat simply stops
    // repeating and runs on, with no discontinuity at all.
    //
    // Resuming at the END of the slice was the first version and it skips: let go halfway
    // through a repeat and the rest of it is cut. Tidier against the bar, but you hear the
    // jump, and the bar alignment was never guaranteed anyway — the slice is anchored to
    // your hand, not to the grid.
    if (slot.chopHold && slot.chopStart !== undefined && slot.chopSliceLen) {
      this.seekSlot(slot.id, this.chopPositionNow(slot), t);
    }
  }

  /**
   * Where the slot is in the sound you are HEARING, not where its clock has run to.
   *
   * getSlotPosition answers in now() terms — lookAhead ahead of the speakers — which is
   * right for everything that schedules the future and wrong for a gesture reacting to what
   * you just heard. A third of a second is most of a beat at these tempos, so the chop
   * would slice from a bar you have not reached.
   */
  private audiblePosition(id: string): number {
    const slot = this.slots.get(id);
    if (!slot) return 0;
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return this.getSlotPosition(id);
    const behind = Tone.getContext().lookAhead * slotPlaybackRate(slot, this.masterSettings.masterSpeed);
    const raw = this.getSlotPosition(id) - slot.loopStart - behind;
    return slot.loopStart + ((raw % loopDur) + loopDur) % loopDur;
  }

  isChopActive(id: string): boolean {
    return this.slots.get(id)?.chopActive ?? false;
  }

  /**
   * Cross between the slot's own playhead and the chop slice.
   *
   * Short, not instant. The attack of each slice should be abrupt — that is the sound — but
   * stepping between two unrelated points of a waveform at full level is a click, and the
   * entry and exit are where it is worst.
   */
  private static readonly CHOP_XFADE = 0.004;

  private crossToChop(slot: RuntimeSlot, toChop: boolean, now: number): void {
    const x = MultiEngine.CHOP_XFADE;
    for (const [g, target] of [
      // mainLevel, not 1: a pulsing slot's main player sits at the pattern's bed level, and
      // returning it to unity on every chop release would quietly wipe the bed.
      [slot.mainGate, toChop ? 0 : slot.mainLevel],
      [slot.chopGate, toChop ? 1 : 0],
    ] as [Tone.Gain, number][]) {
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(g.gain.value, now);
      g.gain.linearRampToValueAtTime(target, now + x);
    }
  }


  // ---------------------------------------------------------------------------
  // Pulse — a stored step pattern that re-attacks the slot on the anchor's grid.
  //
  // Chop proved the mechanism (a second source over the same buffer while the main player
  // runs on silently behind a gate); this schedules it from data instead of from a finger,
  // and polyphonically, so a note can ring while the next one starts. See
  // docs/pulse-mode.md.
  // ---------------------------------------------------------------------------

  /**
   * Install or clear a slot's pattern.
   *
   * Writes the main player's floor immediately rather than waiting for the next step: with a
   * pattern of nothing but hits, nothing else ever touches mainGate, so a bed set here is
   * the only thing that makes the stem audible underneath.
   */
  setPulse(id: string, pulse?: PulseSettings): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    const on = !!pulse?.on && (pulse?.steps.length ?? 0) > 0;
    slot.pulse = on ? pulse : undefined;
    slot.pulseNextStep = undefined;

    const target = on ? pulse!.bedLevel : 1;
    slot.mainLevel = target;
    if (!slot.chopActive) {
      const t = Tone.immediate();
      slot.mainGate.gain.cancelScheduledValues(t);
      slot.mainGate.gain.setValueAtTime(slot.mainGate.gain.value, t);
      slot.mainGate.gain.linearRampToValueAtTime(target, t + 0.02);
    }
    if (on) {
      this.ensurePulseNodes(slot);
      this.applyPulseTrim(slot);
      this.startPulseClock();
    } else {
      this.releasePulseVoices(slot, Tone.immediate());
      this.stopPulseClockIfIdle();
    }
  }

  getPulse(id: string): PulseSettings | undefined {
    return this.slots.get(id)?.pulse;
  }

  /** True while any slot has a live pattern — the UI uses it to show the rack is pulsing. */
  isPulsing(): boolean {
    for (const slot of this.slots.values()) if (slot.pulse?.on) return true;
    return false;
  }

  private ensurePulseNodes(slot: RuntimeSlot): void {
    if (slot.pulseBus) return;
    // Parallel with mainGate and chopGate, into the same chain input, so a pulse inherits
    // the slot's whole voice — its EQ, grit, delay and reverb. That is the point: the
    // effects are applied AFTER the pulse is created, so every note rings out past its step.
    // Trimmed, not unity: the hits add to a bed that never stops, so an untrimmed bus makes
    // every pulsing slot louder than the same slot playing straight and the master limiter
    // starts doing the mixing.
    /**
     * A ceiling the voices cannot argue with, then the trim.
     *
     * The trim is an estimate — it prices how many voices SHOULD overlap from the pattern's
     * density — and an estimate is the wrong tool for the last few dB before clipping. A
     * limiter is not: whatever the slices actually do when they sum, the slot hands the
     * chain something below the ceiling. Per slot rather than relying on the master limiter,
     * because by the time it reaches the master the damage is already in the stem that
     * caused it and every other slot gets ducked for it.
     */
    const limiter = new Tone.Limiter(PULSE_CEILING_DB).connect(slot.chain.drive);
    const bus = new Tone.Gain(PULSE_BUS_TRIM).connect(limiter);
    slot.pulseLimiter = limiter;
    slot.pulseBus = bus;
    slot.pulseVoices = [];
  }

  /**
   * Set the voice bus to the trim this pattern's density needs.
   *
   * Re-applied whenever the pattern or the playback rate changes, because both move the
   * number of voices overlapping: a figure that was comfortable at x1 is twenty voices deep
   * at x8, all summing into the same reverb.
   */
  private applyPulseTrim(slot: RuntimeSlot): void {
    if (!slot.pulseBus || !slot.pulse) return;
    const want = busGainFor(slot.pulse, this.pulseStepHeardSec(slot), slot.player.buffer?.get() ?? null);
    if (Math.abs(slot.pulseBus.gain.value - want) < 0.002) return;
    const t = Tone.immediate();
    slot.pulseBus.gain.cancelScheduledValues(t);
    slot.pulseBus.gain.setValueAtTime(slot.pulseBus.gain.value, t);
    slot.pulseBus.gain.linearRampToValueAtTime(want, t + 0.05);
  }

  private disposePulseNodes(slot: RuntimeSlot): void {
    for (const v of slot.pulseVoices ?? []) {
      try { v.source.stop(); } catch { /* ignore */ }
      v.source.disconnect(); v.source.dispose();
      v.gain.disconnect(); v.gain.dispose();
    }
    slot.pulseVoices = undefined;
    if (slot.pulseBus) { slot.pulseBus.disconnect(); slot.pulseBus.dispose(); slot.pulseBus = undefined; }
    if (slot.pulseLimiter) { slot.pulseLimiter.disconnect(); slot.pulseLimiter.dispose(); slot.pulseLimiter = undefined; }
  }

  private startPulseClock(): void {
    if (this.pulseTimer || this._disposed) return;
    this.pulseTimer = setInterval(() => this.pulseTick(), MultiEngine.PULSE_TICK_MS);
  }

  private stopPulseClockIfIdle(): void {
    if (!this.pulseTimer) return;
    if (this.isPulsing() && this.isRunning()) return;
    clearInterval(this.pulseTimer);
    this.pulseTimer = null;
  }

  /**
   * The anchor's bar in THIS slot's buffer seconds, and one step of it.
   *
   * phaseBarSec is handed in by the UI for exactly this reason (invariant 28a): the bar has
   * to be measured in the slot's own file time, because slice positions are buffer offsets
   * and playback rate does not move them. Falls back to treating the whole loop as one bar,
   * so a rack with no tempo anchor still pulses.
   */
  private pulseStepFileSec(slot: RuntimeSlot): number {
    const pulse = slot.pulse;
    if (!pulse) return 0;
    const loopDur = slot.loopEnd - slot.loopStart;
    const bar = slot.phaseBarSec && slot.phaseBarSec > 0 ? slot.phaseBarSec : loopDur;
    return stepFileSeconds(bar, pulse);
  }

  /**
   * One step in HEARD seconds — the domain a step actually lands in.
   *
   * A step is an event in the room, like a delay, so it divides the bar as heard: file
   * seconds over the playback rate. Using file time here would make every pattern wrong by
   * exactly the rate factor, which is the mistake this area of the app has made twice (see
   * the three time domains in CLAUDE.md).
   */
  private pulseStepHeardSec(slot: RuntimeSlot): number {
    const rate = slotPlaybackRate(slot, this.masterSettings.masterSpeed) || 1;
    return this.pulseStepFileSec(slot) / rate;
  }

  private pulseTick(): void {
    // Not gated on `this.running`: that flag means Play All, and a single slot started on
    // its own is just as playing. Gating on it here is why an individual stem's Play button
    // did nothing in pulse mode — the audio started and the pattern never did.
    if (this._disposed) return;
    const now = Tone.now();
    const horizon = now + MultiEngine.PULSE_HORIZON;
    for (const slot of this.slots.values()) {
      const pulse = slot.pulse;
      if (!pulse?.on || !slot.playing || slot.chopActive) continue;
      const stepSec = this.pulseStepHeardSec(slot);
      if (!(stepSec > PULSE_MIN_STEP_SEC)) continue;
      // Speed, pitch and the master dial all move the heard step length, so the trim is
      // re-checked here rather than only when the pattern changes. applyPulseTrim returns
      // immediately unless it actually moved.
      this.applyPulseTrim(slot);
      // Join on the grid: the step the clock has already reached, never step 0.
      if (slot.pulseNextStep === undefined) {
        slot.pulseNextStep = Math.max(0, Math.ceil((now - this.pulseAnchorAt) / stepSec));
      }
      // Bounded, not while(true): a tab returning from the background has an hour of steps
      // owed, and scheduling them all would freeze the thread and fire them at once.
      for (let guard = 0; guard < 256; guard++) {
        const i: number = slot.pulseNextStep;
        const at = this.pulseAnchorAt + i * stepSec;
        if (at > horizon) break;
        if (at >= now) this.firePulseStep(slot, pulse, i, at, stepSec);
        slot.pulseNextStep = i + 1;
      }
      // Still behind after the guard — the clock ran away while the tab was hidden. Re-derive.
      const behind = this.pulseAnchorAt + slot.pulseNextStep! * stepSec;
      if (behind < now - 1) slot.pulseNextStep = undefined;
    }
  }

  private firePulseStep(
    slot: RuntimeSlot,
    pulse: PulseSettings,
    i: number,
    at: number,
    stepSec: number,
  ): void {
    // Every number about this step comes from planPulseStep, which the offline render also
    // calls. Deriving them here as well is how live playback and an export of it drift
    // apart, which is the one failure this whole feature cannot survive (invariant 2).
    const plan = planPulseStep({
      pulse,
      index: i,
      stepHeardSec: stepSec,
      stepFileSec: this.pulseStepFileSec(slot),
      loopStart: slot.loopStart,
      loopEnd: slot.loopEnd,
      phaseOffset: this.phaseOffsetFor(slot),
      hits: slot.hits,
      buffer: slot.player.buffer?.get() ?? null,
    });
    if (!plan) return;

    // The planner answers in the pattern's own timebase; `at` is where that step lands on
    // this rack's clock, so the jitter it folded in is the difference from i * stepSec.
    const when = Math.max(Tone.now(), at + (plan.at - i * stepSec));
    const atk = Math.min(attackFor(pulse, stepSec), plan.heardLen * 0.5);

    if (plan.mode === "gate") {
      // A tremolo: open the slot's own playhead and let it close back to the bed. Only
      // sounds percussive on material that already has an attack under the step, which is
      // why hits exist — but it is nearly free and it keeps the source continuous.
      if (slot.chopActive) return;
      const g = slot.mainGate.gain;
      g.cancelScheduledValues(when);
      g.setValueAtTime(g.value, when);
      g.linearRampToValueAtTime(plan.level, when + atk);
      g.setValueAtTime(plan.level, when + plan.heardLen);
      g.linearRampToValueAtTime(slot.mainLevel, when + plan.heardLen + pulse.release);
      return;
    }

    this.ensurePulseNodes(slot);
    const buf = slot.player.buffer;
    const bus = slot.pulseBus;
    if (!buf || !bus) return;

    const live = slot.pulseVoices ?? (slot.pulseVoices = []);
    // Retire anything already finished before counting, so the cap reflects what is really
    // sounding rather than what has ever been started.
    for (let i = live.length - 1; i >= 0; i--) if (live[i].endsAt <= Tone.now()) live.splice(i, 1);
    // A hard cap on simultaneous notes. Dropping the newest is the right failure: it is one
    // missing hit in a pattern dense enough that nobody can count them, where the
    // alternative is the slot getting louder until it is noise.
    if (live.length >= PULSE_VOICES) return;

    const rate = slotPlaybackRate(slot, this.masterSettings.masterSpeed) || 1;
    const voiceRate = rate * plan.rateMul;
    const endsAt = when + plan.heardLen + pulse.release;

    const gain = new Tone.Gain(0).connect(bus);
    const source = new Tone.ToneBufferSource({
      url: buf,
      playbackRate: voiceRate,
      fadeOut: MultiEngine.PULSE_XFADE,
      onended: () => {
        // The note owns its own teardown. Nothing else has to remember it existed.
        const list = slot.pulseVoices;
        if (list) {
          const i = list.findIndex((v) => v.source === source);
          if (i >= 0) list.splice(i, 1);
        }
        gain.disconnect(); gain.dispose();
        source.disconnect(); source.dispose();
      },
    }).connect(gain);

    const g = gain.gain;
    g.setValueAtTime(0, when);
    g.linearRampToValueAtTime(plan.level, when + atk);
    g.setValueAtTime(plan.level, when + plan.heardLen);
    g.linearRampToValueAtTime(0, endsAt);
    // Duration in BUFFER seconds — at a higher rate the same heard length reads more tape.
    source.start(when, plan.pos, (plan.heardLen + pulse.release) * voiceRate);
    source.stop(endsAt + MultiEngine.PULSE_XFADE);
    live.push({ source, gain, endsAt });
  }

  private releasePulseVoices(slot: RuntimeSlot, at: number): void {
    for (const v of slot.pulseVoices ?? []) {
      v.gain.gain.cancelScheduledValues(at);
      v.gain.gain.setValueAtTime(v.gain.gain.value, at);
      v.gain.gain.linearRampToValueAtTime(0, at + MultiEngine.PULSE_XFADE);
      // Each source disposes itself in onended; this only brings that forward.
      try { v.source.stop(at + MultiEngine.PULSE_XFADE); } catch { /* ignore */ }
    }
  }

  setHits(id: string, hits: number[]): void {
    const slot = this.slots.get(id);
    if (slot) slot.hits = hits;
  }

  /** The attack times a slot was given, so an export can snap its slices the same way. */
  getHits(id: string): number[] | undefined {
    return this.slots.get(id)?.hits;
  }

  /** Tone time an armed throw is waiting for, or 0. Lets the UI show the button as armed. */
  throwArmedAt(id: string): number {
    return this.slots.get(id)?.throwArmedAt ?? 0;
  }

  /**
   * Seconds until this slot's next percussive hit, or null when there is nothing to wait for.
   *
   * Three time domains in four lines, so: `hits` and the playhead are in BUFFER seconds,
   * and the gap between them has to be divided by the playback rate to become the wall-clock
   * wait the scheduler needs. Getting that wrong is wrong by exactly the rate.
   */
  private secondsToNextHit(slot: RuntimeSlot): number | null {
    if (!slot.playing || !slot.hits || slot.hits.length === 0) return null;
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return null;
    const pos = this.getSlotPosition(slot.id);
    // Only hits inside the loop can arrive; anything outside it is never played.
    const inLoop = slot.hits.filter((t) => t >= slot.loopStart && t < slot.loopEnd);
    if (inLoop.length === 0) return null;
    const next = inLoop.find((t) => t > pos);
    // Past the last one, the next is the first after the loop wraps.
    const aheadFile = next !== undefined ? next - pos : loopDur - (pos - inLoop[0]);
    const rate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
    if (!(rate > 0)) return null;
    return aheadFile / rate;
  }

  throwSlot(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    if (slot.throwTimer) clearTimeout(slot.throwTimer);
    if (slot.throwTailTimer) { clearTimeout(slot.throwTailTimer); slot.throwTailTimer = null; }
    const ts = this.masterSettings.throwSettings;
    // Wait for the hit rather than firing on the click. A throw is supposed to catch the
    // snare; fired the instant a finger lands it catches whatever was sounding, which is
    // almost never that. Capped so a stem with sparse hits cannot swallow the gesture — past
    // that it just fires, which is the old behaviour.
    const wait = this.secondsToNextHit(slot);
    const lead = wait !== null && wait <= MultiEngine.THROW_MAX_WAIT_SEC ? wait : 0;
    const now = Tone.now() + lead;
    slot.throwArmedAt = lead > 0 ? now : 0;
    // Wire the tail back in before opening the gate.
    if (this.master) {
      slot.throwLive = MultiEngine.setSend(slot.throwReverb, this.master, true, slot.throwLive ?? false);
    }
    // Gate open
    slot.throwSend.gain.cancelScheduledValues(now);
    // rampTo with an explicit start time, not "now" — the whole point is that the gate opens
    // at the hit, not when the button was pressed.
    slot.throwSend.gain.rampTo(1, 0.02, now);
    // Filter env: jump to peak then sweep down to resting freq
    const peakFreq = Math.min(16000, ts.filterFreq * 10);
    slot.throwFilter.frequency.cancelScheduledValues(now);
    slot.throwFilter.frequency.setValueAtTime(peakFreq, now);
    slot.throwFilter.frequency.exponentialRampToValueAtTime(ts.filterFreq, now + 0.8);
    // The gate stays open for a fixed 400ms FROM THE HIT, so the wait is added on top.
    slot.throwActive = true;
    slot.throwTimer = setTimeout(() => {
      slot.throwSend.gain.rampTo(0, 0.05);
      slot.throwActive = false;
      slot.throwArmedAt = 0;
      slot.throwTimer = null;
      // Let the echoes and the reverb ring out before dropping the branch, or the throw is
      // cut off at the moment it is supposed to be trailing away. Feedback repeats first,
      // then the reverb decay, plus a margin.
      const tailSec = ts.delayTime * 8 + ts.reverbDecay + 1;
      slot.throwTailTimer = setTimeout(() => {
        slot.throwTailTimer = null;
        if (!slot.throwActive && this.master) {
          slot.throwLive = MultiEngine.setSend(slot.throwReverb, this.master, false, slot.throwLive ?? true);
        }
      }, tailSec * 1000);
    }, (lead + 0.4) * 1000);
  }

  setThrowSettings(settings: ThrowSettings): void {
    const prevDecay = this.masterSettings.throwSettings.reverbDecay;
    this.masterSettings = { ...this.masterSettings, throwSettings: settings };
    if (this.throwDebounceTimer) clearTimeout(this.throwDebounceTimer);
    for (const slot of this.slots.values()) {
      slot.throwDelay.delayTime.value = settings.delayTime;
      slot.throwDelay.feedback.value = settings.delayFeedback;
      slot.throwDelay.wet.value = settings.delayWet;
      slot.throwReverb.wet.value = settings.reverbWet;
      slot.throwFilter.frequency.value = settings.filterFreq;
      slot.throwFilter.Q.value = settings.filterSweep * 18;
    }
    // Only the decay changes the impulse. Regenerating on every throw setting meant dragging
    // the throw delay or wet knob rebuilt one convolution impulse per slot — five of them on
    // a full rack — for a value the impulse does not depend on. Debounced as well, because
    // dragging the decay knob itself still fires per frame.
    if (settings.reverbDecay === prevDecay) return;
    this.throwDebounceTimer = setTimeout(async () => {
      if (this._disposed) return;
      for (const [id, slot] of this.slots.entries()) {
        if (!this.slots.has(id)) continue;
        slot.throwReverb.decay = settings.reverbDecay;
        await slot.throwReverb.generate();
      }
      this.throwDebounceTimer = null;
    }, 300);
  }

  async playSlot(id: string, instant = false): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot) return;
    await Tone.start();
    await Tone.getContext().resume();
    try { slot.player.stop(); } catch { /* ignore */ }
    slot.player.loopStart = slot.loopStart;
    slot.player.loopEnd = slot.loopEnd;
    slot.player.loop = true;
    // Join the rack in phase rather than resuming from wherever this slot was parked.
    // Starting a single slot mid-session otherwise puts it off the shared downbeat with
    // nothing in the UI to say so, and only Play All or Rewind All would recover it.
    const peer = this.matchingLoopPosition(slot);
    slot.startOffset =
      peer ?? Math.max(slot.loopStart, Math.min(slot.loopEnd - 0.01, slot.startOffset));
    // Rejoin the pattern on the rack's grid, the same way the audio rejoins in phase above.
    // Resuming at the step it was paused on would put the figure wherever the pause
    // happened to land, which is the one thing a shared downbeat exists to prevent.
    slot.pulseNextStep = undefined;
    const t = Tone.now() + 0.05;
    const anySoloed = Array.from(this.slots.values()).some((s) => s.soloed);
    const effectiveMute = slot.muted || (anySoloed && !slot.soloed);
    if (!effectiveMute) {
      if (instant) {
        // Cancel any in-flight fade before jumping, or the ramp keeps writing over this.
        slot.volume.volume.cancelScheduledValues(t);
        slot.volume.volume.setValueAtTime(
          slot.gain <= MultiEngine.GAIN_FLOOR_DB ? -Infinity : slot.gain,
          t,
        );
        slot.fadeUntil = 0;
        slot.fadeTarget = slot.gain;
      } else {
        // Ramp in amplitude, not dB. A linear dB ramp from -60 sits near-silent for most of its
        // length then rushes the last stretch, which reads as an abrupt start rather than a fade.
        MultiEngine.rampVolume(slot, slot.gain, t, MultiEngine.FADE_SEC);
      }
    }
    slot.player.start(t, slot.startOffset);
    slot.startedAt = t;
    slot.playing = true;
    // A slot started on its own needs the pattern clock running, and needs an origin to
    // count steps from if Play All has never been pressed this session.
    if (this.pulseAnchorAt <= 0) this.pulseAnchorAt = t;
    if (slot.pulse?.on) this.startPulseClock();
  }

  stopSlot(id: string, instant = false): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.startOffset = this.getSlotPosition(id);
    const now = Tone.now();
    if (instant) {
      // Cancel the ramp before stopping, or a pending fade keeps writing to the param
      // after the player is gone.
      slot.volume.volume.cancelScheduledValues(now);
      slot.fadeUntil = 0;
      slot.fadeTarget = slot.gain;
      try { slot.player.stop(now); } catch { /* ignore */ }
    } else {
      MultiEngine.rampVolume(slot, -60, now, MultiEngine.FADE_SEC, false);
      try { slot.player.stop(now + MultiEngine.FADE_SEC); } catch { /* ignore */ }
    }
    slot.playing = false;
    /**
     * A paused slot must stop pulsing too, and not a beat later.
     *
     * The scheduler stops offering new steps as soon as `playing` is false, but the notes
     * already scheduled — up to a horizon ahead, each with a tail of up to 1.2s — carry on
     * sounding over a slot the UI says is paused. On an instant pause that reads as the
     * button not working. A faded pause still fades, because the voices run through the
     * slot's own volume.
     */
    if (instant) this.releasePulseVoices(slot, now);
    slot.pulseNextStep = undefined;
  }

  getSlot(id: string): MultiSlot | null {
    const slot = this.slots.get(id);
    if (!slot) return null;
    const { player: _p, chain: _c, volume: _v, springConvolver: _sc, springWet: _sw,
            throwSend: _ts, throwFilter: _tf, throwDelay: _td, throwReverb: _tr,
            throwActive: _ta, throwTimer: _tt,
            startedAt: _s, startOffset: _o, playing: _pl, ...data } = slot;
    return data;
  }

  getAllSlots(): MultiSlot[] {
    return Array.from(this.slots.values()).map(
      ({ player: _p, chain: _c, volume: _v, springConvolver: _sc, springWet: _sw,
         throwSend: _ts, throwFilter: _tf, throwDelay: _td, throwReverb: _tr,
         throwActive: _ta, throwTimer: _tt,
         startedAt: _s, startOffset: _o, playing: _pl, ...data }) => data
    );
  }

  setMasterSettings(s: MultiMasterSettings): void {
    const prevSpeed = this.masterSettings.masterSpeed;
    const speedChanged = s.masterSpeed !== prevSpeed;
    // Positions must be read at the OLD rate — getSlotPosition scales elapsed time by the
    // current rate, so sampling after the swap reinterprets past time and the playhead jumps.
    const frozen = speedChanged
      ? new Map(
          Array.from(this.slots.values())
            .filter((slot) => slot.playing && !slot.bypassMasterSpeed)
            .map((slot) => [slot.id, this.getSlotPosition(slot.id)]),
        )
      : null;

    this.masterSettings = s;
    if (this.master) {
      this.master.volume.value = s.gain;
    }
    if (speedChanged) this.applyMasterSpeed(frozen!);
  }

  /**
   * Re-rate every non-bypassed slot. Position must be re-anchored first: getSlotPosition
   * derives position from (now - startedAt) * rate, so changing rate without resetting the
   * anchor reinterprets all previously-elapsed time at the new rate and the playhead jumps.
   */
  private applyMasterSpeed(frozen: Map<string, number>): void {
    const now = Tone.now();
    for (const slot of this.slots.values()) {
      if (slot.bypassMasterSpeed) continue;
      const pos = frozen.get(slot.id);
      if (slot.playing && pos !== undefined) {
        // Resume from where it actually was, with the clock restarted at the new rate.
        slot.startOffset = pos;
        slot.startedAt = now;
      }
      // Player.playbackRate is a plain setter, not a ramping Param, so this is a step
      // change. Fine for dial drags; the re-anchor above is what keeps it from glitching.
      slot.player.playbackRate = slotPlaybackRate(slot, this.masterSettings.masterSpeed);
      this.syncChopRate(slot);
    }
  }

  /**
   * Start playback.
   *
   * `fromLoopStart` re-anchors every audible slot to its loop start at one shared instant,
   * which is what puts them on a common downbeat. It only makes musical sense once the
   * loops are whole bars at a single tempo — otherwise it just resets phase on loops that
   * will drift apart again anyway — so callers gate it on a tempo anchor being set.
   * Without it, each slot resumes from where it was parked and already-playing slots are
   * left alone.
   */
  /**
   * How far ahead of the wall clock the rack's audio is scheduled, in milliseconds.
   *
   * `Tone.now()` is `currentTime + lookAhead`, and this engine runs a 0.3s lookAhead, so
   * every transport action lands about 350ms after the call that made it. Anything timed
   * against `performance.now()` instead — MIDI, which is everything outboard — has to
   * wait the same amount or it arrives first. It was arriving first: the hardware
   * bassline led the rack by most of a beat, which reads as the notes landing a column
   * early against the grid.
   *
   * `outputLatency` is in there because that is the gap between the audio graph running
   * and the speaker moving, and MIDI does not have it.
   */
  transportLeadMs(): number {
    return Math.max(0, this.wallClockMsFor(Tone.now() + 0.05) - performance.now());
  }

  /**
   * An audio-context time as a `performance.now()` timestamp at the speakers.
   *
   * The two clocks are the whole problem: Tone schedules in context time with a 0.3s
   * lookahead baked in, MIDI is timestamped in `performance.now()`, and `outputLatency`
   * is the gap between the graph running and the cone moving, which MIDI does not have.
   */
  wallClockMsFor(audioTime: number): number {
    const ctx = Tone.getContext();
    const out = (ctx.rawContext as AudioContext).outputLatency || 0;
    return performance.now() + (audioTime - ctx.currentTime + out) * 1000;
  }

  /** Returns the wall-clock instant the downbeat is audible, for the MIDI clock. */
  async play(instant = false, fromLoopStart = false): Promise<number> {
    await Tone.start();
    await Tone.getContext().resume();
    this.running = true;

    if (this.slots.size === 0) return performance.now();

    const t = Tone.now() + 0.05;
    // Sampled HERE, after the two awaits above. Measuring the lead before the call left
    // the hardware early by however long resuming the context took — which on a first
    // play is not small, and is exactly the bug this whole mechanism exists to fix.
    const downbeatMs = this.wallClockMsFor(t);
    const anySoloed = Array.from(this.slots.values()).some((s) => s.soloed);

    for (const slot of this.slots.values()) {
      if (slot.playing && !fromLoopStart) continue;
      // Phase included: re-anchoring to a bare loopStart would put every slot at relative
      // position 0 and silently discard the displacement.
      if (fromLoopStart) slot.startOffset = slot.loopStart + this.phaseOffsetFor(slot);
      // Muted and non-soloed slots still start, just silently. Running them keeps them on
      // the same grid as everything else, so unmuting or soloing drops them straight in on
      // the beat instead of starting wherever they happened to be parked. Costs a voice and
      // an effects chain per hidden slot, which is the deliberate trade.
      const effectiveMute = slot.muted || (anySoloed && !slot.soloed);
      try { slot.player.stop(); } catch { /* ignore */ }
      slot.player.loopStart = slot.loopStart;
      slot.player.loopEnd = slot.loopEnd;
      slot.player.loop = true;
      slot.startOffset = Math.max(slot.loopStart, Math.min(slot.loopEnd - 0.01, slot.startOffset));
      if (effectiveMute) {
        // Hard to silence, never ramped — a fade-in here would be audible, which is exactly
        // what mute is meant to prevent.
        slot.volume.volume.cancelScheduledValues(t);
        slot.volume.volume.setValueAtTime(-Infinity, t);
        slot.fadeUntil = 0;
        slot.fadeTarget = -Infinity;
      } else if (instant) {
        slot.volume.volume.cancelScheduledValues(t);
        slot.volume.volume.setValueAtTime(
          slot.gain <= MultiEngine.GAIN_FLOOR_DB ? -Infinity : slot.gain,
          t,
        );
        slot.fadeUntil = 0;
        slot.fadeTarget = slot.gain;
      } else {
        MultiEngine.rampVolume(slot, slot.gain, t, MultiEngine.FADE_SEC);
      }
      slot.player.start(t, slot.startOffset);
      slot.startedAt = t;
      slot.playing = true;
      // Re-derive on the next tick, so a slot that was paused rejoins on the rack's grid.
      slot.pulseNextStep = undefined;
    }
    // The patterns count from the downbeat, like everything else in the rack.
    this.pulseAnchorAt = t;
    if (this.isPulsing()) this.startPulseClock();
    return downbeatMs;
  }

  stop(fade = false): void {
    const now = Tone.now();
    for (const slot of this.slots.values()) {
      if (!slot.playing) continue;
      slot.startOffset = this.getSlotPosition(slot.id);
      if (fade) {
        MultiEngine.rampVolume(slot, -60, now, MultiEngine.FADE_SEC, false);
        try { slot.player.stop(now + MultiEngine.FADE_SEC); } catch { /* ignore */ }
      } else {
        try { slot.player.stop(); } catch { /* ignore */ }
      }
      slot.playing = false;
      this.releasePulseVoices(slot, now);
      slot.pulseNextStep = undefined;
    }
    this.running = false;
    this.stopPulseClockIfIdle();
  }

  dispose(): void {
    this._disposed = true;
    if (this.pulseTimer) { clearInterval(this.pulseTimer); this.pulseTimer = null; }
    if (this.throwDebounceTimer) clearTimeout(this.throwDebounceTimer);
    this.stop();
    for (const slot of this.slots.values()) {
      if (slot.throwTimer) clearTimeout(slot.throwTimer);
      if (slot.throwTailTimer) clearTimeout(slot.throwTailTimer);
      slot.player.disconnect();
      slot.player.dispose();
      slot.chain.drive.disconnect(); slot.chain.drive.dispose();
    slot.chain.distortion.disconnect(); slot.chain.distortion.dispose();
    slot.chain.makeup.disconnect(); slot.chain.makeup.dispose();
      slot.chain.eqLo.disconnect(); slot.chain.eqLo.dispose();
      slot.chain.eqMid.disconnect(); slot.chain.eqMid.dispose();
      slot.chain.eqHi.disconnect(); slot.chain.eqHi.dispose();
      slot.chain.phaser.disconnect(); slot.chain.phaser.dispose();
      slot.chain.chorus.disconnect(); slot.chain.chorus.dispose();
      slot.chain.bass.input.disconnect(); slot.chain.bass.input.dispose();
      slot.chain.bass.bassShelf.disconnect(); slot.chain.bass.bassShelf.dispose();
      slot.chain.bass.bassSubFilter.disconnect(); slot.chain.bass.bassSubFilter.dispose();
      slot.chain.bass.bassSubDist.disconnect(); slot.chain.bass.bassSubDist.dispose();
      slot.chain.bass.bassSubGain.disconnect(); slot.chain.bass.bassSubGain.dispose();
      slot.chain.delay.dispose();
      disposeDualReverb(slot.chain.reverbs);
      slot.chain.reverbBypass.disconnect(); slot.chain.reverbBypass.dispose();
      slot.chain.gain.disconnect(); slot.chain.gain.dispose();
      try { slot.springConvolver.disconnect(); } catch { /* ignore */ }
      slot.springWet.disconnect(); slot.springWet.dispose();
      slot.throwReverb.disconnect(); slot.throwReverb.dispose();
      slot.throwDelay.disconnect(); slot.throwDelay.dispose();
      slot.throwFilter.disconnect(); slot.throwFilter.dispose();
      if (slot.chopTimer) { clearInterval(slot.chopTimer); slot.chopTimer = null; }
      if (slot.chopPlayer) { slot.chopPlayer.disconnect(); slot.chopPlayer.dispose(); }
      this.disposePulseNodes(slot);
    slot.mainGate.disconnect(); slot.mainGate.dispose();
      slot.chopGate.disconnect(); slot.chopGate.dispose();
      slot.throwSend.disconnect(); slot.throwSend.dispose();
      slot.volume.disconnect(); slot.volume.dispose();
    }
    this.slots.clear();
    if (this.master) { this.master.disconnect(); this.master.dispose(); this.master = null; }
    if (this.masterLimiter) { this.masterLimiter.disconnect(); this.masterLimiter.dispose(); this.masterLimiter = null; }
    this.running = false;
  }

  /**
   * Where `slot` should start to be in phase with the rest of the rack.
   *
   * Uses another playing slot's progress through its own loop, scaled into this slot's loop
   * length. Exact when the loops are the same musical length — which is what Match Tempos
   * guarantees — and a reasonable approximation otherwise. Null when nothing else is
   * playing, in which case there is no phase to join.
   */
  private matchingLoopPosition(slot: RuntimeSlot): number | null {
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return null;
    for (const [id, other] of this.slots) {
      if (other === slot || !other.playing) continue;
      const otherDur = other.loopEnd - other.loopStart;
      if (otherDur <= 0) continue;
      const pos = this.getSlotPosition(id);
      // Un-phase the peer before reading its progress. The peer is whichever slot happens
      // to be first in the map and may carry its own displacement; without subtracting it
      // every slot joining afterwards inherits that peer's phase as if it were the
      // downbeat, and the rack quietly rotates as a whole.
      const rel = pos - other.loopStart - this.phaseOffsetFor(other);

      // Match the peer's position in BARS, not its fraction of its own loop. The two are
      // the same only when both loops are the same length: a peer 30% through a 4-bar loop
      // is 1.2 bars in, while 30% of a 6-bar loop is 1.8 bars — the joining slot lands 0.6
      // of a bar off the beat, and nothing in the UI says so. Bar lengths come from the UI
      // via setPhaseBarSec (the per-slot grid), so this is the same bar Phase and quantize
      // use. Without them — no tempo anchor, nothing detected — fall back to the fraction,
      // which is still better than starting at the top.
      const otherBar = other.phaseBarSec ?? 0;
      const ownBar = slot.phaseBarSec ?? 0;
      let unphased: number;
      if (otherBar > 0 && ownBar > 0) {
        const barsIn = rel / otherBar;
        const ownLoopBars = loopDur / ownBar;
        // Fold into this slot's own loop length in bars, so a short loop joining a long one
        // lands at the matching point of the bar rather than past its own end.
        const wrapped = ownLoopBars > 0 ? (((barsIn % ownLoopBars) + ownLoopBars) % ownLoopBars) : 0;
        unphased = slot.loopStart + wrapped * ownBar;
      } else {
        const frac = (((rel / otherDur) % 1) + 1) % 1;
        unphased = slot.loopStart + frac * loopDur;
      }
      // Then add this slot's own phase. Phase is a displacement from the shared downbeat, so
      // every path that re-anchors a slot has to re-apply it — joining a running rack
      // included, which is how the per-slot Play button and unmute both reach here.
      return this.wrapIntoLoop(slot, unphased + this.phaseOffsetFor(slot));
    }
    return null;
  }

  /**
   * After a bounds change, fold a running playhead back inside the loop.
   *
   * `updateSlot` writes the player's loop points and deliberately leaves the playhead where
   * it is — a Move must not jump the audio. But quantize can shorten a loop past the current
   * position, and a player whose position sits outside its loop region plays on to the end
   * of the buffer before it ever wraps. Wrapping by whole loop durations is safe for the
   * grid: post-quantize a loop is a whole number of bars, so folding by it preserves the
   * slot's position within the bar exactly.
   *
   * No-op when the playhead is already inside, so Move and Snap stay silent.
   */
  reseatInLoop(id: string, posBefore: number): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    const dur = slot.loopEnd - slot.loopStart;
    if (dur <= 0) return;
    if (posBefore >= slot.loopStart && posBefore < slot.loopEnd) return;
    const wrapped = this.wrapIntoLoop(slot, posBefore);
    slot.startOffset = wrapped;
    slot.seekNonce++;
    // A stopped slot only needs its parked offset corrected; seeking a stopped player throws.
    if (!slot.playing) return;
    const now = Tone.now();
    slot.player.seek(wrapped, now);
    slot.startedAt = now;
  }

  /** Fold an absolute position back inside a slot's loop. */
  private wrapIntoLoop(slot: RuntimeSlot, pos: number): number {
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return slot.loopStart;
    return slot.loopStart + ((((pos - slot.loopStart) % loopDur) + loopDur) % loopDur);
  }

  /**
   * Start any slot that is now audible but still stopped — unmuting into a running rack.
   *
   * It joins at `matchingLoopPosition`, NOT at its own parked `startOffset`. Resuming from
   * where it was parked is what this used to do, and it dropped the slot off the shared
   * downbeat with nothing in the UI to say so; only Play All or Rewind All recovered it.
   * See invariant 26.
   */
  private startSilencedSlots(): void {
    const anySoloed = Array.from(this.slots.values()).some((s) => s.soloed);
    const t = Tone.now() + 0.05;
    for (const slot of this.slots.values()) {
      if (slot.playing) continue;
      if (slot.muted || (anySoloed && !slot.soloed)) continue;
      if (slot.loopEnd - slot.loopStart <= 0) continue;
      try { slot.player.stop(); } catch { /* ignore */ }
      slot.player.loopStart = slot.loopStart;
      slot.player.loopEnd = slot.loopEnd;
      slot.player.loop = true;
      // Land on a peer's current loop position rather than this slot's parked offset, so a
      // slot that missed the group start still joins in phase. Falls back to its own offset
      // when nothing else is running.
      const peer = this.matchingLoopPosition(slot);
      slot.startOffset = peer ?? Math.max(slot.loopStart, Math.min(slot.loopEnd - 0.01, slot.startOffset));
      // Match playSlot's fade-in — recomputeAllVolumes has already jumped this to full gain.
      MultiEngine.rampVolume(slot, slot.gain, t, MultiEngine.FADE_SEC);
      slot.player.start(t, slot.startOffset);
      slot.startedAt = t;
      slot.playing = true;
    }
  }

  private recomputeAllVolumes(fadeSec?: number): void {
    const anySoloed = Array.from(this.slots.values()).some((s) => s.soloed);
    const now = Tone.now();
    for (const slot of this.slots.values()) {
      // A slot fading out is on its way to a scheduled player.stop(). Retargeting its ramp would
      // swell it back up while the player is still running, and it would never stop.
      if (!slot.playing && now < slot.fadeUntil) continue;
      const effectiveMute = slot.muted || (anySoloed && !slot.soloed);
      const targetDb = effectiveMute ? -60 : slot.gain;
      if (now < slot.fadeUntil) {
        // A fade is in flight. Leave it alone unless its destination actually changed —
        // rescheduling an identical ramp restarts it, which is audible as a second fade.
        if (Math.abs(targetDb - slot.fadeTarget) < 0.01) continue;
        const remaining = slot.fadeUntil - now;
        MultiEngine.rampVolume(slot, targetDb, now, remaining, false);
        continue;
      }
      if (fadeSec && fadeSec > 0) {
        // Ramp rather than jump. The player keeps running throughout — a faded mute is a
        // level change, not a stop, so the slot stays on the grid and un-mutes back in phase.
        const cur = slot.volume.volume.value;
        const silentNow = !Number.isFinite(cur) || cur <= MultiEngine.GAIN_FLOOR_DB;
        MultiEngine.rampVolume(slot, targetDb, now, fadeSec, silentNow);
        continue;
      }
      // Writing .value cancels scheduled automation, so only do it once no fade is pending.
      // At the bottom of the knob's range, go to true silence rather than -60 dB's 0.1%.
      slot.volume.volume.value =
        effectiveMute || slot.gain <= MultiEngine.GAIN_FLOOR_DB ? -Infinity : slot.gain;
    }
  }
}

export const multiEngine = new MultiEngine();
