import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  bandTiltFor,
  makePulse,
  sanitizePulse,
  DEFAULT_PULSE_DEFAULTS,
} from "../lib/pulse";
import { multiEngine } from "../audio/multiEngine";
import { midiOut } from "../lib/midiOut";
import { MidiSynthPanel } from "../components/multi/MidiSynthPanel";
import { MIDI_DEVICES, matchesPort, readAllPanels, writeAllPanels } from "../lib/midiDevices";
import { readAllPatterns, writeAllPatterns } from "../lib/midiSequencer";
import { DRY_EFFECTS, type StemName } from "../audio/dubEngine";
import { sanitizeEffects, EFFECTS_LIMITS } from "../store";
import { bestLoop, suggestSetups, type SuggestCandidate } from "../lib/suggestSetup";
import type { ChopSettings, MultiMasterSettings, MultiSlot, MultiSession, ThrowSettings } from "../lib/multiSettings";
import { getCachedAudio, putCachedAudio } from "../lib/audioCache";
import {
  loadNamedSessions,
  saveNamedSession,
  deleteNamedSession,
  renameNamedSession,
  loadSlotSettings,
  saveSlotSettings,
  loadMultiPresets,
  saveMultiPreset,
  deleteMultiPreset,
  loadThrowSettings,
  loadChopSettings,
  saveChopSettings,
  saveThrowSettings,
  DEFAULT_THROW_SETTINGS,
  loadVersions,
  saveVersion,
  deleteVersion,
  renameVersionBucket,
  type MultiVersion,
  loadMasterSpeed,
  saveMasterSpeed,
  loadThrowPresets,
  saveThrowPreset,
  deleteThrowPreset,
  type MultiPreset,
  type ThrowPreset,
  loadAnchorKey,
  saveAnchorKey,
  holdSlotStretch,
  releaseSlotStretch,
  clearAnchorKey,
  loadActiveSessionName,
  saveActiveSessionName,
  loadAutoRelock,
  loadIdmMode,
  saveIdmMode,
  loadIdmBalance,
  saveIdmBalance,
  saveAutoRelock,
  loadTempoAnchorKey,
  saveTempoAnchorKey,
  clearTempoAnchorKey,
} from "../lib/multiSettings";
import { getAllTrackMeta, getTrackMeta, putTrackMeta } from "../lib/trackMetaCache";
import { analyzeAudio, analyzeRegion, rootSemitone, preloadEssentia } from "../lib/audioAnalysis";
import { stretchBuffer } from "../audio/stretchBuffer";
import { estimateBpm, quantizeToGrid, autoTempoRelation, stretchForRelation, isGridSafeRelation, lockingDelays, snapDelayToTempo, transientDensity } from "../lib/loopSnap";
import { computeStemViability } from "../lib/autoGain";
import { backfillLibraryAnalysis } from "../lib/analyzeLibrary";
import { buildGenerateSlots, buildPulseSlots } from "../lib/generateSlots";
import { SlotStrip } from "../components/multi/SlotStrip";
import { SlotPicker } from "../components/multi/SlotPicker";
import { MultiTransport } from "../components/multi/MultiTransport";
import { buildExport, saveExportToServer, loadExportFromServer, applyImport } from "../lib/multiExport";

const STEM_NAMES_SET = new Set<string>(["drums", "bass", "vocals", "other"]);
const MAX_STEMS = 8;

interface SlotEntry {
  slot: MultiSlot;
  title: string;
  error: string | null;
  loading: boolean;
  buffer: AudioBuffer | null;
  detectedKey: string | null | undefined;
  detectedBpm: number | undefined;
  isMatched: boolean;
  matchedBasePitch: number;
  pitchInterval: 1 | 7 | 12;
  /** The untouched decode. Stretching always works from this so repeats don't compound. */
  sourceBuffer: AudioBuffer | null;
  /** Length multiple currently applied to sourceBuffer; 1 = playing the original. */
  stretch: number;
  /** The user's EXPLICIT tempo relationship to the anchor. `undefined` means "let Match
   *  Tempos decide", which is not the same as 1 — storing 1 here says "always play at the
   *  anchor's tempo" and suppresses the octave fold that corrects a misdetected BPM. */
  tempoRelation: number | undefined;
  /** What is actually applied right now, auto or explicit. Runtime only — derived on every
   *  stretch, never persisted, and exists so the picker can show the effective value. */
  effectiveRelation: number;
  /** True while a stretch is being computed, so the UI can show progress. */
  stretching: boolean;
}

function parseSlotsParam(raw: string): {
  tokens: Array<{ uuid: string; trackId: string; stemName: StemName | null }>;
  redirect: string | null;
} {
  if (!raw) return { tokens: [], redirect: null };
  const isUUID = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s);
  const results: Array<{ uuid: string; trackId: string; stemName: StemName | null }> = [];
  let needsRedirect = false;

  for (const rawToken of raw.split(",")) {
    const token = rawToken.trim();
    if (!token) continue;
    const firstColon = token.indexOf(":");
    if (firstColon === -1) {
      // Legacy bare trackId
      results.push({ uuid: crypto.randomUUID(), trackId: token, stemName: null });
      needsRedirect = true;
      continue;
    }
    const firstPart = token.slice(0, firstColon);
    const rest = token.slice(firstColon + 1);
    if (isUUID(firstPart)) {
      // New format: uuid:trackId or uuid:trackId:stemName
      const secondColon = rest.indexOf(":");
      if (secondColon === -1) {
        results.push({ uuid: firstPart, trackId: rest, stemName: null });
      } else {
        const trackId = rest.slice(0, secondColon);
        const stemName = rest.slice(secondColon + 1);
        if (!STEM_NAMES_SET.has(stemName)) continue;
        results.push({ uuid: firstPart, trackId, stemName: stemName as StemName });
      }
    } else {
      // Legacy trackId:stemName
      const stemName = rest;
      if (!STEM_NAMES_SET.has(stemName)) continue;
      results.push({ uuid: crypto.randomUUID(), trackId: firstPart, stemName: stemName as StemName });
      needsRedirect = true;
    }
  }

  if (!needsRedirect) return { tokens: results, redirect: null };
  const param = results
    .map(t => t.stemName ? `${t.uuid}:${t.trackId}:${t.stemName}` : `${t.uuid}:${t.trackId}`)
    .join(",");
  return { tokens: results, redirect: param };
}

function encodeSlotsParam(entries: SlotEntry[]): string {
  return entries
    .map((e) => e.slot.stemName
      ? `${e.slot.id}:${e.slot.trackId}:${e.slot.stemName}`
      : `${e.slot.id}:${e.slot.trackId}`)
    .join(",");
}

function pendingKey(trackId: string, stemName: StemName | null): string {
  return stemName ? `${trackId}:${stemName}` : trackId;
}

/**
 * The tempo a slot is HEARD at, before any stretch — its raw tempo times its playback rate.
 *
 * Tempo matching compares this against the anchor's heard tempo. Comparing the slot's *raw*
 * tempo instead was wrong by exactly the slot's own rate: it only agreed when every slot sat
 * at unity, so matching while master speed was at 0.85 left every slave 15% slow, and riding
 * the master dial after a good match flagged the whole rack stale and let auto re-lock
 * re-stretch it into that error. Mirrors multiEngine.slotPlaybackRate.
 */
function heardBpm(rawBpm: number, slot: MultiSlot, masterSpeed: number): number {
  return rawBpm * slotRate(slot, masterSpeed);
}

/** A slot's playback rate. Mirrors multiEngine.slotPlaybackRate. */
function slotRate(slot: MultiSlot, masterSpeed: number): number {
  const base = slot.linkPitch ? slot.speed : slot.speed * Math.pow(2, slot.pitch / 12);
  return slot.bypassMasterSpeed ? base : base * (masterSpeed || 1);
}

/**
 * The anchor's bar, measured in THIS slot's buffer seconds.
 *
 * Phase, Move, Snap and quantize all place things on the anchor's bar, and all four work in
 * file time — loop bounds and playhead are buffer positions, which playback rate does not
 * move. But "the anchor's bar in file seconds" is not one number: a slot playing at a
 * different rate spans a different amount of its own audio in the same wall-clock bar, so
 * the grid has to be scaled by anchorRate / slotRate.
 *
 * quantizeAllToAnchorGrid already did this and Phase/Move did not, so a slot whose Speed
 * differed from the anchor's got quantized to one bar and phased against another — a 1/2
 * bar offset landing 7% early at Speed 0.70 against 0.75. Master speed hides it (it scales
 * both sides equally); a Speed knob or an unlinked Pitch does not.
 */
function anchorBarGridBpm(
  anchorRawBpm: number,
  anchorSlot: MultiSlot | undefined,
  anchorStretch: number,
  slot: MultiSlot,
  masterSpeed: number,
): number {
  const aRate = anchorSlot ? slotRate(anchorSlot, masterSpeed) : 1;
  const eRate = slotRate(slot, masterSpeed);
  // `anchorRawBpm` is measured on the anchor's SOURCE audio, but the engine is playing a
  // buffer that has been stretched away from it — so the bar the rack actually hears is
  // longer by exactly that ratio and this has to divide it back out. Leaving it off made
  // the grid disagree with the transport's own BPM by the anchor's stretch: a 97% anchor
  // read 82 bpm in the transport and handed Phase, Move, Snap and quantize an 80 bpm bar.
  // Only the ANCHOR's stretch belongs here. The slot's own is already accounted for, since
  // the answer is expressed in that slot's buffer seconds, which is what its loop bounds
  // are measured in.
  const aStretch = anchorStretch > 0 ? anchorStretch : 1;
  return (anchorRawBpm * ((aRate || 1) / (eRate || 1))) / aStretch;
}

