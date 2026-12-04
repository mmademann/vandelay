import type { PulseDefaults, PulseSettings } from "./pulse";
import type { StemName } from "../audio/dubEngine";
import type { PanelState as MidiPanelState } from "./midiDevices";
import type { Pattern as MidiPattern } from "./midiSequencer";
import type { EffectsState } from "../store";
import { IDM_BALANCE_DEFAULT } from "./chroma";

export interface MultiSlot {
  id: string;
  trackId: string;
  stemName: StemName | null;
  isReference?: boolean;
  /** Tempo anchor flag. Stored on the session like isReference, not in per-slot settings —
   *  session load mints fresh UUIDs, so anything keyed by UUID is orphaned. */
  isTempoAnchor?: boolean;
  /** Time-stretch ratio to re-apply on load. Memory-only buffers make this the only record
   *  that a slot was tempo matched. */
  stretch?: number;
  /** Tempo relationship to the anchor, as a multiple of its heard tempo — see
   *  TEMPO_RELATIONS. 1 = play at the anchor's tempo. Persisted because it is a choice, not
   *  a derivation: without it, re-lock would drag a deliberately half-timed slot back to 1:1. */
  tempoRelation?: number;
  speed: number;
  pitch: number;
  linkPitch: boolean;
  gain: number;
  muted: boolean;
  soloed: boolean;
  effects: EffectsState;
  loopStart: number;
  loopEnd: number;
  isMatched?: boolean;
  matchedBasePitch?: number;
  /** Semitone step size for the octave/interval buttons. Part of the slot's visible state,
   *  so a restored session should not silently revert it to the default. */
  pitchInterval?: 1 | 7 | 12;
  /** Analysis results, snapshotted so a restored session shows its key/BPM badges
   *  immediately instead of blanking until re-analysis finishes. */
  detectedKey?: string | null;
  detectedBpm?: number;
  /** Slot ignores the master speed dial — for drums held at original tempo under a slowed bed. */
  bypassMasterSpeed?: boolean;
  /** Loop-start rotation as a fraction of the anchor's bar — lands the slot on the offbeat
   *  or a triplet position against the anchor. 0 = on the downbeat. */
  phase?: number;
  /**
   * Pulse pattern — the step sequence that re-attacks this slot on the anchor's grid.
   *
   * Absent on a slot with no pattern, which is most of them. Unlike Chop and Throw this is
   * stored data rather than a gesture, so it persists, restores and renders in an export.
   * See docs/pulse-mode.md.
   */
  pulse?: PulseSettings;
}

// Per-slot saved settings (keyed by slot UUID)
export interface MultiSlotSavedSettings {
  speed: number;
  pitch: number;
  linkPitch: boolean;
  gain: number;
  muted: boolean;
  /** Persisted alongside mute. Previously only mute survived, so a soloed slot came back
   *  with every other slot audible again. */
  soloed?: boolean;
  effects: EffectsState;
  loopStartFrac: number;
  loopEndFrac: number;
  isMatched?: boolean;
  matchedBasePitch?: number;
  pitchInterval?: 1 | 7 | 12;
  bypassMasterSpeed?: boolean;
  /** Loop-start rotation as a fraction of a bar; see MultiSlot.phase. */
  phase?: number;
  /** Pulse pattern; see MultiSlot.pulse. Every saveSlotSettings call site must pass it. */
  pulse?: PulseSettings;
  /**
   * Time-stretch ratio applied to reach the tempo anchor. Stretched buffers are memory-only,
   * so this is what lets the stretch be re-applied on reload instead of silently reverting.
   */
  stretch?: number;
  /** Tempo relationship to the anchor; see MultiSlot.tempoRelation. */
  tempoRelation?: number;
}

const SLOT_SETTINGS_KEY = "vandelay:multi:slot-settings:v1";

