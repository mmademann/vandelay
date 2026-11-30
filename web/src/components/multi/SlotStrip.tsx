import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { cn } from "../../lib/cn";
import { snapLoop, estimateBpm, findHits, snapDelayToTempo, stepDelayDivision, PHASE_DIVISIONS, tempoRelationLabel, TEMPO_RELATIONS, lockingDelays, coincidenceBeats } from "../../lib/loopSnap";
import { multiEngine } from "../../audio/multiEngine";
import type { ChopSettings, MultiSlot } from "../../lib/multiSettings";
import { Knob } from "./Knob";
import {
  saveSlotSettings,
  type MultiPreset,
} from "../../lib/multiSettings";
import { DRY_EFFECTS, type StemName } from "../../audio/dubEngine";
import {
  clearMelody,
  euclid,
  makeFigure,
  makeMelody,
  makePulse,
  rotatedSteps,
  PULSE_CELL_BEATS,
  PULSE_RATES,
  PULSE_RELEASE_MAX,
  PULSE_RESOLUTIONS,
  type PulseResolution,
  type PulseSettings,
} from "../../lib/pulse";
import { EFFECTS_LIMITS } from "../../store";

const STEM_LABELS: Record<StemName, string> = {
  drums: "Drums",
  bass: "Bass",
  vocals: "Vocals",
  other: "Other",
};

const STEM_COLORS: Record<StemName, string> = {
  drums: "bg-orange-500/15 text-orange-400",
  bass: "bg-blue-500/15 text-blue-400",
  vocals: "bg-purple-500/15 text-purple-400",
  other: "bg-emerald-500/15 text-emerald-400",
};

const WAVEFORM_H = 56;
const LOOP_MIN_GAP = 0.05;

// --- Waveform ---

function computePeaks(buffer: AudioBuffer, width: number): { pmin: Float32Array; pmax: Float32Array } {
  const totalSamples = buffer.length;
  const step = totalSamples / width;
  const stride = Math.max(1, Math.floor(step / 64));
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const pmin = new Float32Array(width);
  const pmax = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const start = Math.floor(x * step);
    const end = Math.min(Math.floor((x + 1) * step), totalSamples);
    let lo = 0, hi = 0;
    for (let i = start; i < end; i += stride) {
      let sample = 0;
      for (const ch of channels) sample += ch[i];
      sample /= channels.length;
      if (sample < lo) lo = sample;
      if (sample > hi) hi = sample;
    }
    pmin[x] = lo;
    pmax[x] = hi;
  }
  let peak = 0;
  for (let x = 0; x < width; x++) {
    if (pmax[x] > peak) peak = pmax[x];
    if (-pmin[x] > peak) peak = -pmin[x];
  }
  if (peak > 0) {
    for (let x = 0; x < width; x++) { pmin[x] /= peak; pmax[x] /= peak; }
  }
  return { pmin, pmax };
}