export function MultiPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const slotsParam = searchParams.get("slots") ?? "";

  const [entries, setEntries] = useState<SlotEntry[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  /** Which outboard synth's front panel is open, by device id. */
  const [synthPanel, setSynthPanel] = useState<string | null>(null);
  /**
   * Bumped when a session writes new synth patches, to force the panels to remount.
   *
   * A panel reads its stored state once, into a ref, because nothing else ever changes it
   * behind the panel's back. Loading a session does exactly that, and without a remount
   * the restored patch sits in storage while the screen — and the synth — keep the old
   * one. Used as part of the React key.
   */
  const [midiEpoch, setMidiEpoch] = useState(0);

  /**
   * Plugged in means on screen.
   *
   * A synth sitting in the MIDI port list with nothing in the UI to show for it is just a
   * button you have to know about, and the whole point of these panels is not having to
   * know the hardware. So the first time a device's port appears, its panel opens itself.
   *
   * First time ONLY — the ports list re-emits whenever anything is plugged or unplugged,
   * and a panel that reopened on each of those could never be closed.
   */
  const autoOpenedRef = useRef(new Set<string>());
  useEffect(() => {
    const check = () => {
      const names = midiOut.ports().map((p) => p.name);
      // Only ONE panel opens per pass, even with the whole rig plugged in. Every device
      // found is marked seen, so the rest do not pop open later as ports re-enumerate —
      // three panels fighting over one slot would just show whichever was last in the list.
      let opened = false;
      for (const d of MIDI_DEVICES) {
        if (autoOpenedRef.current.has(d.id)) continue;
        if (!names.some((n) => matchesPort(d, n))) continue;
        autoOpenedRef.current.add(d.id);
        if (!opened) { setSynthPanel(d.id); opened = true; }
      }
    };
    check();
    return midiOut.subscribe(check);
  }, []);
  const [referenceSlotId, setReferenceSlotId] = useState<string | null>(null);
  /** Slot whose tempo the others stretch to match. Independent of the key anchor. */
  const [tempoAnchorId, setTempoAnchorId] = useState<string | null>(null);
  /**
   * Result of the last quantize pass.
   *
   * Still written by every path that quantizes, because the failure cases ("still loading",
   * "backup failed") are worth keeping. It no longer has a home in the transport: the Match
   * panel shows whether each dimension is done, on the button that does it, and a second
   * running commentary beside those ticks was the clutter.
   */
  const [gridNote, setGridNote] = useState<string | null>(null);
  void gridNote;
  const [autoRelock, setAutoRelock] = useState<boolean>(loadAutoRelock);
  const autoRelockRef = useRef(autoRelock);
  autoRelockRef.current = autoRelock;
  // IDM mode: a loop-search preference, read by every path that picks a loop. A ref as well
  // as state because the pickers run inside async flows that would otherwise close over a
  // stale value.
  const [idmMode, setIdmMode] = useState<boolean>(loadIdmMode);
  const idmModeRef = useRef(idmMode);
  idmModeRef.current = idmMode;
  const [idmBalance, setIdmBalance] = useState<number>(loadIdmBalance);
  const idmBalanceRef = useRef(idmBalance);
  idmBalanceRef.current = idmBalance;
  /**
   * What the loop ranker is handed: `false` when the switch is off, otherwise the dial.
   *
   * One helper rather than the ternary at each of the three call sites — a site that reads
   * only the mode would run the ranking at the default balance while the dial says otherwise,
   * and nothing on screen would say so.
   */
  const idmArg = () => (idmModeRef.current ? idmBalanceRef.current : false as const);

  /**
   * Per-buffer BPM cache. estimateBpm costs ~30ms on a 3-minute stem, and stale detection
   * would otherwise re-measure every slot on every render — a quarter-second stall per
   * frame with a full rack. Keyed on buffer identity, which is stable for a given decode.
   */
  const bpmCacheRef = useRef(new WeakMap<AudioBuffer, number | undefined>());
  const sourceBpm = useCallback((buf: AudioBuffer | null): number | undefined => {
    if (!buf) return undefined;
    const cache = bpmCacheRef.current;
    if (cache.has(buf)) return cache.get(buf);
    const bpm = estimateBpm(buf);
    cache.set(buf, bpm);
    return bpm;
  }, []);

  // estimateBpm autocorrelates the whole buffer, so this must not run per render. Keyed on
  // the anchor's buffer identity rather than `entries` — playback and stretch flags churn
  // that array constantly, and none of them change the anchor's tempo.
  const anchorEntryForBpm = entries.find((e) => e.slot.id === tempoAnchorId);
  const anchorBpmSource = anchorEntryForBpm?.sourceBuffer ?? anchorEntryForBpm?.buffer ?? null;
  const anchorDetectedBpm = anchorEntryForBpm?.detectedBpm;
  const anchorBpm = useMemo(() => {
    if (!tempoAnchorId) return undefined;
    return anchorDetectedBpm ?? sourceBpm(anchorBpmSource);
  }, [tempoAnchorId, anchorDetectedBpm, anchorBpmSource, sourceBpm]);

  // Ref mirror: reapplyStretch re-derives phase inside a state updater, which cannot read
  // render-scope values safely.
  const anchorBpmRef = useRef<number | undefined>(undefined);
  anchorBpmRef.current = anchorBpm;

  /**
   * Slots that loaded before the tempo anchor's BPM was known, so their phase could not be
   * restored yet. A playhead offset has no other route back — loop bounds reload from
   * storage on their own, a read position does not — so they are flushed here the moment
   * the anchor resolves.
   */
  const pendingPhaseRestoreRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!anchorBpm || pendingPhaseRestoreRef.current.size === 0) return;
    const anchorEntry = entriesRef.current.find((e) => e.slot.id === tempoAnchorId);
    const anchorSlot = anchorEntry?.slot;
    const ms = masterSettings.masterSpeed ?? 1;
    for (const id of pendingPhaseRestoreRef.current) {
      const slot = entriesRef.current.find((e) => e.slot.id === id)?.slot;
      // Per-slot grid — see anchorBarGridBpm. Falls back to the anchor's own bar for a slot
      // that has since been removed, which is harmless because nothing reads it.
      const barSec = (60 / (slot
        ? anchorBarGridBpm(anchorBpm, anchorSlot, anchorEntry?.stretch ?? 1, slot, ms)
        : anchorBpm)) * 4;
      multiEngine.setPhaseBarSec(id, barSec);
      const target = multiEngine.startPositionFor(id);
      if (Math.abs(target - multiEngine.getLoopStart(id)) > 1e-6) multiEngine.seekSlot(id, target);
    }
    pendingPhaseRestoreRef.current.clear();
  }, [anchorBpm]);


  const [masterSettings, setMasterSettings] = useState<MultiMasterSettings>(() => ({
    gain: 0,
    loopLengthOverride: null,
    masterSpeed: loadMasterSpeed(),
    throwSettings: loadThrowSettings(),
    chopSettings: loadChopSettings(),
  }));
  const [namedSessions, setNamedSessions] = useState<MultiSession[]>(() => loadNamedSessions());
  const [sessionName, setSessionName] = useState("");
  // Lazy initialiser so the header shows the right name on the very first paint after a
  // reload, rather than flashing "Sessions" and correcting itself.
  //
  // Only when the URL actually carries slots, though. The name persists on its own, so an
  // empty rack was restoring the last session's label with nothing loaded under it — and
  // that label is the only thing claiming a session is open, so the page read as a
  // half-restored session rather than the blank slate it was.
  const [activeSessionName, setActiveSessionName] = useState<string | null>(() =>
    (searchParams.get("slots") ?? "").trim() === "" ? null : loadActiveSessionName(),
  );
  const [renamingSession, setRenamingSession] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [sessionsPanelOpen, setSessionsPanelOpen] = useState(false);
  const sessionsPanelRef = useRef<HTMLDivElement>(null);
  const sessionsBtnRef = useRef<HTMLButtonElement>(null);
  const [presets, setPresets] = useState<MultiPreset[]>(() => loadMultiPresets());
  const [throwPresets, setThrowPresets] = useState<ThrowPreset[]>(() => loadThrowPresets());
  const [exportStatus, setExportStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [importStatus, setImportStatus] = useState<"idle" | "importing" | "imported" | "none" | "error">("idle");
  /** Name of the session that just saved — drives the transient ✓ on its row. "" = the new-session form. */
  const [savedFlash, setSavedFlash] = useState<string | null>(null);
  const [isPlayingAll, setIsPlayingAll] = useState(false);
  /**
   * Whether the OUTBOARD gear is playing, which only Play All and Pause All decide.
   *
   * Not `isPlayingAll`: that is polled off the engine, so starting one stem on its own
   * made it true and dragged the hardware in with it. Playing a single slot is a thing
   * you do to hear that slot.
   */
  const [hardwarePlaying, setHardwarePlaying] = useState(false);
  const [library, setLibrary] = useState<{ id: string; title: string }[]>([]);
  const libraryRef = useRef<{ id: string; title: string }[]>([]);
  const libraryPromiseRef = useRef<Promise<{ id: string; title: string }[]> | null>(null);
  /** Track ids already retried for a title, so an unnameable track is not chased forever. */
  const titleRetriedRef = useRef<Set<string>>(new Set());
  /**
   * The slot ids Generate is waiting on, between navigating and their decode finishing.
   *
   * Ids, not a boolean. A boolean fires the setup effect against whatever rack happens to
   * be loaded and not loading — which, on a second Generate pressed over a finished first
   * one, is the OLD rack: it screws that, clears the flag, and the incoming rack arrives to
   * find nothing waiting for it. That is the whole of "generate only periodically works".
   */
  const pendingGenerateRef = useRef<string[] | null>(null);
  /**
   * The slot ids Pulse Rack is waiting on. Ids, not a boolean, for the reason above: a
   * boolean fires against whatever rack happens to be loaded, which on a second press is
   * the old one.
   */
  const pendingPulseRef = useRef<string[] | null>(null);
  const [stemsLibrary, setStemsLibrary] = useState<{ id: string; title: string }[]>([]);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const masterSettingsRef = useRef(masterSettings);
  masterSettingsRef.current = masterSettings;

  /**
   * The tempo the anchor is actually *heard* at, which is what slaves must match.
   *
   * Its detected BPM is the tempo of the raw audio. Playing it faster (Speed, or master
   * speed) or stretching it changes what you hear, so matching slaves to the raw number
   * would leave them audibly off whenever the anchor is not at unity.
   */
  // Depend on the individual tempo-affecting fields, not on the entry object. Quantize
  // rewrites the anchor's loop bounds, which mints a new entry every time — recomputing on
  // identity meant the target tempo could shift right after the slaves matched to it, and
  // they would all read stale immediately.
  const aSpeed = anchorEntryForBpm?.slot.speed ?? 1;
  const aPitch = anchorEntryForBpm?.slot.pitch ?? 0;
  const aLink = anchorEntryForBpm?.slot.linkPitch ?? true;
  const aBypass = anchorEntryForBpm?.slot.bypassMasterSpeed ?? false;
  const aStretch = anchorEntryForBpm?.stretch ?? 1;
  const anchorEffectiveBpm = useMemo(() => {
    if (!anchorBpm || !anchorEntryForBpm) return undefined;
    const base = aLink ? aSpeed : aSpeed * Math.pow(2, aPitch / 12);
    const rate = aBypass ? base : base * (masterSettings.masterSpeed ?? 1);
    // Stretching to ratio r makes the audio r times longer, so its tempo drops by r.
    return (anchorBpm * rate) / (aStretch || 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorBpm, aSpeed, aPitch, aLink, aBypass, aStretch, masterSettings.masterSpeed]);

  /**
   * Slots whose stretch no longer agrees with the anchor's current tempo.
   *
   * The case this catches: you match everything, then re-snap or swap the anchor. Every
   * other slot is now stretched to a tempo that no longer exists, and nothing else in the
   * UI would say so. Only already-matched slots qualify — an untouched slot is unmatched,
   * which is a different thing and shouldn't nag.
   */
  const staleTempoIds = useMemo(() => {
    const out = new Set<string>();
    if (!tempoAnchorId || !anchorEffectiveBpm) return out;
    const ms = masterSettings.masterSpeed ?? 1;
    for (const e of entries) {
      if (e.slot.id === tempoAnchorId || e.loading) continue;
      if (Math.abs(e.stretch - 1) <= 0.005) continue;
      const bpm = e.detectedBpm ?? sourceBpm(e.sourceBuffer);
      if (!bpm) continue;
      // Compared against the anchor's heard tempo, so riding the anchor's Speed knob or
      // stretching it flags the slaves too — those change the grid just as much as
      // re-pinning the anchor does.
      const want = tempoStretchRatio(heardBpm(bpm, e.slot, ms), anchorEffectiveBpm, e.tempoRelation);
      if (Math.abs(want - e.stretch) > 0.01) out.add(e.slot.id);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tempoAnchorId, anchorEffectiveBpm, entries, masterSettings.masterSpeed]);
  /**
   * What Match Tempos would pick for each slot if left to itself.
   *
   * Only for the picker's Auto row. Showing the *resolved* relation there instead made Auto
   * mirror whatever was selected — so an explicit 1⅓ read as "what Auto picks" when Auto
   * only ever returns powers of two.
   */
  const autoRelations = useMemo(() => {
    const out = new Map<string, number>();
    if (!tempoAnchorId || !anchorEffectiveBpm) return out;
    const ms = masterSettings.masterSpeed ?? 1;
    for (const e of entries) {
      if (e.slot.id === tempoAnchorId || e.loading) continue;
      const bpm = e.detectedBpm ?? sourceBpm(e.sourceBuffer);
      if (bpm) out.set(e.slot.id, autoTempoRelation(heardBpm(bpm, e.slot, ms), anchorEffectiveBpm));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tempoAnchorId, anchorEffectiveBpm, entries, masterSettings.masterSpeed]);

  /**
   * Slots sitting on the anchor's tempo right now — matched, whatever their stretch says.
   *
   * The badge used to be "is this buffer stretched away from its source", which is only a
   * proxy and is wrong in the one case that looks most like a bug: a slot whose own tempo
   * already agrees with the anchor needs a ratio of 1.000, so Match Tempo correctly does
   * nothing, the stretch stays at 100%, and every control on the row keeps saying the slot
   * is unmatched. Pressing the button again changes nothing, which reads as a dead button.
   *
   * Derived rather than stored, so it survives a reload the same way the stretch does.
   */
  const tempoOnGrid = useMemo(() => {
    const out = new Set<string>();
    if (!tempoAnchorId || !anchorEffectiveBpm) return out;
    const ms = masterSettings.masterSpeed ?? 1;
    for (const e of entries) {
      if (e.slot.id === tempoAnchorId || e.loading) continue;
      const bpm = e.detectedBpm ?? sourceBpm(e.sourceBuffer);
      if (!bpm) continue;
      const want = tempoStretchRatio(heardBpm(bpm, e.slot, ms), anchorEffectiveBpm, e.tempoRelation);
      if (Math.abs(want - e.stretch) <= 0.01) out.add(e.slot.id);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tempoAnchorId, anchorEffectiveBpm, entries, masterSettings.masterSpeed]);

  /**
   * Re-derive the resolved relation for auto-matched slots after a reload.
   *
   * `effectiveRelation` is display state and is deliberately NOT persisted — only the
   * explicit `tempoRelation` is, because a stored 1 reads as "always play at the anchor's
   * tempo" and suppresses the octave fold. The cost is that an auto-matched slot comes back
   * with `tempoRelation` undefined and so with `effectiveRelation` 1, while its restored
   * stretch plays it at whatever Auto had picked: a slot running at 4x labelled itself
   * "Tempo Matched" with the tick on "Same as anchor", and quantize read the same 1 when
   * deciding whether the relation was grid-safe.
   *
   * Derived rather than stored, like `tempoOnGrid` above and for the same reason. Only
   * matched slots are touched — on an unmatched slot Auto's pick is a proposal, not what is
   * playing, and ticking its row would claim a match that has not happened.
   */
  useEffect(() => {
    if (autoRelations.size === 0) return;
    setEntries((prev) => {
      let changed = false;
      const next = prev.map((e) => {
        if (e.tempoRelation !== undefined || e.loading) return e;
        if (!tempoOnGrid.has(e.slot.id)) return e;
        const auto = autoRelations.get(e.slot.id);
        if (auto === undefined || Math.abs(auto - e.effectiveRelation) < 1e-6) return e;
        changed = true;
        return { ...e, effectiveRelation: auto };
      });
      // Same array back when nothing moved, or this effect's own dependencies change and it
      // runs again forever.
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRelations, tempoOnGrid]);

  /**
   * One line saying what is actually matched, for the Match panel.
   *
   * Derived from the SAME values the per-slot badges read — `entry.isMatched` and
   * `tempoOnGrid` — rather than recomputed, because a summary that disagrees with the badges
   * beside it is worse than no summary.
   *
   * The edge cases are the whole point here, and each one reads differently:
   *  - no anchor set at all: there is nothing to match TO, so say that, not "0 of 2".
   *  - an anchor set but nothing matched yet: "not matched yet", not a bare zero.
   *  - slots still decoding: counts would be wrong and then silently change, so say loading.
   *  - a slot drifted after matching: stale, which is neither matched nor unmatched.
   * The anchor itself is excluded from every count — it is the thing being matched to.
   */
  const matchStatus = useMemo(() => {
    const loaded = entries.filter((e) => !e.loading);
    const loading = entries.length - loaded.length;
    const keyFollowers = loaded.filter((e) => e.slot.id !== referenceSlotId);
    const tempoFollowers = loaded.filter((e) => e.slot.id !== tempoAnchorId);
    return {
      loading,
      hasKeyAnchor: Boolean(referenceSlotId),
      hasTempoAnchor: Boolean(tempoAnchorId),
      keyTotal: keyFollowers.length,
      keyMatched: keyFollowers.filter((e) => e.isMatched).length,
      tempoTotal: tempoFollowers.length,
      tempoMatched: tempoFollowers.filter((e) => tempoOnGrid.has(e.slot.id)).length,
      tempoStale: tempoFollowers.filter((e) => staleTempoIds.has(e.slot.id)).length,
    };
  }, [entries, referenceSlotId, tempoAnchorId, tempoOnGrid, staleTempoIds]);

  const staleTempoIdsRef = useRef<Set<string>>(new Set());
  staleTempoIdsRef.current = staleTempoIds;

  /**
   * Auto re-lock: when enabled, stale slots re-stretch themselves after the anchor settles.
   *
   * Debounced rather than immediate because the anchor's tempo can change many times in a
   * second while a knob is dragged, and each re-lock rebuilds a buffer per slot. Waiting
   * for a pause means one cascade per adjustment instead of one per frame.
   */
  const relockTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!autoRelock || staleTempoIds.size === 0) return;
    if (relockTimerRef.current !== null) window.clearTimeout(relockTimerRef.current);
    relockTimerRef.current = window.setTimeout(() => {
      relockTimerRef.current = null;
      void handleRelockStale();
    }, 600);
    return () => {
      if (relockTimerRef.current !== null) {
        window.clearTimeout(relockTimerRef.current);
        relockTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRelock, staleTempoIds]);
  const referenceSlotIdRef = useRef<string | null>(null);
  referenceSlotIdRef.current = referenceSlotId;
  const tempoAnchorIdRef = useRef<string | null>(null);
  tempoAnchorIdRef.current = tempoAnchorId;
  const pendingSessionSlotsRef = useRef<Map<string, MultiSlot>>(new Map());
  const pendingReferenceIdRef = useRef<string | null>(null);
  const pendingTempoAnchorIdRef = useRef<string | null>(null);
  const viabilityMapRef = useRef<Map<string, boolean>>(new Map());

  // Same rule as the initialiser above, but for navigation rather than reload: an empty
  // `?slots=` means no session is open, so the header must not keep naming one.
  //
  // The initialiser only runs on mount. Clicking the π home link from a loaded session is a
  // client-side nav, so the component never remounts — the rack emptied and the label stayed,
  // leaving a blank slate that claimed a session was open. Clear is not enough either; it is
  // one of several ways to arrive at a bare `/`.
  useEffect(() => {
    if ((searchParams.get("slots") ?? "").trim() === "") setActiveSessionName(null);
  }, [searchParams]);

  // Versions belong to a session, so the list follows whichever one is loaded.
  useEffect(() => { setVersions(loadVersions(activeSessionName)); }, [activeSessionName]);

  // Mirror the active session name to localStorage. Done as an effect rather than at each
  // setter so every path that changes it — save, resave, load, rename, clear — persists.
  useEffect(() => { saveActiveSessionName(activeSessionName); }, [activeSessionName]);

  // Validate the name restored from localStorage once on mount, and only then.
  //
  // Running this on every change raced the save handler: saving sets the name and the
  // session list together, but the effect could see the new name against the old list and
  // null it straight back out, so a freshly saved session never appeared in the header.
  const validatedRestoredNameRef = useRef(false);
  useEffect(() => {
    if (validatedRestoredNameRef.current) return;
    // Wait until the list has actually loaded before judging the name.
    if (namedSessions.length === 0) return;
    validatedRestoredNameRef.current = true;
    if (activeSessionName && !namedSessions.some((s) => s.name === activeSessionName)) {
      setActiveSessionName(null);
    }
  }, [activeSessionName, namedSessions]);

  // Sync initial throw settings to engine on mount; preload Essentia WASM; seed viability cache
  useEffect(() => {
    if (!localStorage.getItem("vandelay:multi:sessions:v1")) {
      loadExportFromServer().then((data) => {
        if (data) { applyImport(data); setMidiEpoch((n) => n + 1); }
      }).catch(() => {});
    }
    multiEngine.setThrowSettings(masterSettings.throwSettings);
    // The engine defaults masterSpeed to 1; without this a persisted value would show in
    // the dial while every slot still played at full rate.
    multiEngine.setMasterSettings(masterSettingsRef.current);
    preloadEssentia().catch(() => {});
    getAllTrackMeta().then((entries) => {
      for (const entry of entries) {
        if (!entry.stemViability) continue;
        for (const [stem, viable] of Object.entries(entry.stemViability)) {
          viabilityMapRef.current.set(`${entry.id}:${stem}`, viable);
        }
      }
    }).catch(() => {});
    // No auto-backup on unmount: multi-state.json is committed to git, and writing it on every
    // page unload left the working tree permanently dirty. Use ↓ Backup in the Sessions panel.
    return () => {
      multiEngine.dispose();
      // The outboard has to stop with everything else. Disposing the engine silenced the
      // speakers and left the MIDI clock streaming at the last tempo for as long as the
      // tab stayed open — the rig kept running after you had walked away from the page.
      midiOut.stop();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch library + history for title resolution and random session. Slot loading awaits
  // `libraryPromiseRef` rather than reading `libraryRef` opportunistically, so a slot can never
  // bake in a raw trackId just because it decoded before this resolved.
  const refreshLibrary = useCallback(() => {
    const p = Promise.all([
      fetch("/api/stems/library", { priority: "high", cache: "no-store" } as RequestInit).then((r) => r.ok ? r.json() as Promise<{ id: string; title: string }[]> : Promise.resolve([])),
      fetch("/api/history", { priority: "high", cache: "no-store" } as RequestInit).then((r) => r.ok ? r.json() as Promise<{ id: string; title: string }[]> : Promise.resolve([])),
    ]).then(([lib, history]) => {
      setStemsLibrary(lib);
      const merged = new Map(history.map((e) => [e.id, e.title]));
      for (const e of lib) merged.set(e.id, e.title);
      const data = Array.from(merged.entries()).map(([id, title]) => ({ id, title }));
      setLibrary(data);
      libraryRef.current = data;
      return data;
    }).catch(() => libraryRef.current);
    libraryPromiseRef.current = p;
    return p;
  }, []);

  useEffect(() => { refreshLibrary(); }, [refreshLibrary]);

  /**
   * A track's title, or its id if the server has none.
   *
   * One lookup, used everywhere a title is needed: waits on the in-flight library fetch, then
   * refetches once if the id is still unknown (separated in another tab since we mounted).
   * The raw id is the last resort, never the first answer.
   */
  const resolveTitle = useCallback(async (trackId: string): Promise<string> => {
    let lib = (await libraryPromiseRef.current) ?? libraryRef.current;
    if (!lib.some((e) => e.id === trackId)) lib = await refreshLibrary();
    return lib.find((e) => e.id === trackId)?.title ?? trackId;
  }, [refreshLibrary]);

  // Back-fill titles when library loads (race: fast IDB-cached tracks finish before library fetch)
  useEffect(() => {
    if (library.length === 0) return;
    setEntries((prev) =>
      prev.map((e) => {
        const libTitle = library.find((l) => l.id === e.slot.trackId)?.title;
        if (!libTitle) return e;
        return { ...e, title: libTitle };
      }),
    );
  }, [library]);

  /**
   * Re-resolve any slot still showing its own trackId.
   *
   * The back-fill above only fires when `library` changes, so a slot that fell through to the
   * raw id while the library was *already* loaded kept it for the rest of the session. Random
   * hit this most, adding several slots at once against one in-flight fetch. Watching the
   * entries instead means the repair runs whenever a bare id is on screen, whatever put it
   * there — and refetching covers the case the library genuinely did not have it yet.
   */
  useEffect(() => {
    // One attempt per id. Without this, a track the server genuinely has no title for
    // refetches on every entries change, and since setEntries always hands back a new array
    // the effect retriggers itself — a refetch loop for as long as the slot is loaded.
    const unresolved = entries
      .filter((e) => e.title === e.slot.trackId && !titleRetriedRef.current.has(e.slot.trackId))
      .map((e) => e.slot.trackId);
    if (unresolved.length === 0) return;
    for (const id of unresolved) titleRetriedRef.current.add(id);

    let cancelled = false;
    void refreshLibrary().then((lib) => {
      if (cancelled || !lib?.length) return;
      setEntries((prev) => {
        let changed = false;
        const next = prev.map((e) => {
          if (e.title !== e.slot.trackId) return e;
          const title = lib.find((l) => l.id === e.slot.trackId)?.title;
          if (!title) return e;
          changed = true;
          return { ...e, title };
        });
        // Same array when nothing moved, so this cannot feed itself a new identity.
        return changed ? next : prev;
      });
    });
    return () => { cancelled = true; };
  }, [entries, refreshLibrary]);

  // Poll engine running state for Play All / Stop All button
  useEffect(() => {
    const id = setInterval(() => setIsPlayingAll(multiEngine.isRunning()), 100);
    return () => clearInterval(id);
  }, []);


  // Global keys: Escape collapses the panels, Space is the transport.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") { setShowPicker(false); setSessionsPanelOpen(false); return; }
      if (e.code !== "Space") return;
      // Every text field in here legitimately takes a space — session name, rename, the
      // picker's search and URL boxes. Typing a space must type a space.
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      // Otherwise it is the transport, so stop the browser doing its two defaults: scrolling
      // the page, and re-activating whichever button still holds focus from the last click.
      e.preventDefault();
      // Read the engine rather than isPlayingAll: that state is polled on a 100ms interval,
      // so a quick second press would act on a stale value and the toggle would stick.
      // Instant both ways, matching the plain Play All / Pause All buttons. Note the
      // defaults invert: handlePlayAll's `instant` is false by default (the 10s fade-in),
      // while handleStopAll's `fade` is false. Leaving both bare faded in but stopped dead.
      // The Fade halves of the transport stay the way to get the slow version.
      if (multiEngine.isRunning()) handleStopAll(false);
      else void handlePlayAll(true);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Close sessions panel on outside click
  useEffect(() => {
    if (!sessionsPanelOpen) return;
    function handleClick(e: MouseEvent) {
      if (
        sessionsPanelRef.current && !sessionsPanelRef.current.contains(e.target as Node) &&
        sessionsBtnRef.current && !sessionsBtnRef.current.contains(e.target as Node)
      ) {
        setSessionsPanelOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [sessionsPanelOpen]);

  // URL reconciler — fires when ?slots= changes
  useEffect(() => {
    // 1. Apply pending reference from session load
    if (pendingReferenceIdRef.current !== null) {
      setReferenceSlotId(pendingReferenceIdRef.current);
      referenceSlotIdRef.current = pendingReferenceIdRef.current;
      pendingReferenceIdRef.current = null;
    }
    // Same staging for the tempo anchor: the session's slot UUIDs are minted fresh on load,
    // so the localStorage anchor (keyed by trackId+stem) must not win over the session's.
    if (pendingTempoAnchorIdRef.current !== null) {
      setTempoAnchorId(pendingTempoAnchorIdRef.current);
      tempoAnchorIdRef.current = pendingTempoAnchorIdRef.current;
      pendingTempoAnchorIdRef.current = null;
    }

    // 2. Parse + redirect check — BEFORE anchor restore
    const { tokens: pairs, redirect } = parseSlotsParam(slotsParam);
    if (redirect !== null) {
      navigate(`/?slots=${redirect}`, { replace: true });
      return;
    }

    // 3. Anchor restore from localStorage — AFTER parseSlotsParam (needs pairs)
    if (referenceSlotIdRef.current === null) {
      const savedAnchor = loadAnchorKey();
      if (savedAnchor) {
        const anchorToken = pairs.find(t => t.trackId === savedAnchor.trackId && t.stemName === savedAnchor.stemName);
        if (anchorToken) {
          setReferenceSlotId(anchorToken.uuid);
          referenceSlotIdRef.current = anchorToken.uuid;
        }
      }
    }

    // Same restore for the tempo anchor. Must also be synchronous (before any await) so the
    // decode loop below sees it when it re-applies each slot's saved stretch.
    if (tempoAnchorIdRef.current === null) {
      const savedTempo = loadTempoAnchorKey();
      if (savedTempo) {
        const token = pairs.find(t => t.trackId === savedTempo.trackId && t.stemName === savedTempo.stemName);
        if (token) {
          setTempoAnchorId(token.uuid);
          tempoAnchorIdRef.current = token.uuid;
        }
      }
    }

    const current = entriesRef.current;

    const next: SlotEntry[] = pairs.map((pair) => {
      const existing = current.find((e) => e.slot.id === pair.uuid);
      if (existing) return existing;
      const id = pair.uuid;
      const slot: MultiSlot = {
        id,
        trackId: pair.trackId,
        stemName: pair.stemName,
        speed: 1,
        pitch: 0,
        linkPitch: true,
        // Drums are unpitched, so holding them at tempo under a slowed bed costs no key
        // relationship. Default the bypass on; the strip's Master/Free toggle overrides it.
        bypassMasterSpeed: pair.stemName === "drums",
        gain: 0,
        muted: false,
        // Overwritten below by the session slot or saved settings; false is only the
        // value a brand-new slot starts with.
        soloed: false,
        effects: { ...DRY_EFFECTS },
        loopStart: 0,
        loopEnd: 0,
      };
      return { slot, title: pair.trackId, error: null, loading: true, buffer: null, detectedKey: undefined, detectedBpm: undefined, isMatched: false, matchedBasePitch: 0, pitchInterval: 12, sourceBuffer: null, stretch: 1, tempoRelation: undefined, effectiveRelation: 1, stretching: false };
    });

    // Remove engine slots no longer in URL
    const nextIds = new Set(next.map((e) => e.slot.id));
    for (const old of current) {
      if (!nextIds.has(old.slot.id)) {
        multiEngine.removeSlot(old.slot.id);
      }
    }

    setEntries(next);

    let cancelled = false;
    (async () => {
      await Promise.all(next.map(async (entry) => {
        if (!entry.loading) return;
        if (cancelled) return;

        const { slot } = entry;
        const label = slot.stemName ? `${slot.stemName}:${slot.trackId}` : `track:${slot.trackId}`;
        console.time(`[multi] ${label} total`);
        let buffer: AudioBuffer;
        try {
          if (slot.stemName === null) {
            const cacheKey = slot.trackId;
            let arrayBuffer = await getCachedAudio(cacheKey);
            console.log(`[multi] ${label} idb: ${arrayBuffer ? "HIT" : "MISS"}`);
            if (!arrayBuffer) {
              console.time(`[multi] ${label} fetch`);
              const res = await fetch(`/api/audio/${slot.trackId}`);
              if (!res.ok) {
                if (res.status === 404) throw new Error("Track not found");
                throw new Error(`Server error ${res.status}`);
              }
              arrayBuffer = await res.arrayBuffer();
              console.timeEnd(`[multi] ${label} fetch`);
              putCachedAudio(cacheKey, arrayBuffer.slice(0));
            }
            console.time(`[multi] ${label} decode`);
            const decodeCtx = new AudioContext();
            buffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
            decodeCtx.close();
            console.timeEnd(`[multi] ${label} decode`);
          } else {
            const cacheKey = `stem:${slot.trackId}:${slot.stemName}:mp3`;
            let arrayBuffer = await getCachedAudio(cacheKey);
            console.log(`[multi] ${label} idb: ${arrayBuffer ? "HIT" : "MISS"}`);
            if (!arrayBuffer) {
              console.time(`[multi] ${label} fetch`);
              const res = await fetch(`/api/stems/${slot.trackId}/${slot.stemName}`);
              if (!res.ok) {
                if (res.status === 404) throw new Error("Stem not found — separate this track first");
                throw new Error(`Server error ${res.status}`);
              }
              arrayBuffer = await res.arrayBuffer();
              console.timeEnd(`[multi] ${label} fetch`);
              putCachedAudio(cacheKey, arrayBuffer.slice(0));
            }
            console.time(`[multi] ${label} decode`);
            const decodeCtx = new AudioContext();
            buffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
            decodeCtx.close();
            console.timeEnd(`[multi] ${label} decode`);
          }
        } catch (e) {
          if (cancelled) return;
          setEntries((prev) =>
            prev.map((en) =>
              en.slot.id === slot.id
                ? { ...en, loading: false, error: e instanceof Error ? e.message : "Failed to load" }
                : en,
            ),
          );
          return;
        }

        if (cancelled) return;

        // Viability check + key cache read — single IDB fetch
        const cachedMeta = await getTrackMeta(slot.trackId);
        // Compute + cache stem viability if not already known
        const stemRole = slot.stemName ?? "full";
        const viabilityKey = `${slot.trackId}:${stemRole}`;
        const cachedViability = cachedMeta?.stemViability?.[stemRole];
        // Transient density rides along with the viability check: both are a cheap pass over
        // a buffer that is already decoded, and a stem loaded by hand should heal its own
        // record rather than waiting for the next library sweep. Measured when EITHER is
        // missing, since the whole library was swept before density existed.
        const needsDensity = cachedMeta?.stemTransients?.[stemRole] === undefined;
        if (cachedViability === undefined || needsDensity) {
          const viable = cachedViability ?? computeStemViability(buffer);
          viabilityMapRef.current.set(viabilityKey, viable);
          // Await the in-flight fetch rather than reading the ref opportunistically — the
          // same rule as the display title. Reading it bare wrote `title: <rawId>` into the
          // metadata cache whenever a slot decoded before the library resolved, and that
          // record outlives the session.
          const metaTitle = await resolveTitle(slot.trackId);
          putTrackMeta({
            ...(cachedMeta ?? { id: slot.trackId, title: metaTitle, duration: buffer.duration, addedAt: Date.now() }),
            stemViability: { ...(cachedMeta?.stemViability ?? {}), [stemRole]: viable },
            stemTransients: {
              ...(cachedMeta?.stemTransients ?? {}),
              [stemRole]: cachedMeta?.stemTransients?.[stemRole] ?? transientDensity(buffer),
            },
          });
        } else {
          viabilityMapRef.current.set(viabilityKey, cachedViability);
        }

        // Peek at the staged session slot; the pendingSlot lookup further down is what
        // actually consumes it from the map.
        const sessionSlot = pendingSessionSlotsRef.current.get(pendingKey(slot.trackId, slot.stemName));
        let detectedKey: string | null | undefined;
        let detectedBpm: number | undefined;
        const stemAnalysis = cachedMeta?.stemAnalysis?.[stemRole];
        if (stemAnalysis) {
          detectedKey = stemAnalysis.key;
          detectedBpm = stemAnalysis.bpm;
          console.log(`[multi] ${label} key cache: HIT (${detectedKey ?? "null"})`);
        } else if (stemRole === "full" && cachedMeta && cachedMeta.detectedKey !== undefined) {
          // Legacy records predate per-stem storage; only trustworthy for the full track.
          detectedKey = cachedMeta.detectedKey;
          detectedBpm = cachedMeta.detectedBpm;
          console.log(`[multi] ${label} key cache: HIT legacy (${detectedKey ?? "null"})`);
        } else if (sessionSlot?.detectedKey !== undefined || sessionSlot?.detectedBpm !== undefined) {
          // Session snapshot as a fallback: the IndexedDB analysis cache usually covers this,
          // but it is a separate store, so a session restored on a machine (or profile) that
          // never analysed these stems would otherwise show ? until Essentia caught up.
          detectedKey = sessionSlot.detectedKey;
          detectedBpm = sessionSlot.detectedBpm;
          console.log(`[multi] ${label} key cache: from session snapshot`);
        } else {
          console.log(`[multi] ${label} key cache: MISS — Essentia will run in background`);
        }
        // If not cached, detectedKey stays undefined — slot shows ? badge, Essentia runs later

        if (cancelled) return;

        const dur = buffer.duration;
        const pk = pendingKey(slot.trackId, slot.stemName);
        const pendingSlot = pendingSessionSlotsRef.current.get(pk);
        const saved = pendingSlot ? null : loadSlotSettings(slot.id);
        let finalSlot: MultiSlot;
        if (pendingSlot) {
          pendingSessionSlotsRef.current.delete(pk);
          // Session loop bounds are absolute seconds in whatever timebase the slot was in
          // when saved — so a stretched slot saved them against its stretched length. The
          // buffer here is the unstretched decode, and reapplyStretch below will rescale
          // these by the same ratio, so divide it out first. Clamping the stretched values
          // against the shorter source duration was truncating the loop, and the error
          // compounded on every save/load cycle.
          const savedRatio =
            pendingSlot.stretch && Number.isFinite(pendingSlot.stretch) && pendingSlot.stretch > 0
              ? pendingSlot.stretch
              : 1;
          const srcStart = pendingSlot.loopStart / savedRatio;
          const srcEnd = pendingSlot.loopEnd / savedRatio;
          finalSlot = {
            ...pendingSlot,
            id: slot.id,
            loopStart: Math.max(0, Math.min(srcStart, dur - 0.01)),
            loopEnd: Math.min(dur, srcEnd > 0 ? srcEnd : dur),
            // Sanitised here too, not only on the per-slot path. A session is JSON written
            // by an older build: a pattern saved before a field existed arrives without it,
            // and `stepsPerBar / rateMul` with an undefined rate is a NaN step length, which
            // silently schedules nothing. Invariant 3 is about exactly this.
            pulse: sanitizePulse(pendingSlot.pulse),
          };
        } else {
          finalSlot = {
            ...slot,
            loopStart: saved ? Math.max(0, saved.loopStartFrac * dur) : 0,
            loopEnd: saved ? Math.min(dur, saved.loopEndFrac * dur) : dur,
            speed: saved?.speed ?? slot.speed,
            pitch: saved?.pitch ?? slot.pitch,
            linkPitch: saved?.linkPitch ?? slot.linkPitch,
            /**
             * A new stem loads at unity, not at a gain somebody guessed for it.
             *
             * computeAutoGain measured the buffer and set a level per slot. It is defensible
             * on paper and it was wrong in use: every stem arrived at a different number
             * nobody chose, a rack never matched what the knobs said twice running, and once
             * patterns were involved — where level is the difference between a pulse and a
             * wash — an invisible per-stem offset was something to undo before anything else
             * could be judged.
             */
            gain: saved?.gain ?? 0,
            muted: saved?.muted ?? slot.muted,
            soloed: saved?.soloed ?? slot.soloed,
            effects: saved?.effects ?? sanitizeEffects({ ...DRY_EFFECTS }),
            bypassMasterSpeed: saved?.bypassMasterSpeed ?? slot.bypassMasterSpeed,
            // Phase is a playhead offset re-applied after decode; this only restores
            // which button reads as active.
            phase: saved?.phase ?? slot.phase,
            // sanitizePulse, not the raw record: a pattern saved before a field existed
            // merges with the defaults rather than reaching the engine half-formed
            // (invariant 3).
            pulse: sanitizePulse(saved?.pulse) ?? slot.pulse,
          };
        }

        // A session load supplies pendingSlot and leaves `saved` null. Reading only `saved`
        // silently reset every match flag to false, which is why a restored session looked
        // unmatched even though the numbers underneath were correct.
        const isMatched = (pendingSlot ? pendingSlot.isMatched : saved?.isMatched) ?? false;
        const matchedBasePitch =
          (pendingSlot ? pendingSlot.matchedBasePitch : saved?.matchedBasePitch) ?? 0;
        const pitchInterval: 1 | 7 | 12 =
          (pendingSlot ? pendingSlot.pitchInterval : saved?.pitchInterval) ?? 12;
        // Re-applied after the slot is live, so the buffer matches the tempo anchor the
        // restored UI claims it is synced to. Guarded against absurd saved values.
        // Session load supplies pendingSlot and leaves `saved` null, so the stretch has to
        // be read from whichever of the two actually provided this slot.
        const savedStretch = pendingSlot ? pendingSlot.stretch : saved?.stretch;
        const restoreStretch =
          savedStretch !== undefined &&
          Number.isFinite(savedStretch) &&
          savedStretch > 0.25 &&
          savedStretch < 4 &&
          Math.abs(savedStretch - 1) > 0.005
            ? savedStretch
            : null;

        // The relation is a choice, not a derivation — read it from whichever layer supplied
        // this slot, exactly like the stretch above. Missing means 1:1, which is what every
        // slot saved before this existed was implicitly at.
        const savedRelation = pendingSlot ? pendingSlot.tempoRelation : saved?.tempoRelation;
        // Stays undefined when nothing was saved: absence means "auto", and turning that
        // into a stored 1 is exactly the bug that suppressed the fold.
        const restoreRelation =
          savedRelation !== undefined && Number.isFinite(savedRelation) && savedRelation > 0
            ? savedRelation
            : undefined;

        const title = await resolveTitle(slot.trackId);

        if (cancelled) return;

        await multiEngine.addSlot(finalSlot, buffer);
        console.timeEnd(`[multi] ${label} total`);
        console.log(`[multi] ${label} READY (key: ${detectedKey ?? "pending"})`);

        // Hold the ratio before anything can see this slot. It is published at stretch 1 and
        // rebuilt a second later, and every writer in that gap would otherwise save the 1.
        if (restoreStretch !== null) holdSlotStretch(slot.id, restoreStretch);

        // Slot is now playable — display immediately
        setEntries((prev) =>
          prev.map((en) =>
            en.slot.id === slot.id
              // stretching starts true when a restore is pending, so the Stretch and Snap
              // controls are disabled for the second the rebuild takes — the same second in
              // which this entry's `stretch` reads 1 and is not yet true. What storage does
              // in that window is handled by holdSlotStretch, not by this flag.
              ? { ...en, slot: finalSlot, title, loading: false, error: null, buffer, sourceBuffer: buffer, stretch: 1, tempoRelation: restoreRelation, effectiveRelation: restoreRelation ?? 1, stretching: restoreStretch !== null, detectedKey, detectedBpm, isMatched, matchedBasePitch, pitchInterval }
              : en,
          ),
        );

        // Engine holds the freshly decoded (unstretched) buffer here, so the base is 1.
        // Phase is a playhead offset, and a read position is not persisted the way loop
        // bounds are — so re-apply it from the saved value. Without this a reloaded slot
        // would show its phase in the UI while playing perfectly on the beat.
        //
        // Must run AFTER any stretch. swapBuffer rescales the playhead by the stretch
        // ratio, so a nudge applied first gets scaled with it — but a phase offset is a
        // fraction of a bar and the bar does not change when audio is stretched. Applying
        // it first left a stretched slot off by (1 - ratio) of its offset.
        const applyRestoredPhase = () => {
          if ((finalSlot.phase ?? 0) <= 0) return;
          // Falling back to this slot's own tempo is only right when nothing else defines
          // the grid. With an anchor pinned but not yet decoded, its BPM is simply not
          // known yet — guessing here restores the offset against a different bar length,
          // and nothing seeks the slot again afterwards to correct it. Defer instead.
          const anchored = tempoAnchorIdRef.current !== null;
          const bpm = anchorBpmRef.current ?? (anchored ? undefined : detectedBpm);
          if (!bpm) {
            if (anchored) pendingPhaseRestoreRef.current.add(slot.id);
            return;
          }
          // Tell the engine the bar length first, then let it compute the offset — one
          // implementation shared with rewind and Play All, so they cannot disagree.
          // Per-slot grid, matching what SlotStrip pushes down once it renders: the anchor's
          // raw bar is only this slot's bar when the two play at the same rate.
          const phaseGrid = anchorBpmRef.current !== undefined
            ? anchorBarGridBpm(
                anchorBpmRef.current,
                entriesRef.current.find((e) => e.slot.id === tempoAnchorIdRef.current)?.slot,
                entriesRef.current.find((e) => e.slot.id === tempoAnchorIdRef.current)?.stretch ?? 1,
                finalSlot,
                masterSettingsRef.current.masterSpeed ?? 1,
              )
            : bpm;
          multiEngine.setPhaseBarSec(slot.id, (60 / phaseGrid) * 4);
          const target = multiEngine.startPositionFor(slot.id);
          if (Math.abs(target - multiEngine.getLoopStart(slot.id)) > 1e-6) {
            multiEngine.seekSlot(slot.id, target);
          }
        };

        if (restoreStretch !== null) {
          void reapplyStretch(slot.id, buffer, restoreStretch, 1)
            .then(applyRestoredPhase)
            .finally(() => releaseSlotStretch(slot.id));
        } else {
          applyRestoredPhase();
        }

        saveSlotSettings(finalSlot.id, {
          speed: finalSlot.speed, pitch: finalSlot.pitch, linkPitch: finalSlot.linkPitch,
          gain: finalSlot.gain, muted: finalSlot.muted, soloed: finalSlot.soloed, effects: finalSlot.effects,
          loopStartFrac: finalSlot.loopStart / dur, loopEndFrac: finalSlot.loopEnd / dur,
          // The restored values, not the session's alone: on a plain refresh pendingSlot is
          // undefined, so this wrote `undefined` over the flag the record had just supplied
          // and a matched rack came back reading unmatched on the second reload.
          isMatched, matchedBasePitch,
          bypassMasterSpeed: finalSlot.bypassMasterSpeed,
          pitchInterval,
          // Keep the ratio we are about to re-apply, so a refresh before any further edit
          // does not lose it.
          stretch: restoreStretch ?? undefined,
          tempoRelation: restoreRelation,
          phase: finalSlot.phase,
          pulse: finalSlot.pulse,
        });

        // Background analysis — only if this stem has no cached result at all. Keyed on the
        // record's presence, not on detectedKey: unpitched stems cache a null key with a
        // valid BPM, and gating on the key alone would re-analyse them on every load.
        // A record written before key/tempo were decoupled can hold a key with no BPM (or
        // neither). Treat a missing BPM as incomplete so those heal on load instead of
        // staying stale forever behind a cache HIT.
        const analysisCached = stemAnalysis !== undefined
          ? stemAnalysis.bpm !== undefined
          : stemRole === "full" && cachedMeta?.detectedKey !== undefined
            && cachedMeta?.detectedBpm !== undefined;
        if (!analysisCached) {
          (async () => {
            try {
              console.time(`[multi] ${label} essentia`);
              const result = await analyzeAudio(buffer);
              console.timeEnd(`[multi] ${label} essentia`);
              console.log(`[multi] ${label} key detected: ${result?.key ?? "null"}`);
              if (cancelled) return;
              const key = result?.key ?? null;
              const bpm = result?.bpm;
              // Await the in-flight fetch rather than reading the ref opportunistically — the
          // same rule as the display title. Reading it bare wrote `title: <rawId>` into the
          // metadata cache whenever a slot decoded before the library resolved, and that
          // record outlives the session.
          const metaTitle = await resolveTitle(slot.trackId);
              // Re-read: several stems of one track analyse concurrently and each would
              // otherwise write a stale copy of the record, dropping the others' results.
              const fresh = (await getTrackMeta(slot.trackId)) ?? cachedMeta;
              await putTrackMeta({
                ...(fresh ?? { id: slot.trackId, title: metaTitle, duration: dur, addedAt: Date.now() }),
                stemAnalysis: {
                  ...(fresh?.stemAnalysis ?? {}),
                  [stemRole]: { key, bpm },
                },
              });
              if (cancelled) return;

              // Update key badge only — matching is manual via "Match All"
              setEntries((prev) =>
                prev.map((en) =>
                  en.slot.id === slot.id ? { ...en, detectedKey: key, detectedBpm: bpm } : en,
                ),
              );
            } catch {
              if (!cancelled) setEntries((prev) => prev.map((en) => en.slot.id === slot.id ? { ...en, detectedKey: null } : en));
            }
          })();
        }
      }));
    })();

    return () => { cancelled = true; };
  }, [slotsParam]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Whether a slot still counts as key-matched to the reference.
   *
   * Speed must match exactly, and pitch must sit a whole number of octaves from the pitch
   * the match produced. The octave allowance is deliberate: the ▼▲ buttons shift by 12 and
   * a slot an octave away is still in key, so the badge should survive that. A pitch moved
   * to any other interval is genuinely no longer matched.
   */
  function computeIsMatched(slot: MultiSlot, matchedBasePitch: number, refSpeed: number): boolean {
    if (Math.abs(slot.speed - refSpeed) > 0.001) return false;
    const diff = slot.pitch - matchedBasePitch;
    return (((diff % 12) + 12) % 12) < 0.01;
  }

  function handleSlotChange(id: string, patch: Partial<MultiSlot>) {
    setEntries((prev) =>
      prev.map((e) => {
        if (e.slot.id !== id) return e;
        // Re-evaluate rather than only clearing on a speed change: turning the Pitch knob
        // to an off-key interval also breaks the match, and previously left the badge on
        // with a stale matchedBasePitch driving the octave buttons.
        const nextSlot = { ...e.slot, ...patch };
        // From `prev`, not entriesRef: inside an updater the ref may be a render behind.
        const refSlot = prev.find((x) => x.slot.id === referenceSlotIdRef.current)?.slot;
        // Only a patch that moves the rate can change whether a slot is in tune with the
        // anchor — and that is the same condition `clearMatch` below already uses.
        //
        // This used to run on EVERY patch and assign the result straight to isMatched, so
        // turning Grit, or any other effect, or the gain, or a loop handle, could drop the
        // badge. Worse, only the clearMatch branch writes to storage, so the flag came back
        // on the next reload — which is exactly how it read from the outside: stems going
        // unmatched at random after playing with the rack for a while.
        const ratePatch = patch.speed !== undefined || patch.pitch !== undefined;
        const stillMatched = !ratePatch
          ? e.isMatched
          : e.isMatched && refSlot !== undefined && e.slot.id !== refSlot.id
            ? computeIsMatched(nextSlot, e.matchedBasePitch, refSlot.speed)
            : e.isMatched && refSlot === undefined
              ? false
              : e.isMatched;
        const clearMatch = ratePatch && !stillMatched;
        const updated = { ...e, slot: nextSlot, isMatched: clearMatch ? false : stillMatched };
        if (clearMatch) {
          const dur = e.buffer?.duration ?? 1;
          const s = updated.slot;
          saveSlotSettings(s.id, {
            speed: s.speed, pitch: s.pitch, linkPitch: s.linkPitch,
            gain: s.gain, muted: s.muted, soloed: s.soloed, effects: s.effects,
            loopStartFrac: s.loopStart / dur, loopEndFrac: s.loopEnd / dur,
            isMatched: false, matchedBasePitch: 0,
            bypassMasterSpeed: s.bypassMasterSpeed,
            pitchInterval: e.pitchInterval,
            // saveSlotSettings replaces the whole record, so omitting this dropped the
            // stretch and the slot came back unstretched on the next refresh.
            stretch: e.stretch,
            tempoRelation: e.tempoRelation,
            phase: s.phase,
            pulse: s.pulse,
          });
        }
        return updated;
      }),
    );
  }

  function handleRemoveSlot(id: string) {
    if (referenceSlotId === id) {
      setReferenceSlotId(null);
      clearAnchorKey();
    }
    if (tempoAnchorId === id) {
      setTempoAnchorId(null);
      tempoAnchorIdRef.current = null;
      clearTempoAnchorKey();
    }
    const remaining = entriesRef.current.filter((e) => e.slot.id !== id);
    const param = encodeSlotsParam(remaining);
    navigate(param ? `/?slots=${param}` : "/");
  }

  function handlePickerConfirm(trackId: string, stemName: StemName | null) {
    setShowPicker(false);
    if (entries.length >= MAX_STEMS) return;
    const uuid = crypto.randomUUID();
    const token = stemName ? `${uuid}:${trackId}:${stemName}` : `${uuid}:${trackId}`;
    const current = encodeSlotsParam(entries);
    const param = current ? `${current},${token}` : token;
    navigate(`/?slots=${param}`);
  }

  /**
   * Hand the key anchor to a slot that is already in key, without disturbing anything.
   *
   * Unlike handleSetReference this does NOT clear every slot's matched flag. A slot that is
   * already matched is already in the anchor's key, so with it as the reference every other
   * slot is still exactly where it should be — matchSlotToReference subtracts the
   * reference's own pitch offset, so re-running it would be a no-op. Dropping the badges
   * would only invite a re-match that moves pitches for no reason.
   *
   * No audio is touched here at all, which is what makes the key handover even safer than
   * the tempo one.
   */
  function handleTakeReference(slotId: string) {
    const entry = entriesRef.current.find((e) => e.slot.id === slotId);
    if (!entry) return;
    setReferenceSlotId(slotId);
    referenceSlotIdRef.current = slotId;
    saveAnchorKey(entry.slot.trackId, entry.slot.stemName);
  }

  function handleSetReference(slotId: string) {
    const isAlreadyRef = referenceSlotIdRef.current === slotId;
    const newRefId = isAlreadyRef ? null : slotId;
    setReferenceSlotId(newRefId);
    setEntries((prev) => prev.map((e) => ({ ...e, isMatched: false })));
    if (newRefId) {
      const entry = entriesRef.current.find((e) => e.slot.id === newRefId);
      if (entry) {
        saveAnchorKey(entry.slot.trackId, entry.slot.stemName);
        // Read its key from the loop that was just chosen, not the middle of the file —
        // the same moment and the same reasoning as Set Tempo Anchor.
        void redetectFromLoop(newRefId);
      }
    } else {
      clearAnchorKey();
    }
  }

  function persistMatchedState(entry: SlotEntry, isMatched: boolean, matchedBasePitch: number) {
    const dur = entry.buffer?.duration ?? 1;
    const s = entry.slot;
    saveSlotSettings(s.id, {
      speed: s.speed,
      pitch: s.pitch,
      linkPitch: s.linkPitch,
      gain: s.gain,
      muted: s.muted,
      soloed: s.soloed,
      effects: s.effects,
      loopStartFrac: s.loopStart / dur,
      loopEndFrac: s.loopEnd / dur,
      isMatched,
      matchedBasePitch,
      bypassMasterSpeed: s.bypassMasterSpeed,
      pitchInterval: entry.pitchInterval,
      stretch: entry.stretch,
      tempoRelation: entry.tempoRelation,
      phase: s.phase,
      pulse: s.pulse,
    });
  }

  /**
   * Persist a slot from state that has actually COMMITTED.
   *
   * The three callers below all derive their next entry inside a `setEntries` updater, which
   * is right — `entriesRef.current` is a render behind (invariant 17). What was wrong was
   * reading the value the updater assigned on the very next line: React only runs an updater
   * eagerly while the fiber has no update already queued, and these paths always have one
   * (the `stretching: true` flag, or the previous slot in the quantize loop). The updater is
   * then deferred to render time, the captured variable is still null, and the write is
   * skipped in silence.
   *
   * That is how a re-matched slot came back at its OLD stretch after a refresh while the
   * engine, the UI and a saved session all carried the new one — nothing looked broken until
   * the page reloaded, and the autosave record still held loop fractions and a gain from
   * whenever the write last happened to land.
   *
   * A `setTimeout(0)` is NOT after the commit, which is how this was written first and how
   * it kept failing: on the decode path the timer fired while entriesRef still said stretch
   * 1, so it wrote a 1 over the ratio that had just been restored, and the next load came up
   * flat. Headless trace of the second write on a restore:
   *
   *     WRITE stretch=1 :: saveSlotSettings <- persistMatchedState <- persistSlotAfterCommit
   *
   * An effect on `entries` is after the commit by definition, so that is what flushes the
   * queue. A slot removed in the meantime simply has nothing to write.
   */
  const pendingPersistRef = useRef<Set<string>>(new Set());
  function persistSlotAfterCommit(slotId: string) {
    pendingPersistRef.current.add(slotId);
  }
  useEffect(() => {
    if (pendingPersistRef.current.size === 0) return;
    for (const id of Array.from(pendingPersistRef.current)) {
      // From `entries` — the committed value this effect was handed.
      const e = entries.find((x) => x.slot.id === id);
      if (!e) { pendingPersistRef.current.delete(id); continue; }
      // Not the commit we are waiting for. On the decode path React commits the
      // `stretching: true` flag AFTER the whole synchronous rebuild has already run, so the
      // first commit this effect sees still carries stretch 1 — writing there is exactly
      // the bug, and it is two commits early. Stay queued until the slot is settled.
      if (e.stretching) continue;
      pendingPersistRef.current.delete(id);
      persistMatchedState(e, e.isMatched ?? false, e.matchedBasePitch ?? 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);

  async function matchSlotToReference(targetSlotId: string) {
    if (!referenceSlotIdRef.current || targetSlotId === referenceSlotIdRef.current) return;
    // Measure both sides from their loops before comparing, for the same reason tempo does:
    // detection on load reads the middle of the file, and the loop is the part being played.
    // Both calls are cached per slot+loop, so Lock All does not re-analyse what the tempo
    // pass already measured.
    await redetectFromLoop(referenceSlotIdRef.current);
    await redetectFromLoop(targetSlotId);

    const refEntry = entriesRef.current.find((e) => e.slot.id === referenceSlotIdRef.current);
    const targetEntry = entriesRef.current.find((e) => e.slot.id === targetSlotId);
    if (!refEntry || !targetEntry) return;

    const speed = refEntry.slot.speed;
    const linkPitch = refEntry.slot.linkPitch;
    /**
     * With no key to go on, follow the anchor rather than sitting at zero.
     *
     * Zero used to be the answer here, and it was only ever right because the anchor was
     * always at zero too — the two agreed by accident. Once the anchor can be transposed,
     * zero means "four semitones away from everything else", and a drum stem has no key by
     * nature, so it is the single most likely slot to land there. Copying the anchor's
     * pitch moves the whole rack together, which is the honest reading of "no key": no
     * interval to correct, so don't invent one.
     *
     * Harmless when `linkPitch` is on, since the rate ignores pitch entirely then.
     */
    let pitch = refEntry.slot.pitch;

    const refKey = refEntry.detectedKey;
    const tgtKey = targetEntry.detectedKey;
    if (refKey && tgtKey) {
      const refSem = rootSemitone(refKey);
      const tgtSem = rootSemitone(tgtKey);
      if (refSem !== null && tgtSem !== null) {
        // Shortest way round the circle. The raw difference can be as much as 11 semitones,
        // and shifting a stem down eleven to reach a note one semitone up is nearly an
        // octave of pitch-shifting artefacts for no musical gain — with linkPitch on it
        // drags the speed with it too. Wrapped into [-6, +6]; computeIsMatched compares
        // modulo 12, so the badge is unaffected.
        const raw = tgtSem - refSem;
        const shortest = ((raw + 6) % 12 + 12) % 12 - 6;
        pitch = refEntry.slot.pitch - shortest;
      }
    }

    multiEngine.updateSlot(targetSlotId, { speed, pitch, linkPitch });
    setEntries((prev) =>
      prev.map((e) =>
        e.slot.id === targetSlotId
          ? { ...e, slot: { ...e.slot, speed, pitch, linkPitch }, isMatched: true, matchedBasePitch: pitch }
          : e,
      ),
    );
    persistMatchedState({ ...targetEntry, slot: { ...targetEntry.slot, speed, pitch, linkPitch } }, true, pitch);
  }

  /**
   * Re-apply a stretch ratio saved from a previous session.
   *
   * Distinct from stretchSlotToTempoAnchor: the ratio is already known, so no BPM detection
   * runs and no settings are re-persisted — this only rebuilds the audio the saved state
   * already describes. Also used with stretch = 1 to return a slot to its source tempo.
   */
  /**
   * Apply a known stretch ratio to a slot.
   *
   * `baseStretch` is what the engine currently holds for this slot (1 on the decode path,
   * the live ratio when re-stretching). It is passed in rather than read from entriesRef
   * because this runs immediately after setEntries on the load path, before React has
   * re-rendered — the ref still holds the previous array and the slot would not be found.
   */
  async function reapplyStretch(
    slotId: string,
    source: AudioBuffer,
    stretch: number,
    baseStretch: number,
  ) {
    setEntries((prev) => prev.map((e) => (e.slot.id === slotId ? { ...e, stretching: true } : e)));
    // Yield so the spinner paints before the synchronous stretch blocks the thread.
    await new Promise((r) => setTimeout(r, 0));
    try {
      const stretched = stretchBuffer(source, stretch);
      multiEngine.swapBuffer(slotId, stretched, stretch / baseStretch);
      const loopStart = multiEngine.getLoopStart(slotId);
      const loopEnd = multiEngine.getLoopEnd(slotId);

      // Derive from the updater's own `prev`, which is always current; the write itself
      // waits for the commit (see persistSlotAfterCommit).
      setEntries((prev) =>
        prev.map((e) => {
          if (e.slot.id !== slotId) return e;
          // Phase is a playhead offset, not part of the loop bounds, so a stretch only
          // needs to rescale the region — swapBuffer has already done that. The offset
          // itself is a fraction of a bar and the bar does not change, so nothing to redo.
          const ls = loopStart;
          const le = loopEnd;

          const next = {
            ...e,
            buffer: stretched,
            stretch,
            stretching: false,
            slot: {
              ...e.slot,
              loopStart: ls,
              loopEnd: le,
            },
          };
          return next;
        }),
      );
      // Without this a reset back to source tempo would be undone on reload, because the
      // stale saved ratio would simply be re-applied.
      persistSlotAfterCommit(slotId);
    } catch {
      setEntries((prev) => prev.map((e) => (e.slot.id === slotId ? { ...e, stretching: false } : e)));
    }
  }

  /** Manual stretch from the slot's Stretch knob. Always works from the untouched source,
   *  so repeated adjustments cannot compound rounding error. */
  async function handleStretchChange(slotId: string, ratio: number) {
    const entry = entriesRef.current.find((e) => e.slot.id === slotId);
    if (!entry?.sourceBuffer) return;
    // An explicit stretch outranks a restore still in flight: the hold exists to protect a
    // ratio nobody has asked to change, and this is somebody asking.
    releaseSlotStretch(slotId);
    if (Math.abs(ratio - entry.stretch) < 0.005) return;
    // reapplyStretch persists from inside its own state updater, which is the only place
    // that sees the post-stretch buffer and loop bounds together. Writing again here read
    // entriesRef before React had re-rendered, so it saved pre-stretch loop fractions
    // alongside the new ratio — two halves of different timebases.
    await reapplyStretch(slotId, entry.sourceBuffer, ratio, entry.stretch);
  }

  /**
   * Stretch ratio that would bring `targetBpm` onto `anchorBpm`.
   *
   * Extracted so stale detection and the stretch itself use identical math — if they
   * diverged, a slot could be flagged stale immediately after being matched, or stay
   * silent when it genuinely drifted.
   */
  function tempoStretchRatio(targetBpm: number, anchorBpm: number, relation?: number): number {
    if (!Number.isFinite(targetBpm) || !Number.isFinite(anchorBpm) || targetBpm <= 0 || anchorBpm <= 0) {
      return 1;
    }
    // Relation selection, which is what the octave fold this replaces already was:
    // `raw / 2^round(log2(raw))` is exactly "pick the power-of-two relation needing the
    // least stretch". autoTempoRelation applies the same rule over the same grid-safe set,
    // so an un-stepped slot lands where it always did.
    //
    // The fold is still load-bearing. A half-time detection would otherwise demand a 2x
    // stretch, which sounds far worse than the musically equivalent 1x, and picking the
    // nearest-to-unity answer means there is exactly one result for any input — the old
    // [0.7, 1.45] band spanned 2.07x, so a 1 BPM difference flipped the same track between
    // 130% and 93% and moved every delay division with it.
    //
    // What is new is that `relation` can override the choice. Beat detection lands on the
    // wrong multiple often enough that the automatic answer needs an escape hatch; without
    // one, being deterministic just means being consistently wrong.
    const rel = relation ?? autoTempoRelation(targetBpm, anchorBpm);
    return stretchForRelation(targetBpm, anchorBpm, rel);
  }

  /**
   * Stretch one slot so its tempo matches the tempo anchor's.
   *
   * Only touches the audio buffer and loop bounds — never speed/pitch/linkPitch — so a
   * slot can be tempo-matched and key-matched at the same time. That separation is the
   * whole point of stretching rather than resampling.
   */
  /**
   * @param relationOverride tempo relationship to force; omitted means pick automatically.
   *        Stepping passes one so the choice survives the re-stretch it triggers.
   */
  /**
   * The delay a relation's dropdown row advertises, as a patch over the slot's effects.
   *
   * Mirrors what picking that row does, so matching and picking cannot describe different
   * things — the row says "delay 1026ms" and after a match that is what the slot has.
   * Returns null when the relation has no locking delay that fits under the knob's ceiling.
   */
  function delayForRelation(relation: number, anchorHeardBpm: number) {
    if (!Number.isFinite(anchorHeardBpm) || anchorHeardBpm <= 0) return null;
    const beatSec = 60 / anchorHeardBpm;
    const fits = lockingDelays(relation).filter(
      (b) => b * beatSec <= EFFECTS_LIMITS.delayTime.max,
    );
    if (fits.length === 0) return null;
    const delayTime = Math.max(...fits) * beatSec;
    return (effects: MultiSlot["effects"]) => ({
      delayTime,
      // Same rule as the dropdown: switch a silent delay on so the time is audible, but
      // never overwrite a mix already dialled in.
      ...(effects.delayWet <= 0.001 ? { delayWet: 0.5, delayFeedback: 0.35 } : {}),
    });
  }

  /**
   * `remeasure` re-reads the slot's tempo from its loop before computing the ratio.
   *
   * On for the three paths that mean "match this to the anchor" — the per-slot button,
   * Match Tempos, re-lock — because that is exactly when a BPM measured from the wrong part
   * of the file turns into a wrong stretch. Off for a relation step: picking a row from the
   * tempo dropdown should be immediate, and an Essentia pass on every pick is a second of
   * lag on the control that gets used most.
   */
  async function stretchSlotToTempoAnchor(
    targetSlotId: string,
    relationOverride?: number | null,
    remeasure = false,
  ): Promise<string | null> {
    // Returns what happened, for the chip beside the button. Every exit used to be a bare
    // `return`, so the three ways this can legitimately do nothing — no anchor, no
    // readable tempo, already on the grid — were indistinguishable from a dead button.
    const anchorId = tempoAnchorIdRef.current;
    if (!anchorId || anchorId === targetSlotId) return null;
    // Same rule as the manual knob: a match asked for during the restore window decides the
    // ratio, so the hold must not write the old one back over it.
    releaseSlotStretch(targetSlotId);

    const anchorEntry = entriesRef.current.find((e) => e.slot.id === anchorId);
    const target = entriesRef.current.find((e) => e.slot.id === targetSlotId);
    if (!anchorEntry || !target || !target.sourceBuffer) return "still loading";

    const anchorSrc = anchorEntry.sourceBuffer ?? anchorEntry.buffer;
    const anchorRaw = anchorEntry.detectedBpm ?? (anchorSrc ? sourceBpm(anchorSrc) : undefined);
    // Measured from this slot's own loop, for the same reason the anchor is: load-time
    // detection reads the middle of the file, and a stretch ratio built on a BPM from some
    // other section of the track is wrong by exactly that error. Falls back to whatever was
    // already known, so a failed measurement costs nothing but the time it took.
    const measured = remeasure ? await redetectTempoFromLoop(targetSlotId) : undefined;
    const targetBpm = measured ?? target.detectedBpm ?? sourceBpm(target.sourceBuffer);
    if (!anchorRaw || !targetBpm) {
      return !anchorRaw
        ? "no tempo could be read from the anchor"
        : "no tempo could be read from this slot — snap its loop to a few bars and try again";
    }

    // Match the tempo the anchor is *heard* at, not its raw detected BPM: Speed, master
    // speed and its own stretch all move it. Must use the same formula as staleTempoIds or
    // a slot would be re-flagged stale the instant it finished matching.
    const aSlot = anchorEntry.slot;
    const aBase = aSlot.linkPitch ? aSlot.speed : aSlot.speed * Math.pow(2, aSlot.pitch / 12);
    const aRate = aSlot.bypassMasterSpeed ? aBase : aBase * (masterSettingsRef.current.masterSpeed ?? 1);
    const anchorBpm = (anchorRaw * aRate) / (anchorEntry.stretch || 1);

    // Slower target tempo => must play faster => shorter buffer, hence the inversion.
    // A stepped slot keeps its relation across re-matches; an untouched one re-picks, so a
    // slot that was never stepped still follows the anchor automatically.
    // `chosen` may be undefined — that is the signal to let the fold decide, and it must be
    // preserved as undefined so a later re-match decides again rather than freezing today's
    // answer in place.
    // Three-way: `undefined` leaves the slot's own choice alone (what Match Tempos and
    // re-lock want), `null` clears it back to automatic, a number sets it. Without the null
    // case a stored relation is unreachable — which is how a slot written by an earlier
    // build got stuck honouring a relation the user never picked.
    // What the ENGINE currently holds, not what React state says. entriesRef only refreshes
    // on render, so picking a second sweet spot before the first has committed read a stale
    // ratio: the swap then rescaled loop bounds and playhead by stretch/oldStretch against a
    // buffer that was already at the new length, and the loop came out wrong — sometimes
    // collapsed to nothing. swapBuffer keeps the engine's copy current, so it is the truth.
    const held = multiEngine.getBuffer(targetSlotId);
    const currentStretch =
      held && target.sourceBuffer.duration > 0
        ? held.duration / target.sourceBuffer.duration
        : target.stretch;

    const chosen =
      relationOverride === undefined ? target.tempoRelation : (relationOverride ?? undefined);
    // Heard-to-heard: targetBpm is the raw file tempo, so it must be scaled by this slot's
    // own rate before it can be compared against the anchor's heard tempo. Comparing raw to
    // heard was wrong by exactly that rate — see heardBpm.
    const targetHeard = heardBpm(targetBpm, target.slot, masterSettingsRef.current.masterSpeed ?? 1);
    const relation = chosen ?? autoTempoRelation(targetHeard, anchorBpm);
    const stretch = tempoStretchRatio(targetHeard, anchorBpm, relation);

    // Nothing to rebuild, but a step that lands on the same buffer length must still record
    // the relation or the badge and the stale check disagree with what is playing.
    if (Math.abs(stretch - currentStretch) < 0.005) {
      if (chosen !== target.tempoRelation || relation !== target.effectiveRelation) {
        setEntries((prev) =>
          prev.map((e) =>
            e.slot.id === targetSlotId
              ? { ...e, tempoRelation: chosen, effectiveRelation: relation }
              : e,
          ),
        );
      }
      return `already at ${Math.round(anchorBpm)} bpm — nothing to stretch`;
    }

    setEntries((prev) => prev.map((e) => (e.slot.id === targetSlotId ? { ...e, stretching: true } : e)));

    // Yield first: stretchBuffer is synchronous and long, so without this the spinner
    // never paints and the UI just appears frozen.
    await new Promise((r) => setTimeout(r, 0));

    try {
      const stretched = stretchBuffer(target.sourceBuffer, stretch);
      // Ratio is relative to what the engine currently holds, not to the source — and it
      // has to be measured from the engine for the same reason (see currentStretch above).
      multiEngine.swapBuffer(targetSlotId, stretched, stretch / currentStretch);
      const loopStart = multiEngine.getLoopStart(targetSlotId);
      const loopEnd = multiEngine.getLoopEnd(targetSlotId);

      // Apply the relation's delay too, when the caller is a match.
      //
      // The dropdown row advertises a delay for every relation, and picking the row applies
      // it — but Match Tempo set only the relation and the stretch. So after matching, the
      // list described a delay the slot did not have, and because a native select fires no
      // event for the row already selected, there was no way to ask for it. Matching now
      // produces the state the row claims.
      const matchedDelay = remeasure ? delayForRelation(relation, anchorBpm) : undefined;

      // Derive the committed slot from the updater's own `prev`, never from `target`.
      // `target` was read before the two awaits above, so anything the user changed while
      // the buffer was rebuilding — a knob, or the delay the Sweet spots picker writes in
      // the same click — is still at its old value in that copy, and spreading it here put
      // the old value back. That is why picking a second sweet spot appeared to do nothing
      // until you picked it twice: the first attempt genuinely reverted its own delay, in
      // the audio and in storage, not just in the badge.
      setEntries((prev) =>
        prev.map((e) => {
          if (e.slot.id !== targetSlotId) return e;
          const next = {
            ...e,
            buffer: stretched,
            stretch,
            tempoRelation: chosen,
            effectiveRelation: relation,
            stretching: false,
            slot: {
              ...e.slot,
              loopStart,
              loopEnd,
              // Spread onto the slot's CURRENT effects from `prev`, not the captured copy.
              ...(matchedDelay ? { effects: { ...e.slot.effects, ...matchedDelay(e.slot.effects) } } : {}),
            },
          };
          return next;
        }),
      );
      // Persist so the stretch can be re-applied on reload — the buffer itself is memory-only.
      persistSlotAfterCommit(targetSlotId);
      return `stretched to ${Math.round(stretch * 100)}% — now at ${Math.round(anchorBpm)} bpm`;
    } catch {
      setEntries((prev) => prev.map((e) => (e.slot.id === targetSlotId ? { ...e, stretching: false } : e)));
      return "the stretch failed";
    }
  }

  // Persisted like the key anchor. Stretched buffers are memory-only, so the saved stretch
  // ratio on each slot is re-applied after decode — otherwise the restored anchor would
  // claim slots are synced to a tempo they had silently reverted from.
  /**
   * Hand the anchor to a slot that is already matched, without moving anything.
   *
   * A matched slot is, by definition, already playing at the rack's tempo — so declaring it
   * the reference changes nothing audible. It keeps its stretch rather than being reset to
   * its own natural tempo, which is what makes this free: `anchorEffectiveBpm` divides
   * stretch out, so the grid comes out identical and no slave is marked stale.
   *
   * The plain Set Tempo Anchor path stays destructive on purpose. Pinning an UNMATCHED slot
   * really is declaring a new tempo, and everything else does have to follow it.
   *
   * Side effect worth knowing: the anchor then reads e.g. 130% stretch instead of 100%.
   * That is honest — it is the stretch the slot is actually playing at.
   */
  function handleTakeTempoAnchor(slotId: string) {
    const entry = entriesRef.current.find((e) => e.slot.id === slotId);
    if (!entry) return;
    setTempoAnchorId(slotId);
    tempoAnchorIdRef.current = slotId;
    saveTempoAnchorKey(entry.slot.trackId, entry.slot.stemName);
    // Deliberately no reapplyStretch and no redetect: both would change the heard tempo,
    // which is the one thing this path promises not to do.
  }

  function handleSetTempoAnchor(slotId: string) {
    const next = tempoAnchorIdRef.current === slotId ? null : slotId;
    setTempoAnchorId(next);
    tempoAnchorIdRef.current = next;
    const entry = next ? entriesRef.current.find((e) => e.slot.id === next) : null;
    if (entry) saveTempoAnchorKey(entry.slot.trackId, entry.slot.stemName);
    else clearTempoAnchorKey();
    // The anchor defines the tempo, so it plays at its own. A slot that was previously
    // matched to some other anchor would otherwise stay stretched and every other slot
    // would be matched to a tempo that is not actually this slot's.
    if (entry && entry.sourceBuffer && Math.abs(entry.stretch - 1) > 0.005) {
      void reapplyStretch(entry.slot.id, entry.sourceBuffer, 1, entry.stretch);
    }
    if (entry) {
      // Re-read the tempo from the loop, THEN round that loop to whole bars of it. Order
      // matters: quantize uses the detected BPM, so doing it first rounds to the old number.
      //
      // The anchor's loop has to be a whole number of bars or nothing else can hold. Rate
      // alone is not enough — a 3.8-bar loop and a 4-bar loop pull apart every pass however
      // well their tempos agree, and the anchor is the one every other loop is rounded
      // against. Match Tempos already quantized it; setting the anchor and simply playing
      // did not, so a rack that was never matched drifted with nothing to explain why.
      void redetectAnchorTempo(entry.slot.id).then(() => {
        if (tempoAnchorIdRef.current === entry.slot.id) quantizeAllToAnchorGrid(entry.slot.id);
      });
    }
  }

  /**
   * Re-measure a slot's tempo from its loop, at the moment it becomes the tempo anchor.
   *
   * Detection on load reads the middle of the whole file, which is a guess about where the
   * beat lives — on a track with a sparse or beatless middle it comes back wrong or empty.
   * By the time a slot is pinned as the anchor its loop has been chosen deliberately, and
   * that loop is the part being played, so it is the better thing to measure.
   *
   * Only here, and only on pinning. The anchor's BPM is the grid the whole rack is built
   * on: re-measuring it whenever a loop handle moved would restretch every slave and
   * re-derive every delay, mid-session. At the moment of pinning nothing is matched to it
   * yet, so the number is free to move.
   *
   * A failed detection keeps the existing value rather than clearing it — no answer is not
   * evidence that the old answer was wrong.
   */
  async function redetectAnchorTempo(slotId: string) {
    await redetectTempoFromLoop(slotId);
  }

  /**
   * Re-measure one slot's tempo from its own loop, and return the result.
   *
   * Callers are the two deliberate moments a wrong BPM actually costs something: pinning a
   * tempo anchor, and matching a slot to one. Both already involve a loop the user chose,
   * and both are the points where that number turns into a stretch ratio.
   *
   * Returns the new BPM so a caller mid-stretch can use it immediately rather than waiting
   * a render for `entries` to catch up.
   */
  async function redetectTempoFromLoop(slotId: string): Promise<number | undefined> {
    return (await redetectFromLoop(slotId))?.bpm;
  }

  /**
   * One analysis pass per slot, keyed on the loop it was measured from.
   *
   * Key matching and tempo matching both want the loop rather than the middle of the file,
   * and Lock All runs keys then tempos — so without this, every slot would be analysed
   * twice in a row on identical audio. Key extraction is the expensive half (seconds per
   * stem), so sharing the result is most of the saving.
   *
   * The cache is deliberately keyed by the loop bounds as well as the slot: move the loop
   * and the next match genuinely re-measures, which is the whole point of measuring the
   * loop. Cleared when a slot's buffer is replaced, since the bounds then mean something
   * different.
   */
  const regionAnalysisRef = useRef<Map<string, { key: string | null; bpm: number | undefined }>>(new Map());

  async function redetectFromLoop(
    slotId: string,
  ): Promise<{ key: string | null; bpm: number | undefined } | null> {
    const entry = entriesRef.current.find((e) => e.slot.id === slotId);
    if (!entry?.sourceBuffer) return null;
    // Loop bounds live in the STRETCHED timebase; the source buffer is unstretched, so
    // divide the ratio out before using them as positions in it (invariant 18).
    const ratio = entry.stretch > 0 ? entry.stretch : 1;
    const startSec = entry.slot.loopStart / ratio;
    const endSec = entry.slot.loopEnd / ratio;
    if (!(endSec > startSec)) return null;

    const cacheKey = `${slotId}|${startSec.toFixed(3)}|${endSec.toFixed(3)}`;
    let result = regionAnalysisRef.current.get(cacheKey) ?? null;
    if (!result) {
      result = await analyzeRegion(entry.sourceBuffer, startSec, endSec);
      if (!result) return null;
      regionAnalysisRef.current.set(cacheKey, result);
    }

    // A failed half keeps what was already known. No answer is not evidence that the
    // previous answer was wrong.
    const key = result.key ?? entry.detectedKey ?? null;
    const bpm = result.bpm ?? entry.detectedBpm;
    setEntries((prev) =>
      prev.map((e) => (e.slot.id === slotId ? { ...e, detectedKey: key, detectedBpm: bpm } : e)),
    );
    // Persist alongside the load-time result so the next session starts from the better
    // numbers instead of re-measuring the middle of the file.
    const fresh = await getTrackMeta(entry.slot.trackId);
    if (fresh) {
      const role = entry.slot.stemName ?? "full";
      await putTrackMeta({
        ...fresh,
        stemAnalysis: { ...(fresh.stemAnalysis ?? {}), [role]: { key, bpm } },
      });
    }
    return { key, bpm };
  }

  /**
   * Re-stretch only the slots whose ratio no longer agrees with the anchor.
   *
   * Distinct from Match Tempos, which re-stretches everything: after an anchor tempo change
   * the already-correct slots do not need rebuilding, and a stretch per slot is expensive
   * enough to be worth skipping.
   */
  /**
   * Set a slot's tempo relationship to the anchor and re-stretch it there.
   *
   * This is the escape hatch for beat detection landing on the wrong multiple — the failure
   * every DJ tool ships a divide/multiply button for. The automatic answer is deterministic,
   * which without this just means consistently wrong when the detected BPM is off.
   */
  async function handleTempoRelationChange(slotId: string, relation: number | null) {
    const entry = entriesRef.current.find((e) => e.slot.id === slotId);
    if (!entry) return;
    if (relation !== null && (!Number.isFinite(relation) || relation <= 0)) return;
    // Selecting Auto must go through even when the resolved value would not move — the point
    // is to clear the stored choice so future matches decide for themselves.
    if (relation !== null && relation === entry.effectiveRelation) return;
    await stretchSlotToTempoAnchor(slotId, relation);
    // Let React commit before quantizing — quantize enumerates from entriesRef, which is a
    // render behind immediately after the stretch.
    await new Promise((r) => setTimeout(r, 0));
    quantizeAllToAnchorGrid(slotId);
  }

  const relockInFlightRef = useRef(false);
  async function handleRelockStale() {
    const anchorId = tempoAnchorIdRef.current;
    if (!anchorId) return;
    // A single stretch can outlast the 600ms auto re-lock debounce, so the timer can fire
    // again mid-cascade and start a second pass over slots the first is still rebuilding.
    // The two then race on entriesRef and swapBuffer applies a ratio relative to a buffer
    // that has already been replaced.
    if (relockInFlightRef.current) return;
    relockInFlightRef.current = true;
    try {
    const stale = Array.from(staleTempoIdsRef.current);
    for (const id of stale) {
      await stretchSlotToTempoAnchor(id, undefined, true);
      // Yield BEFORE quantizing, not after: quantize enumerates slots from entriesRef, and
      // without the commit it works from the pre-stretch entry.
      await new Promise((r) => setTimeout(r, 0));
      quantizeAllToAnchorGrid(id);
      await new Promise((r) => setTimeout(r, 0));
    }
    } finally {
      relockInFlightRef.current = false;
    }
  }

  /**
   * Key, then tempo, in the one order that works.
   *
   * Match Keys copies the key anchor's Speed onto every slave, and tempo matching *reads*
   * Speed to work out the heard BPM. So keys after tempos invalidates all the tempo work
   * and leaves a row of amber Re-lock buttons. Two buttons, one correct order, and nothing
   * on screen said so — the transport even listed them backwards.
   *
   * Does nothing the two buttons do not; it just removes the chance to get it wrong.
   */
  async function handleLockAll() {
    if (entriesRef.current.some((e) => e.loading)) {
      setGridNote("still loading — try again once every slot has finished");
      return;
    }
    if (referenceSlotIdRef.current) {
      await handleMatchAll();
      // Let the speed/pitch writes commit before the tempo pass reads them. Without this,
      // stretchSlotToTempoAnchor computes the anchor's heard BPM from pre-match Speed.
      await new Promise((r) => setTimeout(r, 0));
    }
    if (tempoAnchorIdRef.current) await handleTempoMatchAll();
  }

  async function handleTempoMatchAll() {
    const anchorId = tempoAnchorIdRef.current;
    if (!anchorId) return;
    // Same reason as quantize: a slot that arrives after the pass is matched to nothing, and
    // the anchor's BPM may still be a guess. Skipping the loading slots is not enough — the
    // grid the rest get rounded to would be one the latecomer never shares.
    if (entriesRef.current.some((e) => e.loading)) {
      setGridNote("still loading — try again once every slot has finished");
      return;
    }
    // Snapshot the ids up front, but re-read each entry inside stretchSlotToTempoAnchor on
    // a committed render: entriesRef only refreshes on render, so without the yield below
    // every iteration after the first sees pre-stretch values — including the anchor's —
    // and slots end up with the wrong ratio, then immediately read as stale.
    const ids = entriesRef.current
      .filter((e) => e.slot.id !== anchorId && !e.loading)
      .map((e) => e.slot.id);
    for (const id of ids) {
      await stretchSlotToTempoAnchor(id, undefined, true);
      // Let React commit so the next iteration reads the updated entries.
      await new Promise((r) => setTimeout(r, 0));
    }
    // Matching rate alone still drifts: a 3.8-bar loop and a 4-bar loop pull apart every
    // pass however well their tempos agree. Quantizing every slot — the anchor included —
    // to the anchor's bar grid is what makes a shared downbeat hold.
    //
    // Quantize reads live loop bounds from the engine, but it enumerates slots from
    // entriesRef, so give React one more frame to commit the final stretch first.
    await new Promise((r) => setTimeout(r, 0));
    quantizeAllToAnchorGrid();
  }

  /**
   * Round every loop to a whole number of the anchor's bars.
   *
   * Reads entriesRef rather than the stretched entries returned above because the stretch
   * pass has already rewritten loop bounds; this must see those, not the pre-stretch values.
   */
  /**
   * Quantize loops onto the tempo anchor's bar grid.
   *
   * `only` restricts it to a single slot, which is what the per-slot Match Tempo button
   * needs — matching one slot's rate without also putting its loop on the grid leaves it
   * drifting against everything else, so both paths run the same quantize.
   */
  function quantizeAllToAnchorGrid(only?: string) {
    const anchorId = tempoAnchorIdRef.current;
    if (!anchorId) return;
    // Quantize rewrites loop bounds in place and persists them — there is no undo. Running
    // it mid-load is destructive twice over: a slot still decoding is skipped and never gets
    // the grid the others were rounded to, and worse, the anchor's own analysis may not have
    // returned, in which case anchorBpm silently falls back to the onset-autocorrelation
    // guess below and every loop is rounded to bars of a tempo that is simply wrong.
    if (entriesRef.current.some((e) => e.loading)) {
      setGridNote("still loading — try again once every slot has finished");
      return;
    }
    const anchor = entriesRef.current.find((e) => e.slot.id === anchorId);
    // sourceBuffer is the untouched decode and never changes, so it is safe to read here
    // even though the rest of the entry may be a render behind.
    const anchorSrc = anchor?.sourceBuffer ?? anchor?.buffer;
    const anchorBpm = anchor?.detectedBpm ?? (anchorSrc ? sourceBpm(anchorSrc) : undefined);
    if (!anchorBpm) return;

    const skipped: string[] = [];
    for (const entry of entriesRef.current) {
      if (only !== undefined && entry.slot.id !== only) continue;
      if (entry.loading || !entry.buffer) continue;
      // A slot at 3:4 or 4:3 does not share the anchor's bar — 3 of its bars span 4 of the
      // anchor's. Rounding it to the anchor's grid would give it a length that is not a whole
      // number of ITS bars, so it would never repeat cleanly. Left exactly where the user put
      // it, silently: the relation they picked already says it is off-grid.
      // effectiveRelation, not the stored choice: an auto-matched slot has no stored value.
      if (!isGridSafeRelation(entry.effectiveRelation)) continue;
      // Loop bounds from the engine, not from entry.slot: this runs immediately after the
      // stretch pass, and React has not re-rendered yet, so entriesRef still holds the
      // pre-stretch bounds. Quantizing those onto an already-stretched buffer put the loop
      // ends in the wrong place. The engine's copy is rescaled by swapBuffer, so it is live.
      const liveSlot = multiEngine.getSlot(entry.slot.id);
      const loopStart = liveSlot?.loopStart ?? entry.slot.loopStart;
      const loopEnd = liveSlot?.loopEnd ?? entry.slot.loopEnd;
      // Phase no longer lives in the loop bounds, so these are already the un-phased loop.
      // The engine also holds the stretched buffer; entry.buffer may still be the old one.
      const liveBuffer = multiEngine.getBuffer(entry.slot.id) ?? entry.buffer;
      // Every slot is already at the anchor's tempo, so the anchor's BPM is the right grid
      // for all of them — including slots whose own detected tempo differs.
      // Bar length has to match in REAL TIME, not in each slot's own file. Every slot plays
      // at a different rate, so quantizing them all to the same file-domain bar gave bars
      // that lasted different amounts of time once played — at Speed 0.70 vs 0.75 that is a
      // 7% drift every bar, which is exactly the "matched but not in sync" symptom.
      //
      // Scaling the grid tempo by this slot's rate makes one bar of ITS buffer last the
      // same wall-clock time as one bar of the anchor's.
      // A slot playing faster consumes more of its own buffer per second, so one heard bar
      // spans MORE of its audio — which is a LOWER tempo in its own file. Shared with Phase
      // and Move via anchorBarGridBpm; they drifted apart once and the symptom (a 1/2 bar
      // offset landing early on a slot with its own Speed) was invisible to every test.
      const slotGridBpm = anchorBarGridBpm(
        anchorBpm,
        anchor?.slot,
        anchor?.stretch ?? 1,
        entry.slot,
        masterSettingsRef.current.masterSpeed ?? 1,
      );

      const q = quantizeToGrid(liveBuffer, loopStart, loopEnd, slotGridBpm);
      if (!q) { skipped.push(entry.title); continue; }
      // Quantizing rewrites the loop to whole bars, which discards any phase offset. The
      // quantized loop becomes the new un-phased base, and the slot's phase is re-applied
      // on top — otherwise the UI would keep showing "½" while the loop sat on the downbeat.
      // Phase is a playhead offset and is applied by the engine, not baked into the loop
      // bounds — so quantize just rounds the region. Adding the offset here as well would
      // apply it twice.
      const finalStart = q.loopStart;
      const finalEnd = q.loopEnd;
      // No carryPlayhead: rounding the region must not drag the audio with it. The engine
      // folds the playhead back in if the shorter loop no longer contains it.
      multiEngine.updateSlot(entry.slot.id, { loopStart: finalStart, loopEnd: finalEnd });
      // Persist from the updater's own `prev`, not from the captured `entry`: the latter is
      // pre-stretch, and persistMatchedState divides by buffer.duration to store loop
      // fractions — using the old duration would save bounds that are wrong on reload.
      setEntries((prev) =>
        prev.map((e) => {
          if (e.slot.id !== entry.slot.id) return e;
          const next = {
            ...e,
            slot: {
              ...e.slot,
              loopStart: finalStart,
              loopEnd: finalEnd,
              // The quantized (unshifted) loop is the base every future phase derives from.
            },
          };
          return next;
        }),
      );
      persistSlotAfterCommit(entry.slot.id);
    }
    // Terse: the button it sits beside already says what was run, so the note only needs
    // to carry the outcome — and the skipped case is the only one worth interrupting for.
    setGridNote(
      [
        // Report the tempo the user HEARS, not the file tempo the maths runs in. Quantize
        // works in file time — loop bounds are buffer positions, which playback rate does
        // not move — so `anchorBpm` here is the anchor's raw tempo. But the slot pickers
        // label the anchor with its heard tempo, and an anchor at Speed 0.70x makes those
        // two differ by exactly that factor. Showing both as "the anchor's tempo" with no
        // qualifier read as a contradiction (120 here, 84 there). Same bar, one clock.
        `${Math.round(anchorEffectiveBpm ?? anchorBpm)} bpm grid`,
        skipped.length ? `${skipped.length} too short` : null,
      ].filter(Boolean).join(" · "),
    );
  }

  async function handleMatchAll() {
    const refId = referenceSlotIdRef.current;
    if (!refId) return;
    // Snapshot the ids: matchSlotToReference awaits an analysis pass, and entriesRef is
    // rebuilt on every render in between.
    const ids = entriesRef.current
      .filter((e) => e.slot.id !== refId && !e.loading)
      .map((e) => e.slot.id);
    for (const id of ids) {
      await matchSlotToReference(id);
      // Let React commit so the next iteration reads the updated entries.
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  /**
   * Generate: three stems that fit, loaded and then set up by Suggest.
   *
   * This was "Random", which shuffled the library — so the rack it produced was a coin flip
   * and nothing about it was matched. The two halves are deliberately separate: picking is
   * the only part that has to work from cached metadata, because a library-wide search
   * cannot decode hundreds of stems; everything after the slots are loaded reuses the
   * Suggest ranking, which has real buffers and so can choose loops, phase and tone.
   *
   * No key anchor is pre-pinned here, unlike Random. Suggest decides both anchors, and
   * seeding one beforehand only constrained the ranking it was about to produce.
   */
  async function handleGenerate() {
    const metas = await getAllTrackMeta();
    const slots = buildGenerateSlots(stemsLibrary, metas, viabilityMapRef.current, maxTrackSec());
    if (!slots) { setSuggestNote("need more separated tracks"); setGenerateStage(null); return; }
    // A generated rack is not the previously loaded session, so drop the label.
    setActiveSessionName(null);
    /**
     * Hand back a stopped rack, always.
     *
     * Nothing in Generate calls play — but `addSlot` auto-joins a slot to a session that is
     * already running, which is right when you add one by hand and wrong here, because
     * Generate replaces the whole rack. Press it over a playing rack (a second Generate, say)
     * and the incoming stems started themselves one by one, mid-setup, while the match and
     * the effects were still being written. It reads as Generate starting playback on its
     * own; it is really the old session never having ended.
     */
    handleStopAll(false);
    setGenerateStage("finding three stems that fit\u2026");
    /**
     * The previous rack's undo snapshot does not describe this one.
     *
     * `handlePickSuggestion` only snapshots when the slot is empty, so a leftover snapshot
     * from the last Generate meant the new rack was never captured — and pressing Undo then
     * wrote slots by ids that no longer exist (restoring nothing) while still clearing both
     * anchors of the rack actually on screen.
     */
    suggestUndoRef.current = null;
    suggestionsRef.current = [];
    setSuggestions([]);
    setSuggestIndex(null);
    const ids = slots.map(() => crypto.randomUUID());
    const param = slots.map((s, i) => `${ids[i]}:${s.trackId}:${s.stemName}`).join(",");
    pendingGenerateRef.current = ids;
    navigate(`/?slots=${param}`);
  }

  /**
   * Slot list for a session write.
   *
   * Both save paths (named save and the resave button) go through this — when they each
   * built the list inline, adding a field to one silently stripped it from the other.
   */
  /**
   * Back the whole store up to the server, and say so when it fails.
   *
   * Every save path goes through here. Most of them used to fire a bare floating promise,
   * so a rejected write left the "saved" tick on screen with nothing written to disk — the
   * session was real but lived only in this browser, which is the one thing the backup
   * exists to prevent.
   */
  function backupToServer() {
    saveExportToServer(buildExport(masterSettingsRef.current)).catch((err) => {
      console.error("[multi] backup to server failed:", err);
      setGridNote("backup to the server failed \u2014 this session is saved in this browser only");
    });
  }

  /** The outboard as it stands, for a session save. */
  function currentMidiState() {
    return { panels: readAllPanels(), patterns: readAllPatterns() };
  }

  function buildSessionSlots(): MultiSlot[] {
    return entriesRef.current.map((e) => ({
      ...e.slot,
      isReference: e.slot.id === referenceSlotIdRef.current,
      isTempoAnchor: e.slot.id === tempoAnchorIdRef.current,
      stretch: e.stretch,
      tempoRelation: e.tempoRelation,
      isMatched: e.isMatched,
      matchedBasePitch: e.matchedBasePitch,
      pitchInterval: e.pitchInterval,
      detectedKey: e.detectedKey,
      detectedBpm: e.detectedBpm,
    }));
  }

  function handleSaveSession() {
    const name = sessionName.trim();
    if (!name || entries.length === 0) return;
    setNamedSessions(saveNamedSession(name, buildSessionSlots(), masterSettings, currentMidiState()));
    setSessionName("");
    // Versions saved before the rack had a name live in the "(unsaved)" bucket; move them
    // across, or naming a session silently orphans everything kept up to that point.
    renameVersionBucket(activeSessionName, name);
    setActiveSessionName(name);
    setVersions(loadVersions(name));
    setSavedFlash(name);
    setTimeout(() => setSavedFlash((n) => (n === name ? null : n)), 2000);
    backupToServer();
  }

  function handleLoadSession(session: MultiSession) {
    setActiveSessionName(session.name);
    // Only when the session actually carries them. One saved before the hardware existed
    // has neither, which is indistinguishable from "deliberately no synths" — and these
    // patches cannot be read back off the units, so wiping them is unrecoverable.
    if (session.midiPanels || session.midiPatterns) {
      if (session.midiPanels) writeAllPanels(session.midiPanels);
      if (session.midiPatterns) writeAllPatterns(session.midiPatterns);
      setMidiEpoch((n) => n + 1);
    }
    const ms = { ...session.masterSettings, masterSpeed: session.masterSettings.masterSpeed ?? 1 };
    setMasterSettings(ms);
    multiEngine.setMasterSettings(ms);
    multiEngine.setThrowSettings(ms.throwSettings);
    saveMasterSpeed(ms.masterSpeed);

    const slotsWithIds = session.slots.map((s) => ({
      ...s,
      id: crypto.randomUUID(), // always fresh so URL changes and reconciler re-runs
    }));

    pendingSessionSlotsRef.current = new Map(
      slotsWithIds.map((s) => [pendingKey(s.trackId, s.stemName), s]),
    );

    const refSlot = slotsWithIds.find((s) => s.isReference);
    pendingReferenceIdRef.current = refSlot ? refSlot.id : null;
    const tempoSlot = slotsWithIds.find((s) => s.isTempoAnchor);
    pendingTempoAnchorIdRef.current = tempoSlot ? tempoSlot.id : null;
    // Only clear when this session actually records anchor state. Sessions saved before
    // isTempoAnchor existed have the field on no slot, which is indistinguishable from
    // "deliberately no anchor" — clearing on those wiped the live anchor (and its
    // localStorage key) every time an older session was loaded.
    const sessionKnowsTempoAnchor = slotsWithIds.some((s) => s.isTempoAnchor !== undefined);
    if (!tempoSlot && sessionKnowsTempoAnchor) {
      setTempoAnchorId(null);
      tempoAnchorIdRef.current = null;
      clearTempoAnchorKey();
    }

    const param = slotsWithIds
      .map((s) => s.stemName ? `${s.id}:${s.trackId}:${s.stemName}` : `${s.id}:${s.trackId}`)
      .join(",");
    multiEngine.stop();
    navigate(param ? `/?slots=${param}` : "/");
  }

  function commitRename(oldName: string) {
    const next = renameDraft.trim();
    setRenamingSession(null);
    if (!next || next === oldName) return;
    const updated = renameNamedSession(oldName, next);
    setNamedSessions(updated);
    // The rename is refused when the new name is already taken. Moving the label regardless
    // left the header naming a different session than the one actually loaded.
    const refused = updated.some((s) => s.name === oldName);
    if (!refused) setActiveSessionName((cur) => (cur === oldName ? next : cur));
  }

  function handleDeleteSession(name: string) {
    setNamedSessions(deleteNamedSession(name));
    // The header names the loaded session; deleting it has to drop the label too.
    setActiveSessionName((cur) => (cur === name ? null : cur));
    backupToServer();
  }

  function handleSavePreset(name: string, preset: Omit<MultiPreset, "name">) {
    setPresets(saveMultiPreset(name, preset));
  }

  function handleDeletePreset(name: string) {
    setPresets(deleteMultiPreset(name));
  }

  function handleApplyPreset(slotId: string, preset: MultiPreset) {
    const patch = {
      effects: preset.effects,
      speed: preset.speed,
      pitch: preset.pitch,
      linkPitch: preset.linkPitch,
      gain: preset.gain,
    };
    multiEngine.updateSlot(slotId, patch);
    setEntries((prev) =>
      prev.map((e) => {
        if (e.slot.id !== slotId) return e;
        const s = { ...e.slot, ...patch };
        const dur = e.buffer?.duration ?? 1;
        saveSlotSettings(s.id, {
          speed: s.speed, pitch: s.pitch, linkPitch: s.linkPitch,
          gain: s.gain, muted: s.muted, soloed: s.soloed, effects: s.effects,
          loopStartFrac: s.loopStart / dur, loopEndFrac: s.loopEnd / dur,
          isMatched: false, matchedBasePitch: 0,
          bypassMasterSpeed: s.bypassMasterSpeed,
          pitchInterval: e.pitchInterval,
          // A preset changes tone, not tempo — preserve the stretch through the overwrite.
          stretch: e.stretch,
          tempoRelation: e.tempoRelation,
          phase: s.phase,
          pulse: s.pulse,
        });
        return { ...e, slot: s, isMatched: false, matchedBasePitch: 0 };
      }),
    );
  }

  const getSlotsAndBuffers = useRef(() => ({
    slots: entriesRef.current.map((e) => e.slot),
    buffers: new Map(entriesRef.current.filter((e) => e.buffer).map((e) => [e.slot.id, e.buffer!])),
    // Read from the engine rather than recomputing: SlotStrip already pushes the bar length
    // down on every grid change, so this is the same number live playback is using.
    phaseBarSec: new Map(
      entriesRef.current.map((e) => [e.slot.id, multiEngine.getPhaseBarSec(e.slot.id)]),
    ),
  }));

  /**
   * Keep the throw's delay time on the anchor's grid, so a throw lands as a dub echo rather
   * than at whatever 250ms happened to be the stored default.
   *
   * The rest of the throw character — feedback 0.72, fully wet, 3.5s reverb, 700Hz filter —
   * is already a proper dub throw and has no business changing with tempo. Only the delay
   * time is a musical length, and it was the one value that ignored the music entirely.
   *
   * Dotted eighth (0.75 of a beat) is the default because it is THE dub echo: it lands
   * between the beats and gallops. Any other division the user has chosen is preserved
   * across tempo changes rather than dragged back to it.
   *
   * Debounced for the same reason the per-slot delay re-sync is: master speed and the
   * anchor's Speed both move the heard tempo continuously while a knob is dragged, and
   * rewriting a delay time per frame is audible as warbling.
   */
  const lastThrowSyncBpmRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const bpm = anchorEffectiveBpm;
    if (!bpm || !Number.isFinite(bpm) || bpm <= 0) return;
    const t = window.setTimeout(() => {
      const prev = lastThrowSyncBpmRef.current;
      lastThrowSyncBpmRef.current = bpm;
      const ts = masterSettingsRef.current.throwSettings;
      const beatSec = 60 / bpm;

      // Which division is it on NOW, at the tempo it was last set against? That is the
      // musical intent to carry forward. Untouched, it is still the stored 0.25s default,
      // which is not a division of anything — treat that as "never set" and give it the
      // dotted eighth rather than leaving it tempo-blind forever.
      const atPrev = prev ? snapDelayToTempo(ts.delayTime, prev, 5) : null;
      const onGrid = atPrev !== null && Math.abs(atPrev.seconds - ts.delayTime) <= 0.005;
      const untouched = Math.abs(ts.delayTime - DEFAULT_THROW_SETTINGS.delayTime) < 1e-6;
      const beats = onGrid ? atPrev.beats : untouched ? 0.75 : null;
      if (beats === null) return;   // deliberately free — leave it exactly where it is

      const delayTime = beats * beatSec;
      if (Math.abs(delayTime - ts.delayTime) < 0.001) return;
      handleThrowSettingsChange({ ...ts, delayTime });
    }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorEffectiveBpm]);

  /**
   * Ranked whole-rack setups, and the one currently applied.
   *
   * Recomputed on demand rather than per render: the ranking scans every stem's spectrum
   * and hit pattern, which is far too expensive to sit anywhere near a render path.
   */
  const suggestionsRef = useRef<SuggestCandidate[]>([]);
  /** Ranked proposals, surfaced so the dropdown can list them rather than cycling blind. */
  const [suggestions, setSuggestions] = useState<SuggestCandidate[]>([]);
  const [versions, setVersions] = useState<MultiVersion[]>(() => loadVersions(loadActiveSessionName()));
  /** Keep the loops the user drew and let the app decide only the rest. */
  const [suggestKeepLoops, setSuggestKeepLoops] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState<number | null>(null);
  const [suggestNote, setSuggestNote] = useState<string | null>(null);
  /** Everything the last suggestion overwrote, so one click puts it all back. */
  const suggestUndoRef = useRef<{ slots: MultiSlot[]; refId: string | null; tempoId: string | null } | null>(null);

  async function applySuggestion(c: SuggestCandidate) {
    // Loops first: everything downstream (quantize, the delay grid, the hit scan) reads
    // them, and matching will rescale them into whatever timebase it produces.
    for (const e of entriesRef.current) {
      const loop = c.loops.get(e.slot.id);
      if (!loop || !(loop.end > loop.start)) continue;
      const ratio = e.stretch || 1;
      const patch = { loopStart: loop.start * ratio, loopEnd: loop.end * ratio };
      multiEngine.updateSlot(e.slot.id, patch);
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === e.slot.id ? { ...x, slot: { ...x.slot, ...patch } } : x)),
      );
    }
    await new Promise((r) => setTimeout(r, 0));

    // Tempo relations BEFORE matching, because matching reads them off the entry.
    //
    // A slot absent from the map is set back to automatic, not left alone — and that is
    // the whole fix for racks coming out at two and four times the anchor's tempo with
    // nothing in the suggestion asking for it. Suggest decided loops and anchors and said
    // nothing at all about this field, so Match honoured whatever relation happened to be
    // stored on the slot from an earlier session, and a stale "4x faster" rode straight
    // through every suggestion. Deciding the whole rack means deciding this too.
    setEntries((prev) =>
      prev.map((x) => {
        const want = c.relations.get(x.slot.id);
        return x.tempoRelation === want ? x : { ...x, tempoRelation: want };
      }),
    );
    await new Promise((r) => setTimeout(r, 0));

    // Anchors next, so the matching below has something to match to. Set directly rather
    // than through the handlers: those re-measure and re-quantize, which this has already
    // decided for itself.
    setReferenceSlotId(c.keyAnchorId);
    referenceSlotIdRef.current = c.keyAnchorId;
    setTempoAnchorId(c.tempoAnchorId);
    tempoAnchorIdRef.current = c.tempoAnchorId;
    const ke = entriesRef.current.find((e) => e.slot.id === c.keyAnchorId);
    if (ke) {
      saveAnchorKey(ke.slot.trackId, ke.slot.stemName);
      // Reset the key anchor to its own pitch, exactly as pinning a tempo anchor resets it
      // to its own tempo. The anchor DEFINES the key, so it must not itself be transposed.
      //
      // This is what produced chipmunks. With Link off, pitch multiplies playback RATE —
      // +24 semitones is 4x speed — and matchSlotToReference copies the anchor's own pitch
      // onto every slave. Picking an anchor that happened to be sitting at +24 handed the
      // whole rack a 4x speed-up that no knob in the suggestion had asked for.
      const reset = { pitch: 0, linkPitch: true };
      multiEngine.updateSlot(ke.slot.id, reset);
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === ke.slot.id ? { ...x, slot: { ...x.slot, ...reset } } : x)),
      );
    }
    const te = entriesRef.current.find((e) => e.slot.id === c.tempoAnchorId);
    if (te) saveTempoAnchorKey(te.slot.trackId, te.slot.stemName);
    await new Promise((r) => setTimeout(r, 0));

    await handleLockAll();

    // Echo and space last: matching rewrites effects on the slots it touches, so writing
    // these first would lose them. The flavour sets them outright rather than only filling
    // in zeros — two suggestions that leave the tone alone sound like the same suggestion,
    // which is exactly what the list felt like. Undo puts the old values back.
    // Read from the updater, not from entriesRef: handleLockAll above rewrites effects on
    // every slot it matches and there is no yield between it and this loop, so the ref can
    // still hold the pre-match tone (invariant 17).
    let committed: SlotEntry[] = [];
    setEntries((prev) => { committed = prev; return prev; });
    for (const e of committed) {
      const id = e.slot.id;
      const delayTime = c.delays.get(id);
      const tone = c.effects.get(id);
      if (delayTime === undefined && !tone) continue;
      const effects = {
        ...e.slot.effects,
        ...(delayTime !== undefined ? { delayTime } : {}),
        ...(tone ?? {}),
      };
      multiEngine.updateSlot(id, { effects });
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === id ? { ...x, slot: { ...x.slot, effects } } : x)),
      );
    }
    await new Promise((r) => setTimeout(r, 0));

    // Phase after everything else: it is a playhead offset measured in the ANCHOR's bar,
    // so it needs the matched timebase the steps above have just produced (invariants
    // 19/20). A slot the candidate does not phase is reset to the downbeat, not left where
    // a previous suggestion put it.
    // Same reason, and it matters more here: the anchor's `stretch` sizes the bar every
    // phase offset is measured in, and lock-all is what changed it.
    setEntries((prev) => { committed = prev; return prev; });
    const pa = committed.find((e) => e.slot.id === c.tempoAnchorId);
    const paBpm = pa?.detectedBpm;
    if (paBpm && paBpm > 0) {
      const ms = masterSettingsRef.current.masterSpeed ?? 1;
      for (const e of committed) {
        const want = c.phases.get(e.slot.id) ?? 0;
        const have = e.slot.phase ?? 0;
        const barSec = (60 / anchorBarGridBpm(paBpm, pa?.slot, pa?.stretch ?? 1, e.slot, ms)) * 4;
        multiEngine.setPhaseBarSec(e.slot.id, barSec);
        if (Math.abs(want - have) < 1e-6) continue;
        // Move by the DIFFERENCE, exactly as the Phase control does. The offset lives in
        // the playhead, so writing the number without nudging changes the label and
        // nothing a listener can hear.
        multiEngine.nudgeSlot(e.slot.id, (want - have) * barSec);
        setEntries((prev) =>
          prev.map((x) => (x.slot.id === e.slot.id ? { ...x, slot: { ...x.slot, phase: want } } : x)),
        );
      }
      await new Promise((r) => setTimeout(r, 0));
    }

    // None of the above survives a refresh until it is written down. Matching persists the
    // slots it stretches, but loops, tone and phase have no other writer on this path.
    //
    // Read from an updater's `prev`, not from entriesRef after a timeout. A `setTimeout(0)`
    // is NOT a guarantee that React has committed — proved headlessly on the decode path,
    // where the flush ran two commits early and wrote a stale stretch that then survived
    // into storage. Here the same mistake would persist pre-suggestion loops, tone and
    // phase, and the whole suggestion would evaporate on the next reload while looking
    // perfect until then. `prev` is the latest queued state whenever the updater runs.
    setEntries((prev) => {
      for (const e of prev) persistMatchedState(e, e.isMatched ?? false, e.matchedBasePitch ?? 0);
      return prev;
    });
  }

  /**
   * Compute the ranking without applying anything, so the dropdown can show the options
   * before the user commits to one. Pressing Suggest used to BE the commitment.
   */
  async function handleComputeSuggestions() {
    const loaded = entriesRef.current.filter((e) => !e.loading && e.sourceBuffer);
    if (loaded.length < 2) { setSuggestNote("needs at least two loaded slots"); return; }
    /**
     * Detect what is missing, and KEEP the answers.
     *
     * `redetectFromLoop` sets state; `entriesRef.current` only catches up on the next render
     * (invariant 17). Reading the ref straight afterwards — even behind a `setTimeout(0)` —
     * gave back the same undefined BPMs that had just been measured, so `suggestSetups`
     * discarded every slot as unusable and returned nothing. Suggest silently did nothing,
     * and so did Generate, which ends by asking Suggest for a ranking.
     */
    const detected = new Map<string, { key: string | null; bpm: number | undefined }>();
    const missing = loaded.filter((e) => !e.detectedBpm);
    if (missing.length > 0) {
      setSuggestNote("analysing…");
      for (const e of missing) {
        const got = await redetectFromLoop(e.slot.id);
        if (got) detected.set(e.slot.id, got);
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    const fresh = entriesRef.current.filter((e) => !e.loading && e.sourceBuffer);
    const ranked = suggestSetups(
      fresh.map((e) => ({
        id: e.slot.id,
        sourceBuffer: e.sourceBuffer,
        detectedKey: e.detectedKey ?? detected.get(e.slot.id)?.key,
        // Onset autocorrelation as the last resort, the same fallback stale detection and
        // the no-ranking path already use. Without it a stem Essentia cannot read has no
        // tempo at all, and `bestLoop` answers "no tempo" by handing back the WHOLE TRACK —
        // which is how a generated rack ended up with a 25-minute "loop" on one slot and
        // nothing selected in its waveform. A rough tempo picks a real region; none picks
        // the whole file.
        detectedBpm: e.detectedBpm ?? detected.get(e.slot.id)?.bpm ?? sourceBpm(e.sourceBuffer!),
        loopStart: e.slot.loopStart / (e.stretch || 1),
        loopEnd: e.slot.loopEnd / (e.stretch || 1),
        stemName: e.slot.stemName,
      })),
      { keepLoops: suggestKeepLoops, stillLoops: idmArg(), maxDelaySec: EFFECTS_LIMITS.delayTime.max },
    );
    suggestionsRef.current = ranked;
    setSuggestions(ranked);
    setSuggestNote(ranked.length === 0 ? "could not read enough tempos" : null);
  }

  /**
   * The second half of Generate, once the slots it navigated to have decoded.
   *
   * It has to be an effect rather than an await inside `handleGenerate`: the slots load in
   * the URL reconciler, which runs on the navigation, so there is nothing to await from the
   * handler. Waiting on `entries` is also what makes this work for a three-slot rack where
   * one stem decodes seconds after the others.
   *
   * `handlePickSuggestion(0)` rather than applying the candidate directly, so a generated
   * rack lands in exactly the state a hand-picked suggestion does — same undo snapshot, same
   * note, same index — and the panel beside it can step through the rest of the ranking.
   */
  useEffect(() => {
    const want = pendingGenerateRef.current;
    if (!want) return;
    // Exactly the rack Generate asked for, fully decoded. Anything else is the rack that was
    // already on screen, or this one half-loaded.
    if (entries.length !== want.length) return;
    if (!want.every((id) => entries.some((e) => e.slot.id === id))) return;
    if (entries.some((e) => e.loading)) return;
    /**
     * A stem that failed to load is settled, not pending.
     *
     * The guard used to be `loading || !sourceBuffer`, and a failed decode leaves an entry
     * with `loading: false` and no buffer — so the condition stayed true forever, the setup
     * never ran, the flag was never cleared, and Generate appeared to do nothing at all with
     * nothing on screen to say why. One dead stem out of three was enough.
     */
    if (entries.some((e) => !e.sourceBuffer)) {
      pendingGenerateRef.current = null;
      setSuggestNote("a stem failed to load — press Generate again");
      return;
    }
    pendingGenerateRef.current = null;

    /**
     * Still the rack we started on?
     *
     * This replaces a `cancelled` flag set from the effect's own cleanup, which was the
     * second half of the intermittency: this effect watches `entries`, and the setup below
     * calls `setEntries` on its very first step. So the run cancelled *itself* — the
     * cleanup fired, `cancelled` went true, and everything after the first yield (regions,
     * anchors, matching, the second tone pass) was skipped. Whether any of it survived came
     * down to how React happened to batch that commit, which is exactly the "sometimes it
     * works" the user saw. Identity of the slots is what actually matters here, and that
     * does not change when their values do.
     */
    const stillOurs = () =>
      entriesRef.current.length === want.length
      && want.every((id) => entriesRef.current.some((e) => e.slot.id === id));

    void (async () => {
      /**
       * Slow it and screw it FIRST, then try to arrange it.
       *
       * These two need no analysis — master speed is a number and the effects are knob
       * values — while everything else depends on a detected tempo that a freshly separated
       * stem often does not have. They used to run last, behind the ranking and behind
       * Match All, so when either of those returned nothing or stalled the rack came out
       * completely untouched: not slowed, not screwed, no anchors, no regions. Four broken
       * outcomes from one dependency that none of them actually had.
       *
       * Master speed cannot break a match — it scales every slot by the same ratio — and
       * the effects are rewritten after matching below, so neither ordering is lost.
       */
      setGenerateStage("slowing it down\u2026");
      const SLOWED = [0.58, 0.62, 0.68, 0.72];
      handleMasterSpeedChange(SLOWED[Math.floor(Math.random() * SLOWED.length)]);
      await new Promise((r) => setTimeout(r, 0));
      if (!stillOurs()) { setGenerateStage(null); return; }
      screwTheRack();
      await new Promise((r) => setTimeout(r, 0));
      if (!stillOurs()) { setGenerateStage(null); return; }

      /**
       * Now arrange it: regions, anchors, and the match itself.
       *
       * Bounded, because this is the half that can stall — `handleLockAll` waits on tempo
       * detection and a stretch per slot, and a stem whose tempo cannot be read leaves it
       * waiting with nothing to report. A rack that is slowed and screwed but unmatched is a
       * usable rack; one that never returns is not.
       */
      setGenerateStage("choosing loops and matching the rack\u2026");
      let arrangeDone = false;
      const settle = () => { arrangeDone = true; };
      const arrange = (async () => {
        await handleComputeSuggestions();
        if (!stillOurs()) return;
        if (suggestionsRef.current.length > 0) await handlePickSuggestion(0);
        else await generateWithoutRanking();
      })().then(settle, settle);
      await Promise.race([
        arrange,
        /**
         * Three minutes, not ninety seconds.
         *
         * The bound exists so a hung ranking cannot leave the overlay up forever, not to
         * decide how long ranking is allowed to take — and on three long stems it genuinely
         * needs more than ninety. When it overran, `arrangeDone` stayed false and the setup
         * returned BEFORE the transpose and the final tone pass, so the rack came out with
         * Suggest's uniform tone on every slot and nothing on screen to say why. The driver
         * caught it as "every slot got the same tone (28%)", which is the signature.
         */
        new Promise((r) => setTimeout(r, 180000)),
      ]);
      if (!stillOurs()) return;

      /**
       * Drop the whole rack into a new key — including the anchor.
       *
       * Everything above leaves the key anchor at Pitch 0 and Speed 1.00, because it is the
       * thing the others are measured against, so a generated rack came out with its loudest
       * stem playing exactly as it does on the record. Transposing the anchor and matching
       * again moves every slot by the same interval, so the rack stays in tune with itself
       * and none of it is the original any more.
       *
       * After the arrange, not before: it changes the heard tempo (pitch drives rate once
       * unlinked), so the tempo pass has to run again on top of it, which `handleLockAll`
       * does in the only order that holds.
       */
      /**
       * Only once the arrange has actually finished — never alongside it.
       *
       * The bound above is a stall guard, not a cue to carry on: `applySuggestion` writes
       * its tone as its LAST step, so a transpose running next to an overrunning arrange
       * had its effects overwritten by a pass that was supposed to be done. The rack came
       * out at Suggest's conservative 28% reverb and 32% delay — the exact symptom of
       * "generate didn't screw anything" — while every individual piece had run correctly.
       * A rack that is slowed and screwed but untransposed beats two writers on one rack.
       */
      if (!arrangeDone) { setGenerateStage(null); return; }
      setGenerateStage("pitching it down\u2026");
      /**
       * The transpose must not be able to cost you the tone.
       *
       * It ends in a full re-match — tempo detection and a SoundTouch stretch per slot —
       * and any of that can throw on an awkward ratio. Unguarded, the throw took the rest
       * of this function with it, so the rack kept Suggest's conservative tone and looked
       * exactly like "Generate didn't screw anything": every slot identical, which is a
       * ranking's signature and never a per-slot roll's. Silent, too, because an async IIFE
       * swallows its own rejection.
       */
      try {
        await transposeRack();
      } catch (err) {
        console.error("[generate] transpose/re-match failed:", err);
      }

      // Matching rewrites effects on the slots it touches, so the tone goes on again after.
      setGenerateStage("screwing it\u2026");
      await new Promise((r) => setTimeout(r, 0));
      if (stillOurs()) screwTheRack();

      /**
       * Finish the tempo match rather than leaving it on the user.
       *
       * Transposing moves every slot's playback rate, so the pass that follows it can still
       * settle a slot or two short and flag them stale — Generate handing back a rack with
       * an amber `↻ Re-match 2` in the transport is a rack it did not finish. `staleTempoIds`
       * is a memo recomputed on render, so each pass needs a real frame to see the result of
       * the last one; three is enough to converge and bounded if it cannot.
       */
      /**
       * One line saying what this actually produced, read from FRESH state.
       *
       * Kept, not scratch. The headless driver has no way into the engine, so it was
       * inferring outcomes from page text — and the page also prints track durations and
       * other mm:ss values, so three rounds went into "bugs" that were the scraper reading
       * the wrong element. A trace the app emits itself cannot be misread that way.
       *
       * Inside the updater because entriesRef is a render behind (invariant 17): the first
       * version of this logged the values from BEFORE the pass it was reporting on.
       */
      setEntries((prev) => {
        console.log("[generate] tone:",
          prev.map((e) => Math.round((e.slot.effects.reverbWet ?? 0) * 100)).join(","));
        return prev;
      });
      for (let pass = 0; pass < 3; pass++) {
        await new Promise((r) => setTimeout(r, 60));
        if (!stillOurs() || staleTempoIdsRef.current.size === 0) break;
        await handleRelockStale();
      }
      setGenerateStage(null);
    })().catch((err) => {
      // An async IIFE drops its own rejection on the floor. Every "Generate just didn't do
      // anything" report so far has been something in here throwing unseen.
      console.error("[generate] setup failed:", err);
      setSuggestNote("generate stopped early — see the console");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);

  /**
   * Set the rack up when Suggest has nothing to say.
   *
   * Everything here works from the audio alone: which stem should hold the beat is a
   * question about what kind of stem it is, and the loop regions come from `bestLoop`, which
   * falls back to the whole track when it has no tempo rather than refusing.
   *
   * Then Match All, in the one order that holds — keys write Speed, tempo matching reads it.
   * With no detected keys it copies Speed and leaves pitch alone, which is the honest
   * outcome: there is nothing to transpose to.
   */
  async function generateWithoutRanking() {
    const loaded = entriesRef.current.filter((e) => !e.loading && e.sourceBuffer);
    if (loaded.length < 2) return;

    // Drums hold a beat best; a pitched stem defines a key best. Falls back to any slot.
    const tempoAnchor = loaded.find((e) => e.slot.stemName === "drums")
      ?? loaded.find((e) => e.slot.stemName === "bass") ?? loaded[0];
    const keyAnchor = loaded.find((e) => e.slot.id !== tempoAnchor.slot.id
      && (e.slot.stemName === "vocals" || e.slot.stemName === "other"))
      ?? loaded.find((e) => e.slot.id !== tempoAnchor.slot.id) ?? loaded[0];

    for (const e of loaded) {
      // `bestLoop` hands back the whole track when it has no tempo, which is exactly the
      // "no region selected" everyone saw. Essentia often reads nothing on a freshly
      // separated stem, but the onset autocorrelation in `sourceBpm` reads something on
      // almost anything — it is the same fallback stale detection already relies on.
      const bpm = e.detectedBpm ?? sourceBpm(e.sourceBuffer!);
      const loop = bestLoop(e.sourceBuffer!, bpm, idmArg());
      if (!(loop.end > loop.start)) continue;
      const patch = { loopStart: loop.start, loopEnd: loop.end };
      multiEngine.updateSlot(e.slot.id, patch);
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === e.slot.id ? { ...x, slot: { ...x.slot, ...patch } } : x)),
      );
    }

    setReferenceSlotId(keyAnchor.slot.id);
    referenceSlotIdRef.current = keyAnchor.slot.id;
    setTempoAnchorId(tempoAnchor.slot.id);
    tempoAnchorIdRef.current = tempoAnchor.slot.id;
    // Anchors live in localStorage keyed by track+stem, and only writing them to state is
    // not writing them down: `applySuggestion` saves both and this path did not, so a rack
    // set up by the fallback came back after a refresh with no anchors and nothing matched.
    saveAnchorKey(keyAnchor.slot.trackId, keyAnchor.slot.stemName);
    saveTempoAnchorKey(tempoAnchor.slot.trackId, tempoAnchor.slot.stemName);
    await new Promise((r) => setTimeout(r, 0));
    await handleLockAll();
  }

  /**
   * The last thing Generate does: push the rack somewhere it would not get to on its own.
   *
   * Suggest's flavours are deliberately conservative — it is ranking fit, and a ranking that
   * mangles the audio is not ranking fit any more. Generate is not ranking anything by this
   * point, so it is free to go further, and "matched and slowed" on its own still sounds
   * like the records with the tape dragging. This is the part that makes it sound handled.
   *
   * Written AFTER matching, for the same reason applySuggestion writes tone last: matching
   * rewrites effects on the slots it touches. And only effects — no speed, pitch or loop
   * bounds — because those three are what the matching just decided, and moving them here
   * would quietly undo it.
   *
   * Each slot gets its own roll, so the three do not come out as one sound with three
   * sources. The anchor takes the lightest hand: it is the thing the others are locked to,
   * and burying it leaves the rack with nothing to hold on to.
   */
  /**
   * Move the key anchor off its own key, then drag the rack after it.
   *
   * The complaint this answers: a generated rack left its key anchor at Pitch 0 and Speed
   * 1.00, so the stem you hear most is the record, untouched. Matching cannot fix that on
   * its own — it exists to make the others agree with the anchor, and the anchor agrees
   * with itself for free.
   *
   * `linkPitch: false` is the load-bearing half. With it on, `slotPlaybackRate` ignores
   * `pitch` entirely, so writing a pitch here would change the number under the dial and
   * nothing else — which is also why a key-matched slave can show `+3st` and sound
   * untransposed. Unlinking is copied to every slave by `matchSlotToReference`, so one
   * write makes the whole rack's pitch audible.
   *
   * Mostly down, because this is slowed music and a rack pitched up sounds like a mistake.
   */
  async function transposeRack() {
    const loaded = entriesRef.current.filter((e) => !e.loading && e.sourceBuffer);
    if (loaded.length === 0) return;

    const choices = [-5, -4, -4, -3, -3, -2, 2, 3];
    const by = choices[Math.floor(Math.random() * choices.length)];

    /**
     * Shift every slot by the SAME interval, rather than moving the anchor and re-matching.
     *
     * Both reach the same rack, but this one does a fraction of the work. Moving only the
     * anchor forces a second full key match — Essentia on every slot, then a stretch on
     * every slot — to rediscover intervals that `applySuggestion` had already worked out
     * and that this does not change. Generate took minutes to settle almost entirely because
     * of that, and the long shuffle is what made it look broken while it was working.
     *
     * Adding one constant to every pitch is exactly what preserves those intervals: the
     * distances between slots are untouched, so the rack stays as in tune with itself as
     * the match left it. It also fixes the case the match could not: a stem with no
     * detected key is carried along like everything else instead of being left behind at
     * its old pitch.
     *
     * `matchedBasePitch` moves with it, or `computeIsMatched` compares the new pitch to the
     * old baseline and every MATCHED badge goes out on a rack that is still matched.
     *
     * Tempo only afterwards, not the pair: the rate changes (pitch drives it once
     * unlinked) so the grid has to be rebuilt, but nothing about the KEYS has changed.
     */
    for (const e of loaded) {
      const patch = { pitch: e.slot.pitch + by, linkPitch: false };
      multiEngine.updateSlot(e.slot.id, patch);
      setEntries((prev) =>
        prev.map((x) => {
          if (x.slot.id !== e.slot.id) return x;
          const slot = { ...x.slot, ...patch };
          const base = (x.matchedBasePitch ?? 0) + by;
          const dur = x.buffer?.duration ?? 1;
          saveSlotSettings(slot.id, {
            speed: slot.speed, pitch: slot.pitch, linkPitch: slot.linkPitch,
            gain: slot.gain, muted: slot.muted, soloed: slot.soloed, effects: slot.effects,
            loopStartFrac: slot.loopStart / dur, loopEndFrac: slot.loopEnd / dur,
            isMatched: x.isMatched ?? false, matchedBasePitch: base,
            bypassMasterSpeed: slot.bypassMasterSpeed,
            pitchInterval: x.pitchInterval,
            stretch: x.stretch,
            tempoRelation: x.tempoRelation,
            phase: slot.phase,
            pulse: slot.pulse,
          });
          return { ...x, slot, matchedBasePitch: base };
        }),
      );
    }
    // Commit before the tempo pass: it derives the anchor's heard BPM from the rate the
    // writes above just changed, and entriesRef is a render behind them (invariant 17).
    await new Promise((r) => setTimeout(r, 0));
    await handleTempoMatchAll();
  }

  function screwTheRack() {
    const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
    const between = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
    const anchors = new Set([referenceSlotIdRef.current, tempoAnchorIdRef.current]);

    for (const e of entriesRef.current) {
      const isAnchor = anchors.has(e.slot.id);
      const heavy = !isAnchor && Math.random() < 0.6;
      const effects = {
        ...e.slot.effects,
        // Space, always. A dry generated rack is the one outcome nobody asked for.
        reverbWet: isAnchor ? between(0.4, 0.6) : between(0.55, 0.9),
        reverbDecay: isAnchor ? between(4, 7) : between(5.5, 10),
        // Echo on every slot, deeper on the ones that are not holding the grid. This used
        // to be a 60% roll per slot, so a three-slot rack could land on no echo at all —
        // and "generated" with a dry delay knob reads as the feature not having run.
        delayWet: heavy ? between(0.5, 0.75) : between(0.28, 0.45),
        delayFeedback: heavy ? between(0.4, 0.62) : between(0.25, 0.4),
        // A delay with no time set is inaudible however wet it is. An eighth of the slot's
        // own bar is the safe default when no grid has been worked out yet; the delay
        // re-sync moves it onto the anchor's grid as soon as there is one.
        delayTime: e.slot.effects.delayTime > 0.001
          ? e.slot.effects.delayTime
          : Math.min(1.5, 60 / (e.detectedBpm ?? sourceBpm(e.sourceBuffer!) ?? 100) * pick([0.5, 0.75, 1])),
        // Tape grime. Still lighter on the anchor, but no longer near-clean — the anchor
        // coming out sounding like the record is the thing that reads as "it did nothing".
        grit: isAnchor ? between(0.2, 0.38) : between(0.3, 0.6),
        // SET, not add. Every other knob here is written outright and this one alone read
        // its own current value and piled onto it — and the screw runs twice per press,
        // once before the arrange and once after, so a single press stacked two helpings and
        // a rack that had been generated before started from whatever the last press left.
        // The limit is ±20dB, so nothing clamped it; it just grew.
        bassBoost: pick(isAnchor ? [0, 2] : [0, 2, 3, 4]),
        // A closed-down sweep is the single move that most makes a stem unrecognisable, so
        // it stays a roll rather than going on everything — the anchor just gets a quieter
        // one, and a gentler ceiling, instead of being exempt.
        ...(Math.random() < (isAnchor ? 0.3 : 0.5)
          ? { sweepFreq: isAnchor ? between(2000, 6000) : between(700, 3500),
              sweepRes: between(2, isAnchor ? 5 : 7) }
          : {}),
        ...(Math.random() < (isAnchor ? 0.25 : 0.4)
          ? { phaserWet: between(0.2, isAnchor ? 0.35 : 0.5) } : {}),
        ...(Math.random() < (isAnchor ? 0.25 : 0.4)
          ? { chorusWet: between(0.2, isAnchor ? 0.3 : 0.45) } : {}),
      };
      multiEngine.updateSlot(e.slot.id, { effects });
      setEntries((prev) =>
        prev.map((x) => {
          if (x.slot.id !== e.slot.id) return x;
          const s = { ...x.slot, effects };
          // Write it down. This was live-only, so a refresh before touching anything threw
          // the generated tone away and brought back whatever Suggest had persisted — the
          // same uniform flavour on every slot that a lost screw produces, from a second
          // cause. Everything else on this path persists; this was the one gap.
          const dur = x.buffer?.duration ?? 1;
          saveSlotSettings(s.id, {
            speed: s.speed, pitch: s.pitch, linkPitch: s.linkPitch,
            gain: s.gain, muted: s.muted, soloed: s.soloed, effects: s.effects,
            loopStartFrac: s.loopStart / dur, loopEndFrac: s.loopEnd / dur,
            isMatched: x.isMatched ?? false, matchedBasePitch: x.matchedBasePitch ?? 0,
            bypassMasterSpeed: s.bypassMasterSpeed,
            pitchInterval: x.pitchInterval,
            // Tone only — the stretch and the relation were decided by the match above.
            stretch: x.stretch,
            tempoRelation: x.tempoRelation,
            phase: s.phase,
            pulse: s.pulse,
          });
          return { ...x, slot: s };
        }),
      );
    }
  }


  /**
   * Pulsify the rack: one Euclidean figure, rotated per voice, each voice in its own band.
   *
   * The rotation is the point. Every slot gets the SAME figure at a different offset, which
   * is the Reich interlock — independent patterns per slot collide and sound arbitrary,
   * while one figure displaced sounds composed. The rotation is spread evenly across the
   * pattern rather than stepped by one, so three voices land a third of a bar apart instead
   * of a sixteenth apart, which is audible as three parts rather than a flam.
   *
   * It is a COPY per slot, not a reference to a shared pattern: nothing to keep in sync,
   * nothing orphaned when a slot is removed, and every slot's figure stays editable on its
   * own afterwards.
   *
   * The band tilts go onto the slot's visible EQ dials. Three voices of similar material in
   * one band is the mud, and mud is what stops this kind of rack sounding propulsive.
   */
  function applyPulseToRack() {
    const list = entriesRef.current;
    if (list.length === 0) return;
    const d = masterSettings.pulseDefaults ?? DEFAULT_PULSE_DEFAULTS;
    const spread = Math.max(1, Math.floor(d.n / Math.max(1, list.length)));
    list.forEach((e, i) => {
      /**
       * Offset swells, but NO staggered entry.
       *
       * Entries one bar apart are the Reich canon form and they are still available per
       * slot — but this rack runs at slowed tempos, where a bar is six seconds or more, so
       * "enter at bar 4" is a stem that sits silent for half a minute after every Play All
       * and every rewind. That reads as the transport being broken, not as an arrangement.
       *
       * The swell offset stays: three voices breathing in time is one voice getting louder,
       * which is not the effect.
       */
      const pulse = makePulse({
        ...d,
        rotate: i * spread,
        breathe: { bars: 16 + i * 4, depth: 0.55, offsetBars: i * 5 },
      });
      const tilt = bandTiltFor(i);
      /**
       * Pulse Rack writes the tone it needs, not just the pattern.
       *
       * Generate's screw pass deliberately puts a long reverb, grit and a bass boost on
       * every slot, which is the right sound for a slowed rack and the wrong one here: the
       * attacks are the whole point of a pulse and that wash buries them. Rather than
       * teaching Generate about Pulse — two features quietly negotiating over the same
       * knobs — this button owns one coherent voicing and says so in its tooltip.
       *
       * Not dry, though. A short tail is what Yoshimura and Isham are made of, and the
       * reverb sits after the pulse so every hit rings a little past its step. Delay is
       * left exactly as it was: it is tempo-synced, so it is already part of the grid
       * rather than part of the mud.
       */
      const effects = {
        ...e.slot.effects,
        ...tilt,
        grit: 0,
        bassBoost: 0,
        // The chain's own output gain too. Grit is +9dB net at full and the screw pass rides
        // this to compensate, so clearing the drive while leaving the makeup up just hands
        // you the same loudness with none of the character it was paying for.
        gain: 1,
        // A pattern drives the reverb far harder than straight playback does — every hit is
        // a fresh impulse into the same tail. Generate's 4s/40% is a wash on one sustained
        // stem and a pile-up under a pulse, so both come down hard. You can always turn
        // them back up; what you cannot do is hear the attacks through an overdriven tail.
        reverbDecay: Math.min(e.slot.effects.reverbDecay, 1.6),
        reverbWet: Math.min(e.slot.effects.reverbWet, 0.18),
        // The delay is the one that actually runs away. A normal stem feeds it a handful of
        // transients a second; a pattern at x4 feeds it fifteen, so the line takes in far
        // more than it sheds and the slot gets progressively louder and dirtier until it is
        // just feedback. Capped here rather than left alone, which is what the first version
        // did on the theory that a tempo-synced delay is part of the grid rather than part
        // of the mud — true of its timing, not of its gain.
        delayFeedback: Math.min(e.slot.effects.delayFeedback, 0.18),
        delayWet: Math.min(e.slot.effects.delayWet, 0.2),
      };
      // Never boosted. The screw pass pushes this up, and a boosted
      // slot under a pattern that is already adding hits on top of a bed is what distorted.
      // Capped rather than reset, so a genuinely quiet stem keeps its cut.
      const gain = Math.min(e.slot.gain, 6);
      multiEngine.updateSlot(e.slot.id, { pulse, effects, gain });
      setEntries((prev) =>
        prev.map((x) => {
          if (x.slot.id !== e.slot.id) return x;
          const s = { ...x.slot, pulse, effects, gain };
          const dur = x.buffer?.duration ?? 1;
          saveSlotSettings(s.id, {
            speed: s.speed, pitch: s.pitch, linkPitch: s.linkPitch,
            gain: s.gain, muted: s.muted, soloed: s.soloed, effects: s.effects,
            loopStartFrac: s.loopStart / dur, loopEndFrac: s.loopEnd / dur,
            isMatched: x.isMatched ?? false, matchedBasePitch: x.matchedBasePitch ?? 0,
            bypassMasterSpeed: s.bypassMasterSpeed,
            pitchInterval: x.pitchInterval,
            stretch: x.stretch,
            tempoRelation: x.tempoRelation,
            phase: s.phase,
            pulse: s.pulse,
          });
          return { ...x, slot: s };
        }),
      );
    });
  }


  /**
   * Pulse Rack — its own lane, end to end.
   *
   * On an empty rack it picks its own material and sets the whole thing up: three drumless
   * stems that fit, keys and tempos locked, then the pulse voicing and the patterns. It does
   * NOT go through Generate first. That was the obvious shortcut and it is the wrong shape —
   * Generate's screw pass exists to make a slowed rack sound huge, which means a long
   * reverb, grit and a bass boost on every slot, and all three bury the attacks a pulse is
   * made of. Chaining them meant pressing one button, waiting, then undoing most of what it
   * did.
   *
   * On a rack that already has slots it only writes the voicing and the patterns, so a rack
   * you picked by hand can be pulsed without being replaced.
   */
  /**
   * `?maxTrackSec=` — the longest track Generate and Pulse Rack may pick, for the driver.
   *
   * Nothing in the app sets it. It exists so a headless run is not at the mercy of which
   * records the picker fancies: on this library that is the difference between a run of a
   * minute and one of five, and the path being tested is identical either way.
   */
  function maxTrackSec(): number | undefined {
    const raw = new URLSearchParams(window.location.search).get("maxTrackSec");
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  async function handlePulseRack() {
    if (entriesRef.current.length > 0) { applyPulseToRack(); return; }
    const metas = await getAllTrackMeta();
    const slots = buildPulseSlots(stemsLibrary, metas, viabilityMapRef.current, maxTrackSec());
    if (!slots) { setSuggestNote("need more separated tracks"); return; }
    setActiveSessionName(null);
    // addSlot auto-joins a running session, and this replaces the rack — see handleGenerate.
    handleStopAll(false);
    setGenerateStage("finding stems that pulse\u2026");
    const ids = slots.map(() => crypto.randomUUID());
    const param = slots.map((s, i) => `${ids[i]}:${s.trackId}:${s.stemName}`).join(",");
    pendingPulseRef.current = ids;
    navigate(`/?slots=${param}`);
  }

  /**
   * The second half of Pulse Rack, once its slots have decoded.
   *
   * An effect rather than an await, for the same reason Generate's setup is one: the slots
   * load in the URL reconciler, so there is nothing to await here. Guarded on the exact ids
   * it asked for, so a press over a finished rack cannot pulse the previous one.
   */
  useEffect(() => {
    const want = pendingPulseRef.current;
    if (!want) return;
    if (entries.length !== want.length) return;
    if (!want.every((id) => entries.some((e) => e.slot.id === id))) return;
    if (entries.some((e) => e.loading)) return;
    if (entries.some((e) => !e.sourceBuffer)) {
      pendingPulseRef.current = null;
      setGenerateStage(null);
      setSuggestNote("a stem failed to load \u2014 press Pulse Rack again");
      return;
    }
    pendingPulseRef.current = null;
    void (async () => {
      /**
       * Loops and anchors come from Suggest, the tone does not.
       *
       * Locking keys and tempos was not enough: nothing had chosen a LOOP, so every slot
       * played its whole file and a pattern over a four-minute region is not a figure, it is
       * a slow wash with holes in it. Suggest already picks loops, tempo relations and both
       * anchors, and locks keys then tempos in the order that holds — so this runs it and
       * then overwrites the one thing it decides that a pulse rack must decide for itself,
       * the tone. Running it in this order is deliberate: `applyPulseToRack` below is the
       * last writer, so there is nothing to undo.
       *
       * handleLockAll is the fallback for a rack Suggest could not rank (a stem with no
       * detected tempo, usually) — worse loops, but still matched and still in time.
       */
      setGenerateStage("choosing loops and matching\u2026");
      try {
        await handleComputeSuggestions();
        if (suggestionsRef.current.length > 0) await handlePickSuggestion(0);
        else await handleLockAll();
      } catch (err) {
        console.error("[pulse] loop/match failed:", err);
      }
      /**
       * Anything still looping its whole file gets a loop of its own.
       *
       * Suggest picks loops, but only for a rack it could rank — and when it cannot (a stem
       * whose tempo Essentia never read), the fallback path matches keys and tempos and
       * says nothing about regions, so the slot keeps the whole-track loop it decoded with.
       * A pattern over nine minutes of audio is not a figure. `autoLoopSlot` has the onset
       * fallback that `bestLoop` lacks on its own, which is exactly the case that gets here.
       *
       * Found by the headless driver, which pressed the button on an empty rack and read
       * back two loops of 9:04 and 4:04 — the live path nobody had tested, because pressing
       * it over a rack that was already loaded takes the other branch entirely.
       */
      // Measured by LENGTH, not by "is it the whole file". The first version tested for a
      // loop starting at zero and running to the end, which is what an untouched decode
      // looks like — but Suggest's fallback hands back regions that start late and still run
      // minutes, and those failed the test while being exactly the problem. Anything longer
      // than a pattern can usefully sit over gets re-chosen.
      /**
       * Yield a frame FIRST. entriesRef is a render behind (invariant 17).
       *
       * Everything above ends in setEntries, and the ref only catches up when React
       * re-renders — so reading it straight after the awaits gave the loop bounds as they
       * were BEFORE Suggest wrote its own, and the check compared the wrong numbers. The
       * slots that needed a shorter loop looked fine and were skipped, which is why the
       * driver kept reading back loops of two and three minutes while this code claimed to
       * cap them at forty seconds.
       */
      // Same rule as the persist above: a frame is not a commit either. Reading the bounds
      // out of an updater's `prev` is the only form of this that cannot be a render behind.
      const tooLong: string[] = [];
      setEntries((prev) => {
        for (const e of prev) {
          if (e.slot.loopEnd - e.slot.loopStart > MAX_PULSE_LOOP_SEC) tooLong.push(e.slot.id);
        }
        return prev;
      });
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      for (const id of tooLong) autoLoopSlot(id);
      await new Promise((r) => setTimeout(r, 0));

      setGenerateStage("writing the patterns\u2026");
      await new Promise((r) => setTimeout(r, 0));
      applyPulseToRack();
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      // Same reasoning as the generate trace above: the driver asserts on this rather than
      // on page text, because a loop length and a track duration look identical in the DOM.
      setEntries((prev) => {
        console.log("[pulse] loops:",
          prev.map((e) => (e.slot.loopEnd - e.slot.loopStart).toFixed(1)).join(","));
        return prev;
      });
      setGenerateStage(null);
    })().catch((err) => {
      console.error("[pulse] setup failed:", err);
      setGenerateStage(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);


  /**
   * Choose a loop for ONE slot, the way Suggest chooses them for the whole rack.
   *
   * The per-slot Pulse button needs this: a stem added by hand arrives looping its entire
   * file, and a pattern over four minutes of audio is not a figure, it is a wash with holes
   * in it. Suggest would fix it, but Suggest rewrites the whole rack, which is exactly what
   * someone adding one stem to a finished rack does not want.
   *
   * `sourceBpm` rather than the cached BPM alone: bestLoop hands back the whole track when
   * it has no tempo, and Essentia often reads nothing on a freshly separated stem.
   */
  /**
   * The longest loop a pattern can usefully sit over, in seconds.
   *
   * Four bars at these tempos is fifteen to twenty-five seconds, so forty is generous and
   * still well short of "this is just the track playing". Anything above it means no region
   * was really chosen, whatever the numbers say.
   */
  const MAX_PULSE_LOOP_SEC = 40;

  function autoLoopSlot(id: string) {
    const e = entriesRef.current.find((x) => x.slot.id === id);
    if (!e?.sourceBuffer) return;
    const bpm = e.detectedBpm ?? sourceBpm(e.sourceBuffer);
    const loop = bestLoop(e.sourceBuffer, bpm, idmArg());
    if (!(loop.end > loop.start)) return;
    const dur = e.sourceBuffer.duration;
    let { start, end } = loop;
    /**
     * A last-resort window when the detector gives up.
     *
     * `bestLoop` answers "no tempo" by returning the whole file, and `sourceBpm` reads
     * nothing on the stems this feature likes most — a sustained pad or a sub bass has no
     * onsets to autocorrelate. So the fallback came back as a five-minute "loop", and a
     * pattern over five minutes of audio is a wash with holes in it. The driver found this
     * on the empty-rack path, which nobody had pressed by hand.
     *
     * Twenty seconds from a third of the way in: past the intro, before the fade, and long
     * enough that a figure over it still travels. Arbitrary, and that is the point — it is
     * a region chosen badly rather than no region at all, and the loop handles are right
     * there.
     */
    if (end - start > MAX_PULSE_LOOP_SEC) {
      start = Math.min(dur * 0.33, Math.max(0, dur - 20));
      end = Math.min(dur, start + 20);
    }
    if (!(end > start + 1)) return;
    const ratio = e.stretch || 1;
    const patch = { loopStart: start * ratio, loopEnd: end * ratio };
    multiEngine.updateSlot(e.slot.id, patch);
    setEntries((prev) =>
      prev.map((x) => (x.slot.id === id ? { ...x, slot: { ...x.slot, ...patch } } : x)),
    );
  }

  /** Apply one proposal by index, snapshotting the user's own rack the first time. */
  async function handlePickSuggestion(i: number) {
    const c = suggestionsRef.current[i];
    if (!c) return;
    if (!suggestUndoRef.current) {
      suggestUndoRef.current = {
        slots: entriesRef.current.map((e) => ({ ...e.slot })),
        refId: referenceSlotIdRef.current,
        tempoId: tempoAnchorIdRef.current,
      };
    }
    setSuggestIndex(i);
    await applySuggestion(c);
    setSuggestNote(`${i + 1}/${suggestionsRef.current.length} — ${c.why}`);
  }

  /** Keep the rack exactly as it stands right now, under a name. */
  function handleSaveVersion(name: string) {
    const trimmed = name.trim();
    if (!trimmed || entriesRef.current.length === 0) return;
    const keyOf = (id: string | null) => {
      const e = id ? entriesRef.current.find((x) => x.slot.id === id) : null;
      return e ? { trackId: e.slot.trackId, stemName: e.slot.stemName } : null;
    };
    // Carry the suggestion's own description along with the name, so the saved row still
    // says what it is months later rather than just "v3".
    const applied = suggestIndex !== null ? suggestionsRef.current[suggestIndex] : undefined;
    setVersions(saveVersion(activeSessionName, {
      id: crypto.randomUUID(),
      name: trimmed,
      savedAt: Date.now(),
      // `tempoRelation` and `stretch` live on the ENTRY, not the slot — spreading the slot
      // alone saved a version that restored at the wrong tempo.
      slots: entriesRef.current.map((e) => ({
        ...e.slot,
        stretch: e.stretch,
        tempoRelation: e.tempoRelation,
      })),
      referenceKey: keyOf(referenceSlotIdRef.current),
      tempoAnchorKey: keyOf(tempoAnchorIdRef.current),
      ...(applied ? { from: { ...applied.label } } : {}),
    }));
    backupToServer();
  }

  /**
   * Restore a saved version onto the stems already loaded.
   *
   * Matched by trackId+stem rather than slot id: a version outlives the UUIDs it was saved
   * with, since those are minted fresh on every session load.
   */
  function handleRestoreVersion(v: MultiVersion) {
    const find = (k: { trackId: string; stemName: StemName | null } | null) =>
      k ? entriesRef.current.find(
        (e) => e.slot.trackId === k.trackId && e.slot.stemName === k.stemName,
      ) ?? null : null;

    for (const saved of v.slots) {
      const live = entriesRef.current.find(
        (e) => e.slot.trackId === saved.trackId && e.slot.stemName === saved.stemName,
      );
      if (!live) continue;   // that stem is not in the rack any more
      const patch = { ...saved, id: live.slot.id };
      multiEngine.updateSlot(live.slot.id, patch);
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === live.slot.id ? { ...x, slot: patch } : x)),
      );
    }
    const ref = find(v.referenceKey);
    setReferenceSlotId(ref?.slot.id ?? null);
    referenceSlotIdRef.current = ref?.slot.id ?? null;
    const tempo = find(v.tempoAnchorKey);
    setTempoAnchorId(tempo?.slot.id ?? null);
    tempoAnchorIdRef.current = tempo?.slot.id ?? null;
    setSuggestNote(`restored “${v.name}”`);
  }

  function handleDeleteVersion(id: string) {
    setVersions(deleteVersion(activeSessionName, id));
    backupToServer();
  }

  function handleToggleKeepLoops() {
    setSuggestKeepLoops((v) => !v);
    // The ranking was computed with the other answer, so it no longer describes anything.
    suggestionsRef.current = [];
    setSuggestIndex(null);
  }

  /**
   * What Generate is doing right now, or null when it is not running.
   *
   * It drives a cover over the rack. Generate writes the rack in several passes — tone,
   * then loops and anchors, then the transpose, then tone again — and each pass commits to
   * React, so the knobs visibly jump three or four times before it settles. Every report of
   * "generate is broken" in this session turned out to be a screenshot of that, taken
   * mid-pass. Covering it is more honest than making it faster: it genuinely is not ready.
   */
  const [generateStage, setGenerateStage] = useState<string | null>(null);

  const [backfillNote, setBackfillNote] = useState<string | null>(null);
  const backfillRunningRef = useRef(false);
  const backfillStopRef = useRef(false);

  /**
   * Measure the whole library once, in the background.
   *
   * Pressing it again while it runs stops it rather than starting a second sweep: two
   * sweeps share one Essentia worker and one IndexedDB row per track, so the second would
   * fight the first for both. Progress goes on the button itself — it is the only thing on
   * screen that could report it, and a sweep this long with no number reads as a hang.
   */
  async function handleBackfill() {
    if (backfillRunningRef.current) {
      backfillStopRef.current = true;
      setBackfillNote("stopping\u2026");
      return;
    }
    /**
     * The SEPARATED library, not every track ever downloaded.
     *
     * `libraryRef` is the whole history — tracks that were never put through demucs have no
     * stems to fetch, so each one failed four times and the sweep finished claiming 172
     * files were unreadable when nothing was wrong with any of them. `stemsLibrary` is the
     * list of ids that actually have a stems folder, which is the only thing this can read.
     */
    const lib = stemsLibrary;
    if (lib.length === 0) { setBackfillNote("no separated tracks yet"); return; }
    backfillRunningRef.current = true;
    backfillStopRef.current = false;
    try {
      /**
       * Throttled, because the note lives in the transport and the transport is the page.
       *
       * A few hundred stems means a few hundred full re-renders of a rack's worth of knobs
       * and waveforms, for a counter nobody reads that fast. Half a second keeps it
       * obviously alive and costs two renders a second instead of ten.
       */
      let lastNote = 0;
      const res = await backfillLibraryAnalysis(lib, {
        shouldStop: () => backfillStopRef.current,
        onProgress: (p) => {
          const now = Date.now();
          if (now - lastNote < 500 && p.done < p.total) return;
          lastNote = now;
          setBackfillNote(`analysing ${p.done}/${p.total} \u2014 ${p.label}`);
        },
      });
      setBackfillNote(
        `${res.cancelled ? "stopped" : "done"} \u2014 ${res.analysed} measured, ${res.skipped} already known`
        + (res.failed > 0 ? `, ${res.failed} unreadable` : ""),
      );
    } catch (err) {
      console.error("[backfill] sweep failed:", err);
      setBackfillNote("analysis failed \u2014 see the console");
    } finally {
      backfillRunningRef.current = false;
    }
  }

  /** Put back exactly what the first suggestion overwrote. */
  function handleUndoSuggest() {
    const undo = suggestUndoRef.current;
    if (!undo) return;
    for (const saved of undo.slots) {
      multiEngine.updateSlot(saved.id, saved);
      setEntries((prev) =>
        prev.map((x) => (x.slot.id === saved.id ? { ...x, slot: { ...saved } } : x)),
      );
    }
    setReferenceSlotId(undo.refId);
    referenceSlotIdRef.current = undo.refId;
    setTempoAnchorId(undo.tempoId);
    tempoAnchorIdRef.current = undo.tempoId;
    suggestUndoRef.current = null;
    suggestionsRef.current = [];
    setSuggestIndex(null);
    setSuggestNote(null);
  }

  function handleChopSettingsChange(chopSettings: ChopSettings) {
    setMasterSettings((prev) => ({ ...prev, chopSettings }));
    saveChopSettings(chopSettings);
  }

  function handleThrowSettingsChange(throwSettings: ThrowSettings) {
    setMasterSettings((prev) => ({ ...prev, throwSettings }));
    saveThrowSettings(throwSettings);
  }

  function handleMasterSpeedChange(masterSpeed: number) {
    const next = { ...masterSettingsRef.current, masterSpeed };
    setMasterSettings(next);
    multiEngine.setMasterSettings(next);
    saveMasterSpeed(masterSpeed);
  }

  function handleSaveThrowPreset(name: string) {
    setThrowPresets(saveThrowPreset(name, masterSettings.throwSettings));
  }

  function handleDeleteThrowPreset(name: string) {
    setThrowPresets(deleteThrowPreset(name));
  }

  function handleApplyThrowPreset(preset: ThrowPreset) {
    multiEngine.setThrowSettings(preset.settings);
    setMasterSettings((prev) => ({ ...prev, throwSettings: preset.settings }));
    saveThrowSettings(preset.settings);
  }

  async function handleExport() {
    setExportStatus("saving");
    try {
      await saveExportToServer(buildExport(masterSettings));
      setExportStatus("saved");
      setTimeout(() => setExportStatus("idle"), 2000);
    } catch {
      setExportStatus("error");
      setTimeout(() => setExportStatus("idle"), 2000);
    }
  }

  async function handleImport() {
    setImportStatus("importing");
    try {
      const data = await loadExportFromServer();
      if (!data) {
        setImportStatus("none");
        setTimeout(() => setImportStatus("idle"), 2000);
        return;
      }
      if (!window.confirm("This will replace all existing sessions, presets, and settings. Continue?")) {
        setImportStatus("idle");
        return;
      }
      applyImport(data);
      // Same remount a session load needs: a panel reads its patch once, so without this
      // the imported synth state sits in storage while the screen keeps the old one.
      setMidiEpoch((n) => n + 1);
      setNamedSessions(data.namedSessions);
      // The imported set need not contain the session the header currently names.
      setActiveSessionName((cur) =>
        cur && data.namedSessions.some((s) => s.name === cur) ? cur : null);
      setPresets(data.presets);
      setThrowPresets(data.throwPresets);
      // Backups written before master speed existed have no masterSpeed; without this
      // default every rate becomes NaN and all slots go silent.
      const importedMaster = {
        ...data.masterSettings,
        masterSpeed: data.masterSettings.masterSpeed ?? 1,
      };
      setMasterSettings(importedMaster);
      multiEngine.setMasterSettings(importedMaster);
      multiEngine.setThrowSettings(importedMaster.throwSettings);
      saveMasterSpeed(importedMaster.masterSpeed);
      setImportStatus("imported");
      setTimeout(() => setImportStatus("idle"), 2000);
    } catch {
      setImportStatus("error");
      setTimeout(() => setImportStatus("idle"), 2000);
    }
  }

  /**
   * Outboard gear follows the anchor's HEARD tempo, so the master speed dial drags the
   * whole rig with it — the Boutiques are screwed in the same sense the samples are.
   */
  useEffect(() => {
    midiOut.setBpm(anchorEffectiveBpm);
  }, [anchorEffectiveBpm]);

  async function handlePlayAll(instant = false) {
    // With a tempo anchor set the loops share a grid, so starting them all from loop start
    // lands them on one downbeat. Without an anchor there is no shared grid to align to and
    // slots keep resuming from wherever they were parked.
    // play() hands back the wall-clock instant its downbeat is audible, which is ~350ms
    // out and not knowable before the call — it awaits the audio context first.
    const startAt = await multiEngine.play(instant, tempoAnchorIdRef.current !== null);
    midiOut.start(startAt);
    setHardwarePlaying(true);
  }

  function handleStopAll(fade = false) {
    multiEngine.stop(fade);
    midiOut.stop();
    setHardwarePlaying(false);
  }

  const portalTarget = document.getElementById("multi-transport-portal");
  const topBar = (
    // `contents`, so the session chip and the transport are siblings of the π link in the
    // header's single flex row rather than a box of their own — see the comment there.
    <div className="contents">
      {/* Its own `relative` wrapper: with no box on the parent, the panel below needs
          something to hang from, and this drops it under the chip rather than under the
          whole bar. */}
      <div className="relative shrink-0">
          {/* Sessions dropdown button */}
          <button
            ref={sessionsBtnRef}
            type="button"
            onClick={() => setSessionsPanelOpen((o) => !o)}
            className={`shrink-0 rounded px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition ${sessionsPanelOpen ? "bg-accent/20 text-accent ring-1 ring-accent/40" : "bg-muted/80 text-foreground/70 hover:text-foreground hover:bg-muted"}`}
          >
            {/* Name the loaded session rather than just counting saved ones — with a dozen
                similarly-named sessions, knowing which is live matters more than the total. */}
            {activeSessionName ? (
              <span className="flex items-center gap-1.5">
                <span className="text-foreground/60">Session</span>
                <span className="text-accent normal-case tracking-normal">{activeSessionName}</span>
              </span>
            ) : (
              `Sessions${namedSessions.length > 0 ? ` (${namedSessions.length})` : ""}`
            )}
          </button>

          {/* Sessions panel */}
          {sessionsPanelOpen && (
            <div
              ref={sessionsPanelRef}
              // Capped and scrollable: the list grows with every saved session, and past a
              // dozen the panel ran off the bottom of the window with the save box — the only
              // way to add another — pushed out of reach. The header and the actions stay
              // pinned; only the list between them scrolls.
              className="absolute left-0 top-full mt-1 z-50 flex w-72 max-h-[min(70vh,32rem)] flex-col gap-2 rounded-md border border-border/55 bg-zinc-800/95 p-3 shadow-xl ring-1 ring-border/45 backdrop-blur-sm"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-widest text-foreground/60">Sessions</span>
                <button type="button" onClick={() => setSessionsPanelOpen(false)}
                  className="text-foreground/48 hover:text-foreground/86 text-sm leading-none px-1">✕</button>
              </div>

              {namedSessions.length === 0 && (
                <div className="py-2 text-xs text-foreground/48">No saved sessions yet.</div>
              )}

              <div className="-mr-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
              {namedSessions.map((s) => (
                <div key={s.name} className="group flex items-center rounded border border-border bg-muted/40 px-3 py-2">
                  {renamingSession === s.name ? (
                    <form
                      className="flex-1"
                      onSubmit={(e) => { e.preventDefault(); commitRename(s.name); }}
                    >
                      <input
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(s.name)}
                        onKeyDown={(e) => { if (e.key === "Escape") setRenamingSession(null); }}
                        className="w-full rounded border border-accent/50 bg-background px-1.5 py-0.5 text-sm outline-none"
                      />
                    </form>
                  ) : (
                  <button
                    type="button"
                    onClick={() => { handleLoadSession(s); setSessionsPanelOpen(false); }}
                    className="truncate text-left text-sm font-medium text-foreground/86 transition hover:text-foreground"
                  >
                    {s.name}
                  </button>
                  )}
                  {renamingSession !== s.name && (
                  <button
                    type="button"
                    onClick={() => { setRenamingSession(s.name); setRenameDraft(s.name); }}
                    className="text-xs leading-none text-foreground/48 opacity-0 group-hover:opacity-100 transition hover:text-accent pl-3"
                    aria-label="Rename session" title="Rename"
                  >✎</button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (entriesRef.current.length > 0) {
                        setNamedSessions(saveNamedSession(s.name, buildSessionSlots(), masterSettings, currentMidiState()));
                        // Resaving makes this the session the rack belongs to; without this the
                        // header button kept naming whichever session was loaded before.
                        setActiveSessionName(s.name);
                        // ...and it is a save like any other, so it backs up like any other. This
                        // was the only save path that wrote localStorage and stopped there, so a
                        // resaved session was missing from multi-state.json with no sign of it.
                        backupToServer();
                        setSavedFlash(s.name);
                        setTimeout(() => setSavedFlash((n) => (n === s.name ? null : n)), 2000);
                      }
                    }}
                    className={`text-base leading-none transition pl-3 ${
                      savedFlash === s.name
                        ? "text-accent opacity-100"
                        : "text-foreground/48 opacity-0 group-hover:opacity-100 hover:text-accent"
                    }`}
                    aria-label="Resave session" title="Resave with current slots"
                  >{savedFlash === s.name ? "✓" : "💾"}</button>
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => handleDeleteSession(s.name)}
                    className="text-base leading-none text-foreground/48 opacity-0 group-hover:opacity-100 transition hover:text-red-400"
                    aria-label="Delete session" title="Delete session"
                  >🗑</button>
                </div>
              ))}
              </div>

              <form
                onSubmit={(e) => { e.preventDefault(); handleSaveSession(); }}
                className="flex items-center gap-1.5 border-t border-border/45 pt-2 mt-1"
              >
                <input
                  type="text"
                  value={sessionName}
                  onChange={(e) => setSessionName(e.target.value)}
                  placeholder="Save current session…"
                  className="min-w-0 flex-1 rounded border border-border bg-muted/30 px-2 py-1.5 text-xs outline-none focus:border-accent/60 placeholder:text-foreground/48"
                />
                {/* Saving clears the input, so keep the button mounted through the flash to show ✓. */}
                {(sessionName.trim() || savedFlash !== null) && (
                  <button
                    type="submit"
                    disabled={savedFlash !== null}
                    className={`rounded border px-2 py-1.5 text-xs transition ${
                      savedFlash !== null
                        ? "border-accent/50 bg-accent/10 text-accent"
                        : "border-border bg-muted/50 text-foreground/70 hover:text-foreground"
                    }`}
                  >
                    {savedFlash !== null ? "Saved ✓" : "Save"}
                  </button>
                )}
              </form>

              <div className="flex items-center gap-2 border-t border-border/45 pt-2 mt-1">
                <button
                  type="button"
                  onClick={handleImport}
                  disabled={importStatus === "importing"}
                  className="flex-1 rounded border border-border bg-muted/40 px-2 py-1.5 text-xs text-foreground/70 transition hover:text-foreground disabled:opacity-50"
                >
                  {importStatus === "importing" ? "…"
                    : importStatus === "imported" ? "Restored ✓"
                    : importStatus === "none" ? "No backup found"
                    : importStatus === "error" ? "Error"
                    : "↑ Restore"}
                </button>
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={exportStatus === "saving"}
                  className="flex-1 rounded border border-border bg-muted/40 px-2 py-1.5 text-xs text-foreground/70 transition hover:text-foreground disabled:opacity-50"
                >
                  {exportStatus === "saving" ? "…"
                    : exportStatus === "saved" ? "Backed up ✓"
                    : exportStatus === "error" ? "Error"
                    : "↓ Backup"}
                </button>
              </div>
            </div>
          )}
      </div>

      <div className="h-4 w-px shrink-0 bg-border/50" />

      <MultiTransport
          masterSettings={masterSettings}
          onMasterSpeedChange={handleMasterSpeedChange}
          slotCount={entries.length}
          referenceSlotId={referenceSlotId}
          activeSessionName={activeSessionName}
          slotTitles={entries.map((e) => e.title)}
          getSlotsAndBuffers={getSlotsAndBuffers.current}
          onPlayAll={handlePlayAll}
          onStopAll={handleStopAll}
          // One engine call, not a loop of seeks: the engine rewinds every slot on a single
          // timestamp, which is what keeps the downbeats aligned. It also reads each slot's
          // own loopStart, already clamped against buffer duration by addSlot.
          onRewindAll={() => {
            // Same lead as Play All: rewindAll schedules against Tone.now() too.
            const at = performance.now() + multiEngine.transportLeadMs();
            multiEngine.rewindAll();
            // Rewind is a transport action, so the hardware has to take it too — otherwise
            // the rack lands on its downbeat and the bassline carries on mid-pattern.
            midiOut.restart(at);
          }}
          synthPanel={synthPanel}
          onToggleSynthPanel={(id) => setSynthPanel((cur) => (cur === id ? null : id))}
          chopSettings={masterSettings.chopSettings}
          onChopSettingsChange={handleChopSettingsChange}
          onThrowSettingsChange={handleThrowSettingsChange}
          throwPresets={throwPresets}
          onSaveThrowPreset={handleSaveThrowPreset}
          onDeleteThrowPreset={handleDeleteThrowPreset}
          onApplyThrowPreset={handleApplyThrowPreset}
          isPlaying={isPlayingAll}
          onMatchAll={() => { void handleMatchAll(); }}
          onTempoMatchAll={() => { void handleTempoMatchAll(); }}
          onLockAll={() => { void handleLockAll(); }}
          onComputeSuggestions={() => { void handleComputeSuggestions(); }}
          onPickSuggestion={(i) => { void handlePickSuggestion(i); }}
          suggestions={suggestions}
          suggestIndex={suggestIndex}
          onUndoSuggest={suggestUndoRef.current ? handleUndoSuggest : undefined}
          onBackfill={handleBackfill}
          backfillNote={backfillNote}
          suggestNote={suggestNote}
          suggestKeepLoops={suggestKeepLoops}
          onToggleKeepLoops={handleToggleKeepLoops}
          versions={versions}
          onSaveVersion={handleSaveVersion}
          onRestoreVersion={(id) => {
            const v = versions.find((x) => x.id === id);
            if (v) handleRestoreVersion(v);
          }}
          onDeleteVersion={handleDeleteVersion}
          slotsLoading={entries.some((e) => e.loading)}
          staleTempoCount={staleTempoIds.size}
          matchStatus={matchStatus}
          onRelockStale={() => { void handleRelockStale(); }}
          autoRelock={autoRelock}
          onToggleAutoRelock={() => {
            const next = !autoRelock;
            setAutoRelock(next);
            saveAutoRelock(next);
          }}
          idmBalance={idmBalance}
          onIdmBalanceChange={(v) => { setIdmBalance(v); saveIdmBalance(v); }}
          idmMode={idmMode}
          onToggleIdmMode={() => {
            const next = !idmMode;
            setIdmMode(next);
            saveIdmMode(next);
          }}
          tempoAnchorId={tempoAnchorId}
          onGenerate={handleGenerate}
          onPulsify={handlePulseRack}
          generateDisabled={stemsLibrary.length < 2}
        />
    </div>
  );

  return (
    <>
      {portalTarget && createPortal(topBar, portalTarget)}

      {/* Generate writes the rack in four passes and every one of them commits to React, so
          the knobs jump repeatedly before it settles. Cover it: the rack underneath is a
          half-finished thought and reading it mid-pass is what produced every "generate is
          broken" report here. `pointer-events-auto` is deliberate — it swallows clicks, so
          a knob cannot be turned into a pass that is about to overwrite it. */}
      {generateStage && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-background/88 backdrop-blur-[2px]">
          <div className="flex flex-col items-center gap-3">
            {/* The character itself, not an escape: a JSX text child is literal text, so
                `\u2726` renders as those six characters rather than the star. */}
            <span className="text-2xl text-accent animate-pulse">✦</span>
            <span className="text-xs font-semibold uppercase tracking-[0.2em] text-foreground/70">Generating</span>
            <span className="text-[11px] text-foreground/48">{generateStage}</span>
          </div>
        </div>
      )}

      <div className="grid min-h-0 flex-1 auto-rows-min grid-cols-1 sm:grid-cols-2 gap-3 overflow-y-auto content-start">
        {entries.length === 0 && !showPicker && (
          <div className="col-span-2 flex items-center justify-center py-24">
            <button
              type="button"
              onClick={() => setShowPicker(true)}
              className="text-sm text-foreground/48 hover:text-foreground/78 transition"
            >
              + Add stem or track
            </button>
          </div>
        )}

        {/* Outboard front panels sit above the rack: they are instruments in the same
            session, and a floating menu would close every time you reached for a knob. */}
        {/* EVERY panel is mounted, and the ones you are not looking at are hidden rather
            than unmounted. Two things depend on it. A mounted panel claims its port, so no
            box in the rig is ever left running its own stored pattern underneath the rack
            — which is what closing a panel used to do. And a mounted panel runs its own
            sequencer, so three synths can hold three lines at once instead of only
            whichever one you happen to have open. Nothing sounds until you arm it. */}
        {MIDI_DEVICES.map((d) => (
          <div key={`${d.id}:${midiEpoch}`} className={synthPanel === d.id ? "col-span-full" : "hidden"}>
            <MidiSynthPanel
              device={d}
              // The KEY anchor, not the tempo anchor: the bassline has to agree with
              // whatever defines the key, which is a different slot by design.
              // The bassline is part of the rack, so Play All plays it and Pause All stops
              // it. The panel's own button then only ever means "just the bass".
              playing={hardwarePlaying}
              // The heard tempo, so the synth's own delay stays on the grid when the
              // master speed moves — same number the clock is sending.
              anchorBpm={anchorEffectiveBpm}
              anchorKey={entries.find((e) => e.slot.id === referenceSlotId)?.detectedKey}
              // ...and with the key as it SOUNDS, not as it was detected. A detected key
              // describes the file; playback rate moves it. An anchor at 0.65x is 7.46
              // semitones below the key on its badge, so a bassline built on that badge is
              // most of a fifth out — which is exactly how this bug was heard.
              anchorPitchShift={(() => {
                const a = entries.find((e) => e.slot.id === referenceSlotId);
                if (!a) return 0;
                return 12 * Math.log2(slotRate(a.slot, masterSettings.masterSpeed ?? 1));
              })()}
              onClose={() => setSynthPanel(null)}
            />
          </div>
        ))}

        {entries.map((entry, slotIndex) => {
          if (entry.loading) {
            const loadingLabel = entry.slot.stemName
              ? `Loading ${entry.slot.stemName} from ${entry.slot.trackId}…`
              : `Loading full track from ${entry.slot.trackId}…`;
            return (
              <div
                key={entry.slot.id}
                className="flex min-h-[160px] items-center justify-center rounded-md border border-border bg-muted/30 px-4 py-8 text-sm text-foreground/60"
              >
                {loadingLabel}
              </div>
            );
          }
          if (entry.error) {
            return (
              <div
                key={entry.slot.id}
                className="flex min-h-[160px] flex-col items-start justify-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-4 py-6"
              >
                <span className="text-sm text-red-400">{entry.error}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveSlot(entry.slot.id)}
                  className="text-xs text-foreground/60 hover:text-foreground/86"
                >
                  Remove
                </button>
              </div>
            );
          }
          const isReference = entry.slot.id === referenceSlotId;
          // Presence of a LOADED anchor, not merely a stored id. Both anchors persist by
          // trackId/stem, so a session whose anchor slot is no longer in the rack restores an
          // id that matches nothing — and then every slot offered "Match Tempo" / "Match Key"
          // against an anchor that does not exist, with no slot showing "Set … Anchor". The
          // rack became unsettable: nothing to match to, and no way to nominate one.
          const hasReference = entries.some((e) => e.slot.id === referenceSlotId);
          const hasTempoAnchor = entries.some((e) => e.slot.id === tempoAnchorId);
          const isTempoAnchor = entry.slot.id === tempoAnchorId;
          // The anchor itself snaps to its own tempo, so it gets no override.
          const slotAnchorBpm = isTempoAnchor ? undefined : anchorBpm;
          /**
           * Tempo for this slot's delay grid.
           *
           * Always the anchor's when there is one, matched or not: a shared grid is the
           * entire point of the tempo anchor, and giving an unmatched slot its own delay
           * grid just makes its echoes sound isolated from the rest of the rack. Falls
           * back to the slot's own heard tempo only when no anchor is pinned.
           */
          const ownHeardBpm =
            entry.detectedBpm !== undefined
              ? (entry.detectedBpm *
                  (entry.slot.linkPitch
                    ? entry.slot.speed
                    : entry.slot.speed * Math.pow(2, entry.slot.pitch / 12)) *
                  (entry.slot.bypassMasterSpeed ? 1 : masterSettings.masterSpeed ?? 1)) /
                (entry.stretch || 1)
              : undefined;
          const slotHeardBpm = anchorEffectiveBpm ?? ownHeardBpm;
          return (
            <SlotStrip
              key={entry.slot.id}
              slot={entry.slot}
              title={entry.title}
              buffer={entry.buffer}
              presets={presets}
              isReference={isReference}
              hasReference={hasReference}
              anchorBpm={slotAnchorBpm}
              // Includes the anchor itself, unlike anchorBpm — and scaled into this slot's
              // own file timebase, the same grid quantize rounds to (see anchorBarGridBpm).
              // Chop lives in SlotStrip because the slice is measured off rawGridBpm,
              // which the strip already has — the same reason applyPhase lives there.
              slotIndex={slotIndex}
              chopSettings={masterSettings.chopSettings}
              rawGridBpm={
                anchorBpm !== undefined
                  ? anchorBarGridBpm(anchorBpm, anchorEntryForBpm?.slot, anchorEntryForBpm?.stretch ?? 1, entry.slot, masterSettings.masterSpeed ?? 1)
                  // No anchor: this slot's own tempo defines its bar. Falling back to
                  // measuring the buffer matches what Snap has always done — without it
                  // Phase and Move sat greyed out on any slot Essentia had not returned a
                  // BPM for, while Snap on the same slot worked fine. sourceBpm is memoised
                  // per buffer, so this is safe in a render path.
                  : entry.detectedBpm ?? (entry.sourceBuffer ? sourceBpm(entry.sourceBuffer) : undefined)
              }
              // Effective, not raw: slots are heard at the anchor's played tempo, so a
              // "1/8" delay or a ½-bar phase must be computed from that. Using the raw
              // detected BPM put every echo off the beat whenever the anchor was not at
              // unity speed. Falls back to this slot's own heard tempo with no anchor.
              gridBpm={slotHeardBpm}
              tempoStale={staleTempoIds.has(entry.slot.id)}
              tempoOnGrid={tempoOnGrid.has(entry.slot.id)}
              tempoRelation={entry.tempoRelation}
              effectiveRelation={entry.effectiveRelation}
              autoRelation={autoRelations.get(entry.slot.id)}
              onTempoRelationChange={(rel) => { void handleTempoRelationChange(entry.slot.id, rel); }}
              isTempoAnchor={isTempoAnchor}
              hasTempoAnchor={hasTempoAnchor}
              onAutoLoop={() => autoLoopSlot(entry.slot.id)}
              onSetTempoAnchor={() => handleSetTempoAnchor(entry.slot.id)}
              onTakeTempoAnchor={() => handleTakeTempoAnchor(entry.slot.id)}
              onTempoMatch={() => {
                // Stretch then quantize, same as the transport's Match Tempos — rate alone
                // still drifts if the loop is not a whole number of the anchor's bars.
                // The note goes up AFTER the quantize, which writes one of its own: this
                // button's outcome is the more specific of the two.
                void (async () => {
                  const note = await stretchSlotToTempoAnchor(entry.slot.id, undefined, true);
                  // Yield BEFORE quantizing — it enumerates from entriesRef, which is a
                  // render behind right after the stretch. The other two callers of this
                  // pair already wait; this one did not, so it quantized the pre-stretch
                  // entry and read its relation from it.
                  await new Promise((r) => setTimeout(r, 0));
                  quantizeAllToAnchorGrid(entry.slot.id);
                  if (note) setGridNote(note);
                })();
              }}
              onStretchChange={(ratio) => { void handleStretchChange(entry.slot.id, ratio); }}
              stretch={entry.stretch}
              stretching={entry.stretching}
              isMatched={!isReference && entry.isMatched}
              matchedBasePitch={entry.matchedBasePitch}
              pitchInterval={entry.pitchInterval}

              onPitchIntervalChange={(n) => setEntries((prev) => prev.map((e) => e.slot.id === entry.slot.id ? { ...e, pitchInterval: n } : e))}
              onRemove={() => handleRemoveSlot(entry.slot.id)}
              onChange={(patch) => handleSlotChange(entry.slot.id, patch)}
              onSetReference={() => handleSetReference(entry.slot.id)}
              onTakeReference={() => handleTakeReference(entry.slot.id)}
              onMatch={() => { void matchSlotToReference(entry.slot.id); }}
              masterSpeed={masterSettings.masterSpeed}
              detectedBpm={entry.detectedBpm}
              onSavePreset={handleSavePreset}
              onDeletePreset={handleDeletePreset}
              onApplyPreset={(preset) => handleApplyPreset(entry.slot.id, preset)}
            />
          );
        })}

        {entries.length > 0 && entries.length < MAX_STEMS && !showPicker && (
          <button
            type="button"
            onClick={() => setShowPicker(true)}
            className="min-h-[120px] rounded-md border border-dashed border-border bg-transparent text-sm text-foreground/60 transition hover:border-accent/40 hover:text-foreground/78"
          >
            + Add stem or track
          </button>
        )}

        {showPicker && (
          <SlotPicker
            library={stemsLibrary}
            onConfirm={handlePickerConfirm}
            onClose={() => setShowPicker(false)}
            onLibraryUpdated={(lib) => {
              setStemsLibrary(lib);
              // Also merge into `library`/`libraryRef` — those drive slot title resolution.
              // Without this a freshly separated track shows its raw id until a page refresh.
              const merged = new Map(libraryRef.current.map((e) => [e.id, e.title]));
              for (const e of lib) merged.set(e.id, e.title);
              const next = Array.from(merged.entries()).map(([id, title]) => ({ id, title }));
              libraryRef.current = next;
              setLibrary(next);
            }}
          />
        )}
      </div>
    </>
  );
}