function loadAllSlotSettings(): Record<string, MultiSlotSavedSettings> {
  try {
    const raw = localStorage.getItem(SLOT_SETTINGS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, MultiSlotSavedSettings>;
  } catch { return {}; }
}

export function loadSlotSettings(uuid: string): MultiSlotSavedSettings | null {
  const all = loadAllSlotSettings();
  return all[uuid] ?? null;
}

/**
 * Stretch ratios that are being restored right now, by slot id.
 *
 * A slot is published to the UI at stretch 1 and its buffer is rebuilt a second later, so
 * for that second every surface honestly believes the slot is unstretched. Any write in
 * that window — a knob, a match flag clearing, an auto-match patch — saves 1 over the
 * ratio being restored, and because saveSlotSettings replaces the whole record there is
 * nothing left to recover from. The NEXT reload then loads the slot flat for good, which
 * is exactly how a rack kept coming back unmatched however many times it was re-matched.
 *
 * Guarding the callers does not work: there are six of them across two files and the one
 * that bites is whichever was overlooked. So the hold lives at the single choke point every
 * write goes through, and a held slot's stretch cannot be written to anything else.
 */
const heldStretch = new Map<string, number>();

/** Protect `uuid`'s stretch until the restore that is about to run has landed. */
export function holdSlotStretch(uuid: string, ratio: number): void {
  heldStretch.set(uuid, ratio);
}

export function releaseSlotStretch(uuid: string): void {
  heldStretch.delete(uuid);
}

export function saveSlotSettings(uuid: string, settings: MultiSlotSavedSettings): void {
  const all = loadAllSlotSettings();
  const held = heldStretch.get(uuid);
  all[uuid] = held !== undefined ? { ...settings, stretch: held } : settings;
  try { localStorage.setItem(SLOT_SETTINGS_KEY, JSON.stringify(all)); } catch {}
}

// Multi effect presets (shared across all slots)
export interface MultiPreset {
  name: string;
  effects: EffectsState;
  speed: number;
  pitch: number;
  linkPitch: boolean;
  gain: number;
}

const PRESETS_KEY = "vandelay:multi:presets:v1";

export function loadMultiPresets(): MultiPreset[] {
  try {
    const raw = localStorage.getItem(PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is MultiPreset => p && typeof p.name === "string" && p.effects)
      .map((p) => (p.gain == null ? { ...p, gain: 0 } : p));
  } catch { return []; }
}

export function saveMultiPreset(name: string, preset: Omit<MultiPreset, "name">): MultiPreset[] {
  const existing = loadMultiPresets().filter((p) => p.name !== name);
  const updated = [{ name, ...preset }, ...existing];
  try { localStorage.setItem(PRESETS_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

export function deleteMultiPreset(name: string): MultiPreset[] {
  const updated = loadMultiPresets().filter((p) => p.name !== name);
  try { localStorage.setItem(PRESETS_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

export interface ThrowSettings {
  delayTime: number;
  delayFeedback: number;
  delayWet: number;
  reverbDecay: number;
  reverbWet: number;
  // Env-swept resonant filter on the throw echoes (the "crazy freq/env" dub move)
  filterFreq: number;   // resting cutoff Hz
  filterSweep: number;  // 0 = off; scales resonance + sweep depth
}

export const DEFAULT_THROW_SETTINGS: ThrowSettings = {
  delayTime: 0.25,
  delayFeedback: 0.72,
  delayWet: 1.0,
  reverbDecay: 3.5,
  reverbWet: 0.6,
  filterFreq: 700,
  filterSweep: 0.5,
};

// Throw settings — persisted independently so they survive without a named session
const THROW_SETTINGS_KEY = "vandelay:multi:throw-settings:v1";

export function loadThrowSettings(): ThrowSettings {
  try {
    const raw = localStorage.getItem(THROW_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_THROW_SETTINGS };
    // Merge with defaults so new fields (filterFreq, filterSweep) appear in old saves
    return { ...DEFAULT_THROW_SETTINGS, ...JSON.parse(raw) };
  } catch { return { ...DEFAULT_THROW_SETTINGS }; }
}

export function saveThrowSettings(s: ThrowSettings): void {
  try { localStorage.setItem(THROW_SETTINGS_KEY, JSON.stringify(s)); } catch {}
}

/**
 * Chop — a momentary re-trigger, not an effect.
 *
 * Delay sounds adjacent to a chop and is not one: a delay layers decaying copies OVER a
 * track that keeps playing, while a chop replays a slice at full level and you hear nothing
 * else. DJ Screw was rewinding the record with his hand. So this is a transport move, and
 * the engine implements it by running a second player over the same buffer — see
 * MultiEngine.startChop.
 *
 * Global rather than per-slot, exactly like ThrowSettings: it is how a performance gesture
 * behaves, not state belonging to one stem.
 */
export type ChopMode = "stutter" | "roll";

export interface ChopSettings {
  /** Slice length as a fraction of a beat. 1 = a whole beat, 0.25 = a sixteenth note. */
  sliceBeats: number;
  /**
   * stutter = the same slice over and over, the classic rewind.
   * roll    = the slice halves as you hold it, the accelerating build.
   */
  mode: ChopMode;
  /**
   * Whether the song WAITS while you chop, instead of running on underneath.
   *
   * Off (the default): the slot's own playhead keeps going silently, so you land where the
   * track would have been and the bit you chopped over is gone. Nothing drifts.
   *
   * On: what DJ Screw actually did with his hand. On release the playhead is put back to
   * the slice boundary, so nothing is skipped and the track gets longer. It stays exactly
   * on the grid — a slice boundary IS a beat boundary — but the slot falls behind the
   * other stems in the arrangement, and that accumulates with every chop. Authentic for
   * one record; something to watch across a full rack.
   */
  holdSong: boolean;
}

export const DEFAULT_CHOP_SETTINGS: ChopSettings = {
  // A whole beat. Half a beat was the first guess and it is too quick to register as
  // anything — you hear a texture, not a repeat. A Screw chop is a rewind onto a word or a
  // drum phrase, so the slice has to be long enough to recognise what came back.
  sliceBeats: 1,
  mode: "stutter",
  // Waits, because that is what chopping and screwing IS: Screw backspun the record, so
  // nothing was skipped and the tape came out longer than the original. Rolling on is the
  // concession to having five stems that have to stay together, not the real thing.
  holdSong: true,
};

/**
 * Slice lengths the picker offers, longest first, as a plain count of beats.
 *
 * Densest around 1, because that is where a chop reads as a rewind onto something you can
 * name rather than as a texture: 2 is a half-bar, 3/2 and 3/4 are the dotted pair either
 * side of a beat, 2/3 is the triplet one. Four is a whole bar at the top; 1/6 and 1/8 are
 * the fast rolls at the bottom, and the straight and triplet sides are carried equally far
 * down so one feel is not better served than the other.
 */
export const CHOP_SLICES: { label: string; beats: number }[] = [
  { label: "4", beats: 4 },
  { label: "2", beats: 2 },
  { label: "3/2", beats: 1.5 },
  { label: "1", beats: 1 },
  { label: "3/4", beats: 0.75 },
  { label: "2/3", beats: 2 / 3 },
  { label: "1/2", beats: 0.5 },
  { label: "1/3", beats: 1 / 3 },
  { label: "1/4", beats: 0.25 },
  { label: "1/6", beats: 1 / 6 },
  { label: "1/8", beats: 0.125 },
];

const CHOP_SETTINGS_KEY = "vandelay:multi:chop-settings:v1";

export function loadChopSettings(): ChopSettings {
  try {
    const raw = localStorage.getItem(CHOP_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_CHOP_SETTINGS };
    return { ...DEFAULT_CHOP_SETTINGS, ...JSON.parse(raw) };
  } catch { return { ...DEFAULT_CHOP_SETTINGS }; }
}

export function saveChopSettings(s: ChopSettings): void {
  try { localStorage.setItem(CHOP_SETTINGS_KEY, JSON.stringify(s)); } catch {}
}

/**
 * Whether matched slots re-stretch automatically when the anchor's tempo changes.
 *
 * Off by default: an automatic cascade fires a stretch per slot, which is both audible and
 * unwanted while auditioning the anchor. With it off, slots go amber and wait for the
 * Re-lock All button instead.
 */
const AUTO_RELOCK_KEY = "vandelay:multi:auto-relock:v1";

export function loadAutoRelock(): boolean {
  try { return localStorage.getItem(AUTO_RELOCK_KEY) === "1"; } catch { return false; }
}

export function saveAutoRelock(on: boolean): void {
  try { localStorage.setItem(AUTO_RELOCK_KEY, on ? "1" : "0"); } catch {}
}

/**
 * IDM mode — prefer loops where the harmony sits still. See docs/idm-mode.md.
 *
 * Default OFF, and off means today's behaviour byte for byte. It has to be a visible switch
 * rather than a scoring change because `✦ Generate` and `↯ Pulse Rack` both take
 * suggestion 0 without showing the list, so a silent change to the ranking would alter both
 * one-press buttons invisibly.
 *
 * Persisted the same way as auto-relock, and like auto-relock it is deliberately NOT in the
 * `multi-state.json` snapshot: that file carries slot settings, sessions and presets, not
 * transport preferences.
 */
const IDM_MODE_KEY = "vandelay:multi:idm-mode:v1";

export function loadIdmMode(): boolean {
  try { return localStorage.getItem(IDM_MODE_KEY) === "1"; } catch { return false; }
}

export function saveIdmMode(on: boolean): void {
  try { localStorage.setItem(IDM_MODE_KEY, on ? "1" : "0"); } catch {}
}

/**
 * The STILL ←→ MODAL balance, 0..1. Only meaningful while IDM mode is on.
 *
 * Separate key rather than a field on the mode flag, so turning IDM off and on again comes
 * back where you left the dial rather than at the default.
 */
const IDM_BALANCE_KEY = "vandelay:multi:idm-balance:v1";

export function loadIdmBalance(): number {
  try {
    const v = Number(localStorage.getItem(IDM_BALANCE_KEY));
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : IDM_BALANCE_DEFAULT;
  } catch { return IDM_BALANCE_DEFAULT; }
}

export function saveIdmBalance(v: number): void {
  try { localStorage.setItem(IDM_BALANCE_KEY, String(Math.max(0, Math.min(1, v)))); } catch {}
}

// Master speed — persisted like throw settings so it survives outside a named session
const MASTER_SPEED_KEY = "vandelay:multi:master-speed:v1";

export function loadMasterSpeed(): number {
  try {
    const raw = localStorage.getItem(MASTER_SPEED_KEY);
    if (!raw) return 1;
    const n = Number(JSON.parse(raw));
    // A NaN or absurd rate would silence every slot, so fall back to unity.
    return Number.isFinite(n) && n > 0 ? n : 1;
  } catch { return 1; }
}

export function saveMasterSpeed(v: number): void {
  try { localStorage.setItem(MASTER_SPEED_KEY, JSON.stringify(v)); } catch {}
}

// Throw presets
export interface ThrowPreset {
  name: string;
  settings: ThrowSettings;
}

const THROW_PRESETS_KEY = "vandelay:multi:throw-presets:v1";

export function loadThrowPresets(): ThrowPreset[] {
  try {
    const raw = localStorage.getItem(THROW_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is ThrowPreset => p && typeof p.name === "string" && p.settings);
  } catch { return []; }
}

export function saveThrowPreset(name: string, settings: ThrowSettings): ThrowPreset[] {
  const existing = loadThrowPresets().filter((p) => p.name !== name);
  const updated = [{ name, settings }, ...existing];
  try { localStorage.setItem(THROW_PRESETS_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

export function deleteThrowPreset(name: string): ThrowPreset[] {
  const updated = loadThrowPresets().filter((p) => p.name !== name);
  try { localStorage.setItem(THROW_PRESETS_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

/**
 * Name of the session the rack currently represents. Persisted because it is displayed in
 * the header, and a reload would otherwise show "Sessions" even though the loaded slots
 * came straight from a named session.
 */
const ACTIVE_SESSION_KEY = "vandelay:multi:active-session:v1";

export function loadActiveSessionName(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_SESSION_KEY);
    return raw ? (JSON.parse(raw) as string) : null;
  } catch { return null; }
}

export function saveActiveSessionName(name: string | null): void {
  try {
    if (name === null) localStorage.removeItem(ACTIVE_SESSION_KEY);
    else localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(name));
  } catch {}
}

const ANCHOR_KEY = "vandelay:multi:anchor:v1";

export function loadAnchorKey(): { trackId: string; stemName: StemName | null } | null {
  try {
    const raw = localStorage.getItem(ANCHOR_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function saveAnchorKey(trackId: string, stemName: StemName | null): void {
  try { localStorage.setItem(ANCHOR_KEY, JSON.stringify({ trackId, stemName })); } catch {}
}

export function clearAnchorKey(): void {
  try { localStorage.removeItem(ANCHOR_KEY); } catch {}
}

/**
 * Tempo anchor, persisted the same way as the key anchor. Both are stored by
 * trackId+stemName rather than slot UUID because UUIDs are regenerated per session.
 */
const TEMPO_ANCHOR_KEY = "vandelay:multi:tempo-anchor:v1";

export function loadTempoAnchorKey(): { trackId: string; stemName: StemName | null } | null {
  try {
    const raw = localStorage.getItem(TEMPO_ANCHOR_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function saveTempoAnchorKey(trackId: string, stemName: StemName | null): void {
  try { localStorage.setItem(TEMPO_ANCHOR_KEY, JSON.stringify({ trackId, stemName })); } catch {}
}

export function clearTempoAnchorKey(): void {
  try { localStorage.removeItem(TEMPO_ANCHOR_KEY); } catch {}
}

export interface MultiMasterSettings {
  gain: number;
  loopLengthOverride: number | null;
  throwSettings: ThrowSettings;
  chopSettings: ChopSettings;
  /**
   * Relative multiplier over every slot's own speed. Because it scales all slots by the
   * same ratio, the intervals between them are preserved — the whole set transposes
   * together and stays in key sync. Slots with bypassMasterSpeed opt out.
   */
  masterSpeed: number;
  /**
   * Rack-level defaults a newly pulsified slot starts from.
   *
   * The patterns themselves live per slot and are COPIES, not references to anything here:
   * "one master figure rotated per voice" is what the generator does, not a structure to
   * keep in sync. Optional so a session saved before Pulse existed still loads.
   */
  pulseDefaults?: PulseDefaults;
}

export interface MultiSession {
  name: string;
  savedAt: number;
  slots: MultiSlot[];
  masterSettings: MultiMasterSettings;
  /**
   * The outboard synths as they were: every front panel and every bassline.
   *
   * Optional, because a session saved before the hardware existed has neither — and on
   * those the live patches must be left alone rather than wiped, which is the same rule
   * the backup file follows. A session is "the rack as it sounded", and with no SysEx to
   * read a patch back off these synths, the patch only exists here.
   */
  midiPanels?: Record<string, Partial<MidiPanelState>>;
  midiPatterns?: Record<string, MidiPattern>;
}

const NAMED_KEY = "vandelay:multi:sessions:v1";

export function loadNamedSessions(): MultiSession[] {
  try {
    const raw = localStorage.getItem(NAMED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s): s is MultiSession => s && typeof s.name === "string" && Array.isArray(s.slots))
      .map((s) => ({
        ...s,
        masterSettings: {
          ...s.masterSettings,
          masterSpeed: s.masterSettings?.masterSpeed ?? 1,
          throwSettings: { ...DEFAULT_THROW_SETTINGS, ...s.masterSettings?.throwSettings },
          chopSettings: { ...DEFAULT_CHOP_SETTINGS, ...s.masterSettings?.chopSettings },
        },
      }));
  } catch {
    return [];
  }
}

export function saveNamedSession(
  name: string,
  slots: MultiSlot[],
  masterSettings: MultiMasterSettings,
  midi?: { panels: Record<string, Partial<MidiPanelState>>; patterns: Record<string, MidiPattern> },
): MultiSession[] {
  const existing = loadNamedSessions().filter((s) => s.name !== name);
  const updated: MultiSession[] = [
    { name, savedAt: Date.now(), slots, masterSettings, midiPanels: midi?.panels, midiPatterns: midi?.patterns },
    ...existing,
  ];
  try { localStorage.setItem(NAMED_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

/**
 * Rename in place, preserving slots/settings and list position. No-op if the new name is blank,
 * unchanged, or already taken (sessions are keyed by name, so a collision would clobber).
 */
export function renameNamedSession(oldName: string, newName: string): MultiSession[] {
  const sessions = loadNamedSessions();
  const trimmed = newName.trim();
  if (!trimmed || trimmed === oldName) return sessions;
  if (sessions.some((s) => s.name === trimmed)) return sessions;
  const updated = sessions.map((s) => (s.name === oldName ? { ...s, name: trimmed } : s));
  try { localStorage.setItem(NAMED_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}

export function deleteNamedSession(name: string): MultiSession[] {
  const updated = loadNamedSessions().filter((s) => s.name !== name);
  try { localStorage.setItem(NAMED_KEY, JSON.stringify(updated)); } catch {}
  return updated;
}


/**
 * A saved rack state WITHIN a session: loops, anchors, matching and effects, for the stems
 * already loaded.
 *
 * Distinct from a session, and the distinction is the whole point. A session is *which
 * stems are loaded*. A version is everything else about those same stems — so one session
 * holds many versions, and switching between them never reloads or re-separates audio.
 *
 * Suggestions and hand-saved states are the same shape deliberately: a suggestion is one
 * the app proposed, a version is one you kept, and either can be restored the same way.
 */
export interface MultiVersion {
  id: string;
  name: string;
  savedAt: number;
  slots: MultiSlot[];
  /** Anchors by trackId+stem, not slot UUID — UUIDs are minted fresh on every load. */
  referenceKey: { trackId: string; stemName: StemName | null } | null;
  tempoAnchorKey: { trackId: string; stemName: StemName | null } | null;
  /**
   * The suggestion this version was saved from, if it came from one.
   *
   * The same four facts the suggestion row showed — character, loop length, key anchor,
   * clarity. A name alone ages badly: "v3" six sessions later says nothing about what was
   * in it, and the information was on screen when it was saved. Absent for a version saved
   * from a hand-built rack, which genuinely has none of this to report.
   */
  from?: {
    flavour: string;
    loop: string;
    tempoGroup: string;
    keyAnchor: string;
    separation: number;
  };
}

const VERSIONS_KEY = "vandelay:multi:versions:v1";

/**
 * Versions are filed under the session they belong to; an unsaved rack gets its own
 * bucket so the feature still works before anything has been named.
 */
const UNSAVED_BUCKET = "(unsaved)";
const bucket = (sessionName: string | null) => sessionName ?? UNSAVED_BUCKET;

type VersionStore = Record<string, MultiVersion[]>;

function readVersions(): VersionStore {
  try {
    const raw = localStorage.getItem(VERSIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as VersionStore) : {};
  } catch { return {}; }
}

function writeVersions(store: VersionStore): void {
  try { localStorage.setItem(VERSIONS_KEY, JSON.stringify(store)); } catch { /* quota */ }
}

export function loadVersions(sessionName: string | null): MultiVersion[] {
  const list = readVersions()[bucket(sessionName)] ?? [];
  return Array.isArray(list) ? list.filter((v) => v && typeof v.name === "string" && Array.isArray(v.slots)) : [];
}

export function saveVersion(sessionName: string | null, version: MultiVersion): MultiVersion[] {
  const store = readVersions();
  const key = bucket(sessionName);
  // Newest first, and a repeated name replaces rather than accumulating near-identical rows.
  const kept = (store[key] ?? []).filter((v) => v.name !== version.name);
  store[key] = [version, ...kept];
  writeVersions(store);
  return store[key];
}

export function deleteVersion(sessionName: string | null, id: string): MultiVersion[] {
  const store = readVersions();
  const key = bucket(sessionName);
  store[key] = (store[key] ?? []).filter((v) => v.id !== id);
  writeVersions(store);
  return store[key];
}

/** Carry a bucket across a rename, so naming a session does not orphan its versions. */
export function renameVersionBucket(from: string | null, to: string | null): void {
  const store = readVersions();
  const a = bucket(from);
  const b = bucket(to);
  if (a === b || !store[a]) return;
  store[b] = [...(store[a] ?? []), ...(store[b] ?? [])];
  delete store[a];
  writeVersions(store);
}

export function readAllVersions(): VersionStore { return readVersions(); }
export function writeAllVersions(store: VersionStore): void { writeVersions(store); }