function renderBase(canvas: HTMLCanvasElement, buffer: AudioBuffer): ImageData | null {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.offsetWidth;
  if (w === 0) return null;
  canvas.width = w * dpr;
  canvas.height = WAVEFORM_H * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, WAVEFORM_H);
  const { pmin, pmax } = computePeaks(buffer, w);
  const mid = WAVEFORM_H / 2;
  ctx.fillStyle = "rgba(196, 196, 196, 0.32)";
  for (let x = 0; x < w; x++) {
    const top = mid - pmax[x] * mid;
    const bot = mid - pmin[x] * mid;
    ctx.fillRect(x, top, 1, Math.max(1, bot - top));
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const HANDLE_W = 3;
const HANDLE_TAB = 8;

function renderFrame(
  canvas: HTMLCanvasElement,
  base: ImageData,
  playRatio: number,
  loopStartRatio: number,
  loopEndRatio: number,
) {
  const dpr = window.devicePixelRatio || 1;
  const ctx = canvas.getContext("2d")!;
  ctx.putImageData(base, 0, 0);
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;

  if (loopEndRatio > loopStartRatio) {
    const lx = Math.floor(loopStartRatio * w);
    const rx = Math.floor(loopEndRatio * w);

    // Darken outside regions
    ctx.fillStyle = "rgba(0,0,0,0.45)";
    if (lx > 0) ctx.fillRect(0, 0, lx, h);
    if (rx < w) ctx.fillRect(rx, 0, w - rx, h);

    // Loop region tint
    ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
    ctx.fillRect(lx, 0, rx - lx, h);

    // Handle bars
    ctx.fillStyle = "rgba(226,226,226,0.9)";
    ctx.fillRect(lx, 0, HANDLE_W, h);
    ctx.fillRect(rx - HANDLE_W, 0, HANDLE_W, h);

    // Handle tabs (small rect at top so user can see the grab target)
    ctx.fillStyle = "rgba(245,245,245,1)";
    ctx.fillRect(lx, 0, HANDLE_TAB, HANDLE_W + 1);
    ctx.fillRect(rx - HANDLE_TAB, 0, HANDLE_TAB, HANDLE_W + 1);
    ctx.fillRect(lx, h - HANDLE_W - 1, HANDLE_TAB, HANDLE_W + 1);
    ctx.fillRect(rx - HANDLE_TAB, h - HANDLE_W - 1, HANDLE_TAB, HANDLE_W + 1);
  }

  // Playhead — clamped inside the loop region. A stopped slot keeps its startOffset
  // when the loop handles move, so an unclamped line can sit outside the brackets.
  const clamped =
    loopEndRatio > loopStartRatio
      ? Math.max(loopStartRatio, Math.min(loopEndRatio, playRatio))
      : playRatio;
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  // Keep the full 1px width visible at the right edge rather than half-clipped.
  ctx.fillRect(Math.min(Math.floor(clamped * w), Math.floor(w) - 1), 0, 1, h);
}

function SlotWaveform({
  buffer,
  isPlaying,
  loopStart,
  loopEnd,
  seekRevision,
  getPosition,
  onLoopChange,
  onSeek,
}: {
  buffer: AudioBuffer;
  isPlaying: boolean;
  loopStart: number;
  loopEnd: number;
  seekRevision: number;
  getPosition: () => number;
  onLoopChange: (start: number, end: number) => void;
  onSeek: (time: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const baseRef = useRef<ImageData | null>(null);
  const rafRef = useRef(0);
  const loopStartRef = useRef(loopStart);
  const loopEndRef = useRef(loopEnd);
  const durationRef = useRef(buffer.duration);
  const onLoopChangeRef = useRef(onLoopChange);
  const onSeekRef = useRef(onSeek);
  const getPositionRef = useRef(getPosition);
  loopStartRef.current = loopStart;
  loopEndRef.current = loopEnd;
  durationRef.current = buffer.duration;
  onLoopChangeRef.current = onLoopChange;
  onSeekRef.current = onSeek;
  getPositionRef.current = getPosition;

  function getPlayRatio() {
    const dur = durationRef.current;
    if (dur <= 0) return 0;
    const pos = getPositionRef.current();
    return Math.max(0, Math.min(1, pos / dur));
  }

  function repaint(playRatio?: number) {
    const canvas = canvasRef.current;
    const base = baseRef.current;
    if (!canvas || !base) return;
    const dur = durationRef.current;
    renderFrame(canvas, base, playRatio ?? getPlayRatio(), loopStartRef.current / dur, loopEndRef.current / dur);
  }

  function rebuild() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    baseRef.current = renderBase(canvas, buffer);
    repaint(0);
  }

  useEffect(() => { rebuild(); }, [buffer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => rebuild());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [buffer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    repaint();
  }, [loopStart, loopEnd, seekRevision]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    cancelAnimationFrame(rafRef.current);
    if (!isPlaying) {
      repaint();
      return;
    }
    function tick() {
      repaint();
      rafRef.current = requestAnimationFrame(tick);
    }
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [isPlaying]); // eslint-disable-line react-hooks/exhaustive-deps

  const dragRef = useRef<{ handle: "start" | "end"; startX: number; startVal: number } | null>(null);

  function handlePointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    const dur = durationRef.current;
    const ls = loopStartRef.current;
    const le = loopEndRef.current;
    const distStart = Math.abs(ratio - ls / dur);
    const distEnd = Math.abs(ratio - le / dur);
    const threshold = 12 / rect.width;
    if (distStart < threshold && distStart <= distEnd) {
      dragRef.current = { handle: "start", startX: e.clientX, startVal: ls };
      canvas.setPointerCapture(e.pointerId);
    } else if (distEnd < threshold) {
      dragRef.current = { handle: "end", startX: e.clientX, startVal: le };
      canvas.setPointerCapture(e.pointerId);
    } else {
      // Per-slot seek — does NOT affect other slots
      const seekTime = Math.max(0, Math.min(dur, ratio * dur));
      onSeekRef.current(seekTime);
      repaint(ratio);
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dur = durationRef.current;
    const delta = ((e.clientX - drag.startX) / rect.width) * dur;
    const raw = drag.startVal + delta;
    if (drag.handle === "start") {
      onLoopChangeRef.current(Math.max(0, Math.min(loopEndRef.current - LOOP_MIN_GAP, raw)), loopEndRef.current);
    } else {
      onLoopChangeRef.current(loopStartRef.current, Math.min(dur, Math.max(loopStartRef.current + LOOP_MIN_GAP, raw)));
    }
  }

  function handlePointerUp() { dragRef.current = null; }

  return (
    <canvas
      ref={canvasRef}
      style={{ height: WAVEFORM_H }}
      className="w-full cursor-pointer rounded bg-muted/30"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    />
  );
}

function formatTime(secs: number): string {
  const s = Math.max(0, secs);
  const m = Math.floor(s / 60);
  return `${m}:${Math.floor(s % 60).toString().padStart(2, "0")}`;
}

// --- SlotStrip ---

interface Props {
  slot: MultiSlot;
  title: string;
  buffer: AudioBuffer | null;
  presets: MultiPreset[];
  isReference: boolean;
  hasReference: boolean;
  isMatched: boolean;
  matchedBasePitch: number;
  pitchInterval: 1 | 7 | 12;
  /** Position in the rack, 0-based. Only used to pick this slot's chop key. */
  slotIndex: number;
  chopSettings: ChopSettings;
  onPitchIntervalChange: (n: 1 | 7 | 12) => void;
  onRemove: () => void;
  onChange: (patch: Partial<MultiSlot>) => void;
  onSetReference: () => void;
  onTakeReference: () => void;
  onMatch: () => void;
  /** Tempo anchor — separate from the key anchor; drives stretch, not speed/pitch. */
  isTempoAnchor: boolean;
  hasTempoAnchor: boolean;
  onSetTempoAnchor: () => void;
  onTakeTempoAnchor: () => void;
  onTempoMatch: () => void;
  /** Pick a loop for this slot alone, the way Suggest picks them for the rack. */
  onAutoLoop: () => void;
  /** Apply an explicit stretch ratio (1 = original length). Rebuilds the buffer, so it is
   *  driven from the knob's commit rather than its drag. */
  onStretchChange: (ratio: number) => void;
  /** Length multiple currently applied; 1 = original audio. */
  stretch: number;
  stretching: boolean;
  onSavePreset: (name: string, preset: Omit<MultiPreset, "name">) => void;
  masterSpeed: number;
  /** Detected tempo for this stem, if analysis produced one. Drives Snap Loop. */
  detectedBpm: number | undefined;
  /** Tempo anchor's BPM, when one is set. Snapping to this rather than the slot's own tempo
   *  is what lands every slot on one shared grid. */
  anchorBpm: number | undefined;
  /**
   * The anchor's tempo, supplied even to the anchor slot itself.
   *
   * Separate from anchorBpm because that one is deliberately withheld from the anchor so
   * its Snap uses its own detected tempo. Phase and delay sync still need a bar length,
   * and withholding it there left both dead on the anchor for no reason.
   */
  gridBpm: number | undefined;
  /**
   * The anchor's tempo in the *file's* time domain — supplied to every slot including the
   * anchor. Phase rotates loop start, and loop bounds are buffer positions that playback
   * rate does not move, so it needs the raw tempo rather than gridBpm's heard one.
   */
  rawGridBpm: number | undefined;
  /** True when this slot's stretch no longer agrees with the anchor's current tempo —
   *  usually because the anchor itself changed after this slot was matched. */
  tempoStale: boolean;
  /** Playing at the anchor's tempo right now — true even at a stretch of exactly 1. */
  tempoOnGrid: boolean;
  /** The user's explicit choice, or undefined when Match Tempos is deciding. */
  tempoRelation: number | undefined;
  /** What is actually applied right now — the resolved value, auto or explicit. */
  effectiveRelation: number;
  /** What Match Tempos would pick on its own — undefined until the BPMs are known. */
  autoRelation: number | undefined;
  /** Set the relation, or null to hand the decision back to Match Tempos. */
  onTempoRelationChange: (relation: number | null) => void;
  onDeletePreset: (name: string) => void;
  onApplyPreset: (preset: MultiPreset) => void;
}

export function SlotStrip({ slot, title, buffer, presets, masterSpeed, detectedBpm, anchorBpm, gridBpm, rawGridBpm, tempoStale, tempoOnGrid, tempoRelation, effectiveRelation, autoRelation, onTempoRelationChange, isReference, hasReference, isMatched, matchedBasePitch, pitchInterval, slotIndex, chopSettings, onPitchIntervalChange, onRemove, onChange, onSetReference, onTakeReference, onMatch, isTempoAnchor, hasTempoAnchor, onSetTempoAnchor, onTakeTempoAnchor, onTempoMatch, onAutoLoop, onStretchChange, stretch, stretching, onSavePreset, onDeletePreset, onApplyPreset }: Props) {
  const [presetName, setPresetName] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [chopping, setChopping] = useState(false);

  /**
   * One slice of this slot, in BUFFER seconds.
   *
   * Off rawGridBpm — the anchor's bar measured in this slot's own file timebase — because a
   * chop slices loop positions, and those are buffer offsets that playback rate does not
   * move. This is the same grid Phase, Move and Snap use (invariant 28a); the heard tempo
   * would be wrong here by exactly the playback rate.
   */
  const chopSliceSec = rawGridBpm ? (60 / rawGridBpm) * chopSettings.sliceBeats : null;

  const startChop = useCallback(() => {
    if (!chopSliceSec || !buffer) return;
    multiEngine.startChop(slot.id, chopSliceSec, chopSettings.mode, chopSettings.holdSong);
    setChopping(multiEngine.isChopActive(slot.id));
  }, [chopSliceSec, buffer, slot.id, chopSettings.mode, chopSettings.holdSong]);

  const endChop = useCallback(() => {
    multiEngine.stopChop(slot.id);
    // The engine may be finishing a tap's figure, so ask rather than assume.
    setChopping(multiEngine.isChopActive(slot.id));
  }, [slot.id]);

  /**
   * Hold a number key to chop that slot.
   *
   * Chopping with a mouse button is not playable — the gesture is rhythmic and both hands
   * are usually busy. Slot 1 is "1", and so on. Keydown repeats while a key is held, so the
   * engine's own chopActive guard is what stops a chop restarting sixty times a second.
   */
  useEffect(() => {
    const key = String(slotIndex + 1);
    if (slotIndex > 8) return;
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    function down(e: KeyboardEvent) {
      if (e.key !== key || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      e.preventDefault();
      startChop();
    }
    function up(e: KeyboardEvent) {
      if (e.key !== key) return;
      endChop();
    }
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    // Tabbing away mid-chop never delivers the keyup, and the slot stays muted with no key
    // left to release.
    window.addEventListener("blur", endChop);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", endChop);
    };
  }, [slotIndex, startChop, endChop]);

  // A chop must never outlive the strip, or the slot stays muted with nothing audible and
  // no button left to un-press.
  useEffect(() => () => { multiEngine.stopChop(slot.id); }, [slot.id]);

  const [throwActive, setThrowActive] = useState(false);
  /** A throw waiting for the next hit. Without this the button looks dead for up to 1.2s. */
  const [throwArmed, setThrowArmed] = useState(false);
  const [activePreset, setActivePreset] = useState<string | null>(null);
  const [seekRevision, setSeekRevision] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [presetsPanelOpen, setPresetsPanelOpen] = useState(false);
  const presetsPanelRef = useRef<HTMLDivElement>(null);
  const presetsBtnRef = useRef<HTMLButtonElement>(null);

  // Keep isPlaying and throwActive in sync with engine state
  useEffect(() => {
    const id = setInterval(() => {
      setIsPlaying(multiEngine.isSlotPlaying(slot.id));
      setThrowActive(multiEngine.isThrowActive(slot.id));
      setThrowArmed(multiEngine.throwArmedAt(slot.id) > 0 && !multiEngine.isThrowActive(slot.id));
      // A tap's figure ends on the engine's own clock, so the button cannot light itself
      // down from the pointer event.
      setChopping(multiEngine.isChopActive(slot.id));
      setCurrentTime(multiEngine.getSlotPosition(slot.id));
      // Catches seeks made elsewhere (Rewind All) — a stopped slot has no repaint loop.
      setSeekRevision(multiEngine.getSeekNonce(slot.id));
    }, 100);
    return () => clearInterval(id);
  }, [slot.id]);

  useEffect(() => {
    if (!presetsPanelOpen) return;
    function handleClick(e: MouseEvent) {
      if (
        presetsPanelRef.current && !presetsPanelRef.current.contains(e.target as Node) &&
        presetsBtnRef.current && !presetsBtnRef.current.contains(e.target as Node)
      ) setPresetsPanelOpen(false);
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [presetsPanelOpen]);

  async function handlePlayStop(instant = false) {
    if (isPlaying) {
      multiEngine.stopSlot(slot.id, instant);
      setIsPlaying(false);
    } else {
      await multiEngine.playSlot(slot.id, instant);
      setIsPlaying(true);
    }
  }

  function persistSettings(patch: Partial<MultiSlot>, overridePitchInterval?: 1 | 7 | 12) {
    // Same rule as persistMatchedState: while the buffer is being rebuilt the `stretch`
    // prop is not this slot's real ratio, and saveSlotSettings replaces the whole record —
    // so a write here saves the wrong one and the slot loads flat next time.
    if (stretching) return;
    const merged = { ...slot, ...patch };
    const dur = (buffer?.duration ?? 0) > 0 ? buffer!.duration : 1;
    saveSlotSettings(slot.id, {
      speed: merged.speed,
      pitch: merged.pitch,
      linkPitch: merged.linkPitch,
      gain: merged.gain,
      muted: merged.muted,
      soloed: merged.soloed,
      effects: merged.effects,
      loopStartFrac: merged.loopStart / dur,
      loopEndFrac: merged.loopEnd / dur,
      isMatched,
      matchedBasePitch,
      pitchInterval: overridePitchInterval ?? pitchInterval,
      bypassMasterSpeed: merged.bypassMasterSpeed,
      // saveSlotSettings replaces the whole record; without this every knob turn would
      // wipe the slot's stretch and it would load unstretched after a refresh.
      stretch,
      // saveSlotSettings replaces the whole record, so omitting this here would wipe the
      // slot's chosen relation on the next knob turn.
      tempoRelation,
      phase: merged.phase,
      pulse: merged.pulse,
      // Stored as fractions so a later stretch does not invalidate them.
    });
  }

  /** How many steps are on, so the Euclidean buttons can show which figure is loaded. */
  const pulseHitCount = useMemo(
    () => (slot.pulse?.steps ?? []).filter((s) => s.on).length,
    [slot.pulse],
  );

  function update(patch: Partial<MultiSlot>, opts?: { carryPlayhead?: boolean; fadeSec?: number }) {
    multiEngine.updateSlot(slot.id, patch, opts);
    onChange(patch);
    persistSettings(patch);
    if (patch.speed !== undefined || patch.pitch !== undefined || patch.linkPitch !== undefined) {
      setActivePreset(null);
    }
  }

  /**
   * Patch the pattern.
   *
   * Goes through update(), not onChange(), so the engine, the React state and localStorage
   * all move together — the engine is what actually schedules the steps, and a pattern that
   * only reached state would show in the lane and play nothing.
   */
  /**
   * Re-spread the figure at a new hit count, keeping its grid.
   *
   * Euclidean rather than adding a step wherever there is room: the whole value of these
   * figures is that the hits are as evenly spaced as the grid allows, and inserting one by
   * hand breaks that for every count after it.
   */
  function setPulseHits(k: number) {
    if (!slot.pulse) return;
    const n = slot.pulse.steps.length;
    const want = Math.max(0, Math.min(n, Math.round(k)));
    setPulse({
      steps: euclid(want, n).map((on) => ({ on, mode: "hit" as const, level: 1, lengthSteps: 1 })),
    });
  }

  /**
   * Resize the loop to a whole number of BEATS of the anchor's bar.
   *
   * Beats, not bars, and odd counts allowed: a three-beat loop against a four-beat one at
   * the same tempo slides apart and meets again after twelve. That is the phasing those
   * records are built on, and unlike the 3:4 tempo relation it resamples nothing — both
   * slots play at their natural speed and simply disagree about where the bar ends.
   *
   * Off rawGridBpm, the anchor's bar in THIS slot's file timebase (invariant 28a): loop
   * bounds are buffer positions, so a beat measured in heard time would be wrong by exactly
   * the playback rate.
   */
  function setCellBeats(beats: number) {
    if (!rawGridBpm || !buffer) return;
    const beatSec = 60 / rawGridBpm;
    const end = Math.min(buffer.duration, slot.loopStart + beats * beatSec);
    if (!(end > slot.loopStart + 0.05)) return;
    update({ loopEnd: end });
  }

  function setPulse(patch: Partial<PulseSettings>) {
    if (!slot.pulse) return;
    update({ pulse: { ...slot.pulse, ...patch } });
  }

  function updateEffect(patch: Partial<MultiSlot["effects"]>) {
    const effects = { ...slot.effects, ...patch };
    multiEngine.updateSlot(slot.id, { effects });
    onChange({ effects });
    persistSettings({ effects });
    setActivePreset(null);
  }

  function handleReset() {
    // DRY_EFFECTS covers every field now, so no knob is patched on by hand here — that is
    // how the EQ and the sweep filter came to survive a Reset. slot gain is separate from
    // effects.gain: 0 dB on the slot's volume, unity inside the chain.
    const patch = { effects: { ...DRY_EFFECTS }, speed: 1, pitch: 0, linkPitch: true, gain: 0 };
    multiEngine.updateSlot(slot.id, patch);
    onChange(patch);
    persistSettings(patch);
    setActivePreset(null);
  }

  function applyPreset(preset: MultiPreset) {
    onApplyPreset(preset);
    setActivePreset(preset.name);
  }

  /**
   * Is this slot playing at the anchor's tempo?
   *
   * `tempoOnGrid` is the real answer and comes from the page, which knows both tempos. The
   * stretch test behind it is only a fallback for the moment before the anchor's BPM is
   * known — on its own it got the easiest case wrong, because a slot that already agrees
   * with the anchor matches at a ratio of exactly 1 and so looked permanently unmatched.
   */
  const isTempoMatched = !isTempoAnchor && (tempoOnGrid || Math.abs(stretch - 1) > 0.005);

  /**
   * Knob position while dragging. The applied stretch only changes on release — rebuilding
   * the buffer per frame would be both far too slow and audibly destructive — so the knob
   * needs its own value to follow the pointer in the meantime.
   */
  // Delay syncs to the anchor's grid when one exists, so every slot's echoes agree; without
  // an anchor it falls back to this slot's own tempo rather than going unsynced.
  /**
   * Two tempos, because the features live in different time domains.
   *
   * `delayBpm` is the tempo you *hear* — a delay echo happens in real time, so at Speed
   * 0.7 an eighth note is 340ms, not the 238ms the raw file implies.
   *
   * `phaseBpm` is the tempo *in the file* — Phase and Move both work in buffer seconds, and
   * playback rate does not move buffer positions. Using the heard tempo here would misplace
   * every offset by the speed factor.
   */
  const delayBpm = gridBpm ?? anchorBpm ?? detectedBpm;
  // rawGridBpm, not anchorBpm: the latter is withheld from the anchor slot so its Snap uses
  // its own tempo, and reading it here left Phase disabled on the anchor whenever its BPM
  // had not been detected.
  const phaseBpm = rawGridBpm ?? detectedBpm;
  /** Division the current delay time sits on, when synced. Null at zero — a delay of 0 is
   *  "off", not a musical value, and snapping it would make it impossible to turn off. */
  const delaySync = slot.effects.delayTime > 0.001
    ? snapDelayToTempo(slot.effects.delayTime, delayBpm, EFFECTS_LIMITS.delayTime.max)
    : null;

  /**
   * Keep a tempo-synced delay on the grid when the tempo moves underneath it.
   *
   * delayTime is stored in seconds, so it silently stops being the division it claims to
   * be as soon as the anchor's tempo changes — the readout would still say "1/8" while the
   * echoes drifted off the beat. Re-derive from the division the value currently sits on.
   *
   * Only corrects values already close to a division: a deliberately free delay (set
   * before any tempo was known) should not be yanked onto a grid it never belonged to.
   */
  // Settled value of delayBpm. Master speed and Speed both move it continuously while a
  // knob is dragged; re-deriving delayTime on each frame is both wasteful and audible.
  const [debouncedDelayBpm, setDebouncedDelayBpm] = useState<number | undefined>(delayBpm);
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedDelayBpm(delayBpm), 400);
    return () => window.clearTimeout(t);
  }, [delayBpm]);

  const lastSyncedBpmRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    // Heard tempo: the delay node sits after the player and its time is wall-clock, so
    // playbackRate does not scale it — at Speed 0.7 a musical eighth really is 340ms.
    const syncBpm = delayBpm;
    if (!syncBpm || slot.effects.delayTime <= 0.001) {
      lastSyncedBpmRef.current = syncBpm;
      return;
    }
    const prev = lastSyncedBpmRef.current;
    lastSyncedBpmRef.current = syncBpm;
    if (prev === undefined || Math.abs(prev - syncBpm) < 0.01) return;

    // Which division was this at the OLD tempo? That is the musical intent to preserve.
    const atOld = snapDelayToTempo(slot.effects.delayTime, prev, EFFECTS_LIMITS.delayTime.max);
    if (!atOld) return;
    // Off-grid by more than a few ms means it was never synced; leave it alone.
    if (Math.abs(atOld.seconds - slot.effects.delayTime) > 0.005) return;

    const retimed = (atOld.beats * 60) / syncBpm;
    if (retimed > EFFECTS_LIMITS.delayTime.max) return;
    if (Math.abs(retimed - slot.effects.delayTime) < 0.001) return;
    updateEffect({ delayTime: retimed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Debounced by the caller below rather than firing on every delayBpm change: dragging
    // the master slider moves it every frame, and rewriting delayTime per frame was
    // audible as the delay warbling.
  }, [debouncedDelayBpm]);

  /**
   * Move this slot's loop to a new phase against the anchor's bar.
   *
   * Always computed from the un-phased base loop rather than the current one, so switching
   * ⅛ → ¼ → ½ lands where each says instead of accumulating three offsets.
   */
  /**
   * Shift *when* this slot lands against the anchor, without touching what it loops.
   *
   * Two distinct controls, deliberately: **Move** changes which part of the track is looped
   * (the region slides); **Phase** keeps the region exactly where it is and displaces the
   * timing — the equivalent of Ableton's track delay, or nudging a deck by hand. Phase used
   * to move the loop bounds too, which made it a duplicate of Move with extra bookkeeping.
   *
   * Because only the playhead moves, the offset is stored on the slot and re-applied after a
   * reload: loop bounds persist naturally, a read position does not.
   */
  function applyPhase(next: number) {
    if (!buffer || !phaseBpm) return;
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return;

    const barSec = (60 / phaseBpm) * 4;
    // Move by the DIFFERENCE from the current phase, so switching 1/8 -> 1/4 -> 1/2 lands
    // where each says instead of accumulating three offsets. The delta is computed from
    // UNWRAPPED offsets — wrapping each side first makes a sequence of moves fail to sum
    // correctly on loops shorter than a bar. nudgeSlot wraps the final position.
    const delta = (next - (slot.phase ?? 0)) * barSec;

    update({ phase: next });

    if (Math.abs(delta) > 1e-6) {
      multiEngine.nudgeSlot(slot.id, delta);
      setSeekRevision(multiEngine.getSeekNonce(slot.id));
    }
  }

  /**
   * Slide the whole loop region earlier or later by a musical amount, keeping its length.
   *
   * The counterpart to Phase: this changes *what* is looped, Phase changes *when* it lands.
   * A quarter bar is the finest musically useful step; repeat-click to go further.
   */
  function moveLoop(bars: number) {
    if (!buffer || !phaseBpm) return;
    const barSec = (60 / phaseBpm) * 4;
    const loopDur = slot.loopEnd - slot.loopStart;
    if (loopDur <= 0) return;

    // Clamp rather than wrap: sliding the region is a deliberate placement, and wrapping it
    // to the far end of the track would be surprising.
    const nextStart = Math.max(0, Math.min(slot.loopStart + bars * barSec, buffer.duration - loopDur));
    if (Math.abs(nextStart - slot.loopStart) < 1e-6) return;

    // Move means "the region and what is playing move together", which the engine now takes
    // as an argument rather than as a follow-up nudge each caller had to remember.
    update({ loopStart: nextStart, loopEnd: nextStart + loopDur }, { carryPlayhead: true });
    setSeekRevision(multiEngine.getSeekNonce(slot.id));
  }

  // The engine applies the phase offset on every re-anchor (rewind, Play All), but it has
  // no view of the tempo grid — push the current bar length down whenever it changes.
  useEffect(() => {
    multiEngine.setPhaseBarSec(slot.id, phaseBpm ? (60 / phaseBpm) * 4 : 0);
  }, [slot.id, phaseBpm]);

  /**
   * Percussive hit times, handed to the engine so Throw can land on one instead of firing
   * the instant the button is pressed.
   *
   * Recomputed only when the audio or the loop changes — it is a full pass over the region,
   * so it has no business anywhere near a render or the 100ms engine poll.
   */
  useEffect(() => {
    if (!buffer) return;
    multiEngine.setHits(slot.id, findHits(buffer, slot.loopStart, slot.loopEnd));
  }, [buffer, slot.loopStart, slot.loopEnd, slot.id]);

  // Phase is stored as a fraction but driven by a stepped knob, so the UI works in ladder
  // indices. Nearest rather than exact: a restored slot can hold a fraction that predates
  // the current ladder.
  const phaseIdx = PHASE_DIVISIONS.reduce(
    (best, d, i) =>
      Math.abs(d.fraction - (slot.phase ?? 0)) < Math.abs(PHASE_DIVISIONS[best].fraction - (slot.phase ?? 0))
        ? i
        : best,
    0,
  );
  const [pendingPhaseIdx, setPendingPhaseIdx] = useState<number | null>(null);
  // Drop the drag position once the prop catches up, so Match Tempos or a session load is
  // not masked by a stale one.
  useEffect(() => { setPendingPhaseIdx(null); }, [slot.phase]);
  const shownPhaseIdx = pendingPhaseIdx ?? phaseIdx;

  /**
   * Tempo/delay pairs that land on both beat grids at once — the "clicks in" combinations.
   *
   * Every relation locks to the anchor after a stretch; what differs is how often the two
   * beat grids meet and how fine a pulse they share. A delay set to that shared pulse is
   * heard as part of the rack rather than beside it, which is not something you can find by
   * turning two knobs independently — the pair has to be chosen together, and the answer
   * changes with every anchor and every slot.
   *
   * The delay offered is the COARSEST locking value that fits the delay's 4s ceiling;
   * everything below it in `lockingDelays` also locks, so this is a starting point rather
   * than the only answer.
   */
  /**
   * The rows of the tempo control: every relation on the ladder, each carrying the tempo it
   * produces, how far the audio is stretched to get there, and — where one exists — the delay
   * that lands on a pulse both this slot's beat grid and the anchor's divide evenly.
   *
   * The whole ladder, not just the rows with a delay: this one control replaced a separate
   * relation picker, so filtering any relation out here would make it unreachable.
   */
  const tempoRows = useMemo(() => {
    if (!gridBpm) return [];
    const beatSec = 60 / gridBpm;
    return TEMPO_RELATIONS.map((r) => {
      const fits = lockingDelays(r.value).filter((b) => b * beatSec <= EFFECTS_LIMITS.delayTime.max);
      // Longest that fits: the slowest echo still welded to both grids, which is the one you
      // can actually hear as a rhythm rather than as a thickening.
      const tick = fits.length > 0 ? Math.max(...fits) : undefined;
      return {
        value: r.value,
        name: r.name,
        gridSafe: r.gridSafe,
        bpm: gridBpm * r.value,
        tickBeats: tick,
        delaySec: tick !== undefined ? tick * beatSec : undefined,
        meets: coincidenceBeats(r.value),
        // Derived from the current stretch rather than from BPM: stretch is inversely
        // proportional to the relation, so this needs no tempo at all and cannot drift out
        // of step with the knob below.
        // Only meaningful once the slot is matched. The figure is derived purely from the
        // relation — current stretch x (current relation / this row's) — which on an
        // unmatched slot is 1 x (1/1), so every row claimed a tidy 100% / 200% / 50%
        // however far apart the two tempos actually are. Matching might really need 118%.
        // The old relation picker was gated to matched slots for exactly this reason; this
        // one is deliberately offered earlier, so the number has to withdraw instead.
        stretchPct: isTempoMatched && stretch > 0 && effectiveRelation > 0
          ? Math.round(stretch * (effectiveRelation / r.value) * 100)
          : null,
      };
    });
  }, [gridBpm, stretch, effectiveRelation, isTempoMatched]);

  /**
   * The sweet spot currently in force, if any — both halves have to match.
   *
   * Derived, never stored: it is exactly "this slot's relation and delay are the pair from
   * that row", and both of those already persist (tempoRelation in MultiSlotSavedSettings
   * and the session snapshot, delayTime with the rest of the effects). Storing a third copy
   * would give the rack a way to disagree with itself — a slot reloading as "on a sweet
   * spot" while its delay had been moved off it.
   *
   * Both halves are required because they are separately adjustable afterwards, which is the
   * point: pick a row, then move the delay or the relation and the row stops applying.
   */
  /** The row the slot is currently on, for the placeholder label. */
  const currentRow = tempoRows.find((r) => Math.abs(r.value - effectiveRelation) < 1e-6);

  const activeCombo = tempoRows.find(
    (c) =>
      c.delaySec !== undefined &&
      Math.abs(c.value - effectiveRelation) < 1e-6 &&
      Math.abs(c.delaySec - slot.effects.delayTime) < 0.002,
  );

  const [pendingStretch, setPendingStretch] = useState<number | null>(null);
  // Drop the pending value once the prop catches up, so external changes (Match Tempos,
  // session load) are not masked by a stale drag position.
  useEffect(() => { setPendingStretch(null); }, [stretch]);
  const shownStretch = pendingStretch ?? stretch;
  /** What the last snap did. Persists so the loop's bar count stays readable, and is
      cleared when the loop moves — a stale "2 bars" over a dragged region would lie.
      `detail` is the full explanation, surfaced on hover so the inline note stays short. */
  const [snapNote, setSnapNote] = useState<{ text: string; detail: string; ok: boolean } | null>(null);
  /** Loop bounds the note was computed for, so an unrelated re-render doesn't clear it. */
  const snapBoundsRef = useRef<{ start: number; end: number } | null>(null);

  useEffect(() => {
    const b = snapBoundsRef.current;
    if (!b) return;
    // Sub-ms tolerance: the note is only invalidated by a real edit, not float noise.
    if (Math.abs(slot.loopStart - b.start) > 1e-4 || Math.abs(slot.loopEnd - b.end) > 1e-4) {
      snapBoundsRef.current = null;
      setSnapNote(null);
    }
  }, [slot.loopStart, slot.loopEnd]);

  function handleSnapLoop() {
    if (!buffer) return;
    // Fall back to measuring the buffer directly. Essentia's cached BPM is often missing
    // — unpitched stems used to fail key detection and lose their tempo with it — and the
    // snap is useless without one, so don't depend on the cache being populated.
    // Anchor's grid wins: two slots each snapped to their own detected tempo are both
    // "snapped" and still drift apart. Falls back to this slot's own tempo with no anchor.
    //
    // rawGridBpm, not anchorBpm: Snap rounds loop bounds, which are buffer positions, so it
    // needs the anchor's bar measured in THIS slot's file seconds — the same per-slot grid
    // quantize rounds to (MultiPage.anchorBarGridBpm). The anchor's raw tempo is only that
    // bar for a slot playing at the anchor's rate; anywhere else Snap and Match Tempos
    // disagreed about what "a bar" is. On the anchor itself the two are equal, so its Snap
    // still uses its own tempo, which is what withholding anchorBpm was protecting.
    const bpm = rawGridBpm ?? detectedBpm ?? estimateBpm(buffer);
    const r = snapLoop(buffer, slot.loopStart, slot.loopEnd, bpm);
    update({ loopStart: r.loopStart, loopEnd: r.loopEnd });
    // Remember what the note describes; the effect above clears it if the loop moves off this.
    snapBoundsRef.current = { start: r.loopStart, end: r.loopEnd };

    if (r.mode === "grid") {
      // Sub-bar regions round to beats; reporting those as a fraction of a bar
      // ("0.25 bars") reads as a bug rather than as one beat.
      const n = r.bars ?? r.beats!;
      const unit = r.bars !== undefined ? "bar" : "beat";
      const plural = `${n} ${unit}${n === 1 ? "" : "s"}`;
      setSnapNote({
        text: `${plural} · ${Math.round(bpm!)} bpm`,
        detail: `Loop is now exactly ${plural} at ${Math.round(bpm!)} bpm, with both ends on zero crossings.`,
        ok: true,
      });
      return;
    }

    // Every fallback still de-clicked the loop; say what was skipped and why.
    const detail = {
      "no-tempo":
        "No steady tempo found in this audio, so the loop length was left as you set it. Ends were aligned to zero crossings to remove clicks — the loop may still drift against the beat.",
      "no-room":
        "Not enough audio after the loop start to fit a whole bar. Move the start earlier, then snap again. Ends were aligned to zero crossings.",
      "too-short":
        "Loop region is shorter than half a beat, so there is no bar or beat to round to. Ends were aligned to zero crossings.",
    }[r.reason ?? "no-tempo"];

    const label = { "no-tempo": "no tempo", "no-room": "no room", "too-short": "too short" }[
      r.reason ?? "no-tempo"
    ];

    setSnapNote({ text: `${label} · de-clicked`, detail, ok: false });
  }

  function handleSavePreset(e: React.FormEvent) {
    e.preventDefault();
    const name = presetName.trim();
    if (!name) return;
    onSavePreset(name, {
      effects: slot.effects,
      speed: slot.speed,
      pitch: slot.pitch,
      linkPitch: slot.linkPitch,
      gain: slot.gain,
    });
    setActivePreset(name);
    setPresetName("");
  }

  return (
    <div className={cn(
      // `group`: the take-anchor button reveals on hovering the slot, not itself — a
      // control you cannot see until you hover the exact spot is one you never find.
      "group flex flex-col gap-2 rounded-md border bg-muted/60 p-3 transition",
      slot.muted && "opacity-40",
      isReference ? "border-accent/60 ring-1 ring-accent/20 bg-accent/5" : "border-border",
    )}>
      {/* Header: two rows — title row + controls row */}
      <div className="flex flex-col gap-1.5">
        {/* Row 1: stem label + title + remove */}
        <div className="flex items-center gap-2 min-w-0">
          <span className={cn("shrink-0 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider",
            slot.stemName ? STEM_COLORS[slot.stemName as StemName] : "bg-zinc-500/15 text-zinc-400"
          )}>
            {slot.stemName ? STEM_LABELS[slot.stemName as StemName] : "Track"}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/86">{title}</span>
          <button type="button" onClick={onRemove}
            className="shrink-0 text-foreground/36 transition hover:text-red-400 text-sm px-1"
            aria-label="Remove slot" title="Remove slot">🗑</button>
        </div>
        {/* Row 2: playback controls + key/match badges — wraps on narrow slots */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {isPlaying ? (
            /* Split control: left half stops at once, right half fades out over 10s. */
            <div className={cn("flex items-stretch overflow-hidden rounded", !buffer && "opacity-30")}>
              <button type="button" onClick={() => handlePlayStop(true)} disabled={!buffer}
                title="Pause immediately"
                className={cn("px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
                  "bg-accent/25 text-accent hover:bg-accent/35",
                  !buffer && "cursor-not-allowed")}>
                ⏸ Pause
              </button>
              <button type="button" onClick={() => handlePlayStop(false)} disabled={!buffer}
                title="Pause with fade-out"
                className={cn("border-l border-background/40 px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
                  "bg-accent/25 text-accent hover:bg-accent/35",
                  !buffer && "cursor-not-allowed")}>
                Fade
              </button>
            </div>
          ) : (
            /* Split control: left half starts at full gain, right half fades in over 10s. */
            <div className={cn("flex items-stretch overflow-hidden rounded", !buffer && "opacity-30")}>
              <button type="button" onClick={() => handlePlayStop(true)} disabled={!buffer}
                title="Play immediately"
                className={cn("px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
                  "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted",
                  !buffer && "cursor-not-allowed")}>
                ▶ Play
              </button>
              <button type="button" onClick={() => handlePlayStop(false)} disabled={!buffer}
                title="Play with fade-in"
                className={cn("border-l border-background/40 px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
                  "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted",
                  !buffer && "cursor-not-allowed")}>
                Fade
              </button>
            </div>
          )}
          <button type="button" onClick={() => {
              // Engine's loopStart, not the prop: the prop is a render behind after a Move
              // or Snap, so rewinding seeked to the previous loop position and the audio
              // sounded as though the move had not happened.
              // startPositionFor, not getLoopStart: rewinding to a bare loop start would
              // drop this slot's phase displacement.
              multiEngine.seekSlot(slot.id, multiEngine.startPositionFor(slot.id));
              setSeekRevision(multiEngine.getSeekNonce(slot.id));
            }} disabled={!buffer}
            className={cn("rounded px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted",
              !buffer && "opacity-30 cursor-not-allowed")}
            title="Rewind to loop start">
            ⏮
          </button>
          <button type="button" onClick={() => update({ soloed: !slot.soloed })}
            className={cn("rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
              slot.soloed ? "bg-yellow-500/25 text-yellow-400 ring-1 ring-yellow-500/40" : "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted")}>
            ✦ Solo
          </button>
          {/* Split control, same shape as the transport's Play All: left half is instant,
              right half ramps over the transport's fade length. Muting never stops the
              player, so a faded mute stays on the grid and fades back in still in phase. */}
          <span className={cn("flex items-center overflow-hidden rounded",
            slot.muted ? "ring-1 ring-red-500/40" : "")}>
            <button type="button" onClick={() => update({ muted: !slot.muted })}
              className={cn("px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
                slot.muted ? "bg-red-500/25 text-red-400" : "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted")}>
              {slot.muted ? "✕ Muted" : "◎ Mute"}
            </button>
            <button type="button"
              onClick={() => update({ muted: !slot.muted }, { fadeSec: multiEngine.fadeSeconds() })}
              title={slot.muted ? `Fade in over ${multiEngine.fadeSeconds()}s` : `Fade out over ${multiEngine.fadeSeconds()}s`}
              className={cn("border-l px-2 py-1 text-[10px] font-bold uppercase tracking-wide transition",
                slot.muted
                  ? "border-red-500/30 bg-red-500/15 text-red-400/70 hover:text-red-300"
                  : "border-border/55 bg-muted/60 text-foreground/54 hover:text-foreground hover:bg-muted")}>
              Fade
            </button>
          </span>
          <button type="button" onClick={() => multiEngine.throwSlot(slot.id)} disabled={!buffer}
            className={cn("rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
              throwActive
                ? "bg-foreground/20 text-foreground ring-1 ring-foreground/60"
                // Armed: fired, waiting for the hit. Dimmer and pulsing rather than lit, so
                // the two states are not mistaken for each other.
                : throwArmed
                  ? "bg-foreground/10 text-foreground/86 ring-1 ring-foreground/30 animate-pulse"
                  : "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted",
              !buffer && "opacity-30 cursor-not-allowed")}
            title="Throw — tape echo burst + spring reverb. Waits for the next percussive hit so it lands on the beat rather than on the click.">
            {throwArmed ? "↯ Waiting…" : "↯ Throw"}
          </button>
          {/* Momentary, like Throw — held, not toggled. A chop is a gesture you play, and a
              latched one is just a broken loop you have to remember to switch off. */}
          <button type="button"
            onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); startChop(); }}
            onPointerUp={endChop}
            onPointerCancel={endChop}
            disabled={!buffer || !chopSliceSec}
            className={cn("select-none rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
              chopping
                ? "bg-amber-500/25 text-amber-300 ring-1 ring-amber-400/50"
                : "bg-muted/80 text-foreground/70 hover:text-amber-300 hover:bg-muted",
              (!buffer || !chopSliceSec) && "opacity-30 cursor-not-allowed")}
            title={chopSliceSec
              ? `Chop — hold to replay a ${chopSettings.sliceBeats} beat slice over and over. Key ${slotIndex + 1}. Not an echo: the slot itself repeats, and it picks up exactly where it should on release.`
              : "Chop needs a tempo — set a tempo anchor or wait for detection"}>
            ✂ Chop
          </button>
          {/* Not momentary, unlike Throw and Chop beside it: a pattern is stored data, so it
              latches, saves with the session and renders in an export. The two gestures next
              to it cannot do any of that, which is the whole reason this exists. */}
          <button type="button"
            onClick={() => {
              if (slot.pulse?.on) { update({ pulse: undefined }); return; }
              /**
               * Match first, then pattern. Keys, then tempos — the only order that holds.
               *
               * A pattern is steps of the ANCHOR's bar, so putting one on a stem that has
               * not been matched gives you a figure counted in a bar this stem does not
               * play. You would hear it as the pulse being out of time with the rack, and
               * the fix would be two other buttons nobody told you to press. Pressing them
               * here costs nothing when the slot is already matched: both handlers no-op.
               */
              // A stem added by hand loops its whole file, and a pattern over four minutes
              // of audio is a wash with holes in it rather than a figure. Only when the loop
              // IS the whole file — a loop you chose yourself is never overwritten.
              const whole = buffer && slot.loopStart <= 0.01
                && slot.loopEnd >= buffer.duration - 0.01;
              if (whole) onAutoLoop();
              if (hasReference && !isReference && !isMatched) onMatch();
              if (hasTempoAnchor && !isTempoAnchor) onTempoMatch();
              update({ pulse: makePulse({ stepsPerBar: 16, k: 5, n: 16 }) });
            }}
            disabled={!buffer}
            className={cn("rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
              slot.pulse?.on
                ? "bg-sky-500/25 text-sky-300 ring-1 ring-sky-400/50"
                : "bg-muted/80 text-foreground/70 hover:text-sky-300 hover:bg-muted",
              !buffer && "opacity-30 cursor-not-allowed")}
            title="Pulse — re-attacks this stem on the grid, so a sustained part becomes a rhythmic one. Matches its key and tempo to the rack first if they are not already. Runs by itself; no holding.">
            ↯ Pulse
          </button>
          <button type="button"
            onClick={() => update({
              // Linked pitch so the slowdown drags pitch with it — the screwed sound.
              speed: 0.75,
              linkPitch: true,
              effects: { ...slot.effects, reverbWet: 0.4, reverbDecay: 4 },
            })}
            className="rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted"
            title="Screw — 75% speed (linked pitch) + reverb">
            ☾ Screw
          </button>
          <button type="button" onClick={handleSnapLoop} disabled={!buffer}
            className={cn("rounded px-2 py-1 text-xs font-bold uppercase tracking-wide transition",
              "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted",
              !buffer && "opacity-30 cursor-not-allowed")}
            title={rawGridBpm
              ? `Snap loop to whole bars at ${Math.round(rawGridBpm)} BPM — the tempo anchor's grid in this slot's timebase — then to zero crossings`
              : detectedBpm
              ? `Snap loop to whole bars at ${Math.round(detectedBpm)} BPM (this slot's own tempo), then to zero crossings`
              : "Snap loop to whole bars (tempo measured from the audio), then to zero crossings"}>
            ⇥ Snap
          </button>
          {/* Slide the loop region itself. Phase moves playback; this moves which part of
              the track is looped. A quarter bar is the finest musically useful step and
              matches Phase's 1/4, so the two controls read as a pair — repeat-click to go
              further rather than offering a row of coarser jumps. */}
          <span className="flex items-center overflow-hidden rounded border border-border/65 bg-muted/40">
            <span className="px-1.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-foreground/48">
              Move
            </span>
            {([-0.25, 0.25] as const).map((b) => (
              <button
                key={b}
                type="button"
                disabled={!buffer || !phaseBpm}
                onClick={() => moveLoop(b)}
                title={
                  !phaseBpm
                    ? "Needs a tempo — set a tempo anchor, or let this slot's BPM be detected"
                    : `Move the loop region 1/4 bar ${b < 0 ? "earlier" : "later"} — same length, different part of the track`
                }
                className={cn(
                  "border-l border-border/55 px-1.5 py-1 text-[10px] font-semibold leading-none transition tabular-nums",
                  !buffer || !phaseBpm
                    ? "text-foreground/30 cursor-not-allowed"
                    : "text-foreground/65 hover:text-foreground hover:bg-muted/60",
                )}
              >
                {b < 0 ? "◀ 1/4" : "1/4 ▶"}
              </button>
            ))}
          </span>
          {snapNote && (
            <span
              title={snapNote.detail}
              className={cn(
                "cursor-help self-center text-[9px] uppercase tracking-wide",
                snapNote.ok ? "text-accent/70" : "text-amber-400/80",
              )}
            >
              {snapNote.text}
            </span>
          )}
          {/* Take the anchor, without disturbing anything.
              Once an anchor exists, every other slot's button becomes Match Tempo, so there
              was no way to move the anchor except unpinning the current one first — which
              resets it to its own tempo and restretches the whole rack. A matched slot is
              already playing at the rack's tempo, so handing it the anchor costs nothing.
              Only shown when that is true; an unmatched slot still goes through the
              destructive path, because there it really is a new tempo. */}
          {!isTempoAnchor && hasTempoAnchor && isTempoMatched && !tempoStale && (
            <button
              type="button"
              onClick={onTakeTempoAnchor}
              disabled={stretching || !buffer}
              title="Make this the tempo anchor. It is already at the rack's tempo, so nothing else moves."
              className={cn(
                // Spelled out and always visible. A bare anchor glyph that appeared only on
                // hover was never found — the two anchors already have labelled buttons, so
                // an unlabelled icon beside them reads as decoration.
                "shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                "border-orange-400/25 bg-orange-500/5 text-orange-300/60 hover:border-orange-400/60 hover:text-orange-300",
                (stretching || !buffer) && "opacity-30 cursor-not-allowed",
              )}
            >⚓ Make Tempo Anchor</button>
          )}

          {/* Everything about TEMPO, grouped for the same reason as the key cluster
              below: the row should break between the two subjects, not inside one. */}
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Tempo anchor — same state-driven shape as the key anchor, but drives
                time stretch instead of speed/pitch, so both can be active on one slot. */}
            <button
              type="button"
              onClick={isTempoAnchor || !hasTempoAnchor ? onSetTempoAnchor : onTempoMatch}
              disabled={stretching || !buffer}
              title={
                isTempoAnchor
                  ? "This slot is the tempo anchor — click to unpin"
                  : !hasTempoAnchor
                    ? "Set as the tempo anchor"
                    : tempoStale
                      ? "Out of sync with the tempo anchor — the anchor's tempo changed after this slot was matched. Click to re-match."
                      : isTempoMatched
                        ? `Tempo matched at ${tempoRelationLabel(effectiveRelation)} (${Math.round(stretch * 100)}% stretch) — click to re-match`
                        : "Match to the tempo anchor (pitch unchanged)"
              }
              className={cn(
                "shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                stretching && "opacity-60",
                !buffer && "opacity-30 cursor-not-allowed",
                isTempoAnchor
                  ? "border-orange-400/50 bg-orange-500/20 text-orange-300"
                  : tempoStale
                    ? "border-amber-400/60 bg-amber-500/20 text-amber-300 animate-pulse"
                    : isTempoMatched
                      ? "border-orange-400/30 bg-orange-500/10 text-orange-300/70 hover:bg-orange-500/20 hover:text-orange-300"
                      : "border-border/75 bg-muted/60 text-foreground/60 hover:border-orange-400/40 hover:text-orange-300",
              )}
            >
              {stretching
                ? "Stretching…"
                : isTempoAnchor
                  ? "⚓ Tempo Anchor"
                  : !hasTempoAnchor
                    ? "Set Tempo Anchor"
                    : tempoStale
                      ? "↻ Re-match Tempo"
                      : isTempoMatched
                        ? effectiveRelation === 1
                          ? "Tempo Matched \u21bb"
                          : `Tempo ${tempoRelationLabel(effectiveRelation)} \u21bb`
                        : "Match Tempo"}
            </button>

            {/* One tempo control: how fast this slot runs against the anchor, and — when it
                applies — the delay that goes with it.

                This was two adjacent dropdowns ("Tempo — change" and "Sweet spots") built from
                the same seven-relation ladder, in the same orange, with the same "— change…"
                title row. They read as duplicates because the only difference was invisible
                with the list closed: one set the relation, the other set the relation AND a
                delay. Merged, the delay is just another column on the row.

                Rows are the full ladder, not only the ones with a delay, so no relation became
                unreachable in the merge. ⚡ marks the rows that carry one. */}
            {!isTempoAnchor && hasTempoAnchor && tempoRows.length > 0 && (
              <select
                // Deliberately parked on the placeholder, NOT on the current relation.
                //
                // A native select fires no change event when you pick the option already
                // selected, so binding this to effectiveRelation made the row you are on
                // unreachable: its delay was described in the list and there was no way to
                // apply it. Parking on "" means every row is always selectable. Where you are
                // is shown in the placeholder text and by a tick on the row itself, rather
                // than by the browser's own selection mark.
                value=""
                disabled={stretching || !buffer}
                onChange={(e) => {
                  // The title row. Number("") is 0, which would pin a relation of zero.
                  if (e.target.value === "") return;
                  const v = Number(e.target.value);
                  const row = tempoRows.find((r) => r.value === v);
                  // Choosing the recommended row means "stop pinning", not "pin this value",
                  // so a later anchor change is free to move it.
                  onTempoRelationChange(autoRelation !== undefined && v === autoRelation ? null : v);
                  // Always move the delay onto the row's pulse. This was once gated on "only
                  // if the delay is already within 5ms of a division", to protect a delay
                  // dialed by hand — but snapDelayToTempo returns the nearest division however
                  // far away it is, so in practice the delay is either off (0) or reads `free`
                  // and the gate declined every time. The feature did nothing. Writing it
                  // always costs one drag to undo, and the lit state already says when the
                  // relation and the delay are a matched pair.
                  if (row?.delaySec !== undefined) {
                    // A delay time is inaudible on a silent delay, and both Delay and D.Feedbk
                    // default to 0 — so on a fresh slot the row moved D.Time and nothing could
                    // be heard. Switch the delay on, but only from zero: a mix already dialled
                    // in is the user's, and overwriting it is worse than doing nothing.
                    //
                    // Feedback stays well under the wet level deliberately. The slow rows now
                    // hand out bar-length delays (2857ms at 84bpm), and 60% feedback on one of
                    // those is a 20-second tail that smears the whole rack.
                    const wake = slot.effects.delayWet <= 0.001
                      ? { delayWet: 0.5, delayFeedback: 0.35 }
                      : null;
                    update({ effects: { ...slot.effects, delayTime: row.delaySec, ...wake } });
                  }
                }}
                title="How fast this slot plays against the tempo anchor, and the delay that lands on the beat at that speed. The 2x rows correct beat detection landing on the wrong multiple. ⚡ rows also set the delay — but only if your delay is already on a division, so a hand-set one is left alone. Off-grid rows are polymetric, so those loops stay unquantized rather than rounded to a bar they do not share. Everything stays adjustable afterwards: move Phase, the delay, or the relation."
                className={cn(
                  "shrink-0 rounded border px-1.5 py-1",
                  "text-[10px] font-semibold tracking-wide outline-none",
                  "focus:border-orange-400/60 [color-scheme:dark]",
                  // Lit while the relation AND the delay are the pair from one row, the same
                  // way every other engaged control in the rack reads. Same orange, more of it.
                  activeCombo
                    ? "border-orange-400/50 bg-orange-500/20 text-orange-300"
                    : "border-orange-400/25 bg-orange-500/5 text-orange-300/80",
                  (stretching || !buffer) && "opacity-30 cursor-not-allowed",
                )}
              >
                {/* Not greyed out: a disabled row reads as something broken rather than as a
                    heading. Picking it is a no-op, guarded in onChange. */}
                {/* Names the current state, since the selection mark no longer can. */}
                <option value="">
                  {activeCombo ? "⚡ Sweet spot" : "↻ Tempo"} — {currentRow?.name ?? "change"}…
                </option>
                {tempoRows.map((r) => {
                  // Four numbers live near this control — the relation, the resulting tempo,
                  // the delay and the Stretch knob — and they were easy to mistake for each
                  // other, so every one carries its unit. The delay is in milliseconds for the
                  // same reason it is on the D.TIME knob: a beat count would stand alone as
                  // "0.25 of nothing".
                  const bpm = ` \u00b7 ${Math.round(r.bpm)} bpm`;
                  const delay = r.delaySec !== undefined
                    ? ` \u00b7 \u26a1 delay ${Math.round(r.delaySec * 1000)}ms` : "";
                  const pct = r.stretchPct !== null ? ` \u00b7 ${r.stretchPct}% stretch` : "";
                  // "auto" named the mechanism, not anything the reader is choosing between.
                  // This is simply the row needing the least stretching, which is what the app
                  // settles on when left alone.
                  const tags = [
                    // Withheld until matched, for the same reason as the percentage: it names
                    // the row needing the least stretching, and that is not yet known.
                    isTempoMatched && r.value === autoRelation ? "recommended" : null,
                    !r.gridSafe ? "off-grid" : null,
                  ].filter(Boolean);
                  // Explicit tick: the native one would sit on the placeholder now.
                  const here = Math.abs(r.value - effectiveRelation) < 1e-6 ? "\u2713 " : "";
                  return (
                    <option key={r.name} value={String(r.value)}>
                      {here}{r.name}{bpm}{delay}{pct}{tags.length ? ` \u00b7 ${tags.join(", ")}` : ""}
                    </option>
                  );
                })}
              </select>
            )}
          </div>

          {/* Everything about KEY, kept together so a narrow slot breaks between the
              tempo controls and these rather than orphaning the semitone buttons on a
              row of their own. */}
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Take the key anchor, without disturbing anything. Mirrors the tempo one: once a
                key anchor exists no other slot offers to become it, so the only way to move it
                was to unpin the current one — which drops every MATCHED badge and invites a
                re-match that moves pitches. A slot already in the anchor's key is already in
                the right key, so handing it the anchor changes nothing. */}
            {!isReference && hasReference && isMatched && (
              <button
                type="button"
                onClick={onTakeReference}
                title="Make this the key anchor. It is already in the rack's key, so nothing else moves."
                className={cn(
                  "shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                  "border-accent/25 bg-accent/5 text-accent/60 hover:border-accent/60 hover:text-accent",
                )}
              >⚓ Make Key Anchor</button>
            )}

            {/* One control for the whole anchor/match cycle. Label and action follow state:
                no anchor anywhere -> pin this slot; anchor elsewhere -> match to it;
                already matched -> re-match (it can drift when speed/pitch are nudged). */}
            <button
              type="button"
              onClick={isReference || !hasReference ? onSetReference : onMatch}
              title={
                isReference
                  ? "This slot is the key anchor — click to unpin"
                  : !hasReference
                    ? "Set as the key anchor"
                    : isMatched
                      ? "Already key matched — click to re-match"
                      : "Match to the key anchor"
              }
              className={cn(
                "shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                isReference
                  ? "border-accent/50 bg-accent/20 text-accent"
                  : isMatched
                    ? "border-accent/30 bg-accent/10 text-accent/70 hover:bg-accent/20 hover:text-accent"
                    : "border-border/75 bg-muted/60 text-foreground/60 hover:border-accent/40 hover:text-accent",
              )}
            >
              {isReference
                ? "⚓ Key Anchor"
                : !hasReference
                  ? "Set Key Anchor"
                  : isMatched
                    ? "Key Matched ↻"
                    : "Match Key"}
            </button>



            {/* Semitone shift — always live, independent of match state. */}
            <span className="shrink-0 flex items-center gap-0 overflow-hidden rounded border border-border/65 bg-muted/40">
              {([1, 7, 12] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => { onPitchIntervalChange(n); persistSettings({}, n); }}
                  title={`Step by ${n} semitone${n > 1 ? "s" : ""}`}
                  className={cn(
                    "px-1.5 py-0.5 text-[10px] font-semibold transition",
                    n !== 1 && "border-l border-border/55",
                    pitchInterval === n
                      ? "bg-accent/20 text-accent"
                      : "text-foreground/48 hover:text-foreground/78 hover:bg-muted/60",
                  )}
                >{n}</button>
              ))}
              <button
                type="button"
                title={`Down ${pitchInterval} semitone${pitchInterval > 1 ? "s" : ""}`}
                onClick={() => {
                  // Matched slots step on a grid anchored at their match pitch so repeated
                  // shifts stay musically related to the anchor; unmatched slots step freely.
                  const base = isMatched ? matchedBasePitch : slot.pitch;
                  const diff = slot.pitch - base;
                  const step = Math.floor(diff / pitchInterval);
                  const snapped = base + step * pitchInterval;
                  const next = Math.max(-24, Math.abs(snapped - slot.pitch) < 0.01 ? snapped - pitchInterval : snapped);
                  update({ pitch: next, linkPitch: false });
                }}
                className="border-l border-border/55 px-1.5 py-0.5 text-[11px] text-foreground/60 transition hover:bg-muted/60 hover:text-foreground"
              >▼</button>
              <button
                type="button"
                title={`Up ${pitchInterval} semitone${pitchInterval > 1 ? "s" : ""}`}
                onClick={() => {
                  const base = isMatched ? matchedBasePitch : slot.pitch;
                  const diff = slot.pitch - base;
                  const step = Math.ceil(diff / pitchInterval);
                  const snapped = base + step * pitchInterval;
                  const next = Math.min(24, Math.abs(snapped - slot.pitch) < 0.01 ? snapped + pitchInterval : snapped);
                  update({ pitch: next, linkPitch: false });
                }}
                className="border-l border-border/55 px-1.5 py-0.5 text-[11px] text-foreground/60 transition hover:bg-muted/60 hover:text-foreground"
              >▲</button>
            </span>
          </div>


        </div>
      </div>

      {/* Waveform */}
      {buffer ? (
        <div className="relative">
          <SlotWaveform
            buffer={buffer}
            isPlaying={isPlaying}
            loopStart={slot.loopStart}
            loopEnd={slot.loopEnd}
            seekRevision={seekRevision}
            getPosition={() => multiEngine.getSlotPosition(slot.id)}
            onLoopChange={(start, end) => update({ loopStart: start, loopEnd: end })}
            onSeek={(time) => { multiEngine.seekSlot(slot.id, time); setSeekRevision(multiEngine.getSeekNonce(slot.id)); }}
          />
          <div className="pointer-events-none absolute bottom-1 left-1.5 flex gap-1.5 text-[9px] font-mono tabular-nums text-white/40">
            <span>{formatTime(currentTime)}</span>
            <span className="text-white/20">/</span>
            <span>{formatTime(slot.loopEnd - slot.loopStart)}</span>
          </div>
        </div>
      ) : (
        <div style={{ height: WAVEFORM_H }} className="w-full rounded bg-muted/30 flex items-center justify-center text-[10px] text-foreground/36">
          loading…
        </div>
      )}


      {/* Pulse lane — only for slots that have a pattern, so a rack nobody pulses is
          unchanged. Under the waveform because the steps are positions in the loop above. */}
      {slot.pulse?.on && (
        <div className="flex flex-col gap-1.5 rounded border border-sky-500/25 bg-sky-500/[0.04] p-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-300/80">↯ Pulse</span>
            {/* Euclidean, not a blank grid: k hits spread evenly over n steps are the
                interlocking figures this music is made of, and a hand-drawn 16-step pattern
                is almost always less even than it means to be.

                The full range, not five fixed buttons: the top of it — a hit on every step
                of a 64/bar grid — is a blur rather than a rhythm, which is a sound worth
                being able to reach. */}
            <span className="flex items-center overflow-hidden rounded border border-border/55">
              <button type="button"
                onClick={() => setPulseHits(pulseHitCount - 1)}
                className="bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/54 transition hover:text-foreground">−</button>
              <span className="bg-muted/40 px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-foreground/70"
                title="Hits per bar — the density of the figure">
                {pulseHitCount}/{slot.pulse.steps.length}
              </span>
              <button type="button"
                onClick={() => setPulseHits(pulseHitCount + 1)}
                className="bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/54 transition hover:text-foreground">+</button>
              <button type="button"
                onClick={() => setPulseHits(slot.pulse!.steps.length)}
                title="Every step"
                className="border-l border-border/55 bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/54 transition hover:text-foreground">ALL</button>
            </span>
            {/* The real speed control. Changing the grid below re-spreads the same hits over
                a finer division and sounds identical; this divides the step itself. */}
            <span className="flex items-center overflow-hidden rounded border border-border/55">
              {PULSE_RATES.map((r) => (
                <button key={r} type="button"
                  onClick={() => setPulse({ rateMul: r })}
                  className={cn("px-1.5 py-0.5 text-[10px] font-mono tabular-nums transition",
                    slot.pulse!.rateMul === r
                      ? "bg-sky-500/25 text-sky-200"
                      : "bg-muted/60 text-foreground/54 hover:text-foreground")}
                  title={`Play the figure ${r}x as fast`}>
                  {r < 1 ? `\u00f7${1 / r}` : `\u00d7${r}`}
                </button>
              ))}
            </span>
            <span className="flex items-center overflow-hidden rounded border border-border/55">
              <button type="button" onClick={() => setPulse({ rotate: slot.pulse!.rotate - 1 })}
                title="Rotate the figure back a step — how voices interlock instead of coinciding"
                className="bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/54 transition hover:text-foreground">◀</button>
              <span className="bg-muted/40 px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-foreground/54">
                {((slot.pulse.rotate % slot.pulse.steps.length) + slot.pulse.steps.length) % slot.pulse.steps.length}
              </span>
              <button type="button" onClick={() => setPulse({ rotate: slot.pulse!.rotate + 1 })}
                title="Rotate the figure on a step"
                className="bg-muted/60 px-1.5 py-0.5 text-[10px] text-foreground/54 transition hover:text-foreground">▶</button>
            </span>
            {/* Steps per bar, per slot on purpose: different densities per voice is what
                makes an ensemble, and one resolution everywhere gives every voice the same
                rhythm.

                It changes the GRID and nothing else. It used to regenerate the figure at the
                new resolution, which kept the hit count identical — so switching 16 to 24
                moved every hit onto a finer division and sounded exactly the same, and read
                as a dead control. */}
            <select value={slot.pulse.stepsPerBar}
              onChange={(e) => {
                const res = Number(e.target.value) as PulseResolution;
                const hits = pulseHitCount;
                setPulse({
                  stepsPerBar: res,
                  steps: euclid(Math.min(hits, res), res).map((on) => ({
                    on, mode: "hit" as const, level: 1, lengthSteps: 1,
                  })),
                });
              }}
              title="The grid the figure sits on. Finer grids place hits more precisely; they do not make it faster — the x buttons do that."
              className="rounded border border-border/55 bg-muted/60 px-1 py-0.5 text-[10px] text-foreground/70">
              {PULSE_RESOLUTIONS.map((r) => <option key={r} value={r}>{r}/bar</option>)}
            </select>
            {/* Loop length in beats. Lives in the pulse lane rather than beside Snap because
                it is only interesting when something is playing a figure over it. */}
            <span className="flex items-center overflow-hidden rounded border border-border/55">
              <span className="bg-muted/40 px-1 py-0.5 text-[9px] uppercase tracking-wider text-foreground/36">cell</span>
              {PULSE_CELL_BEATS.map((b) => (
                <button key={b} type="button"
                  onClick={() => setCellBeats(b)}
                  disabled={!rawGridBpm}
                  className={cn("px-1.5 py-0.5 text-[10px] font-mono tabular-nums transition",
                    "bg-muted/60 text-foreground/54 hover:text-foreground",
                    !rawGridBpm && "opacity-30 cursor-not-allowed")}
                  title={`Loop ${b} beats${b % 4 === 0 ? ` (${b / 4} bar${b === 4 ? "" : "s"})` : ""}. Odd lengths slide against the other stems and meet again later — no stretch, no pitch change.`}>
                  {b}
                </button>
              ))}
            </span>
            {/* The line between articulating a track and playing it. Straight re-attacks the
                music where it already is; Figure plays the same material in another order;
                Melody transposes each step by a scale degree, so it cannot land on a wrong
                note whatever the key anchor does. */}
            <span className="flex items-center overflow-hidden rounded border border-border/55">
              <button type="button"
                onClick={() => setPulse(
                  slot.pulse!.sliceSource === "figure"
                    ? { sliceSource: "straight" }
                    : makeFigure(slot.pulse!),
                )}
                className={cn("px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                  slot.pulse.sliceSource === "figure"
                    ? "bg-sky-500/25 text-sky-200"
                    : "bg-muted/60 text-foreground/54 hover:text-foreground")}
                title="Rearrange the slices into an order the source never played. Press again to go back to playing it straight.">
                figure
              </button>
              <button type="button"
                onClick={() => setPulse(
                  slot.pulse!.steps.some((st) => st.degree !== undefined)
                    ? clearMelody(slot.pulse!)
                    : makeMelody(slot.pulse!),
                )}
                className={cn("border-l border-border/55 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition",
                  slot.pulse.steps.some((st) => st.degree !== undefined)
                    ? "bg-sky-500/25 text-sky-200"
                    : "bg-muted/60 text-foreground/54 hover:text-foreground")}
                title="Transpose each step by a scale degree, so the figure becomes a melody. Degrees, not notes — it follows the key anchor and cannot play a wrong one.">
                melody
              </button>
            </span>
            <span className="ml-auto text-[9px] text-foreground/36">click a step · alt-click for gate</span>
          </div>

          <div className="flex items-start gap-2">
            {/* The steps as they SOUND, rotation folded in — the lane has to agree with what
                the scheduler plays or the rotate buttons read as doing nothing. */}
            <div className="flex min-w-0 flex-1 flex-wrap gap-0.5">
              {rotatedSteps(slot.pulse.steps, slot.pulse.rotate).map((step, i) => (
                <button key={i} type="button"
                  onClick={(e) => {
                    const len = slot.pulse!.steps.length;
                    const src = ((i - slot.pulse!.rotate) % len + len) % len;
                    const steps = slot.pulse!.steps.map((st, j) => j !== src ? st : (
                      e.altKey
                        ? { ...st, on: true, mode: st.mode === "hit" ? "gate" as const : "hit" as const }
                        : { ...st, on: !st.on }
                    ));
                    setPulse({ steps });
                  }}
                  className={cn("h-7 w-[18px] shrink-0 rounded-sm border transition",
                    !step.on
                      ? "border-border/45 bg-muted/30 hover:border-sky-400/40"
                      : step.mode === "gate"
                        ? "border-amber-400/50 bg-amber-500/30"
                        : "border-sky-400/60 bg-sky-500/45",
                    i % (slot.pulse!.stepsPerBar / 4) === 0 && "ml-1 first:ml-0")}
                  title={step.on
                    ? `Step ${i + 1} — ${step.mode === "hit" ? "hit: replays a slice, so it has an attack" : "gate: opens the running playhead, a tremolo"}`
                    : `Step ${i + 1} — silent`} />
              ))}
            </div>
            <Knob label="Bed" value={slot.pulse.bedLevel} min={0} max={1} step={0.01} defaultValue={0.25} size={36}
              displayValue={`${Math.round(slot.pulse.bedLevel * 100)}%`}
              onChange={(v) => setPulse({ bedLevel: v })} />
            <Knob label="Tail" value={slot.pulse.release} min={0.01} max={PULSE_RELEASE_MAX} step={0.01} defaultValue={0.25} size={36}
              displayValue={`${Math.round(slot.pulse.release * 1000)}ms`}
              onChange={(v) => setPulse({ release: v })} />
            {/* Named for what it does to the ear. "Drift" is the one word everyone uses for
                this and it needs no unit beside it — the number is steps per bar, which
                means nothing until you hear it move. */}
            {/* The long pulse: voices swelling in and out over tens of bars, which is most
                of what Music for 18 Musicians and the Yoshimura records are doing. 0 = off,
                and the offset is set per slot by Pulse Rack so they do not all breathe
                together. */}
            <Knob label="Swell" value={slot.pulse.breathe?.bars ?? 0} min={0} max={32} step={1} defaultValue={0} size={36}
              displayValue={slot.pulse.breathe ? `${slot.pulse.breathe.bars} bars` : "off"}
              onChange={(v) => setPulse({
                breathe: v < 1 ? null : {
                  bars: Math.round(v),
                  depth: slot.pulse!.breathe?.depth ?? 0.8,
                  offsetBars: slot.pulse!.breathe?.offsetBars ?? 0,
                },
              })} />
            <Knob label="Drift" value={slot.pulse.drift} min={-0.5} max={0.5} step={0.005} defaultValue={0} size={36}
              displayValue={slot.pulse.drift === 0 ? "off" : `${slot.pulse.drift > 0 ? "+" : ""}${slot.pulse.drift.toFixed(3)}`}
              onChange={(v) => setPulse({ drift: v })} />
          </div>
        </div>
      )}

      {/* Knobs */}
      <div className="flex flex-wrap gap-x-3 gap-y-2 border-t border-border/65 pt-2">
        <div className="flex flex-col items-center gap-0.5">
          <Knob label="Pitch" value={slot.pitch} min={-24} max={24} step={1} defaultValue={0} size={40}
            displayValue={`${slot.pitch > 0 ? "+" : ""}${slot.pitch}st`} disabled={slot.linkPitch}
            onChange={(v) => update({ pitch: v })} />
          {/* Named by outcome, not by mechanism. "Link" described a wire between two knobs and
              left the important part unsaid: while it is on, the Pitch knob above does
              literally nothing. So the label states which of the two is true right now, and
              is styled to match the knob it governs — dim when that knob is dead, lit when
              it is live. */}
          <button type="button" onClick={() => update({ linkPitch: !slot.linkPitch })}
            title={
              slot.linkPitch
                ? "Pitch follows Speed, like tape — the Pitch knob is off. Click to switch it on."
                : "The Pitch knob is on. It transposes in semitones, and because that is playback rate it speeds the slot up too — Stretch or Match Tempos puts the tempo back."
            }
            className={cn("rounded px-2 py-0.5 text-[9px] uppercase tracking-wide font-semibold transition whitespace-nowrap",
              slot.linkPitch ? "bg-muted text-foreground/48 hover:text-foreground/78" : "bg-accent/25 text-accent")}>
            {slot.linkPitch ? "Follows speed" : "Pitch knob on"}
          </button>
          {/* Pitch IS playback rate, so a transposition is also a speed change. Showing the
              factor is the whole explanation: no wall of text can beat "+7 st · 1.50× faster"
              sitting under the knob doing it. */}
          {!slot.linkPitch && slot.pitch !== 0 && (
            <span
              className="text-[8px] uppercase tracking-wide text-foreground/42 cursor-help"
              title="Semitones are playback rate, so pitching up plays the slot faster. Stretch (or Match Tempos) is what puts the tempo back."
            >
              {Math.pow(2, slot.pitch / 12).toFixed(2)}× {slot.pitch > 0 ? "faster" : "slower"}
            </span>
          )}
        </div>
        <div className="flex flex-col items-center gap-0.5">
          {/* The knob sets this slot's own speed; master multiplies it. When master is
              engaged the readout shows the rate actually playing, with the base beneath. */}
          <Knob label="Speed" value={slot.speed} min={0.1} max={2} step={0.01} defaultValue={1} size={40}
            // One number per control, and it is this control's own. A combined "total rate"
            // was tried here twice and failed both ways: as the headline it disagreed with
            // the needle, and as a second line beneath it read as two speeds when there is
            // only one. Master has its own dial in the transport, and Pitch states its own
            // speed cost under its own knob — nobody has to reconcile three numbers.
            displayValue={`${slot.speed.toFixed(2)}×`}
            onChange={(v) => update({ speed: v })} />
          {/* Speed resamples, so it moves tempo and pitch together and breaks both matches
              at once. Warn rather than disable — deliberately detuning a slot is a valid move. */}
          {isTempoMatched && (
            <span
              className="text-[8px] uppercase tracking-wide text-amber-400/70 cursor-help"
              title="This slot is tempo matched. The Speed knob resamples, so it changes tempo and pitch together and will break the match. Use Stretch to change tempo without touching pitch."
            >
              ⚠ breaks match
            </span>
          )}
          <button type="button"
            onClick={() => update({ bypassMasterSpeed: !slot.bypassMasterSpeed })}
            title={slot.bypassMasterSpeed
              ? `This slot ignores the master speed dial (currently ${masterSpeed.toFixed(2)}×) — click to follow it again`
              : `This slot follows the master speed dial (currently ${masterSpeed.toFixed(2)}×) — click to hold it at its own speed`}
            className={cn("rounded px-2 py-0.5 text-[8px] uppercase tracking-wide font-semibold transition whitespace-nowrap",
              // Neutral, not amber. Amber in this rack means "tempo" (and its bright pulsing
              // form means "needs you now"); opting a slot out of the master dial is neither
              // — it is just a setting, and colouring it made three different meanings share
              // one colour.
              slot.bypassMasterSpeed
                ? "bg-muted ring-1 ring-border/85 text-foreground/86"
                : "bg-muted text-foreground/48 hover:text-foreground/78")}>
            {slot.bypassMasterSpeed ? "master: off" : "master: on"}
          </button>
        </div>

        {/* Time stretch — the pitch-safe counterpart to Speed. Committed on release because
            each change rebuilds the whole buffer; the knob tracks the pointer meanwhile. */}
        <div className="flex flex-col items-center gap-0.5">
          <Knob label="Stretch" value={shownStretch} min={0.5} max={2} step={0.01} defaultValue={1} size={40}
            disabled={!buffer || stretching}
            displayValue={`${Math.round(shownStretch * 100)}%`}
            onChange={(v) => setPendingStretch(v)}
            onCommit={(v) => { setPendingStretch(null); onStretchChange(v); }} />
          {stretching ? (
            <span className="text-[8px] uppercase tracking-wide text-orange-300/70">working…</span>
          ) : pendingStretch !== null ? (
            <span className="text-[8px] uppercase tracking-wide text-foreground/48">release to apply</span>
          ) : Math.abs(stretch - 1) > 0.005 ? (
            <span className="text-[8px] uppercase tracking-wide text-foreground/42">2× click resets</span>
          ) : null}
        </div>

        {/* Phase — where this slot's loop lands against the anchor's bar. Rotates the
            playhead, so length and grid alignment are unchanged; only the part of the audio
            on the downbeat moves. Needs a tempo to define a bar.

            A knob rather than the eight buttons this replaced: it costs the same drag as
            every other control on this row and gives the row one shape. The value is the
            INDEX into PHASE_DIVISIONS, not the fraction — the useful values are an uneven
            scale (1/3 sits between 1/4 and 3/8), so a knob over the fraction itself would
            slide between them instead of landing on them. */}
        <span
          title={
            !phaseBpm
              ? "Needs a tempo — set a tempo anchor, or let this slot's BPM be detected"
              : "How far into the anchor's bar this loop lands. Drag or use arrow keys; double-click for on-beat."
          }
        >
          <Knob label="Phase" value={shownPhaseIdx} min={0} max={PHASE_DIVISIONS.length - 1} step={1}
            defaultValue={0} size={40}
            disabled={!buffer || !phaseBpm}
            displayValue={shownPhaseIdx === 0 ? "on beat" : `${PHASE_DIVISIONS[shownPhaseIdx].label} bar`}
            // Nudging the playhead on every drag frame would be both wasteful and audible,
            // so the drag only moves the display and the release does the work — the same
            // split Stretch uses.
            onChange={(v) => setPendingPhaseIdx(Math.round(v))}
            onCommit={(v) => {
              const i = Math.round(v);
              setPendingPhaseIdx(null);
              applyPhase(PHASE_DIVISIONS[i].fraction);
            }} />
        </span>

        <Knob label="Delay" value={slot.effects.delayWet} min={EFFECTS_LIMITS.delayWet.min} max={EFFECTS_LIMITS.delayWet.max} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round(slot.effects.delayWet * 100)}%`} onChange={(v) => updateEffect({ delayWet: v })} />
        <Knob label="D.Time" value={slot.effects.delayTime} min={EFFECTS_LIMITS.delayTime.min} max={EFFECTS_LIMITS.delayTime.max}
          step={0.01}
          defaultValue={0} size={40}
          // Arrow keys move one division at a time. A seconds-based step cannot work: the
          // gaps between divisions are uneven, so any fixed amount either fails to escape
          // the current division (the snap pulls it back, and the key looks dead) or skips
          // several at once.
          onStep={(cur, dir) => stepDelayDivision(cur, delayBpm, dir, EFFECTS_LIMITS.delayTime.max)}
          // Off-grid values read as raw milliseconds — calling one "0.5 · 1/8" when it is 40ms
          // away from that division is the exact lie the snapping exists to prevent.
          displayValue={
            delaySync && Math.abs(delaySync.seconds - slot.effects.delayTime) < 0.0005
              ? `${delaySync.label} · ${Math.round(slot.effects.delayTime * 1000)}ms`
              : slot.effects.delayTime > 0.001
                ? `free · ${Math.round(slot.effects.delayTime * 1000)}ms`
                : "off"
          }
          onChange={(v, opts) => {
            // Shift bypasses the ladder entirely — drag or arrow keys — for the delays that
            // want to sit deliberately between divisions.
            if (opts?.free) {
              updateEffect({ delayTime: v < 0.001 ? 0 : v });
              return;
            }
            // Snap while dragging so the knob lands on divisions rather than sliding past
            // them — a delay one frame off the grid is exactly what this is preventing.
            // Below the smallest division, let it fall to a true zero so the delay can be
            // switched off rather than sticking at the shortest one.
            const snapped = v < 0.02 ? null : snapDelayToTempo(v, delayBpm, EFFECTS_LIMITS.delayTime.max);
            updateEffect({ delayTime: v < 0.02 ? 0 : snapped ? snapped.seconds : v });
          }} />
        <Knob label="D.Feedbk" value={slot.effects.delayFeedback} min={EFFECTS_LIMITS.delayFeedback.min} max={EFFECTS_LIMITS.delayFeedback.max} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round(slot.effects.delayFeedback * 100)}%`} onChange={(v) => updateEffect({ delayFeedback: v })} />

      </div>

      {/* Second row: level, tone and space. Split from the row above so the two kinds of
          adjustment stay visually distinct — anything on the anchor's grid lives up there
          (including the whole delay, whose time is a division of the bar), character here. */}
      <div className="flex flex-wrap gap-x-3 gap-y-2 pt-1">
        {/* Up to +28dB, not +6. Two things needed the room: a pulsing slot plays short
            slices through a trim and its own limiter, so it sits well below a stem playing
            straight; and a quiet ambient stem can start 25dB under a loud one, which is more
            than a +6 trim can ever make up. The master limiter still owns the ceiling, so
            the cost of the extra range is one slot being able to dominate — which is what a
            gain knob is for. */}
        <Knob label="Gain" value={slot.gain} min={-60} max={28} step={0.5} defaultValue={0} size={40}
          displayValue={slot.gain <= -60 ? "−∞" : `${slot.gain > 0 ? "+" : ""}${slot.gain.toFixed(1)}dB`}
          onChange={(v) => update({ gain: v })} />
        <Knob label="Grit" value={slot.effects.grit ?? 0} min={0} max={1} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round((slot.effects.grit ?? 0) * 100)}%`} onChange={(v) => updateEffect({ grit: v })} />
        <Knob label="Reverb" value={slot.effects.reverbWet} min={EFFECTS_LIMITS.reverbWet.min} max={EFFECTS_LIMITS.reverbWet.max} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round(slot.effects.reverbWet * 100)}%`} onChange={(v) => updateEffect({ reverbWet: v })} />
        <Knob label="Decay" value={slot.effects.reverbDecay} min={EFFECTS_LIMITS.reverbDecay.min} max={EFFECTS_LIMITS.reverbDecay.max} step={0.1} defaultValue={0.1} size={40}
          displayValue={`${slot.effects.reverbDecay.toFixed(1)}s`} onChange={(v) => updateEffect({ reverbDecay: v })} />
        <Knob label="Bass" value={slot.effects.bassBoost} min={EFFECTS_LIMITS.bassBoost.min} max={EFFECTS_LIMITS.bassBoost.max} step={1} defaultValue={0} size={40}
          displayValue={`${slot.effects.bassBoost > 0 ? "+" : ""}${Math.round(slot.effects.bassBoost)}dB`} onChange={(v) => updateEffect({ bassBoost: v })} />
        {/* Hidden from the rack, but the effects and their saved values are untouched —
            uncomment to bring the knobs back.
        <Knob label="S.Echo" value={slot.effects.spaceEchoWow ?? 0} min={0} max={1} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round((slot.effects.spaceEchoWow ?? 0) * 100)}%`} onChange={(v) => updateEffect({ spaceEchoWow: v })} />
        <Knob label="B.Knob" value={slot.effects.bigKnobWet ?? 0} min={0} max={1} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round((slot.effects.bigKnobWet ?? 0) * 100)}%`} onChange={(v) => updateEffect({ bigKnobWet: v })} />
        */}
        <Knob label="EQ Lo" value={slot.effects.eqLow ?? 0} min={-12} max={12} step={0.5} defaultValue={0} size={40}
          displayValue={`${(slot.effects.eqLow ?? 0) > 0 ? "+" : ""}${(slot.effects.eqLow ?? 0).toFixed(1)}dB`} onChange={(v) => updateEffect({ eqLow: v })} />
        <Knob label="EQ Mid" value={slot.effects.eqMid ?? 0} min={-12} max={12} step={0.5} defaultValue={0} size={40}
          displayValue={`${(slot.effects.eqMid ?? 0) > 0 ? "+" : ""}${(slot.effects.eqMid ?? 0).toFixed(1)}dB`} onChange={(v) => updateEffect({ eqMid: v })} />
        <Knob label="EQ Hi" value={slot.effects.eqHigh ?? 0} min={-12} max={12} step={0.5} defaultValue={0} size={40}
          displayValue={`${(slot.effects.eqHigh ?? 0) > 0 ? "+" : ""}${(slot.effects.eqHigh ?? 0).toFixed(1)}dB`} onChange={(v) => updateEffect({ eqHigh: v })} />
        {/* Frequency is dragged on a log scale — linear, the whole audible sweep happens in
            the last eighth of the travel and everything below 2kHz is unreachable. The knob
            value is the exponent; the readout converts back to Hz. */}
        <Knob label="Freq"
          value={Math.log2((slot.effects.sweepFreq ?? EFFECTS_LIMITS.sweepFreq.max) / EFFECTS_LIMITS.sweepFreq.min)}
          min={0}
          max={Math.log2(EFFECTS_LIMITS.sweepFreq.max / EFFECTS_LIMITS.sweepFreq.min)}
          step={0.01}
          defaultValue={Math.log2(EFFECTS_LIMITS.sweepFreq.max / EFFECTS_LIMITS.sweepFreq.min)}
          size={40}
          displayValue={(() => {
            const hz = slot.effects.sweepFreq ?? EFFECTS_LIMITS.sweepFreq.max;
            return hz >= EFFECTS_LIMITS.sweepFreq.max ? "open"
              : hz >= 1000 ? `${(hz / 1000).toFixed(1)}k`
              : `${Math.round(hz)}Hz`;
          })()}
          onChange={(v) => updateEffect({ sweepFreq: EFFECTS_LIMITS.sweepFreq.min * Math.pow(2, v) })} />
        <Knob label="Res" value={slot.effects.sweepRes ?? EFFECTS_LIMITS.sweepRes.min}
          min={EFFECTS_LIMITS.sweepRes.min} max={EFFECTS_LIMITS.sweepRes.max} step={0.1}
          defaultValue={EFFECTS_LIMITS.sweepRes.min} size={40}
          displayValue={`${(slot.effects.sweepRes ?? EFFECTS_LIMITS.sweepRes.min).toFixed(1)}`}
          onChange={(v) => updateEffect({ sweepRes: v })} />
        <Knob label="Phaser" value={slot.effects.phaserWet ?? 0} min={0} max={1} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round((slot.effects.phaserWet ?? 0) * 100)}%`} onChange={(v) => updateEffect({ phaserWet: v })} />
        <Knob label="Chorus" value={slot.effects.chorusWet ?? 0} min={0} max={1} step={0.01} defaultValue={0} size={40}
          displayValue={`${Math.round((slot.effects.chorusWet ?? 0) * 100)}%`} onChange={(v) => updateEffect({ chorusWet: v })} />
      </div>

      {/* Presets row */}
      <div className="relative flex items-center gap-2 border-t border-border/65 pt-2">
        <button
          ref={presetsBtnRef}
          type="button"
          onClick={() => setPresetsPanelOpen((o) => !o)}
          className="text-[10px] uppercase tracking-wide text-foreground/60 hover:text-foreground/86 transition text-left"
        >
          Presets {presets.length > 0 ? `(${presets.length})` : ""}{activePreset ? ` · ${activePreset}` : ""} {presetsPanelOpen ? "▲" : "▼"}
        </button>
        <span className="flex-1" />
        <button type="button" onClick={handleReset}
          className="rounded px-2 py-0.5 text-[9px] uppercase tracking-wide font-semibold text-foreground/42 hover:text-foreground/78 hover:bg-muted transition">
          ↺ Reset
        </button>
        {presetsPanelOpen && (
          <div
            ref={presetsPanelRef}
            className="absolute top-full left-0 z-50 mt-1 w-72 rounded-md border border-border bg-background shadow-lg p-3 flex flex-col"
          >
            <div className="overflow-y-auto max-h-56 flex flex-col gap-2 mb-2">
              {presets.length === 0 && (
                <div className="text-xs text-foreground/60">No presets saved yet</div>
              )}
              {presets.map((p) => (
                <div key={p.name} className={cn(
                  "group flex items-center rounded-md border px-2 py-1.5",
                  activePreset === p.name ? "border-accent/50 bg-accent/10" : "border-border bg-muted/50",
                )}>
                  <button type="button" onClick={() => applyPreset(p)}
                    className={cn("text-sm font-medium transition whitespace-nowrap", activePreset === p.name ? "text-accent" : "text-foreground/78 hover:text-foreground")}>
                    {p.name}
                  </button>
                  <button type="button" onClick={() => {
                      onSavePreset(p.name, { effects: slot.effects, speed: slot.speed, pitch: slot.pitch, linkPitch: slot.linkPitch, gain: slot.gain });
                      setActivePreset(p.name);
                    }}
                    className="text-base leading-none text-foreground/36 opacity-0 transition hover:text-accent group-hover:opacity-100 pl-3"
                    aria-label="Resave preset" title="Resave with current settings">💾</button>
                  <span className="flex-1" />
                  <button type="button" onClick={() => { onDeletePreset(p.name); if (activePreset === p.name) setActivePreset(null); }}
                    className="text-base leading-none text-foreground/36 opacity-0 transition hover:text-red-400 group-hover:opacity-100"
                    aria-label="Delete preset" title="Delete preset">🗑</button>
                </div>
              ))}
            </div>
            <form onSubmit={handleSavePreset} className="flex gap-1.5 items-center pt-2 border-t border-border/55">
              <input type="text" value={presetName} onChange={(e) => setPresetName(e.target.value)}
                placeholder="Save preset…"
                className="min-w-0 flex-1 rounded-md border border-border bg-muted/30 px-2 py-1.5 text-sm text-foreground/86 placeholder:text-foreground/48 outline-none focus:border-accent/60" />
              {presetName.trim() && (
                <button type="submit"
                  className="rounded-md border border-border bg-muted/40 px-2 py-1.5 text-sm text-foreground/70 hover:text-foreground">
                  Save
                </button>
              )}
            </form>
          </div>
        )}
      </div>
    </div>
  );
}
