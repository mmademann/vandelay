/**
 * Surface coverage — the checklist, enforced against the source.
 *
 * CLAUDE.md documents which surfaces a slot property has to reach. Documentation drifts;
 * this does not. Every rule below reads the actual source files and fails when a property
 * is missing from a surface that must carry it.
 *
 * The recurring bug in this codebase is not bad arithmetic — it is a property that works
 * where it was written and is silently absent everywhere else. That is exactly what this
 * catches, and it catches it without anyone having to listen for a millisecond error.
 *
 * Run: node src/lib/__tests__/surfaceCoverage.test.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(resolve(SRC, p), "utf8");
/** The headless driver, which lives outside web/src — the only check that runs the app. */
const readDriver = () => readFileSync(resolve(SRC, "../../.claude/skills/run/drive.mjs"), "utf8");

let fails = 0, checks = 0;
const ok = (n, c, d = "") => {
  checks++;
  if (!c) { fails++; console.log(`  FAIL ${n}${d ? "\n        " + d : ""}`); }
};
const section = (t) => console.log(`\n${t}`);

const multiPage = read("pages/MultiPage.tsx");
const slotStrip = read("components/multi/SlotStrip.tsx");
const settings  = read("lib/multiSettings.ts");
const engine    = read("audio/multiEngine.ts");
const knob      = read("components/multi/Knob.tsx");
const picker    = read("components/multi/SlotPicker.tsx");
const render    = read("audio/renderMulti.ts");
const loopSnap  = read("lib/loopSnap.ts");
const reverbSlot = read("audio/reverbSlot.ts");
const multiChain = read("audio/multiChain.ts");
const SERVER = resolve(SRC, "../../server/src");
const readServer = (p) => readFileSync(resolve(SERVER, p), "utf8");
const stemsRoute = readServer("routes/stems.ts");
const audioRoute = readServer("routes/audio.ts");
const trackId = readServer("lib/trackId.ts");
const extract = readServer("lib/extract.ts");
const source = readServer("lib/source.ts");
const stemsLib = readServer("lib/stems.ts");
const cachedAudio = readServer("lib/cachedAudio.ts");
const transport = read("components/multi/MultiTransport.tsx");

/** Body of a balanced call, e.g. every `saveSlotSettings(...)`. */
function callBodies(src, fnName) {
  const out = [];
  const re = new RegExp(`${fnName}\\(`, "g");
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length, depth = 1;
    while (depth > 0 && i < src.length) {
      const c = src[i];
      if ("({[".includes(c)) depth++;
      else if (")}]".includes(c)) depth--;
      i++;
    }
    out.push({ body: src.slice(m.index, i), line: src.slice(0, m.index).split("\n").length });
  }
  return out;
}

/** Body of a named function/method declaration. */
function fnBody(src, decl) {
  const i = src.indexOf(decl);
  if (i === -1) return null;
  let j = src.indexOf("{", i), depth = 0, k = j;
  do {
    if (src[k] === "{") depth++;
    else if (src[k] === "}") depth--;
    k++;
  } while (depth > 0 && k < src.length);
  return src.slice(i, k);
}

// Every persisted slot property, and which surfaces must carry it.
// `skip` documents a deliberate exemption — an empty reason is not allowed.
const PROPERTIES = [
  { name: "speed",             session: true, saved: true, engine: true,  render: true },
  { name: "pitch",             session: true, saved: true, engine: true,  render: true },
  { name: "linkPitch",         session: true, saved: true, engine: true,  render: true },
  { name: "gain",              session: true, saved: true, engine: true,  render: true },
  { name: "muted",             session: true, saved: true, engine: true,  render: true },
  { name: "soloed",            session: true, saved: true, engine: true,  render: true },
  { name: "effects",           session: true, saved: true, engine: true,  render: true },
  { name: "loopStart",         session: true, saved: "loopStartFrac", engine: true, render: true },
  { name: "loopEnd",           session: true, saved: "loopEndFrac",   engine: true, render: true },
  { name: "stretch",           session: true, saved: true, engine: false,
    skip: { engine: "stretch is baked into the buffer by swapBuffer, not a slot field" },
    render: false,
    skipRender: "export receives the already-stretched buffer" },
  // Both exemptions here used to read "expressed through loop bounds" / "baked into the
  // exported loop bounds". That was true while phase moved the loop. It stopped being true
  // when phase became a pure playhead offset, and because nothing re-checked the *reason*,
  // the suite stayed green while every export silently rendered on the downbeat.
  { name: "phase",             session: true, saved: true, engine: true,  render: true },
  { name: "tempoRelation",     session: true, saved: true, engine: false,
    skip: { engine: "selects the stretch ratio; the engine only ever sees the resulting buffer" },
    render: false,
    skipRender: "export receives the already-stretched buffer, same as stretch" },
  { name: "bypassMasterSpeed", session: true, saved: true, engine: true, render: true },
  { name: "pitchInterval",     session: true, saved: true, engine: false,
    skip: { engine: "UI step size only" }, render: false, skipRender: "UI only" },
  { name: "isMatched",         session: true, saved: true, engine: false,
    skip: { engine: "badge state" }, render: false, skipRender: "badge state" },
  { name: "matchedBasePitch",  session: true, saved: true, engine: false,
    skip: { engine: "badge state" }, render: false, skipRender: "badge state" },
  // Pulse is the first slot property since phase that has to reach ALL FOUR surfaces, and
  // for the same reason: it is stored data rather than a gesture, so an export that ignores
  // it renders a drone where the rack pulsed. Chop and Throw are deliberately absent from
  // this table — they are momentary and there is nothing to persist.
  { name: "pulse",             session: true, saved: true, engine: true,  render: true },
];

console.log("Surface coverage — the checklist, enforced against the source");

section("1. every persisted property is in the session snapshot");
{
  const builder = fnBody(multiPage, "function buildSessionSlots()");
  ok("buildSessionSlots() exists", builder !== null);
  const slotIface = settings.match(/export interface MultiSlot \{([\s\S]*?)\n\}/)[1];
  for (const p of PROPERTIES.filter((x) => x.session)) {
    // Either named explicitly in the builder, or carried by the `...e.slot` spread.
    const viaSpread = new RegExp(`\\b${p.name}\\??:`).test(slotIface) && /\.\.\.e\.slot/.test(builder);
    const explicit = new RegExp(`\\b${p.name}\\b`).test(builder);
    ok(`session carries "${p.name}"`, viaSpread || explicit,
       `not in buildSessionSlots() and not on MultiSlot`);
  }
}

section("2. every persisted property is in MultiSlotSavedSettings (refresh)");
{
  const iface = settings.match(/export interface MultiSlotSavedSettings \{([\s\S]*?)\n\}/)[1];
  for (const p of PROPERTIES.filter((x) => x.saved)) {
    const key = typeof p.saved === "string" ? p.saved : p.name;
    ok(`saved settings declare "${key}"`, new RegExp(`\\b${key}\\??:`).test(iface));
  }
}

section("3. EVERY saveSlotSettings call site writes EVERY saved property");
{
  const sites = [...callBodies(multiPage, "saveSlotSettings"), ...callBodies(slotStrip, "saveSlotSettings")];
  ok("found the expected number of call sites (8)", sites.length === 8, `found ${sites.length}`);
  for (const site of sites) {
    const missing = PROPERTIES.filter((p) => p.saved)
      .map((p) => (typeof p.saved === "string" ? p.saved : p.name))
      .filter((k) => !new RegExp(`\\b${k}\\b`).test(site.body));
    ok(`call site at line ${site.line} writes every field`, missing.length === 0,
       `missing: ${missing.join(", ")}  — saveSlotSettings replaces the whole record, so these are wiped`);
  }
}

section("4. session load reads from pendingSlot, not only `saved`");
{
  // `saved` is null on the session path, so `saved?.x ?? fallback` silently drops the value.
  const decode = multiPage.slice(multiPage.indexOf("const pendingSlot ="), multiPage.indexOf("await multiEngine.addSlot"));
  const suspicious = [];
  for (const p of PROPERTIES.filter((x) => x.saved && x.session)) {
    const key = typeof p.saved === "string" ? p.saved : p.name;
    const onlySaved = new RegExp(`saved\\?\\.${key}\\b`).test(decode);
    const alsoPending = new RegExp(`pendingSlot[.?]`).test(decode) &&
      new RegExp(`pendingSlot[^\\n]{0,80}\\b${p.name}\\b|\\b${p.name}\\b[^\\n]{0,80}pendingSlot`).test(decode);
    // Spread-carried values are fine — pendingSlot is spread wholesale.
    const viaSpread = /\.\.\.pendingSlot/.test(decode);
    if (onlySaved && !alsoPending && !viaSpread) suspicious.push(key);
  }
  ok("no property is read only from `saved`", suspicious.length === 0,
     `${suspicious.join(", ")} would be lost on session load`);
}

section("5. audio-affecting properties reach the engine and the offline render");
{
  const update = fnBody(engine, "updateSlot(id: string");
  for (const p of PROPERTIES.filter((x) => x.engine)) {
    ok(`engine handles "${p.name}"`, new RegExp(`\\b${p.name}\\b`).test(engine));
  }
  for (const p of PROPERTIES.filter((x) => x.render)) {
    ok(`offline render handles "${p.name}"`, new RegExp(`\\b${p.name}\\b`).test(render));
  }
  ok("updateSlot exists", update !== null);
}

section("6. exemptions are documented, not silent");
{
  for (const p of PROPERTIES) {
    if (p.engine === false) ok(`"${p.name}" engine exemption has a reason`, !!p.skip?.engine);
    if (p.render === false) ok(`"${p.name}" render exemption has a reason`, !!p.skipRender);
  }
}

section("7. live/export rate math is character-identical");
{
  const grab2 = (src) => {
    const b = fnBody(src, "function phaseOffsetSec");
    return b ? b.replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim() : null;
  };
  const grab = (src) => {
    const b = fnBody(src, "function slotPlaybackRate");
    return b ? b.replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim() : null;
  };
  const a = grab(engine), b = grab(render);
  ok("both define slotPlaybackRate", a !== null && b !== null);
  ok("the two implementations are identical", a === b,
     `engine: ${a}\n        render: ${b}\n        — export would drift from playback`);

  // Same rule for the phase offset. Phase lives in the playhead, so unlike loop bounds it is
  // not implicit in the exported geometry — the render has to compute it, with the same math.
  const pa = grab2(engine), pb = grab2(render);
  ok("both define phaseOffsetSec", pa !== null && pb !== null,
     "the offline render must reproduce the offset, not inherit it from the loop bounds");
  ok("the two phase implementations are identical", pa === pb,
     `engine: ${pa}\n        render: ${pb}\n        — export would land on a different beat`);

  // The live player has loop = true and wraps at loopEnd. The offline one does not, so a
  // phased read has to be split in two or it runs past the loop into unrelated audio.
  const body = fnBody(render, "export async function renderMulti");
  ok("export reads from the phased position", /slot\.loopStart \+ off/.test(body ?? ""),
     "starting at a bare loopStart discards the offset");
  ok("export wraps at loopEnd instead of reading past it",
     /player\.start\([^)]*slot\.loopStart,/.test(body ?? "") &&
     /player\.start\([^)]*slot\.loopStart \+ off,/.test(body ?? ""),
     "a phased repeat needs two reads: off -> loopEnd, then loopStart -> off");
  ok("export threads the bar length in", /phaseBarSec/.test(render),
     "the render cannot derive the tempo grid; the UI owns it");
}

section("8. transport re-anchor paths agree on where a slot starts");
{
  // play(fromLoopStart), rewindAll and startSilencedSlots all re-anchor. They must not
  // disagree, and none may place the playhead outside the loop.
  for (const fn of ["rewindAll()", "private startSilencedSlots()"]) {
    const body = fnBody(engine, fn);
    ok(`${fn} exists`, body !== null);
    if (!body) continue;
    ok(`${fn} anchors to loopStart (or a phase-matched peer)`,
       /loopStart/.test(body) || /matchingLoopPosition/.test(body));
    ok(`${fn} does not subtract an offset from loopStart`,
       !/loopStart\s*-\s*(?!0\b)/.test(body),
       "subtracting wraps the playhead to the END of the loop");
  }
  const play = fnBody(engine, "async play(instant = false");
  ok("play() re-anchors to loopStart when asked", /fromLoopStart\)?\s*slot\.startOffset\s*=\s*slot\.loopStart/.test(play.replace(/\s+/g, " ")) || /slot\.loopStart/.test(play));
}

section("9. phase is audible immediately, not only on the next wrap");
{
  // Moving loop bounds does not move the playhead — updateSlot preserves it deliberately.
  // So a phase change MUST also call nudgeSlot or nothing is heard until the loop wraps.
  ok("engine exposes nudgeSlot", /nudgeSlot\s*\(/.test(engine));
  const applyPhase = fnBody(slotStrip, "function applyPhase");
  ok("applyPhase exists", applyPhase !== null);
  ok("applyPhase moves the playhead", /nudgeSlot/.test(applyPhase ?? ""),
     "without this, changing Phase is silent until the loop wraps");
  // Phase is a PURE timing offset. Moving the loop region is Move's job — when Phase did
  // both, the two controls were indistinguishable.
  ok("applyPhase does NOT move the loop region", !/loopStart:/.test(applyPhase ?? ""),
     "that is Move's job; Phase only shifts when the slot lands");
  ok("applyPhase shifts by the DIFFERENCE from the current phase",
     /slot\.phase/.test(applyPhase ?? ""),
     "shifting by the absolute amount each time accumulates");
  const mv2 = fnBody(slotStrip, "function moveLoop");
  ok("moveLoop DOES move the region", /loopStart:/.test(mv2 ?? ""));
  ok("moveLoop does not set phase", !/phase:/.test(mv2 ?? ""),
     "the two controls must stay independent");
  ok("phase offset is re-applied on load", /applyRestoredPhase/.test(multiPage),
     "a playhead offset is not persisted the way bounds are, so it must be re-applied");
  // Every path that returns a slot to the top of its loop must add the phase offset back,
  // or the displacement vanishes the first time the user presses rewind.
  ok("the engine owns one phase-offset implementation", /phaseOffsetFor/.test(engine));
  ok("rewindAll adds the offset", /phaseOffsetFor/.test(fnBody(engine, "rewindAll()") ?? ""));
  ok("play(fromLoopStart) adds the offset",
     /phaseOffsetFor/.test(fnBody(engine, "async play(instant = false") ?? ""));
  ok("per-slot rewind uses startPositionFor, not getLoopStart",
     /seekSlot\(slot\.id, multiEngine\.startPositionFor\(slot\.id\)\)/.test(slotStrip),
     "seeking to a bare loop start drops the phase displacement");
  // The two re-anchor paths this rule originally forgot. Section 8 already names both, but
  // this section only listed rewindAll, play() and per-slot rewind — so a phased slot went
  // silently back to the downbeat when started from its own Play button, or when unmuted
  // or soloed into a running rack. Both reach the grid through matchingLoopPosition, so
  // that is the one place the offset has to be applied.
  const mlp = fnBody(engine, "private matchingLoopPosition") ?? "";
  ok("joining a running rack re-applies the phase offset", /phaseOffsetFor\(slot\)/.test(mlp),
     "playSlot and startSilencedSlots both start from matchingLoopPosition");
  ok("joining a running rack un-phases the PEER first", /phaseOffsetFor\(other\)/.test(mlp),
     "the peer is arbitrary; unsubtracted, its own phase becomes everyone else's downbeat");
  for (const fn of ["async playSlot", "private startSilencedSlots()"]) {
    ok(`${fn} starts from the phase-aware helper`,
       /matchingLoopPosition/.test(fnBody(engine, fn) ?? ""),
       "anchoring it any other way bypasses the phase offset");
  }
  ok("a phase restore deferred by a missing anchor tempo is flushed later",
     /pendingPhaseRestoreRef/.test(multiPage),
     "guessing the bar from the slot's own BPM restores the offset against the wrong grid");
  ok("the UI keeps the engine's bar length current", /setPhaseBarSec/.test(slotStrip));
}

section("10. the three tempo domains stay distinct");
{
  ok("SlotStrip separates delayBpm from phaseBpm", /const delayBpm\b/.test(slotStrip) && /const phaseBpm\b/.test(slotStrip));
  const delayLine = slotStrip.match(/const delayBpm = [^\n]*/)?.[0] ?? "";
  const phaseLine = slotStrip.match(/const phaseBpm = [^\n]*/)?.[0] ?? "";
  ok("delay uses the HEARD tempo (gridBpm first)", /gridBpm/.test(delayLine), delayLine);
  ok("phase uses the FILE tempo (rawGridBpm first)", /rawGridBpm/.test(phaseLine), phaseLine);
  ok("they are not the same expression", delayLine !== phaseLine);
  ok("quantize scales the grid per slot", /slotGridBpm/.test(multiPage),
     "one shared BPM makes bars unequal in real time across slots");
}

section("11. relation selection cannot be ambiguous");
{
  const fn = fnBody(multiPage, "function tempoStretchRatio");
  ok("tempoStretchRatio exists", fn !== null);
  // The fold is now relation selection in loopSnap — same rule (nearest to unity stretch),
  // a wider set. What must not come back is a hand-picked band: [0.7, 1.45] spanned 2.07x,
  // so inputs near the edges had two valid answers and a 1 BPM difference flipped between
  // them. Nearest-to-unity over a fixed list has exactly one answer for any input.
  ok("selection goes through autoTempoRelation, not a hand-picked band",
     /autoTempoRelation/.test(fn ?? ""),
     "a while-loop band wider than one octave gives two valid answers for the same input");
  ok("no while-loop folding crept back", !/while\s*\([^)]*(1\.4|0\.7)/.test(fn ?? ""));
  const auto = fnBody(loopSnap, "export function autoTempoRelation");
  ok("auto folding rounds log2 and is unbounded", /Math\.round\(Math\.log2/.test(auto ?? ""),
     "searching the finite ladder cannot fold an extreme ratio far enough, and would make polymeter the default");
  ok("the ladder marks which relations stay on the shared grid", /gridSafe/.test(loopSnap));
  // Quantize derives its grid from the anchor's bar, which a polymetric slot does not share.
  // Rounding one to that grid gives a loop that is not a whole number of ITS bars, so it
  // never repeats cleanly — leave the loop alone and say so instead.
  // The bug this exists for: every entry defaulted its relation to 1, so "auto" and "the
  // user asked for the anchor's tempo" became the same stored value and the fold never ran.
  // A ratio of 1.86 that should have folded to 0.93 came out as 1.86 — audibly double speed.
  ok("an unset relation stays unset rather than defaulting to 1",
     !/tempoRelation \?\? 1/.test(multiPage),
     "a stored 1 reads as an explicit choice and suppresses the octave fold");
  ok("the applied relation falls back to autoTempoRelation",
     /\?\?\s*autoTempoRelation/.test(multiPage),
     "without the fallback the raw BPM quotient is used unfolded");
  // The picker needs both: the stored value decides whether "Auto" is selected, the
  // effective value is what every row's numbers are computed against.
  ok("the picker receives the effective relation",
     /effectiveRelation=\{entry\.effectiveRelation\}/.test(multiPage),
     "an auto-matched slot has no stored relation, so the numbers would read blank or wrong");
  ok("the picker also receives the stored choice", /tempoRelation=\{entry\.tempoRelation\}/.test(multiPage),
     "without it the picker cannot tell an explicit 1:1 from Auto");

  // ...and because it is display-only, a reload leaves it at 1 for every auto-matched slot
  // while the restored stretch plays the slot at Auto's pick. A 4x slot read "Tempo Matched"
  // with the tick on "Same as anchor". Re-derived, not persisted — persisting it would put a
  // second relation field through saveSlotSettings, which is how the stored-1 bug above got
  // in. Gated on tempoOnGrid: on an unmatched slot Auto's pick is a proposal, not the truth.
  ok("the resolved relation is re-derived for auto-matched slots",
     /if \(e\.tempoRelation !== undefined \|\| e\.loading\) return e;/.test(multiPage)
       && /if \(!tempoOnGrid\.has\(e\.slot\.id\)\) return e;/.test(multiPage)
       && /\}, \[autoRelations, tempoOnGrid\]\);/.test(multiPage),
     "an auto-matched slot reloads claiming the anchor's tempo while playing at a multiple of it");
  ok("the re-derivation returns the same array when nothing moved",
     /return changed \? next : prev;/.test(multiPage),
     "a new array would re-run the effect through its own dependencies forever");

  // Re-lock must not pass a relation override, or it overwrites the user's choice with
  // whatever the anchor currently implies — the opposite of what re-lock is for.
  const relock = fnBody(multiPage, "async function handleRelockStale");
  ok("re-lock re-stretches without overriding the relation",
     // `undefined` in the relation slot, never a number: the third argument is the
     // re-measure flag, which is about WHERE the BPM is read, not which relation is used.
     /stretchSlotToTempoAnchor\(id, undefined, true\)/.test(relock ?? ""),
     "passing a relation here would drag a deliberately half-speed slot back to the automatic answer");
  // Stale detection and the match must resolve the relation the same way, or a slot is
  // flagged stale, re-stretched, and flagged again — an auto re-lock loop every 600ms.
  ok("stale detection resolves the relation the same way the match does",
     /tempoStretchRatio\(heardBpm\(bpm, e\.slot, ms\), anchorEffectiveBpm, e\.tempoRelation\)/.test(multiPage),
     "if the two disagree, auto re-lock never converges");

  // Every tempo comparison is heard-vs-heard. Comparing a slot's RAW tempo against the
  // anchor's HEARD tempo is wrong by exactly that slot's playback rate: it agrees only when
  // every slot sits at unity, so matching at master speed 0.85 left slaves 15% slow, and
  // riding the master dial after a good match flagged the whole rack stale and let auto
  // re-lock re-stretch it into the error.
  ok("MultiPage defines heardBpm and mirrors slotPlaybackRate",
     /function heardBpm\(rawBpm: number, slot: MultiSlot, masterSpeed: number\)/.test(multiPage)
       && /slot\.linkPitch \? slot\.speed : slot\.speed \* Math\.pow\(2, slot\.pitch \/ 12\)/.test(multiPage)
       && /slot\.bypassMasterSpeed \? base : base \* \(masterSpeed \|\| 1\)/.test(multiPage),
     "the slot's own rate must be folded in the same way the engine folds it");
  for (const [call, why] of [
    [/autoTempoRelation\(heardBpm\(bpm, e\.slot, ms\), anchorEffectiveBpm\)/,
     "the recommended row must name the relation the match will actually pick"],
    [/const targetHeard = heardBpm\(targetBpm, target\.slot, masterSettingsRef\.current\.masterSpeed \?\? 1\)/,
     "the stretch itself must target the anchor's heard tempo from the slot's heard tempo"],
    [/autoTempoRelation\(targetHeard, anchorBpm\)/, "and so must the relation it folds to"],
    [/tempoStretchRatio\(targetHeard, anchorBpm, relation\)/, "and the ratio it applies"],
  ]) {
    ok(`tempo comparison is heard-vs-heard: ${call.source.slice(0, 46)}...`, call.test(multiPage), why);
  }

  // Quantize rewrites loop bounds in place and persists them, with no undo. Run mid-load it
  // rounds every loop to bars of the anchor's *guessed* BPM, because detectedBpm has not
  // arrived yet and the fallback is onset autocorrelation.
  for (const fn of ["function quantizeAllToAnchorGrid", "async function handleTempoMatchAll"]) {
    const body = fnBody(multiPage, fn);
    ok(`${fn} refuses to run while a slot is loading`,
       /some\(\(e\) => e\.loading\)/.test(body ?? ""),
       "matching against a half-loaded rack quantizes to a grid the latecomer never shares");
  }
  ok("the transport disables Match Tempos while loading", /slotsLoading/.test(transport),
     "a silent no-op reads as the button being broken");
  // Auto must be reachable, or a stored relation is a one-way door and every later match
  // honours a choice the user cannot revoke.
  ok("the relation can be cleared back to auto", /relationOverride === undefined/.test(multiPage),
     "without a null case a stored relation can never be undone");
  // No separate Auto row: it duplicated whichever value row was selected, which read as the
  // list repeating itself. Auto is now the row it lands on, marked, and choosing that row
  // clears the stored pin instead of setting one.
  ok("the picker has no duplicate Auto row", !/value="auto"/.test(slotStrip),
     "a mode row that mirrors a value row reads as a duplicate");
  ok("choosing Auto's own pick clears the pin", /=== autoRelation \? null/.test(slotStrip),
     "otherwise selecting it pins a value the user only meant to un-pin");
  // The grid chip and the slot pickers both name "the anchor's tempo". Quantize computes in
  // file time, the pickers display heard time, and an anchor at Speed 0.70x makes those
  // differ by exactly that factor — 120 in one place, 84 in the other, with no qualifier.
  ok("the grid chip reports the HEARD tempo, matching the pickers",
     /anchorEffectiveBpm \?\? anchorBpm\)\} bpm grid/.test(multiPage),
     "two surfaces naming the anchor's tempo must not disagree by the playback-rate factor");

  ok("the least-stretch row is marked for the reader", /"recommended" : null/.test(slotStrip),
     "\"auto\" names the mechanism, not anything the reader is choosing between");
  // Auto re-lock reschedules itself; a stretch outlasting the debounce starts a second pass
  // over slots the first is still rebuilding, and swapBuffer then applies a ratio relative
  // to a buffer that has already been replaced.
  ok("auto re-lock runs one cascade at a time", /relockInFlightRef/.test(multiPage),
     "overlapping cascades race on entriesRef and corrupt the stretch ratio");

  ok("quantize leaves non-grid-safe slots alone", /isGridSafeRelation/.test(multiPage),
     "rounding a 3:4 slot to the anchor's bar produces a loop that cannot repeat cleanly");
  ok("the chosen relation can be overridden", /relation\?:|relationOverride/.test(multiPage),
     "a deterministic wrong answer with no escape hatch is worse than an unstable one");
  // Strip comments first — the historical band is named in a comment explaining the fix.
  const code = (fn ?? "").replace(/\/\/[^\n]*/g, "");
  ok("no legacy while-loop band remains in code",
     !/while\s*\([^)]*(1\.45|0\.7)/.test(code));
}

section("12. moving the loop region keeps its geometry consistent");
{
  const mv = fnBody(slotStrip, "function moveLoop");
  ok("moveLoop exists", mv !== null);
  ok("it does not touch phase", !/phase:/.test(mv ?? ""),
     "Move changes what is looped; Phase changes when it lands — keep them independent");
  ok("it clamps to the buffer rather than wrapping", /Math\.max\(0/.test(mv ?? "") && /buffer\.duration/.test(mv ?? ""));
  ok("it preserves loop length", /loopDur/.test(mv ?? ""));
  ok("it carries the playhead with the region", /carryPlayhead: true/.test(mv ?? ""),
     "bounds and playhead are separate, so Move has to say which rule it wants — the engine applies it");
  ok("it repaints the playhead marker", /setSeekRevision/.test(mv ?? ""));
  // Both rewind paths must target loopStart, which Move updates — so they follow the region.
  const rw = fnBody(engine, "rewindAll()");
  ok("global rewind targets loopStart (follows a moved region)", /slot\.loopStart/.test(rw ?? ""));
  // Must read from the ENGINE, not the React prop: after a Move or Snap the prop is a
  // render behind, so rewind seeked to the previous position and the move appeared to have
  // no effect. startPositionFor also folds in the phase offset.
  ok("per-slot rewind reads from the engine, not the prop",
     /seekSlot\(slot\.id, multiEngine\.startPositionFor\(slot\.id\)\)/.test(slotStrip),
     "using slot.loopStart here is stale immediately after a Move, and drops the phase offset");

  // Phase and Move must both work on the ANCHOR, not only on slaves. This has regressed
  // twice: anchorBpm is deliberately withheld from the anchor slot so its Snap uses its own
  // tempo, and reading it here silently disables both controls on the anchor.
  ok("Move gates on phaseBpm, not anchorBpm",
     !/!anchorBpm/.test(mv ?? "") && /phaseBpm/.test(mv ?? ""));
  const phaseLine = slotStrip.match(/const phaseBpm = [^\n]*/)?.[0] ?? "";
  ok("phaseBpm resolves through rawGridBpm (which includes the anchor)",
     /rawGridBpm/.test(phaseLine), phaseLine);
  const rawGridProp = (multiPage.match(/rawGridBpm=\{[\s\S]*?\n\s*\}/) ?? [""])[0];
  ok("MultiPage passes rawGridBpm to every slot unconditionally",
     rawGridProp !== "" && !/isTempoAnchor|slotAnchorBpm/.test(rawGridProp),
     "a ternary on isTempoAnchor here is what disabled Phase on the anchor before");

  // Phase, Move, Snap and quantize all place things on the anchor's bar measured in the
  // slot's own buffer seconds — and that is NOT one number across the rack. Quantize scaled
  // by anchorRate/slotRate and Phase/Move did not, so a slot with its own Speed was
  // quantized to one bar and phased against another (a 1/2 bar offset landing ~7% early at
  // 0.70 against 0.75). Master speed hides it; a Speed knob or unlinked Pitch does not.
  const gridFn = fnBody(multiPage, "function anchorBarGridBpm");
  ok("anchorBarGridBpm scales the anchor's bar by anchorRate / slotRate",
     gridFn !== null && /slotRate\(anchorSlot, masterSpeed\)/.test(gridFn)
       && /slotRate\(slot, masterSpeed\)/.test(gridFn)
       && /anchorRawBpm \* \(\(aRate \|\| 1\) \/ \(eRate \|\| 1\)\)/.test(gridFn),
     "without the ratio every slot is placed on the anchor's file bar, which is only its own bar at equal rates");
  ok("rawGridBpm is that same per-slot grid",
     /anchorBarGridBpm\(anchorBpm, anchorEntryForBpm\?\.slot, anchorEntryForBpm\?\.stretch \?\? 1, entry\.slot/.test(rawGridProp),
     "Phase and Move read this prop; handing them the raw anchor tempo is the bug above");
  ok("quantize derives its grid from the same helper",
     /const slotGridBpm = anchorBarGridBpm\(/.test(multiPage),
     "two copies of this formula is exactly how Phase and quantize drifted apart");
  for (const [re, why] of [
    [/const phaseGrid = anchorBpmRef\.current !== undefined/, "the decode-path phase restore"],
    [/anchorBarGridBpm\(anchorBpm, anchorSlot, anchorEntry\?\.stretch \?\? 1, slot, ms\)/, "the deferred restore flushed when the anchor's BPM lands"],
  ]) {
    ok(`phase restore uses the per-slot grid: ${why}`, re.test(multiPage),
       "a restore on the anchor's raw bar puts the slot back at a different offset than the UI shows");
  }

  // Snap rounds loop bounds — buffer positions — so it needs the same per-slot bar, not the
  // anchor's raw tempo. On the anchor the two are equal, so withholding anchorBpm still does
  // its job (the anchor keeps snapping to its own tempo).
  ok("Snap rounds to the per-slot grid",
     /const bpm = rawGridBpm \?\? detectedBpm \?\? estimateBpm\(buffer\)/.test(slotStrip),
     "anchorBpm here made Snap and Match Tempos disagree about the length of a bar");
  ok("only the delay readout still falls back to the raw anchor tempo",
     /const delayBpm = gridBpm \?\? anchorBpm \?\? detectedBpm/.test(slotStrip),
     "delay is heard time and has its own domain — see the three-domain table");

  // SlotStrip must take its bar length from that prop, not from a tempo of its own.
  ok("SlotStrip derives the Phase/Move bar from rawGridBpm",
     /const phaseBpm = rawGridBpm \?\? detectedBpm/.test(slotStrip)
       && /setPhaseBarSec\(slot\.id, phaseBpm \? \(60 \/ phaseBpm\) \* 4 : 0\)/.test(slotStrip),
     "the engine has no view of the grid, so this push-down is the only thing keeping export and playback on the same bar");
}

section("12b. joining a running rack is matched in bars");
{
  // The fraction of a peer's loop is not a musical position unless both loops are the same
  // length. matchingLoopPosition must convert through the bar length the UI pushes down.
  const fn = fnBody(engine, "private matchingLoopPosition");
  ok("matchingLoopPosition exists", fn !== null);
  ok("it converts the peer's progress through the bar, not the loop fraction",
     /const otherBar = other\.phaseBarSec/.test(fn ?? "") && /const barsIn = rel \/ otherBar/.test(fn ?? ""),
     "matching raw fractions puts a 6-bar slot 0.6 of a bar off a 4-bar peer");
  ok("it still un-phases the peer and re-applies its own phase",
     /rel = pos - other\.loopStart - this\.phaseOffsetFor\(other\)/.test(fn ?? "")
       && /unphased \+ this\.phaseOffsetFor\(slot\)/.test(fn ?? ""),
     "invariant 20: the peer's own offset is not everyone else's downbeat");
  ok("it falls back to the fraction when no bar length is known",
     /rel \/ otherDur/.test(fn ?? ""),
     "with no tempo anchor there is no bar; starting at the top would be worse");
}

section("12c. Shift escapes the delay ladder");
{
  // The delay knob snaps to divisions while dragging, which makes every off-grid value
  // unreachable. Shift bypasses it — on the pointer AND on the arrow keys, because a knob
  // you can only set one way is a knob with a hidden mode.
  ok("Shift-drag skips the knob's own step quantisation",
     /const next = e\.shiftKey \? clampRange\(raw\) : clampStep\(raw\)/.test(knob),
     "clampStep alone still lands on 0.01 boundaries, which is not free");
  ok("Shift-drag tells the caller to skip its snapping too",
     /setLive\(next, \{ free: e\.shiftKey \}\)/.test(knob),
     "the ladder snap lives in SlotStrip, so the flag has to reach it");
  ok("Shift-arrow escapes the ladder only where there is one",
     /const free = e\.shiftKey && onStep !== undefined/.test(knob)
       && /const coarse = e\.shiftKey && onStep === undefined \? 10 : 1/.test(knob),
     "Shift means 10x coarse on every other knob; changing that would be a silent regression");
  ok("the delay knob honours the free flag",
     /if \(opts\?\.free\) \{[\s\S]{0,120}delayTime: v < 0\.001 \? 0 : v/.test(slotStrip),
     "without this Shift-drag repaints freely and then snaps back on the next render");
  ok("an off-grid delay is not labelled as a division",
     /Math\.abs\(delaySync\.seconds - slot\.effects\.delayTime\) < 0\.0005/.test(slotStrip),
     "nearest-division labelling would call a deliberately free 210ms delay \"0.5 \u00b7 1/8\"");
}

section("12d. one tempo control, and it sets both halves of the pair");
{
  // This was two adjacent dropdowns built from the same ladder — one set the relation, the
  // other set the relation and a delay — and with the list closed the difference was
  // invisible. Merged. The rules below are what the merge must not lose.
  ok("there is exactly one tempo dropdown, not two",
     (slotStrip.match(/onTempoRelationChange\(autoRelation !== undefined/g) ?? []).length === 1,
     "two controls over the same seven relations read as duplicates — that is why they were merged");
  ok("SlotStrip builds the tempo rows", /const tempoRows = useMemo/.test(slotStrip));
  // Colour carries meaning in this rack: orange is the tempo family, teal is the key family,
  // and bright pulsing amber means "needs you now". A tempo control in teal reads as a key
  // control at a glance, which is the whole point of having two families.
  ok("it wears the tempo colour, not the key colour",
     !/border-accent\/25 bg-accent\/5[\s\S]{0,600}Tempo — change/.test(slotStrip),
     "it sets a tempo relation and a delay — neither is a key control");
  ok("it does not borrow the word \"lock\"",
     /"⚡ Sweet spot" : "↻ Tempo"/.test(slotStrip) && !/Re-lock delay|Lock tempo/.test(slotStrip),
     "↻ Re-lock already means re-stretching a drifted slot; one word, two meanings is how this got confusing");
  ok("the ladder is offered whole, so the merge made no relation unreachable",
     /return TEMPO_RELATIONS\.map\(\(r\) => \{/.test(slotStrip)
       && !/\}\)\.filter\(\(c\): c is NonNullable/.test(slotStrip),
     "the old sweet-spot list dropped relations with no fitting delay; as the only tempo control it cannot");
  ok("each row carries the relation, its tempo, the delay and the stretch it costs",
     /\{r\.name\}\{bpm\}\{delay\}\{pct\}/.test(slotStrip)
       && /delay \$\{Math\.round\(r\.delaySec \* 1000\)\}ms/.test(slotStrip)
       && /stretchPct/.test(slotStrip),
     "a row that names only a tempo is the relation picker again");
  ok("the delay in a row carries a unit",
     !/delay \{r\.tickBeats/.test(slotStrip),
     "on the knob a bare 0.25 is read against D.TIME and its ms; in a dropdown row it is 0.25 of nothing");
  ok("rows without a delay are marked as such, so ⚡ means something",
     /r\.delaySec !== undefined[\s\S]{0,80}\\u26a1 delay/.test(slotStrip),
     "if every row claimed a delay the marker would carry no information");
  ok("choosing a row writes the relation AND the delay",
     /onTempoRelationChange\(autoRelation !== undefined && v === autoRelation \? null : v\);[\s\S]{0,1800}delayTime: row\.delaySec/.test(slotStrip),
     "half the pair is worse than neither — the delay would sit on the old relation's grid");
  // It writes the delay UNCONDITIONALLY, and that is the fix, not an oversight. The first
  // version gated it on "the delay is already within 5ms of a division", to protect a
  // hand-dialed one. But snapDelayToTempo returns the nearest division however far away it
  // is, so a real delay is either 0 or reads `free`, the gate declined every single time,
  // and picking a row moved no knob. Re-adding any such gate silently kills the feature.
  ok("the delay write is not gated on being near a division",
     /if \(row\?\.delaySec !== undefined\) \{/.test(slotStrip)
       && !/delayOnGrid/.test(slotStrip),
     "the 5ms gate never passed in practice, so the row appeared to do nothing");
  ok("offered delays are filtered against the delay ceiling",
     /b \* beatSec <= EFFECTS_LIMITS\.delayTime\.max/.test(slotStrip),
     "a 4x-slower slot's shared tick can exceed 4s, and the knob would clamp it off the grid");
  // The active row has to survive a reload like every other setting — but it is not a new
  // piece of state. It is exactly "relation + delay are the pair from that row", and both of
  // those already persist (tempoRelation is a PROPERTIES row above; delayTime rides with the
  // effects). A stored third copy could disagree with the two it was derived from.
  ok("the active sweet spot is derived from the two persisted halves, not stored",
     /const activeCombo = tempoRows\.find\(/.test(slotStrip)
       && /Math\.abs\(c\.value - effectiveRelation\) < 1e-6/.test(slotStrip)
       && /Math\.abs\(c\.delaySec - slot\.effects\.delayTime\) < 0\.002/.test(slotStrip),
     "storing it would let a reloaded slot claim a sweet spot its delay had been moved off");
  ok("no sweetSpot field was added to the persisted shapes",
     !/sweetSpot/i.test(settings) && !/sweetSpot/i.test(multiPage),
     "it is derived; a persisted copy is a second source of truth");
  ok("the list is titled",
     /\{activeCombo \? "⚡ Sweet spot" : "↻ Tempo"\} — \{currentRow\?\.name \?\? "change"\}…/.test(slotStrip),
     "opened, seven unlabelled rows do not say what they are choosing between");
  ok("the title row is not disabled",
     !/<option value="" disabled>/.test(slotStrip),
     "greyed out reads as broken, not as a heading");
  ok("selecting the title is a no-op",
     /if \(e\.target\.value === ""\) return;/.test(slotStrip),
     'Number("") is 0, which would pin a relation of zero');
  // Parked on the placeholder ON PURPOSE. A native select fires no change event for the
  // option already selected, so binding value to the current relation made that row — and
  // the delay it advertises — unreachable. The current row is named in the placeholder and
  // ticked in the list instead.
  ok("the select stays parked on the placeholder",
     /value=""\n/.test(slotStrip) || /value=""\s/.test(slotStrip),
     "binding it to the current relation makes that row unselectable, so its delay cannot be applied");
  ok("the placeholder names the current relation",
     /currentRow\?\.name \?\? "change"/.test(slotStrip),
     "the browser's own selection mark no longer says where you are, so the text must");
  ok("and the current row is ticked explicitly",
     /const here = Math\.abs\(r\.value - effectiveRelation\) < 1e-6 \? "\\u2713 " : "";/.test(slotStrip));
  ok("and reads as engaged while a sweet spot is",
     /activeCombo[\s\S]{0,120}border-orange-400\/50 bg-orange-500\/20/.test(slotStrip),
     "same lit-orange treatment as every other engaged tempo control; dimming is how you see you moved off it");
  ok("it is hidden on the tempo anchor",
     /!isTempoAnchor && hasTempoAnchor && tempoRows\.length > 0/.test(slotStrip),
     "the anchor has no relation to the anchor, and there is nothing to be relative to with no anchor at all");
  const lock = fnBody(loopSnap, "export function lockingDelays");
  ok("lockingDelays requires an exact relationship to BOTH grids",
     /locked\(1, b\) && locked\(slotBeat, b\)/.test(lock ?? "")
       && /whole\(beat \/ b\) \|\| whole\(b \/ beat\)/.test(lock ?? ""),
     "locking to only the slot's beat is the 0.375-at-4/3 case that fights the kick");
  ok("a tick may be a whole NUMBER of beats, not only a division of one",
     /whole\(b \/ beat\)/.test(lock ?? ""),
     "divisions-only caps every delay at one beat, so 4x slower / 2x slower / anchor all " +
     "collapsed onto the same value and stepping between those rows moved no knob");
  ok("but never longer than the slot's own beat",
     /b <= slotBeat \+ 1e-9/.test(lock ?? ""),
     "a multiple of the anchor's beat that exceeds the slot's reads as a bar-length wash, not its pulse");
}

section("12e. an async stretch must not resurrect the slot it captured");
{
  // stretchSlotToTempoAnchor reads its entry, yields twice (a frame for the spinner, then
  // the stretch itself), and commits. Spreading the CAPTURED slot at the end puts back every
  // value the user changed in between. Real symptom: the Sweet spots picker writes a delay
  // and a relation in one click, the stretch clobbered the delay, and the row only took
  // effect on the second attempt — in the audio and in localStorage, not just in the badge.
  const fn = fnBody(multiPage, "async function stretchSlotToTempoAnchor");
  ok("stretchSlotToTempoAnchor exists", fn !== null);
  ok("the swap ratio is measured from the engine's buffer, not from React state",
     /const held = multiEngine\.getBuffer\(targetSlotId\)/.test(fn ?? "")
       && /stretch \/ currentStretch/.test(fn ?? "")
       && !/stretch \/ target\.stretch/.test(fn ?? ""),
     "a stale ratio rescales loop bounds against a buffer already swapped — the loop lands wrong or collapses");
  ok("and the early-return compares against that same measured value",
     /Math\.abs\(stretch - currentStretch\) < 0\.005/.test(fn ?? ""),
     "comparing against the stale copy skips a rebuild that is genuinely needed");
  ok("it commits from the updater's prev, not from the captured entry",
     /slot: \{\s*\.\.\.e\.slot,\s*loopStart,\s*loopEnd,/.test(fn ?? "")
       && /\.\.\.e\.slot\.effects, \.\.\.matchedDelay\(e\.slot\.effects\)/.test(fn ?? "")
       && !/\.\.\.target\.slot/.test(fn ?? ""),
     "spreading target.slot after an await reverts anything changed during the rebuild");
  ok("and persists after the commit, not from a variable the updater assigns",
     /persistSlotAfterCommit\(targetSlotId\);/.test(fn ?? "")
       && !/persisted = next;/.test(fn ?? "")
       && !/persistMatchedState\(\s*\{ \.\.\.target/.test(fn ?? ""),
     "React runs a setEntries updater eagerly only while the fiber has no update queued, "
     + "and this path always has one. Reading the captured value on the next line found "
     + "null and skipped the write in silence, so a re-matched slot came back at its old "
     + "stretch after a refresh while the engine and the UI both had the new one");
}

section("12e-bis. no persist reads a value a setEntries updater assigns");
{
  // The bug this pins cost a whole session's tempo work: Re-match rebuilt the buffer, moved
  // the loop and updated the UI, and the write to localStorage never happened — so a refresh
  // brought back the pre-match stretch while a session saved in between had the new one.
  //
  // The shape is seductive because deriving from the updater's `prev` IS right (invariant
  // 17). What is not right is reading what the updater assigned on the next line: React only
  // runs it eagerly while the fiber has no update queued, which is never true on these
  // paths. Scheduling the write for after the commit and reading entriesRef is the fix, and
  // it is the only shape allowed here.
  ok("the capture-and-read-next-line pattern is gone",
     !/(persisted|updated) = next;/.test(multiPage),
     "a persist that depends on React choosing the eager path is a write that silently "
     + "does not happen");
  ok("the flush waits for a commit where the slot is not mid-stretch",
     /if \(e\.stretching\) continue;/.test(multiPage)
       && /pendingPersistRef\.current\.delete\(id\);\n\s*persistMatchedState\(e,/.test(multiPage)
       && !/setTimeout\(\(\) => \{\n\s*const e = entriesRef\.current\.find/.test(multiPage),
     "verified headlessly, not by reading: on the decode path React commits `stretching: "
     + "true` only AFTER the whole synchronous rebuild has run, so the first commit this "
     + "effect sees still carries stretch 1. Writing there saved the 1 over the restored "
     + "ratio and the next load came up flat — which is what made a re-matched rack revert "
     + "however many times it was re-matched");
  // The other half of the same rule: a READ after an await is no safer than a write. Both of
  // these sit in handlePickSuggestion right after `await handleLockAll()`, which rewrites
  // effects on every slot it matches and changes the anchor's stretch — and there is no yield
  // between. Stale effects revert the tone matching just set; a stale anchor stretch sizes the
  // bar wrongly, and every phase offset is measured in that bar (invariant 28a).
  ok("the suggestion's effects and phase passes read committed state",
     (multiPage.match(/setEntries\(\(prev\) => \{ committed = prev; return prev; \}\);/g) ?? []).length === 2
       && /for \(const e of committed\) \{\n\s*const id = e\.slot\.id;/.test(multiPage)
       && /const pa = committed\.find\(\(e\) => e\.slot\.id === c\.tempoAnchorId\);/.test(multiPage),
     "entriesRef is a render behind and handleLockAll is what moved the values these read");
  ok("there is one after-commit helper and all three callers use it",
     /function persistSlotAfterCommit\(slotId: string\) \{\n\s*pendingPersistRef\.current\.add\(slotId\);/.test(multiPage)
       && (multiPage.match(/persistSlotAfterCommit\(/g) ?? []).length === 4,
     "the stretch, the re-apply on load and the quantize all had their own copy of it");
}

section("12e-ter. only a rate change re-evaluates the MATCHED badge");
{
  // handleSlotChange runs on every patch there is — a knob, the gain, a loop handle, a
  // pulse edit. It used to recompute `stillMatched` on all of them and assign the result
  // straight to isMatched, so turning Grit could drop the badge off a slot whose speed and
  // pitch had not moved. And since only the clearMatch branch persists, a reload put the
  // badge back: the flag flickered with no trace of why, which read as stems drifting out
  // of match on their own.
  //
  // Invariant 16 already says this is a speed-or-pitch question. The guard just has to be
  // the same one in both places.
  ok("the recompute is gated on the same condition as the clear",
     /const ratePatch = patch\.speed !== undefined \|\| patch\.pitch !== undefined;/.test(multiPage)
       && /const stillMatched = !ratePatch\n\s*\? e\.isMatched/.test(multiPage)
       && /const clearMatch = ratePatch && !stillMatched;/.test(multiPage),
     "an effects-only patch must leave the badge exactly as it found it");
}

section("12e-quater. a restoring stretch cannot be written over");
{
  // The slot is published at stretch 1 and its buffer is rebuilt a second later. Every
  // writer in that window honestly believes the slot is unstretched, and saveSlotSettings
  // replaces the whole record — so one stray write saves the 1, the next reload loads the
  // slot flat, and no amount of re-matching sticks because the next reload flattens it
  // again. That is exactly how it presented: "how many times do I need to re-match these".
  //
  // Guarding the callers was tried first and is not enough — there are six of them across
  // two files, and the one that bites is whichever was missed. The hold belongs at the one
  // place every write goes through.
  const settings = read("lib/multiSettings.ts");
  ok("the hold lives inside saveSlotSettings, not in its callers",
     /const held = heldStretch\.get\(uuid\);/.test(settings)
       && /all\[uuid\] = held !== undefined \? \{ \.\.\.settings, stretch: held \} : settings;/.test(settings),
     "a per-caller guard only protects the callers somebody remembered");
  ok("the load path takes the hold BEFORE the slot is published",
     /if \(restoreStretch !== null\) holdSlotStretch\(slot\.id, restoreStretch\);[\s\S]{0,200}setEntries\(\(prev\) =>/.test(multiPage),
     "taken after the publish, the gap it exists to close is already open");
  ok("and releases it only once the rebuild has landed",
     /reapplyStretch\(slot\.id, buffer, restoreStretch, 1\)[\s\S]{0,160}\.finally\(\(\) => releaseSlotStretch\(slot\.id\)\)/.test(multiPage),
     "releasing earlier — or not at all on a failed stretch — reopens it");
}

section("12f. a picker row never sits on a raw YouTube id");
{
  // GET /api/stems/library falls back to the id when history has no title yet, and there is
  // a real window where that happens: the stems land (so /status reports ready and the
  // client refetches) just before the title is recorded. A row reading "yTiVw3rFNhU" is
  // unusable — you cannot tell which track it is — and it used to persist until a reload.
  ok("the picker notices a title that is just the id",
     /library\.some\(\(e\) => e\.title === e\.id\)/.test(picker),
     "nothing else distinguishes the fallback from a real title");
  ok("and refetches to heal it", /titleRetriesRef/.test(picker) && /fetchLibrary\(\)/.test(picker));
  ok("but a bounded number of times",
     /titleRetriesRef\.current >= 3/.test(picker),
     "a track with no history entry looks identical and would poll forever");
}

section("12g. a stored anchor whose slot is gone must not lock the rack");
{
  // Both anchors persist by trackId/stem, so a restored id can match no loaded slot. Gating
  // "has an anchor" on the id alone made every slot offer "Match Tempo" / "Match Key"
  // against nothing, while no slot offered "Set ... Anchor" — the rack could not be
  // re-anchored at all without clearing it.
  ok("anchor presence is decided by a loaded slot, not a stored id",
     /const hasReference = entries\.some\(\(e\) => e\.slot\.id === referenceSlotId\)/.test(multiPage)
       && /const hasTempoAnchor = entries\.some\(\(e\) => e\.slot\.id === tempoAnchorId\)/.test(multiPage),
     "a dangling id reads as an anchor that exists");
  ok("and that is what SlotStrip is told",
     /hasTempoAnchor=\{hasTempoAnchor\}/.test(multiPage)
       && !/hasTempoAnchor=\{tempoAnchorId !== null\}/.test(multiPage));

  // Phase and Move need a bar length. Snap has always fallen back to measuring the buffer;
  // these read the same prop, so without the same fallback they sat dead on a rack with no
  // anchor while Snap on the same slot worked.
  ok("Phase/Move fall back to a measured tempo, like Snap",
     /entry\.detectedBpm \?\? \(entry\.sourceBuffer \? sourceBpm\(entry\.sourceBuffer\) : undefined\)/.test(multiPage),
     "greyed-out Phase and Move next to a working Snap is the symptom");
  ok("that fallback uses the memoised measurement",
     /sourceBpm\(entry\.sourceBuffer\)/.test(multiPage),
     "estimateBpm is ~30ms and this is a render path");
}

section("12h. swapBuffer compensates its own scheduling lead");
{
  const fn = fnBody(engine, "swapBuffer(id: string, buffer: AudioBuffer, ratio: number)");
  ok("swapBuffer exists", fn !== null);
  ok("it advances the resume position by the lead, scaled by playback rate",
     /const advanced = this\.wrapIntoLoop\(slot, newPos \+ lead \* \(Number\.isFinite\(rate\) \? rate : 1\)\)/.test(fn ?? ""),
     "starting at now+lead from a position sampled at now puts the slot a lead behind the rack");
  ok("and the parked offset follows it",
     /slot\.startOffset = advanced;/.test(fn ?? ""),
     "a later pause/resume would otherwise rewind by the lead again");
}

section("12i. quantizing a running rack does not strand a playhead");
{
  // updateSlot leaves the playhead alone on purpose (Move must not jump the audio), but
  // quantize can shorten a loop past the current position, and a player sitting outside its
  // loop region plays to the end of the buffer before it ever wraps.
  const fn = fnBody(engine, "reseatInLoop(id: string, posBefore: number)");
  ok("the engine can fold a stranded playhead back in", fn !== null);
  ok("it is a no-op while the playhead is inside",
     /if \(posBefore >= slot\.loopStart && posBefore < slot\.loopEnd\) return;/.test(fn ?? ""),
     "Move and Snap must stay silent");
  // The position has to be sampled against the OLD bounds. getSlotPosition folds into the
  // slot's current loop, so read after the assignment it can never be outside — the first
  // version of this check was dead code that could not fire.
  ok("the position is sampled before the new bounds are assigned",
     /const posBefore = boundsMoved \? this\.getSlotPosition\(id\) : 0;[\s\S]{0,200}Object\.assign\(slot, patch\);/.test(engine),
     "sampled afterwards it is always inside by construction");
  ok("a stopped slot has its parked offset corrected, without a seek",
     /if \(!slot\.playing\) return;[\s\S]{0,120}slot\.player\.seek/.test(fn ?? ""),
     "seeking a stopped player throws; the offset still has to be inside for the next start");
  ok("it folds by whole loop durations, preserving the bar position",
     /const wrapped = this\.wrapIntoLoop\(slot, posBefore\)/.test(fn ?? ""),
     "a post-quantize loop is a whole number of bars, so folding by it keeps the beat");
  // The fold is the engine's job, not each caller's — that was the whole point of moving the
  // rule into updateSlot. Quantize must NOT ask to carry the playhead: rounding the region
  // must not drag the audio with it.
  ok("updateSlot folds a stranded playhead itself",
     /if \(boundsMoved\)[\s\S]*?this\.reseatInLoop\(id, posBefore\);/.test(engine),
     "leaving it to callers is how quantize came to miss it");
  ok("carrying the playhead and folding it are exclusive",
     /this\.nudgeSlot\(id, startDelta\);[\s\S]*?else this\.reseatInLoop\(id, posBefore\);/.test(engine),
     "a nudge already lands inside the loop; folding on top of it would move the audio twice");
  ok("quantize does not carry the playhead",
     /multiEngine\.updateSlot\(entry\.slot\.id, \{ loopStart: finalStart, loopEnd: finalEnd \}\)/.test(multiPage)
       && !/reseatInLoop\(entry\.slot\.id\)/.test(multiPage),
     "rounding a region is not a Move");
  ok("no call site outside the engine folds the playhead by hand",
     !/reseatInLoop/.test(multiPage) && !/reseatInLoop/.test(slotStrip),
     "one door: the rule lives in updateSlot or it decays back to three call sites");
}

section("12j. the sessions panel stays inside the window");
{
  // The list grows with every save. Unbounded, it ran off the bottom of the screen and took
  // the save box — the only way to add another session — with it.
  const panel = multiPage.slice(multiPage.indexOf("sessionsPanelOpen && ("), multiPage.indexOf("sessionsPanelOpen && (") + 6000);
  ok("the panel is height-capped", /max-h-\[min\(70vh,32rem\)\]/.test(panel),
     "a viewport-relative cap, so it also works on a short window");
  ok("the list scrolls, not the panel",
     /overflow-y-auto/.test(panel) && /min-h-0/.test(panel),
     "without min-h-0 a flex child refuses to shrink and the scroller never engages");
  ok("the save form sits outside the scroller",
     panel.indexOf("overflow-y-auto") < panel.indexOf("Save current session"),
     "it is the one control that must stay reachable at any list length");
}

section("12k. silent effect branches leave the render graph");
{
  // Web Audio renders every node reachable from the destination, so a convolver at 0% wet
  // costs the same as one at 100%. Each slot carried two reverbs and a throw reverb, all
  // live regardless of their knobs — five slots exhausted the audio thread's budget and the
  // rack went silent while the transport kept running. (A 3s spring impulse per slot was the
  // fourth; Big Knob, the only thing that drove it, has since been removed outright.)
  //
  // The reverb is the trap: in algorithmic mode Tone.Reverb at wet 0 passes the DRY signal,
  // so `algorithmic → algorithmicOut → gain` is the slot's only path to the master.
  // Disconnecting it to save convolution silences the slot. It needs a dry path first.
  ok("the chain carries a dry path around the reverb",
     /reverbBypass: Tone\.Gain;/.test(multiChain) && /delay\.connect\(reverbBypass\)/.test(multiChain),
     "without it, removing the reverb removes the audio");
  ok("the bypass is raised in the same step the reverb is dropped",
     /chain\.reverbBypass\.gain\.value = 1;[\s\S]{0,200}algorithmicOut\.disconnect\(chain\.gain\)/.test(multiChain),
     "one without the other is either silence or a doubled dry signal");
  ok("and lowered when the reverb comes back",
     /chain\.reverbBypass\.gain\.value = 0;[\s\S]{0,200}algorithmicOut\.connect\(chain\.gain\)/.test(multiChain));
  ok("the swap only happens at exactly zero wet",
     /const reverbNeeded = e\.reverbWet > 0;/.test(multiChain),
     "anywhere else there is a tail to cut off");
  ok("applyDualReverb itself no longer disconnects anything",
     !/setBranch/.test(reverbSlot) && !/algoLive/.test(reverbSlot),
     "it is shared with single/mix, whose graphs have no bypass path");

  ok("the engine has one helper for parallel sends",
     /private static setSend\(/.test(engine) && /if \(live === was\) return was;/.test(engine),
     "redundant connect/disconnect calls on every knob turn are their own bug");
  ok("the throw tail starts disconnected",
     /throwReverb\.disconnect\(this\.master\);/.test(engine),
     "a Tone.Reverb per slot for a send that is idle almost always");
  ok("and is wired back in before the gate opens",
     /setSend\(slot\.throwReverb, this\.master, true/.test(engine));
  ok("and dropped only after the echoes have rung out",
     /const tailSec = ts\.delayTime \* 8 \+ ts\.reverbDecay \+ 1/.test(engine)
       && /if \(!slot\.throwActive && this\.master\)/.test(engine),
     "disconnecting at gate close cuts the throw exactly where it should be trailing away");
  ok("its pending disconnect is cleared on teardown",
     (engine.match(/throwTailTimer\) clearTimeout/g) ?? []).length >= 2,
     "a timer firing after dispose touches a disposed node");
  ok("the bypass node is disposed with the rest of the chain",
     (engine.match(/reverbBypass\.disconnect\(\); slot\.chain\.reverbBypass\.dispose\(\)/g) ?? []).length >= 2,
     "removeSlot and dispose both tear the chain down");
}

section("12l. an uploaded file is a track like any other");
{
  // Demucs reads from disk, so an upload has to become a cached file with an id before any
  // of the existing machinery — separation, the library, sessions, /api/audio — can touch it.
  ok("uploads are transcoded to the same thing the YouTube path produces",
     /audioFrequency\(44100\)[\s\S]{0,200}audioChannels\(2\)[\s\S]{0,200}audioCodec\("libmp3lame"\)/.test(
       (extract.match(/export async function ingestUpload[\s\S]*?\n\}/) ?? [""])[0]),
     "anything else is a second on-disk format the whole pipeline has to learn");
  ok("an upload already cached as a WAV is still recognised",
     /const already = cachedAudioPath\(id\);/.test(
       (extract.match(/export async function ingestUpload[\s\S]*?\n\}/) ?? [""])[0]),
     "re-uploading a file cached before the format switch must reuse it, not re-encode and re-separate it");
  ok("the id is content-derived, so re-uploading reuses the existing stems",
     /createHash\("sha1"\)\.update\(bytes\)/.test(extract),
     "a random id would re-separate the same file every time");
  ok("uploads respect the duration cap",
     /duration > MAX_DURATION_SECONDS/.test(extract),
     "the cap is about demucs runtime, which does not care where the audio came from");
  ok("there is one id rule, shared",
     /YOUTUBE_ID\.test\(id\) \|\| UPLOAD_ID\.test\(id\)/.test(trackId)
       && /isValidTrackId/.test(audioRoute) && /isValidTrackId/.test(stemsRoute),
     "the 11-character YouTube check rejected upload ids from /api/audio — stems separated fine and then would not play");
  ok("it stays an allowlist",
     /\^up-\[0-9a-f\]\{12\}\$/.test(trackId) && !/replace|sanitiz/i.test(trackId),
     "these ids are interpolated into filesystem paths");
  ok("separation accepts an id for audio already on disk",
     /const id = parsed\.data\.id \?\? source\?\.id \?\? null/.test(stemsRoute)
       && /parsed\.data\.id && cached !== null/.test(stemsRoute),
     "an upload has no source page, so sending yt-dlp after its id fails");
  ok("the picker drives both entry points through one poll",
     /async function separateAndWait\(/.test(picker)
       && (picker.match(/separateAndWait\(/g) ?? []).length >= 3,
     "two copies of the polling loop is how the URL and upload paths would drift apart");
  ok("the upload sends its filename encoded",
     /"x-filename": encodeURIComponent\(file\.name\)/.test(picker),
     "a header cannot carry the non-ASCII characters real filenames have");
}

section("12r. Generate decides, it does not shuffle");
{
  const generate = read("lib/generateSlots.ts");
  // The button it replaces knew nothing about key or tempo, so most racks it built were
  // thrown away. Everything needed was already cached per stem and simply unread.
  ok("picking is scored on key and stretch, using the same helpers Suggest ranks with",
     /import \{ keyDistance, stretchCost \} from "\.\/suggestSetup"/.test(generate)
       && /function pairCost/.test(generate),
     "a second scoring scheme would let the pick and the ranking that follows it disagree");
  ok("an unknown key or tempo is a penalty, not a free pass",
     /kd === null \? 3 : kd/.test(generate) && /: 2;/.test(generate),
     "scoring absence as zero made unanalysed stems win every time — the opposite of informed");
  ok("three slots, one role each, and never two from one record",
     /const ROLE_SHAPES: StemName\[\]\[\]\[\] = \[/.test(generate)
       && /chosen\.some\(\(c\) => c\.trackId === cand\.trackId\)/.test(generate),
     "a rack of three stems off one track is not a combination");
  ok("a rack can come out without drums",
     /\[\["other"\], \["vocals"\], \["other"\]\]/.test(generate),
     "with only drums-led shapes there is no press that reaches a drumless rack");
  ok("the whole library competes; measurement only breaks ties",
     // Gating entry on cached analysis collapsed the pool to the few tracks that had been
     // loaded, and Generate returned the same two records on every press.
     !/measured\.length > 0 \? measured : pool/.test(generate)
       && /for \(const cand of shuffle\(pool\)\)/.test(generate),
     "ties are the common case with an unanalysed library, and a strict < keeps library order");
  ok("a fresh BPM detection is used, not re-read from the ref",
     /detectedBpm: e\.detectedBpm \?\? detected\.get\(e\.slot\.id\)\?\.bpm/.test(multiPage)
       && /detectedKey: e\.detectedKey \?\? detected\.get\(e\.slot\.id\)\?\.key/.test(multiPage),
     "invariant 17: entriesRef is a render behind, so Suggest discarded every slot it had just measured and silently ranked nothing");
  // Per TABLE, not per file: there are two shape tables now (Generate's and Pulse's) and
  // counting across both made adding the second one look like a regression.
  for (const table of ["ROLE_SHAPES", "PULSE_SHAPES"]) {
    const body = generate.match(new RegExp(`const ${table}: StemName\\[\\]\\[\\]\\[\\] = \\[([\\s\\S]*?)\\n\\];`));
    ok(`${table}: a bass stem is not in every rack`,
       !!body && (body[1].match(/\["bass"\]/g) ?? []).length === 1,
       "a demucs bass stem is usually sub and little else — one per rack, every time, is a rumble");
  }
  ok("a pulse rack never takes drums",
     /const PULSE_SHAPES: StemName\[\]\[\]\[\] = \[/.test(generate)
       && !/\["drums"\]/.test(generate.split("const PULSE_SHAPES")[1].split("];")[0])
       && /buildPulseSlots\(/.test(generate) && /buildPulseSlots\(/.test(multiPage),
     "the rhythm in this music comes from re-attacking pitched material; a drum stem does "
     + "not reinforce that pulse, it replaces it");
  ok("it reads cached metadata rather than decoding the library",
     /const metas = await getAllTrackMeta\(\);/.test(multiPage)
       && /buildGenerateSlots\(stemsLibrary, metas, viabilityMapRef\.current/.test(multiPage),
     "a library-wide search cannot decode hundreds of stems to find three");
  ok("the setup half waits for the decode, then goes through the normal Suggest path",
     /const want = pendingGenerateRef\.current;/.test(multiPage)
       && /if \(entries\.some\(\(e\) => e\.loading\)\) return;/.test(multiPage)
       // A failed decode is settled, not pending: it leaves loading false and no buffer, so
       // folding the two into one guard stalled Generate forever and said nothing.
       && /setSuggestNote\("a stem failed to load/.test(multiPage)
       && /await handlePickSuggestion\(0\);/.test(multiPage),
     "applying the candidate directly would skip the undo snapshot and leave the panel out of step");
  // Both of these shipped broken and both read as "Generate only works sometimes".
  ok("the setup only fires for the rack Generate asked for",
     /pendingGenerateRef = useRef<string\[\] \| null>/.test(multiPage)
       && /if \(entries\.length !== want\.length\) return;/.test(multiPage)
       && /if \(!want\.every\(\(id\) => entries\.some\(\(e\) => e\.slot\.id === id\)\)\) return;/.test(multiPage),
     "a bare boolean fires against whatever rack is already loaded — press Generate over a finished rack and it screws THAT one, then the new slots arrive with the flag already spent");
  ok("the setup does not cancel itself",
     !/return \(\) => \{ cancelled = true; \};/.test(generate)
       && /const stillOurs = \(\) =>/.test(multiPage),
     "the effect watches `entries` and the setup calls setEntries on its first step, so an effect-cleanup cancel token aborted the run that triggered it — regions, anchors and matching all skipped");
  ok("the rack is transposed, and unlinked so the transpose is audible",
     /async function transposeRack\(\)/.test(multiPage)
       && /const patch = \{ pitch: e\.slot\.pitch \+ by, linkPitch: false \};/.test(multiPage)
       && /await transposeRack\(\);/.test(multiPage),
     "slotPlaybackRate ignores pitch while linkPitch is true, so the key anchor played the record untouched and every matched slave showed a semitone offset it could not sound");
  // One constant onto every pitch, NOT a move on the anchor plus a re-match. The intervals
  // are what the match already decided and the transpose does not change them, so
  // rediscovering them costs Essentia and a stretch per slot for an identical rack — the
  // whole reason Generate took minutes to settle.
  // Scoped to transposeRack's OWN body. This used to span the file with [\s\S]*?, so it
  // failed the moment any later function called handleLockAll — a rule that fires on
  // unrelated code is worse than no rule, because the fix looks like a revert.
  {
    const body = fnBody(multiPage, "async function transposeRack()") ?? "";
    ok("transposing does not re-run the key match",
       !/await handleLockAll\(\);/.test(body) && /await handleTempoMatchAll\(\);/.test(body),
       "a uniform shift preserves every interval, so only the GRID needs rebuilding");
  }
  ok("matchedBasePitch moves with the transpose",
     /const base = \(x\.matchedBasePitch \?\? 0\) \+ by;/.test(multiPage),
     "computeIsMatched compares pitch against that baseline, so leaving it put drops the MATCHED badge off a rack that is still matched");
  // Four passes, each committing to React, so the rack visibly rewrites itself several
  // times. Every "generate is broken" report in this area was a screenshot taken mid-pass.
  // The screw runs twice per press, so any knob that reads its own value and adds to it
  // compounds — bassBoost did exactly that and walked up several dB a press, with a 20dB
  // limit far too high to catch it.
  ok("the screw sets its knobs rather than adding to them",
     !/bassBoost: e\.slot\.effects\.bassBoost \+/.test(multiPage),
     "two passes per press plus whatever the last press left is not a roll, it is a ratchet");
  ok("the rack is covered while Generate is still writing it",
     /const \[generateStage, setGenerateStage\] = useState<string \| null>\(null\);/.test(multiPage)
       && /\{generateStage && \(/.test(multiPage),
     "a half-written rack on screen reads as a broken feature");
  ok("no key anchor is pre-pinned",
     !/pendingReferenceIdRef\.current = uuids/.test(multiPage),
     "Suggest chooses both anchors; seeding one only constrains the ranking about to run");
}

section("12q. a slot never settles for showing its own trackId");
{
  // This has come back more than once. The failure is a race — a slot decodes before the
  // library fetch resolves, falls back to the raw id, and nothing ever revisits it. The
  // structural half is enforceable here; the behavioural half is the `titles` step in
  // .claude/skills/run/drive.mjs, which is the only check that drives the real app.
  ok("there is ONE title lookup, and it awaits the fetch",
     /const resolveTitle = useCallback\(async \(trackId: string\)/.test(multiPage)
       && /let lib = \(await libraryPromiseRef\.current\) \?\? libraryRef\.current/.test(multiPage)
       && /if \(!lib\.some\(\(e\) => e\.id === trackId\)\) lib = await refreshLibrary\(\)/.test(multiPage),
     "three sites each resolved titles their own way, and two read the ref without awaiting");
  ok("nothing reads libraryRef opportunistically any more",
     !/libraryRef\.current\.find\(/.test(multiPage),
     "a bare read wrote `title: <rawId>` into the metadata cache, and that record outlives the session");
  ok("a slot still showing a bare id gets re-resolved",
     /e\.title === e\.slot\.trackId && !titleRetriedRef\.current\.has\(e\.slot\.trackId\)/.test(multiPage),
     "the old back-fill only fired when `library` changed, so a late slot kept the raw id forever");
  ok("the repair cannot loop",
     /titleRetriedRef/.test(multiPage) && /return changed \? next : prev;/.test(multiPage),
     "setEntries always hands back a new array, so an unresolvable id would retrigger its own effect");
}

section("12n. a Bandcamp track is a track like any other");
{
  // The whole pipeline used to assume an 11-character YouTube id that could be turned back
  // into the page it came from. Bandcamp breaks that assumption in both directions.
  ok("the URL is what reaches yt-dlp, not an id rebuilt into a watch link",
     /export async function extractAudio\(trackId: string, sourceUrl\?: string\)/.test(extract)
       && /const url = sourceUrl \?\? `https:\/\/www\.youtube\.com\/watch\?v=\$\{trackId\}`/.test(extract),
     "rebuilding the URL from the id is what made every non-YouTube host impossible");
  ok("the picker sends the typed link through untouched",
     /await separateAndWait\(\{ url: sourceUrl\(trimmed\) \}/.test(picker)
       && !/extractVideoId/.test(picker),
     "parsing an id out client-side throws away everything that is not a YouTube URL");
  ok("the picker keys its poll on the id the server resolved",
     /const id = data\.id \?\? fallbackId/.test(picker),
     "a Bandcamp id lives in the page, so the client cannot know it before the POST returns");
  ok("a Bandcamp id is derived from the canonical URL, not the referral tag",
     /url\.pathname\.replace\(\/\\\/\$\/, ""\)/.test(source) && /toLowerCase\(\)/.test(source)
       && /createHash\("sha1"\)/.test(source),
     "the same track arriving from two places would otherwise separate twice under two ids");
  ok("only single tracks are accepted, not albums",
     /\^\\\/track\\\/\[\^\/\]\+\\\/\?\$/.test(source),
     "an album is a playlist, and this pipeline is one track to one id to one set of stems");
  ok("the Bandcamp id shape is in the allowlist",
     /\^bc-\[0-9a-f\]\{12\}\$/.test(trackId) && /BANDCAMP_ID\.test\(id\)/.test(trackId),
     "an id the path check rejects separates fine and then will not play");
  ok("browser cookies go to YouTube only",
     /function cookieArgs\(url: string\)/.test(extract)
       && /youtube\\\.com\|youtu\\\.be/.test(extract),
     "only YouTube runs the bot check; everyone else just gets a Keychain prompt for nothing");
  ok("an id that cannot be reversed is never sent back as a URL",
     /\^\[a-zA-Z0-9_-\]\{11\}\$\/\.test\(id\)/.test(read("lib/trackApi.ts")),
     "resolveTrackFromId would send the server after a video that never existed");
}

section("12o. an interrupted separation heals instead of keeping its own id as a title");
{
  // Both of these fired on the same pair of tracks: a ten-minute track was killed at 79% by
  // a flat cap, and the retry then named it after its own id because nothing ever asked.
  ok("a cached WAV with no usable history row still goes and fetches a title",
     /const known = row && row\.title !== id \? row : undefined/.test(stemsRoute)
       && /known !== undefined \|\| !isReversibleTrackId\(id\)/.test(stemsRoute),
     "falling straight through to the cache named the track after its own id, permanently");
  ok("only a YouTube id is treated as reversible",
     /export function isReversibleTrackId/.test(trackId)
       && /return YOUTUBE_ID\.test\(id\);/.test(trackId),
     "an upload has no page and a Bandcamp id is a hash — asking either one fetches nothing");
  ok("the demucs cap scales with the track, with a floor",
     /Math\.max\(10 \* 60 \* 1000, Math\.round\(audioSeconds \* 3\) \* 1000\)/.test(stemsLib),
     "a flat ten minutes kills a ten-minute track that is still working");
  ok("stem cleanup will not delete a track the user's own state still uses",
     /const isOrphaned = inSessions !== null && !knownIds\.has\(id\) && !inSessions\.has\(id\)/.test(stemsLib)
       && /Object\.keys\(state\?\.slotSettings \?\? \{\}\)/.test(stemsLib)
       && /if \(trackId && isValidTrackId\(trackId\)\) ids\.add\(trackId\)/.test(stemsLib),
     "history.json was a 50-row recent list; a 51st track pushed the oldest out and the next restart deleted its stems");
  ok("history does not forget",
     !/MAX_ENTRIES/.test(readServer("lib/history.ts")),
     "a capped list became the record of what the user owns, and rolling over deleted real audio");
  ok("ready means playable, not merely separated",
     /export function stemsReady[\s\S]{0,80}existsSync\(stemMp3Path\(id, s\)\)/.test(stemsLib)
       && /export function stemWavsPresent/.test(stemsLib),
     "the browser is only ever served mp3s, so checking the WAVs reported ready before a slot could load");
  ok("demucs's own output is dropped once the mp3s exist",
     /function dropStemWavs/.test(stemsLib) && /if \(!stemsReady\(id\)\) return;/.test(stemsLib),
     "every track was stored twice — 12GB of WAVs against 1.4GB of mp3s — and the big copy is never served");
  ok("a folder waiting on its transcode is not mistaken for wreckage",
     /const isPartial = !stemsReady\(id\) && !stemWavsPresent\(id\)/.test(stemsLib)
       && /if \(stemsReady\(id\) \|\| stemWavsPresent\(id\)\) return;/.test(stemsLib),
     "a restart lands in the window between demucs finishing and the transcode starting");
  ok("an unreadable session file stops the orphan sweep instead of widening it",
     /console\.warn\("\[stems\] could not read multi-state\.json; skipping orphan cleanup:/.test(stemsLib),
     "deleting stems because a file would not parse is the exact failure this exists to stop");
  ok("a failed title lookup falls back to the cached audio instead of failing the request",
     /await extractAudio\(id, source\?\.url\)\.catch\(/.test(stemsRoute)
       && /if \(!cached\) throw e;/.test(stemsRoute),
     "demucs needs only the audio, so a yt-dlp that cannot reach YouTube should cost a title, not the separation");

  /**
   * The source cache holds BOTH formats, forever.
   *
   * It was 6.3GB of PCM — more than every separated stem put together — and `${id}.wav` was
   * spelled out at four call sites, so switching format meant finding all four. One resolver
   * instead, MP3 first then WAV, which is also what lets a conversion run halfway, stop, and
   * leave a working app.
   */
  ok("every cache read goes through one resolver",
     /export function cachedAudioPath/.test(cachedAudio)
       && !/join\(CACHE_DIR, `\$\{id\}\.wav`\)/.test(stemsLib + stemsRoute + audioRoute + extract),
     "a hardcoded .wav anywhere means a track cached as mp3 reads as missing — a re-download, or a 404 on audio that is right there");
  ok("the audio route serves whatever format it found",
     /contentTypeFor\(path\)/.test(audioRoute),
     "serving an mp3 as audio/wav is a decode error in the browser, not a warning");
  ok("the demucs timeout measures the audio instead of dividing the byte count",
     /const audioSeconds = await audioDurationSec\(sourcePath\)/.test(stemsLib),
     "WAV-bitrate arithmetic on a 320k mp3 reads a ninth of the real length, collapsing every timeout to the floor and killing demucs mid-separation on exactly the long tracks that need headroom");
}

section("12m. the sweep filter reaches live AND export");
{
  // Every effect has to exist twice — the live chain and the offline render — and the second
  // one is the copy that gets forgotten. Invariant 2: export matches audible settings.
  ok("the live chain has the filter, pre-delay like the EQ",
     /const filter = new Tone\.Filter\(\{ type: "lowpass"/.test(multiChain)
       && /new Tone\.Chorus\([\s\S]{0,120}\}\)\.connect\(filter\)/.test(multiChain),
     "after the delay it would dull the repeats instead of letting them carry the sweep");
  ok("the offline chain has it too",
     /const filterOff = new Tone\.Filter\(\{[\s\S]{0,60}type: "lowpass"/.test(multiChain)
       && /connect\(filterOff\)/.test(multiChain),
     "an export that ignores the filter is the classic half-implemented effect here");
  ok("both read the same two fields",
     (multiChain.match(/sweepFreq/g) ?? []).length >= 2 && (multiChain.match(/sweepRes/g) ?? []).length >= 2);
  ok("defaults leave it open, so old sessions are unchanged",
     /sweepFreq: 20000/.test(read("store.ts")) && /sweepRes: 0\.5/.test(read("store.ts")),
     "a filter that defaults closed silently dulls every existing session");
  ok("the frequency knob is logarithmic",
     /Math\.log2\(\(slot\.effects\.sweepFreq/.test(slotStrip)
       && /EFFECTS_LIMITS\.sweepFreq\.min \* Math\.pow\(2, v\)/.test(slotStrip),
     "linear, the entire usable sweep lives in the last eighth of the travel");
  ok("the sweep reaches low enough to actually choke",
     /sweepFreq: \{ min: 30, max: 20000 \}/.test(read("store.ts")),
     "a floor above the bass leaves low end passing at the bottom of the travel");
  ok("resonance range is the full sweep-to-squeal",
     /sweepRes: \{ min: 0\.5, max: 20 \}/.test(read("store.ts")));
}

section("12n. the session label names a session that exists");
{
  // Three separate paths change the saved-session list, and each one forgot that the header
  // button is a *copy* of a name in it. A label naming a deleted, renamed-away or
  // imported-over session is not cosmetic: it is what the export filename is built from.
  ok("deleting the loaded session drops the label",
     /deleteNamedSession\(name\)\);[\s\S]{0,200}setActiveSessionName\(\(cur\) => \(cur === name \? null : cur\)\)/.test(multiPage),
     "the mount-time validation runs once and is guarded by a ref, so nothing else clears it");
  ok("a refused rename does not move the label",
     /const refused = updated\.some\(\(s\) => s\.name === oldName\);[\s\S]{0,120}if \(!refused\)/.test(multiPage),
     "renameNamedSession declines a name that is already taken; relabelling anyway pointed the header at a different session");
  ok("an empty ?slots= clears the label on navigation, not only on mount",
     /if \(\(searchParams\.get\("slots"\) \?\? ""\)\.trim\(\) === ""\) setActiveSessionName\(null\);/.test(multiPage)
       && /\}, \[searchParams\]\);/.test(multiPage),
     "the lazy initialiser only runs on mount, so clicking the home link left a blank rack still naming a session");
  ok("import re-checks the label against the imported list",
     /setNamedSessions\(data\.namedSessions\);[\s\S]{0,240}data\.namedSessions\.some\(\(s\) => s\.name === cur\)/.test(multiPage),
     "import replaces every session, so the name the header holds may no longer exist");
}

section("12o. a faded mute is a level change, not a stop");
{
  // The whole point is that the slot keeps running in time, so it un-mutes back on the grid
  // rather than restarting. If this ever turns into a stop/start it will silently lose phase.
  ok("the mute path never stops the player",
     !/patch\.muted[\s\S]{0,400}player\.stop/.test(engine),
     "stopping would drop the slot off the grid, which is exactly what the fade exists to avoid");
  ok("the fade only applies to mute and solo",
     /patch\.muted !== undefined \|\| patch\.soloed !== undefined \? opts\?\.fadeSec : undefined/.test(engine),
     "a gain-knob drag ramped per frame makes the knob feel disconnected from the sound");
  ok("recomputeAllVolumes can ramp instead of jumping",
     /recomputeAllVolumes\(fadeSec\?: number\)/.test(engine)
       && /if \(fadeSec && fadeSec > 0\)[\s\S]{0,400}rampVolume\(slot, targetDb, now, fadeSec/.test(engine),
     "writing .value cancels automation, so the ramp has to replace that write, not follow it");
  ok("a ramp out of silence starts from the floor, not -Infinity",
     /silentNow = !Number\.isFinite\(cur\) \|\| cur <= MultiEngine\.GAIN_FLOOR_DB/.test(engine),
     "dbToGain(-Infinity) poisons the automation curve — the documented reason rampVolume has fromSilence");
  ok("an in-flight fade is still re-targeted, not restarted",
     /Math\.abs\(targetDb - slot\.fadeTarget\) < 0\.01/.test(engine),
     "hitting Fade twice, or muting mid-fade, would otherwise restart the ramp audibly");
  ok("the UI reads the fade length from the engine",
     /fadeSeconds\(\): number \{ return MultiEngine\.FADE_SEC; \}/.test(engine)
       && /multiEngine\.fadeSeconds\(\)/.test(slotStrip)
       && !/fadeSec: 10/.test(slotStrip),
     "a second copy of the number drifts from the transport's fade");
  ok("the instant half still exists",
     /onClick=\{\(\) => update\(\{ muted: !slot\.muted \}\)\}/.test(slotStrip)
       && /update\(\{ muted: !slot\.muted \}, \{ fadeSec: multiEngine\.fadeSeconds\(\) \}\)/.test(slotStrip),
     "the split control is instant on the left, fade on the right — same shape as Play All");
}

section("12p. a tempo row has to be audible, and reachable in one click");
{
  ok("picking a row switches the delay on when it is at zero",
     /slot\.effects\.delayWet <= 0\.001[\s\S]{0,120}delayWet: 0\.5, delayFeedback: 0\.35/.test(slotStrip),
     "both default to 0, so writing only delayTime moved a knob and changed nothing audible");
  ok("but never overwrites a delay mix already dialled in",
     /\? \{ delayWet: 0\.5, delayFeedback: 0\.35 \}[\s\S]{0,40}: null/.test(slotStrip),
     "turning something on from zero is a reveal; overwriting the user's mix is a theft");
  ok("feedback stays well under the wet level",
     /delayFeedback: 0\.3[0-9]?/.test(slotStrip) && !/delayFeedback: 0\.[5-9]/.test(slotStrip),
     "the slow rows hand out bar-length delays; 60% feedback on one is a ~20s tail");
  ok("Lock All runs keys before tempos",
     /handleMatchAll\(\);[\s\S]{0,400}handleTempoMatchAll\(\)/.test(multiPage),
     "Match Keys writes Speed and the tempo pass reads it — the reverse order leaves every slave stale");
  ok("and yields between the two so the tempo pass sees the new Speed",
     /handleMatchAll\(\);[\s\S]{0,300}await new Promise\(\(r\) => setTimeout\(r, 0\)\);[\s\S]{0,200}handleTempoMatchAll/.test(multiPage),
     "entriesRef is a render behind, so without it the heard BPM is computed from pre-match Speed");
  ok("it runs whichever anchors are set rather than demanding both",
     /if \(referenceSlotIdRef\.current\)[\s\S]{0,400}if \(tempoAnchorIdRef\.current\)/.test(multiPage),
     "a rack with only a tempo anchor should still lock");
  ok("the transport lists Keys before Tempos",
     transport.indexOf("↻ Match Keys") < transport.indexOf("↻ Match Tempos"),
     "left to right the UI read backwards from the order that works, with nothing saying so");
  ok("Lock All comes first of the three",
     transport.indexOf("⚓ Lock All") < transport.indexOf("↻ Match Keys"),
     "it is the one-click path; the single-dimension buttons are the fallback");
}

section("12q. the slot sweep filter is not the throw filter");
{
  // Both dials are labelled Freq. They were both called filterFreq too, in the same
  // codebase — so a grep in the area most likely to be edited returned the wrong one.
  ok("the slot filter uses the sweep names",
     /sweepFreq/.test(read("store.ts")) && /sweepRes/.test(read("store.ts")));
  ok("the throw filter keeps its own",
     /filterFreq: number/.test(settings) && !/sweepFreq/.test(settings),
     "ThrowSettings is a different filter with a different range and default");
  ok("no EffectsState field is still called filterFreq",
     !/filterFreq|filterQ/.test(read("audio/multiChain.ts")),
     "the slot chain is the one place the two could be confused");
  ok("a filter saved under the old names is still read",
     /\(e as LegacyFilterEffects\)\.filterFreq/.test(read("store.ts"))
       && /\(e as LegacyFilterEffects\)\.filterQ/.test(read("store.ts")),
     "without the legacy read, a slot with a dialled sweep reloads wide open and silently loses it");
}

section("12r. the sweeps that were costing CPU or padding files");
{
  ok("the throw impulse is only regenerated when the decay moved",
     /if \(settings\.reverbDecay === prevDecay\) return;/.test(engine),
     "it was rebuilding one convolution impulse per slot on every throw knob, for a value the impulse ignores");
  ok("export appends no reverb tail at zero wet",
     /if \(e\.reverbWet <= 0\) return 0;/.test(reverbSlot),
     "the decay knob keeps its value when wet goes to 0, so every such export gained up to 8s of silence");
  ok("a slot added to a running rack joins in phase",
     /this\.matchingLoopPosition\(runtime\) \?\? slot\.loopStart/.test(engine),
     "addSlot was the third join path and the only one still starting at the top of its own loop");
  ok("POST /api/stems validates the id it is handed",
     /isValidTrackId\(id\)\) return res\.status\(400\)/.test(stemsRoute),
     "it is interpolated into cache/<id>.wav and stems/htdemucs/<id>/, and CORS is wide open");
}

section("12s. doc comments sit on the function they describe");
{
  // Two had drifted onto the wrong declaration, and one of them argued for behaviour that
  // had been deliberately removed — in the file where confusing time domains has caused the
  // same bug twice. A comment that contradicts the code is worse than none.
  const before = (a, b) => engine.indexOf(a) < engine.indexOf(b) && engine.indexOf(a) !== -1;
  ok("the rewind comment is on rewindAll",
     /one shared timestamp[\s\S]{0,420}\n  rewindAll\(\): void \{/.test(engine));
  ok("the phase-offset comment is on phaseOffsetFor",
     /displaced from its loop start by Phase[\s\S]{0,620}\n  private phaseOffsetFor\(/.test(engine));
  ok("startSilencedSlots describes what it now does",
     /private startSilencedSlots\(\): void \{/.test(engine)
       && /joins at `matchingLoopPosition`, NOT at its own parked/.test(engine)
       && !/there is no shared position to align to/.test(engine),
     "the old text said slots resume from their own startOffset — the exact behaviour that was fixed");
  ok("setSend keeps only its own comment",
     before("Keep a parallel send out of the render graph", "  private static setSend("));
}

section("12t. Reset actually resets");
{
  // Reset builds its patch from DRY_EFFECTS, which lives on the old dub page and lagged
  // every knob the multi rack gained. Because each new field was added to EffectsState as
  // OPTIONAL, the compiler never objected — so EQ and the sweep filter quietly survived a
  // Reset, and the call site had grown a hand-written `phaserWet: 0, chorusWet: 0` patch
  // instead. This reads the interface and fails on the next field that goes missing.
  const dub = read("audio/dubEngine.ts");
  const iface = /export interface EffectsState \{([\s\S]*?)\n\}/.exec(read("store.ts"))?.[1] ?? "";
  const keys = [...iface.matchAll(/^\s*(\w+)\??:/gm)].map((m) => m[1]);
  const dry = /DRY_EFFECTS[^=]*= \{([\s\S]*?)\n\};/.exec(dub)?.[1] ?? "";
  ok("EffectsState has fields to check", keys.length > 15);
  for (const k of keys) {
    ok(`DRY_EFFECTS sets "${k}"`, new RegExp(`^\\s*${k}:`, "m").test(dry),
       "absent means Reset leaves this knob where it was, and a new slot inherits it by accident");
  }
  ok("dry means OPEN for the sweep filter, not zero",
     /sweepFreq: EFFECTS_LIMITS\.sweepFreq\.max/.test(dub) && /sweepRes: EFFECTS_LIMITS\.sweepRes\.min/.test(dub),
     "a 0Hz lowpass cutoff mutes the slot outright");
  ok("Reset patches nothing on top of DRY_EFFECTS",
     /effects: \{ \.\.\.DRY_EFFECTS \}, speed: 1, pitch: 0, linkPitch: true, gain: 0/.test(slotStrip),
     "a hand-written field at the call site is how the other knobs got forgotten");
}

section("12u. Grit drives the shaper, not just its curve");
{
  // The knob only widened the clipping curve, which stops getting nastier around 60%. Dirt
  // comes from how hard the signal hits the shaper, so Grit now also boosts into it.
  ok("there is a drive before the shaper and a makeup after",
     /const drive = new Tone\.Gain\(1\)\.connect\(distortion\)/.test(multiChain)
       && /const makeup = new Tone\.Gain\(1\)\.connect\(eqLo\)/.test(multiChain)
       && /\.connect\(makeup\)/.test(multiChain));
  ok("both are driven by grit",
     /chain\.drive\.gain\.value = Tone\.dbToGain\(GRIT_DRIVE_DB \* grit\)/.test(multiChain)
       && /chain\.makeup\.gain\.value = Tone\.dbToGain\(-GRIT_MAKEUP_DB \* grit\)/.test(multiChain));
  ok("and are unity at grit 0",
     /new Tone\.Gain\(1\)\.connect\(distortion\)/.test(multiChain),
     "a clean slot must pass through untouched — this node is in every slot's path");
  ok("makeup gives back less than the drive",
     /GRIT_DRIVE_DB = 18/.test(multiChain) && /GRIT_MAKEUP_DB = 9/.test(multiChain),
     "the shaper bounds its own output, so full compensation makes the slot quieter as it dirties");
  // Invariant 2. The offline chain is the half that gets forgotten, and an export that is
  // cleaner than what was auditioned is the worst kind of wrong: it sounds fine.
  ok("the offline render does the same thing",
     /Tone\.dbToGain\(GRIT_DRIVE_DB \* grit\)/.test(multiChain)
       && /Tone\.dbToGain\(-GRIT_MAKEUP_DB \* grit\)/.test(multiChain),
     "export must hit the shaper exactly as hard as playback did");
  ok("both constants are read twice — live and offline",
     (multiChain.match(/GRIT_DRIVE_DB/g) ?? []).length >= 3
       && (multiChain.match(/GRIT_MAKEUP_DB/g) ?? []).length >= 3,
     "a second hardcoded number is how the two chains drift apart");
  ok("the player feeds the drive, not the shaper",
     /new Tone\.Player\(toneBuffer\)\.connect\(mainGate\)/.test(engine)
       && /const mainGate = new Tone\.Gain\(1\)\.connect\(chain\.drive\)/.test(engine),
     "connecting to the distortion would route around the drive and silently restore the old "
     + "behaviour — the gate Chop mutes sits in between, but it still lands on drive");
  ok("the new nodes are disposed with the slot",
     (engine.match(/chain\.drive\.disconnect\(\); slot\.chain\.drive\.dispose\(\)/g) ?? []).length === 2
       && (engine.match(/chain\.makeup\.disconnect\(\); slot\.chain\.makeup\.dispose\(\)/g) ?? []).length === 2,
     "removeSlot and dispose both, or a removed slot leaks two nodes per slot");
}

section("12v. tempo detection must not fail silently");
{
  // It did, for every track in the app. RhythmExtractor2013 was handed the WHOLE file —
  // thirteen million samples for a five-minute stem — blew the WASM heap, threw, and the
  // throw went into a bare `catch {}`. Keys kept working (KeyExtractor is far cheaper), so
  // nothing looked broken: every BPM in the app was quietly the rough onset estimate from
  // loopSnap instead. Not one of 32 saved sessions had a detectedBpm.
  const worker = read("workers/audioAnalysisWorker.ts");
  ok("the rhythm pass runs on a slice, not the whole track",
     /RHYTHM_WINDOW_SEC/.test(worker) && /mono\.subarray\(start, start \+ want\)/.test(worker),
     "the whole file is what exhausted the heap; tempo does not change, so more audio buys nothing");
  ok("the key vector is freed before the rhythm pass allocates",
     /keyVector\?\.delete\(\);[\s\S]{0,400}estimateTempo\(/.test(worker),
     "two copies of a multi-minute track in the WASM heap at once is most of the original failure");
  ok("a failure is reported, never swallowed",
     !/\} catch \{\s*\/\* rhythm extraction failed/.test(worker)
       && /bpmError/.test(worker) && /console\.warn\(`\[analysis\] no BPM/.test(worker),
     "a bare catch here hid a total feature outage for the entire library");
  ok("there is a cheaper second opinion",
     /PercivalBpmEstimator\(vector/.test(worker),
     "one algorithm failing should not mean no tempo at all");
  ok("both estimators are range-checked",
     /v >= 40 && v <= 250/.test(worker),
     "Essentia returns 0 when it finds no pulse, and 0 would be accepted as a tempo");
  ok("a cached key with no BPM counts as incomplete",
     /stemAnalysis\.bpm !== undefined/.test(multiPage),
     "otherwise every already-analysed stem stays BPM-less forever behind a cache HIT");
}

section("12w. pinning the anchor re-measures its tempo from the loop");
{
  // Load-time detection reads the middle of the file, which is a guess about where the beat
  // lives. By the time a slot is pinned as the anchor the user has chosen a loop, and that
  // loop is the part being played.
  const worker = read("workers/audioAnalysisWorker.ts");
  const analysis = read("lib/audioAnalysis.ts");
  ok("pinning triggers it",
     /void redetectAnchorTempo\(entry\.slot\.id\)\.then\(/.test(multiPage));
  ok("ONLY pinning triggers it",
     (multiPage.match(/redetectAnchorTempo\(/g) ?? []).length === 2,
     "re-measuring whenever a loop handle moved would restretch every slave mid-session — "
     + "the anchor's BPM is the grid the whole rack is built on");
  ok("loop bounds are divided out of the stretch first",
     /const ratio = entry\.stretch > 0 \? entry\.stretch : 1;[\s\S]{0,160}loopStart \/ ratio/.test(multiPage),
     "bounds are in the stretched timebase, sourceBuffer is not — invariant 18");
  ok("a failed detection keeps the old value",
     /const key = result\.key \?\? entry\.detectedKey \?\? null;/.test(multiPage)
       && /const bpm = result\.bpm \?\? entry\.detectedBpm;/.test(multiPage)
       && /measured \?\? target\.detectedBpm \?\? sourceBpm/.test(multiPage),
     "no answer is not evidence the previous answer was wrong — each half falls back independently");
  ok("a relation step does NOT re-measure",
     /remeasure \? await redetectTempoFromLoop\(targetSlotId\) : undefined/.test(multiPage)
       && /stretchSlotToTempoAnchor\(slotId, relation\);/.test(multiPage),
     "an Essentia pass on every sweet-spot pick is a second of lag on the most-used control");
  ok("but every match path does",
     (multiPage.match(/stretchSlotToTempoAnchor\([^)]*, undefined, true\)/g) ?? []).length === 3,
     "per-slot Match Tempo, Match Tempos and re-lock are exactly when a wrong BPM becomes a wrong stretch");
  ok("the better numbers are persisted",
     /stemAnalysis: \{ \.\.\.\(fresh\.stemAnalysis \?\? \{\}\), \[role\]: \{ key, bpm \} \}/.test(multiPage),
     "otherwise the next session re-measures the middle of the file and loses both");
  // Key and tempo are measured TOGETHER now, in one pass, because both matchers want the
  // loop and Lock All runs keys then tempos — two passes per slot on identical audio.
  ok("one pass serves both matchers",
     /export async function analyzeRegion\(/.test(analysis)
       && /await analyzeRegion\(entry\.sourceBuffer, startSec, endSec\)/.test(multiPage),
     "key extraction is the expensive half; running it twice per slot doubles Lock All");
  ok("and the result is cached per slot AND per loop",
     /const cacheKey = `\$\{slotId\}\|\$\{startSec\.toFixed\(3\)\}\|\$\{endSec\.toFixed\(3\)\}`/.test(multiPage),
     "keyed by the loop too, or moving the loop would not re-measure — which is the point");
  ok("a short loop grows a window instead of failing",
     /RHYTHM_MIN_SEC = 20/.test(worker)
       && /Math\.max\(RHYTHM_MIN_SEC \* sampleRate, regionLen\)/.test(worker),
     "a four-bar loop is ~8s and rhythm extraction returns 0 below roughly 20s");
  ok("the window stays inside the track",
     /Math\.max\(0, Math\.min\(mono\.length - want, Math\.floor\(centre - want \/ 2\)\)\)/.test(worker),
     "a loop near either end would otherwise read past the buffer");
}

section("12x. the anchor can move without restretching the rack");
{
  // Once an anchor existed, every other slot's button became Match Tempo, so the only way
  // to move the anchor was to unpin the current one — which resets it to its own tempo and
  // drags every slave with it. A matched slot is already playing at the rack's tempo, so
  // handing it the anchor should cost nothing.
  ok("there is a handover path distinct from Set Tempo Anchor",
     /function handleTakeTempoAnchor\(slotId: string\)/.test(multiPage)
       && /onTakeTempoAnchor/.test(slotStrip));
  // Scoped to the function body: handleSetTempoAnchor sits directly below and legitimately
  // calls both of the things this one must not.
  const take = fnBody(multiPage, "function handleTakeTempoAnchor(slotId: string)") ?? "";
  ok("the handover body was found", take.length > 0);
  // The CALL, not the word: the body's own comment names both of these to explain why they
  // are absent, and matching the bare identifier made the rule fail on its documentation.
  ok("it does NOT reset the new anchor's stretch",
     !/reapplyStretch\(/.test(take),
     "resetting it to its own tempo is exactly the destruction this path exists to avoid");
  ok("and does NOT re-measure its tempo",
     !/redetectTempoFromLoop\(/.test(take),
     "a new BPM would change the heard tempo, which is the one thing this promises not to do");
  ok("it still persists the choice",
     /saveTempoAnchorKey\(entry\.slot\.trackId, entry\.slot\.stemName\)/.test(take),
     "an anchor that does not survive a reload is not an anchor");
  ok("the button only appears where the handover is free",
     /!isTempoAnchor && hasTempoAnchor && isTempoMatched && !tempoStale && \(/.test(slotStrip),
     "on an unmatched or stale slot the swap is NOT free, and must go through the destructive path");
  ok("Set Tempo Anchor stays destructive for an unmatched slot",
     /if \(entry && entry\.sourceBuffer && Math\.abs\(entry\.stretch - 1\) > 0\.005\)[\s\S]{0,120}reapplyStretch/.test(multiPage),
     "pinning an unmatched slot really is declaring a new tempo; everything else has to follow");
  ok("the handover button says what it does, and is always visible",
     /⚓ Make Tempo Anchor<\/button>/.test(slotStrip)
       && !/opacity-0 transition group-hover:opacity-100/.test(slotStrip),
     "a bare anchor glyph revealed only on hover was never found — it sits beside two "
     + "labelled anchor buttons, so unlabelled reads as decoration");
}

section("12y. key matching compares keys, not letters");
{
  // Reading only the letter made C major and A minor look nine semitones apart. They are
  // the same notes. The A-minor stem was shifted down nine into C minor, clashing on the
  // third — and roughly half of all pairs are a major against a minor, so about half of
  // every key match was wrong in exactly that way.
  const analysis = read("lib/audioAnalysis.ts");
  ok("a minor key folds to its relative major",
     /scale\.startsWith\("min"\) \? \(s \+ 3\) % 12 : s/.test(analysis),
     "the Camelot fold — without it relative keys are transposed apart");
  ok("a low-confidence key is treated as no key",
     /if \(scale\.endsWith\("\?"\)\) return null;/.test(analysis),
     "Essentia marks an unsure detection with ?; the rule was documented but never implemented");
  ok("the shift takes the shortest way round",
     /const shortest = \(\(raw \+ 6\) % 12 \+ 12\) % 12 - 6;/.test(multiPage),
     "an 11-semitone drop to reach a note one semitone up is an octave of artefacts for nothing");
  ok("and is still applied relative to the reference's own pitch",
     /pitch = refEntry\.slot\.pitch - shortest;/.test(multiPage),
     "the reference may itself be shifted; ignoring that matches to the wrong key");
  // Worked examples, so the fold cannot silently invert.
  const sem = (key) => {
    const parts = key.trim().split(/\s+/);
    const scale = (parts[1] ?? "").toLowerCase();
    if (scale.endsWith("?")) return null;
    const table = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
    const s = table[parts[0]];
    if (s === undefined) return null;
    return scale.startsWith("min") ? (s + 3) % 12 : s;
  };
  ok("C major and A minor need no shift", sem("C major") === sem("A minor"));
  ok("G major and E minor need no shift", sem("G major") === sem("E minor"));
  ok("C major and C minor are NOT the same", sem("C major") !== sem("C minor"),
     "same letter, different notes — this is the pair the old code got right by accident");
  ok("an unsure key yields nothing", sem("C major?") === null);
}

section("12z. key extraction gets the same treatment as tempo");
{
  // It did not crash the way rhythm extraction did — it just averaged chroma across the
  // whole track (intro, breakdown, outro, any key change), returned a strength under the
  // 0.2 floor, and the result was thrown away. Every stem in a 131-slot library came back
  // with no key, which is why Match Key appeared to do nothing at all.
  const worker = read("workers/audioAnalysisWorker.ts");
  ok("both passes share one windowing rule",
     /function sliceAround\(/.test(worker)
       && (worker.match(/sliceAround\(/g) ?? []).length >= 3,
     "two copies of the window drift apart, and then key and tempo describe different audio");
  ok("key runs on the slice, not the whole file",
     /const keySlice = tempoOnly \? null : sliceAround\(mono, sampleRate, region\)/.test(worker));
  ok("the window is still centred, not taken from the start",
     /const centre = region \? \(\(region\.startSec \+ region\.endSec\) \/ 2\)/.test(worker),
     "intros are often sparse or beatless, and for key, often silent");
}

section("12aa. an unmatched slot is not told a stretch it cannot know");
{
  // The merged dropdown is deliberately offered before a slot is matched, because picking a
  // row performs the match. But the figures beside each row are derived from the relation
  // alone — current stretch x (current relation / the row's) — and on an unmatched slot
  // that is 1 x (1/1), so every row advertised a tidy 100% / 200% / 50% no matter how far
  // apart the tempos really were. The old relation picker was matched-only for this reason.
  ok("the stretch figure withdraws until matched",
     /stretchPct: isTempoMatched && stretch > 0 && effectiveRelation > 0/.test(slotStrip),
     "on an unmatched slot the number is not merely unknown, it is confidently wrong");
  ok("so does the recommended tag",
     /isTempoMatched && r\.value === autoRelation \? "recommended" : null/.test(slotStrip),
     "it names the least-stretch row, which is exactly what is not yet known");
  ok("off-grid is NOT withheld",
     /!r\.gridSafe \? "off-grid" : null/.test(slotStrip),
     "that one is a property of the relation itself and true whether or not anything is matched");
  ok("the memo recomputes when matched state changes",
     /\}, \[gridBpm, stretch, effectiveRelation, isTempoMatched\]\);/.test(slotStrip),
     "otherwise the figures stay hidden through the match that should reveal them");
}

section("12ab. pinning the anchor locks its own loop in");
{
  // The anchor's loop is the bar every other loop is rounded against, so it has to be a
  // whole number of bars itself. Match Tempos always quantized it; Set Tempo Anchor did
  // not — so a rack that was pinned and simply played drifted, with a 3.8-bar anchor loop
  // and nothing on screen to explain it.
  ok("setting the anchor quantizes its loop",
     /redetectAnchorTempo\(entry\.slot\.id\)\.then\(\(\) => \{[\s\S]{0,200}quantizeAllToAnchorGrid\(entry\.slot\.id\)/.test(multiPage));
  ok("and does it AFTER re-reading the tempo",
     !/quantizeAllToAnchorGrid\(entry\.slot\.id\);[\s\S]{0,160}redetectAnchorTempo/.test(multiPage),
     "quantize rounds to the detected BPM, so running it first rounds to the number being replaced");
  ok("only while this slot is still the anchor",
     /if \(tempoAnchorIdRef\.current === entry\.slot\.id\) quantizeAllToAnchorGrid/.test(multiPage),
     "detection is async; the anchor may have moved, and quantize has no undo");
  ok("it quantizes ONLY that slot",
     /quantizeAllToAnchorGrid\(entry\.slot\.id\)/.test(multiPage),
     "the bare call rounds every loop in the rack — pinning an anchor must not rewrite slots the user never touched");
}

section("12ac. the key anchor moves the same way, and touches no audio");
{
  ok("there is a key handover distinct from Set Key Anchor",
     /function handleTakeReference\(slotId: string\)/.test(multiPage)
       && /⚓ Make Key Anchor<\/button>/.test(slotStrip));
  const take = fnBody(multiPage, "function handleTakeReference(slotId: string)") ?? "";
  ok("the key handover body was found", take.length > 0);
  ok("it does NOT clear everyone's matched flag",
     !/isMatched: false/.test(take),
     "handleSetReference drops every badge, which invites a re-match that moves pitches — "
     + "but a slot already in the anchor's key is already in the right key");
  ok("it touches no audio at all",
     !/updateSlot\(/.test(take) && !/reapplyStretch\(/.test(take),
     "that is what makes the key handover even safer than the tempo one");
  ok("it persists the choice", /saveAnchorKey\(entry\.slot\.trackId, entry\.slot\.stemName\)/.test(take));
  ok("the button only appears where the handover is free",
     /!isReference && hasReference && isMatched && \(/.test(slotStrip),
     "on an unmatched slot the new anchor is NOT in the rack's key, so the swap is not free");
  ok("Set Key Anchor still clears the badges",
     /isMatched: false/.test(fnBody(multiPage, "function handleSetReference(slotId: string)") ?? ""),
     "pinning an unmatched slot really is declaring a new key; nothing is matched to it yet");
}

section("12ad. Essentia actually loads in the worker");
{
  // THE bug behind "key matching does nothing" and "every BPM is a guess". Emscripten
  // detects its environment by probing for `importScripts`. A MODULE worker does not have
  // that — it is a classic-worker API — so Essentia concluded it was running on a page and
  // reached for `document.currentScript`. A worker has no document either, so it threw on
  // the first line of loading. A bare `catch` swallowed it, every analysis returned
  // {key: null, bpm: undefined} in ~50ms, and nothing anywhere said a word. 131 saved slots
  // across 32 sessions, not one with a key or a tempo.
  const worker = read("workers/audioAnalysisWorker.ts");
  ok("the document stub is in place",
     /if \(typeof g\.document === 'undefined'\) g\.document = \{ currentScript: null \};/.test(worker),
     "without it Essentia throws before loading and the whole analysis feature is dead");
  ok("it is set BEFORE the dynamic import",
     /g\.document = \{ currentScript: null \};[\s\S]{0,200}await Promise\.all\(\[[\s\S]{0,80}import\('essentia/.test(worker),
     "the throw happens during module evaluation, so a stub set afterwards is too late");
  ok("a load failure is now loud",
     /console\.error\('\[analysis\] Essentia failed to load:'/.test(worker),
     "a silent catch here can hide a total outage of both key and tempo detection");
  ok("the worker stays a module worker",
     /type: 'module'/.test(read("lib/audioAnalysis.ts")),
     "invariant 27: the dynamic import forces a code-split, which an IIFE worker cannot do — "
     + "becoming a classic worker to dodge the stub would break the production build");
}

section("12ae. key matching measures the loop too");
{
  // Symmetry with tempo, and for the same reason: load-time detection reads the middle of
  // the file, and the loop is the part actually being played.
  ok("matching a slot measures both sides first",
     /await redetectFromLoop\(referenceSlotIdRef\.current\);[\s\S]{0,80}await redetectFromLoop\(targetSlotId\);/.test(multiPage),
     "comparing a loop-measured key against a file-measured one is a mismatch of its own");
  ok("setting the key anchor measures it from its loop",
     /saveAnchorKey\(entry\.slot\.trackId, entry\.slot\.stemName\);[\s\S]{0,200}void redetectFromLoop\(newRefId\)/.test(multiPage),
     "same moment and same reasoning as Set Tempo Anchor");
  ok("Match Keys snapshots ids before awaiting",
     /const ids = entriesRef\.current[\s\S]{0,160}for \(const id of ids\) \{[\s\S]{0,120}await matchSlotToReference\(id\)/.test(multiPage),
     "matchSlotToReference now awaits an analysis pass, and entriesRef is rebuilt on every render between iterations");
  ok("and yields so each iteration sees the last one's commit",
     /await matchSlotToReference\(id\);[\s\S]{0,160}await new Promise\(\(r\) => setTimeout\(r, 0\)\);/.test(multiPage));
  ok("the handover path still measures nothing",
     !/redetectFromLoop/.test(fnBody(multiPage, "function handleTakeReference(slotId: string)") ?? ""),
     "a new key would change what the rack is matched to, which is what that path promises not to do");
}

section("12af. Throw lands on a hit, not on the click");
{
  // Fired the instant a finger lands, a throw catches whatever happened to be sounding,
  // which is almost never the hit you wanted. Guessing a grid position does not fix it:
  // "next beat" catches kicks half the time and "next half-bar" assumes a snare on the 3.
  ok("there is a hit finder",
     /export function findHits\(buffer: AudioBuffer, startSec: number, endSec: number\)/.test(loopSnap));
  ok("it high-passes before looking",
     /const d = data\[i\] - data\[i - 1\];/.test(loopSnap),
     "a first difference collapses a kick's sub-bass and leaves a snare's body — that is the whole trick");
  ok("it only keeps local maxima well above average",
     /if \(flux\[f\] < flux\[f - 1\] \|\| flux\[f\] < flux\[f \+ 1\]\) continue;/.test(loopSnap)
       && /const threshold = mean \* 3;/.test(loopSnap),
     "without both, a steady hat pattern qualifies every frame and the throw never waits for anything");
  ok("and merges hits closer than one attack",
     /minGapFrames/.test(loopSnap),
     "a snare's attack spans several frames; each would otherwise count as its own hit");
  ok("the wait is converted out of buffer seconds",
     /const aheadFile = next !== undefined[\s\S]{0,200}return aheadFile \/ rate;/.test(engine),
     "hits and the playhead are in buffer seconds, the scheduler is in wall clock — the gap is "
     + "wrong by exactly the playback rate without this");
  ok("it looks past the loop end by wrapping",
     /loopDur - \(pos - inLoop\[0\]\)/.test(engine),
     "past the last hit in the loop, the next one to arrive is the first one after the wrap");
  ok("a sparse stem cannot swallow the gesture",
     /THROW_MAX_WAIT_SEC = 1\.2/.test(engine)
       && /wait <= MultiEngine\.THROW_MAX_WAIT_SEC \? wait : 0/.test(engine),
     "past the cap it fires immediately, which is the behaviour it always had");
  ok("the gate opens AT the hit, not at the click",
     /slot\.throwSend\.gain\.rampTo\(1, 0\.02, now\)/.test(engine),
     "rampTo without an explicit time starts immediately and undoes the whole feature");
  ok("and stays open for its full length from the hit",
     /\}, \(lead \+ 0\.4\) \* 1000\);/.test(engine),
     "measuring the 400ms from the click would cut the burst short by however long it waited");
  ok("the button shows it is waiting",
     /throwArmed \? "↯ Waiting…" : "↯ Throw"/.test(slotStrip),
     "up to 1.2s of nothing after a press reads as a broken button");
  ok("armed and active are distinguishable",
     /throwArmed[\s\S]{0,160}animate-pulse/.test(slotStrip));
  ok("the scan is not in a render path",
     /useEffect\(\(\) => \{\s*if \(!buffer\) return;\s*multiEngine\.setHits\(slot\.id, findHits\([\s\S]{0,120}\}, \[buffer, slot\.loopStart, slot\.loopEnd, slot\.id\]\);/.test(slotStrip),
     "it is a full pass over the region; the engine poll next to it runs every 100ms");
}

section("12ag. the throw's delay follows the tempo");
{
  // Throw character was already a proper dub throw — feedback 0.72, fully wet, 3.5s reverb,
  // a 700Hz filter. The delay TIME was the one value that ignored the music: a fixed 250ms
  // whatever was playing, so the repeats never sat on the beat.
  ok("only the delay time is derived",
     /const delayTime = beats \* beatSec;[\s\S]{0,200}\{ \.\.\.ts, delayTime \}/.test(multiPage),
     "feedback, wet, decay and filter are character, not length — tempo has no business moving them");
  ok("the untouched default becomes a dotted eighth",
     /untouched \? 0\.75 : null/.test(multiPage)
       && /Math\.abs\(ts\.delayTime - DEFAULT_THROW_SETTINGS\.delayTime\) < 1e-6/.test(multiPage),
     "the stored 0.25s is not a division of anything, so 'preserve the division' would leave it "
     + "tempo-blind forever — treat never-set as never-set");
  ok("a division the user chose is carried across tempo changes",
     /const beats = onGrid \? atPrev\.beats :/.test(multiPage),
     "picking a triplet and then changing tempo should still be a triplet");
  ok("a deliberately free time is left exactly where it is",
     /if \(beats === null\) return;/.test(multiPage),
     "same rule as every other delay in this app: off-grid means chosen, not stale");
  ok("it is debounced",
     /window\.setTimeout\([\s\S]{0,1400}\}, 400\);[\s\S]{0,120}\[anchorEffectiveBpm\]/.test(multiPage),
     "master speed and the anchor's Speed move the heard tempo every frame of a drag; "
     + "rewriting a delay time per frame is audible as warbling (gotcha 32)");
}

section("12ah. Suggest ranks fit, and is honest that fit is not taste");
{
  const sug = read("lib/suggestSetup.ts");
  ok("key distance is measured in fifths, not semitones",
     /const fifths = \(s: number\) => \(s \* 7\) % 12;/.test(sug),
     "C and G are one step apart and sound related; C and C# are one semitone apart and clash");
  ok("stretch cost is distance from unity, after the relation fold",
     /Math\.abs\(Math\.log2\(ratio\)\)/.test(sug) && /autoTempoRelation\(fromBpm, toBpm\)/.test(sug),
     "matching 174 to 87 is free; without the fold it looks like the most expensive pairing there is");
  ok("off-grid relations are penalised, not excluded",
     /isGridSafeRelation\(relation\) \? 0 : 0\.25/.test(sug),
     "polymetric still works, it just should not win by default");
  ok("spectral masking is part of the score",
     /masking \* 1\.5/.test(sug) && /spectralOverlap\(/.test(sug),
     "two stems fighting for one band is the failure a listener notices first");
  ok("the spectrum filters are 12dB/octave",
     /lp1\[b\] = \(1 - a\[b\]\) \* x \+ a\[b\] \* lp1\[b\];/.test(sug)
       && /lp\[b\] = \(1 - a\[b\]\) \* lp1\[b\]/.test(sug),
     "one pole bled so badly a 60Hz tone and a 1kHz tone measured 40% overlap");
  ok("loop choice rewards regularity, not just busyness",
     /evenness = mean > 0 \? 1 \/ \(1 \+ Math\.sqrt\(varc\) \/ mean\) : 0;/.test(sug),
     "a busy fill is not a better loop than a steady bar — and the coefficient of variation "
     + "is scale-free, so a half-time groove is not punished for its longer gaps");
  ok("the key anchor is its own dimension, not derived from the tempo anchor",
     /for \(const keyAnchor of keyChoices\)/.test(sug),
     "they are orthogonal; forcing both onto one slot is how a rack ends up stretched AND out of key");
  ok("a stem with no readable key cannot be the key anchor",
     /const keyCandidates = usable\.filter\(\(s\) => rootSemitone\(s\.detectedKey \?\? ""\) !== null\)/.test(sug),
     "zero known distances is not a distance of zero — it would score 0 and win every time");
  // The search dimensions. One anchor choice gave as many suggestions as there were slots,
  // which on a two-slot rack is two — thinner than the feature is worth.
  ok("loop length is searched",
     /export function barChoicesFor\(/.test(sug) && /const BAR_LADDER = \[2, 3, 4, 6, 8, 12, 16, 24, 32\];/.test(sug),
     "3, 6, 12 and 24 are in deliberately — dub does not only count in fours");
  ok("so is loop position",
     /export function rankLoops\(/.test(sug) && /POSITIONS_PER_LENGTH/.test(sug),
     "the second-best section of a stem is often the more interesting one to layer");
  ok("overlapping positions are not offered twice",
     /Math\.abs\(p\.start - cand\.start\) < len \* 0\.5/.test(sug),
     "the windows either side of the best one are the same loop nudged a bar");
  ok("the expensive work is computed once and reused",
     /const profileCache = new Map<string, number\[\]>\(\);/.test(sug)
       && /loopOptions\.set\(/.test(sug),
     "the search re-reads the same stem/loop pairs across hundreds of candidates");
  ok("the full cross product is deliberately NOT taken",
     /list\[\(\(idx % list\.length\) \+ list\.length\) % list\.length\]/.test(sug),
     "five stems of loop options is thousands of racks differing in one stem's loop — "
     + "the ranking cannot tell them apart in any way a listener would care about");
  ok("near-twins are dropped and the list is capped",
     /if \(kept\.some\(\(k\) => k\.why === c\.why\)\) continue;/.test(sug)
       && /MAX_CANDIDATES = 30/.test(sug),
     "a long list of indistinguishable racks is worse than a short list of real alternatives");
  ok("candidates are ranked, not reduced to one",
     /candidates\.sort\(\(a, b\) => a\.score - b\.score\)/.test(sug)
       && /suggestions\.map\(\(c, i\) =>/.test(transport),
     "whether a rack sounds good is not computable — the listener picks, so there must be several");
  ok("and they are LISTED, not cycled blindly",
     /onPickSuggestion\(i\)/.test(transport) && !/suggestIndex \+ 1\) %/.test(multiPage),
     "press-again-for-another gave no way to see the options or go back to one");
  ok("opening the panel computes without applying",
     /if \(next\) onComputeSuggestions\(\);/.test(transport)
       && !/applySuggestion/.test(fnBody(multiPage, "async function handleComputeSuggestions()") ?? ""),
     "looking at the options must not commit the rack to the first one");
  ok("applying is reversible",
     /suggestUndoRef/.test(multiPage) && /function handleUndoSuggest\(\)/.test(multiPage),
     "it overwrites loops and both anchors; without undo it is a destructive button");
  ok("the snapshot is taken once, not per pick",
     /if \(!suggestUndoRef\.current\) \{/.test(multiPage),
     "re-snapshotting each pick would make undo restore the previous SUGGESTION, not the user's rack");
  ok("loops are converted out of the stretched timebase",
     /loopStart: e\.slot\.loopStart \/ \(e\.stretch \|\| 1\)/.test(multiPage)
       && /loop\.start \* ratio/.test(multiPage),
     "the ranking works in source seconds, slot bounds are stretched — invariant 18");
  ok("delays are written after matching",
     /await handleLockAll\(\);[\s\S]{0,900}const delayTime = c\.delays\.get\(id\);/.test(multiPage),
     "matching rewrites effects on the slots it touches, so delays written first are lost");
  ok("changing the keep-loops option discards the ranking",
     /function handleToggleKeepLoops\(\)[\s\S]{0,200}suggestionsRef\.current = \[\];/.test(multiPage),
     "it was computed with the other answer, so it no longer describes anything");
}

section("12ai. versions: a rack state kept inside a session");
{
  // A session is WHICH STEMS are loaded. A version is everything else about those same
  // stems — loops, anchors, matching, effects. One session holds many versions, and
  // switching between them never reloads or re-separates any audio.
  ok("versions persist",
     /const VERSIONS_KEY = "vandelay:multi:versions:v1"/.test(settings));
  ok("they are filed under the session they belong to",
     /const bucket = \(sessionName: string \| null\) => sessionName \?\? UNSAVED_BUCKET;/.test(settings),
     "versions of one rack have no business appearing in another");
  ok("naming a session carries its versions across",
     /renameVersionBucket\(activeSessionName, name\)/.test(multiPage),
     "versions kept before the rack had a name would otherwise be orphaned in the unsaved bucket");
  ok("they ride along in the backup",
     /versions: readAllVersions\(\)/.test(read("lib/multiExport.ts"))
       && /if \(data\.versions\) writeAllVersions\(data\.versions\)/.test(read("lib/multiExport.ts")),
     "and only when present — an older backup has no versions key, and writing an empty "
     + "store for it would delete the ones the user still has");
  ok("restore matches stems by track and stem, not slot id",
     /e\.slot\.trackId === saved\.trackId && e\.slot\.stemName === saved\.stemName/.test(multiPage),
     "slot UUIDs are minted fresh on every session load, so a stored id matches nothing tomorrow");
  ok("and keeps the live slot's id when restoring",
     /const patch = \{ \.\.\.saved, id: live\.slot\.id \};/.test(multiPage),
     "writing the saved id would detach the slot from the engine and the UI both");
  ok("a stem no longer in the rack is skipped, not resurrected",
     /if \(!live\) continue;/.test(multiPage),
     "a version can outlive the stems it named");
}

section("12aj. one verb for the matching family");
{
  // Two verbs for one idea — "lock" and "match" — and "lock" also meant a third thing
  // (re-stretching a drifted slot). The hierarchy now reads itself: Match All does both,
  // the two below do one each, auto-match keeps it that way on its own.
  ok("the one-click button is Match All",
     /⚓ Match All/.test(transport) && !/Lock All/.test(transport));
  ok("the drift button and the auto setting match that verb",
     /↻ Re-match \{staleTempoCount\}/.test(transport)
       && /Re-match automatically/.test(transport));
  ok("the whole matching family lives in one menu, except the alert",
     // Match All, Match Keys, Match Tempos and the auto setting are rows of the Match panel;
     // Re-match is the only one left in the bar, because it appears only when something
     // drifted and an alert you have to open a menu to see is not an alert.
     /checked=\{autoRelock\}/.test(transport)
       && /onChange=\{onToggleAutoRelock\}/.test(transport)
       && !/auto-match \{autoRelock/.test(transport));
  ok("and so does the per-slot one",
     /"↻ Re-match Tempo"/.test(slotStrip) && !/"↻ Re-lock Tempo"/.test(slotStrip));
  ok("no user-facing label still says lock",
     !/Lock All|Re-lock|re-lock/.test(transport) && !/Re-lock/.test(slotStrip),
     "a third meaning for one word is what made these hard to remember");
}

section("12ak. the suggestion list is scannable");
{
  // Thirty rows of "4 bar · tempo drums 129bpm · key other · 68% separation" is four facts
  // written as prose, repeated thirty times, with nothing lining up to compare.
  const sug = read("lib/suggestSetup.ts");
  ok("the row's facts are structured, not a sentence",
     /label: \{[\s\S]{0,500}separation: number;/.test(sug)
       && /label: \{\n\s*loop: barLabel,/.test(sug),
     "a prose `why` string cannot be laid out in columns");
  ok("rows are laid out as columns",
     /grid-cols-\[4\.5rem_4rem_1fr_auto\]/.test(transport));
  ok("and grouped under the tempo anchor",
     /suggestions\[i - 1\]\.label\.tempoGroup !== c\.label\.tempoGroup/.test(transport),
     "the biggest decision a candidate makes, so you can skip whole blocks instead of reading every row");
  ok("separation is shown as a meter, not only a number",
     /"▓"\.repeat\(filled\)/.test(transport) && /\{pct\}%/.test(transport),
     "a bar reads at a glance; a percentage has to be compared row by row — keep both");
  ok("the columns are headed",
     /<span>loop<\/span>/.test(transport) && /<span>key anchor<\/span>/.test(transport)
       && />clarity<\/span>/.test(transport) && />character<\/span>/.test(transport),
     "three unlabelled values and a bar is not readable, however well it lines up");
  ok("the meter is called clarity, not spectral separation",
     /Clarity is how\n\s*much of the frequency range each stem has to itself/.test(transport),
     "the jargon sent the reader to a footnote to find out what 74% meant");
}

section("12al. the loop search must not pick silence, or a two-bar stub");
{
  // Both were real and both were systematic. An empty passage won TWICE: two sparse hits
  // are perfectly evenly spaced, and a section with no energy barely overlaps anything in
  // the spectrum, so it scored top on clarity as well. And nothing in the score preferred
  // length, while a short window is inherently easier to be even over — so two bars beat
  // eight every single time, which kills the dynamics the loop is supposed to carry.
  const sug = read("lib/suggestSetup.ts");
  ok("the playing level is a percentile, not a mean",
     /const loud = sorted\[Math\.min\(sorted\.length - 1, Math\.floor\(sorted\.length \* 0\.8\)\)\] \|\| 0;/.test(sug),
     "a stem that is half silence has a mean halfway to zero, so a gate set as a fraction "
     + "of it waves through windows that are themselves half dead");
  ok("the window is judged by its MEDIAN moment and its dead fraction",
     /if \(median < MIN_MEDIAN\) continue;/.test(sug) && /if \(dead > MAX_DEAD\) continue;/.test(sug),
     "a window that is half groove and half silence has a healthy mean and a median down "
     + "in the silence — that is the window that kept getting picked");
  ok("loud beats busy beats steady, in that order",
     /score = energy \* 3 \+ density \* 2 \+ evenness;/.test(sug),
     "steadiness used to outweigh everything by two to one, and nothing is steadier than "
     + "near-silence: eight lonely hits score a flat 1.0 where a real groove scores 0.6");
  // IDM mode adds to this score rather than replacing it, and has to stay under energy's
  // weight of 3 — a still-but-feeble window must not outrank a strong one. The term is also
  // the ONLY thing the switch changes in here: everything above it, including the silence
  // gates, applies identically either way.
  ok("the stillness term is additive and weighted below energy",
     /if \(still !== false\) \{/.test(sug) && /score \+= stillnessScore\(st\) \* w\.stillness;/.test(sug),
     "replacing the score rather than adding to it would discard the silence and density work");
  ok("stillness defaults off, so every existing caller keeps today's ranking",
     /still: number \| false = false,/.test(sug),
     "a scoring change that needs no switch is a scoring change nobody can turn off");
  // The scale half. Stillness and pull say the harmony does not MOVE; colour and withheld say
  // what it IS, and that is the half you actually hear as the sound of these records. Both
  // are inside the same `if (still)` so one switch still governs everything.
  ok("the scale terms ride in the same switch, through the one weighting helper",
     /const sc = scaleCharacterIn\(prof, s, s \+ len\);/.test(sug)
     && /score \+= scaleScore\(sc, w\);/.test(sug),
     "weighting colour and withheld at the call site lets two callers disagree about which "
     + "half of the scale matters; scaleScore exists so there is one answer");
  {
    const ch = read("lib/chroma.ts");
    ok("the balance is one dial the user can see, not three buried constants",
       /export const IDM_BALANCE_DEFAULT = 0\.5;/.test(ch) && /export function idmWeights\(/.test(ch),
       "six listening rounds at the hardcoded midpoint came out consistently ambient techno "
       + "rather than IDM, which is a taste question with no right answer — and a number "
       + "nobody can see is a number nobody will remember to revisit");
    ok("colour asks 'more modal than plain', not 'is this Lydian'",
       /const colour = advantage \* charHeard;/.test(ch),
       "scoring one named mode sells one route to the sound as the rule, and rejects "
       + "Paperclip — same sound, opposite mechanism (an absent degree, not a present one)");
    ok("all six mode templates carry the same weights, so norms cannot decide the fit",
       /template\(\[0, 2, 4, 5, 7, 9, 11\], 4, 5\)/.test(ch)
       && /template\(\[0, 2, 3, 5, 7, 8, 10\], 3, 8\)/.test(ch),
       "give the plain modes no characteristic degree and their norm is smaller, so they win "
       + "ties they should lose — Phrygian lost to Aeolian on a textbook flat-2nd voicing "
       + "because declaring the mode made the template fit worse");
    ok("every IDM call site reads the dial, not just the switch",
       /const idmArg = \(\) => \(idmModeRef\.current \? idmBalanceRef\.current : false as const\);/
         .test(read("pages/MultiPage.tsx")),
       "a site that reads only the mode runs the ranking at the default balance while the "
       + "dial on screen says otherwise, and nothing says so");
    ok("the tonic takes a prior from the bass band",
       /const BASS_HI_HZ = 200;/.test(ch) && /modalReading\(mean, bassRoot\)/.test(ch),
       "C Lydian and E natural minor are the same seven notes; a folded chroma cannot say "
       + "which is home and the fit picked E minor for a C Lydian pentad");
    ok("both scale terms are gated on pitchedness, like pull",
       /return \{ colour: colour \* w, withheld: withheld \* w \};/.test(ch),
       "a drum stem's twelve bins are broadband noise and every degree test over noise "
       + "returns a confident number about nothing");
  }
  ok("the hit requirement scales with length",
     /if \(useHits && inWin\.length < bars \* 2\) continue;/.test(sug),
     "two hits in the window let an eight-bar stretch of near-silence clear the same bar as a busy one");
  ok("a stem with no hits is a pad, not a failure",
     /const useHits = hits\.length >= 8;/.test(sug),
     "the right loop for a pad is simply its loudest stretch — hits should drop out of the "
     + "score rather than disqualify it");
  ok("nothing usable means nothing offered, not the intro",
     /if \(scored\.length === 0\) return \[\];/.test(sug),
     "falling back to bar 0 hands back the intro — the exact empty section the gate rejected");
  ok("loop length is chosen in SECONDS, not bars",
     /const MIN_LOOP_SEC = 10;/.test(sug) && /const MAX_LOOP_SEC = 30;/.test(sug)
       && /len >= MIN_LOOP_SEC && len <= MAX_LOOP_SEC/.test(sug),
     "a fixed 2-8 bar ladder is 4.6-18s at 105bpm and 2.7-11s at 175 — the same setting "
     + "gave a dub loop on one stem and a one-bar stutter on another");
  ok("and never swallows the whole stem",
     /const cap = durationSec \* 0\.67;/.test(sug),
     "a loop that is nearly the whole file is not a loop, it is playback");
  ok("the frame profile is memoised per buffer",
     /const frameCache = new WeakMap<AudioBuffer/.test(sug),
     "every bar length re-scans the same stem; without this the search reads it nine times");
  ok("the key anchor is reset to its own pitch",
     /const reset = \{ pitch: 0, linkPitch: true \};/.test(multiPage),
     "with Link off pitch multiplies playback RATE, and matching copies the anchor's own "
     + "pitch to every slave — an anchor sitting at +24 handed the whole rack 4x speed");
}

section("12am. a suggestion decides the tempo relation, and says so");
{
  // The reported symptom was "it is always super fast, like chipmunks", and it was not the
  // ranking: Suggest set loops and anchors and said NOTHING about tempoRelation, so Match
  // honoured whatever was stored on the slot from an earlier session. A stale "4x faster"
  // rode through every suggestion untouched, which is also why re-picking never fixed it.
  const sug = read("lib/suggestSetup.ts");
  ok("the candidate carries a relation per slot",
     /relations: Map<string, number>;/.test(sug) && /const relations = new Map<string, number>\(\);/.test(sug));
  ok("absent means automatic, not untouched",
     /const want = c\.relations\.get\(x\.slot\.id\);[\s\S]{0,120}x\.tempoRelation === want \? x : \{ \.\.\.x, tempoRelation: want \}/.test(multiPage),
     "leaving a slot alone is what let a previous session's relation survive the suggestion");
  ok("and it is written BEFORE matching",
     /tempoRelation: want[\s\S]{0,2200}await handleLockAll\(\);/.test(multiPage),
     "matching reads the relation off the entry; writing it afterwards changes a label and "
     + "nothing a listener can hear");
  ok("the delay grid follows the relation the flavour chose",
     /const relation = relations\.get\(s\.id\)\n?\s*\?\? \(s\.id === anchor\.id \? 1 : autoTempoRelation/.test(sug),
     "a stem put at half speed has half speed's beat — locking its echo to the anchor's "
     + "would put the repeats between its own hits");
  ok("a delay shorter than a quarter beat is a flam, not an echo",
     /const MIN_DELAY_BEATS = 0\.25;/.test(sug));
}

section("12an. flavours: why two suggestions sound different");
{
  // Every candidate used to set the same longest-available delay and no tone at all, so
  // thirty rows differed only in which stem anchored what and where a loop started — real
  // on paper, nearly inaudible in the room. "Every suggestion sounds the same almost."
  const sug = read("lib/suggestSetup.ts");
  ok("there is a flavour table and it is searched",
     /const FLAVOURS: Flavour\[\] = \[/.test(sug) && /for \(const flavour of FLAVOURS\)/.test(sug));
  ok("a flavour writes tone, not just structure",
     /tone: SuggestEffects;/.test(sug) && /effects\.set\(s\.id, flavour\.tone\);/.test(sug),
     "reverb and echo are what a listener hears first; a suggestion that sets neither "
     + "cannot sound different from the one above it");
  ok("and the tone reaches the slot",
     /const tone = c\.effects\.get\(id\);/.test(multiPage) && /\.\.\.\(tone \?\? \{\}\)/.test(multiPage));
  ok("half and double speed land on the LEAST percussive stem",
     /function pulseRank\(/.test(sug)
       && /others\.reduce\(\(a, b\) => \(pulseRank\(b\.stemName\) < pulseRank\(a\.stemName\) \? b : a\)\)/.test(sug),
     "dragging a vocal or a pad behind the beat is the dub move; doing it to the bass just "
     + "sounds broken against the drums");
  ok("phase is applied as a DIFFERENCE, after matching",
     /multiEngine\.nudgeSlot\(e\.slot\.id, \(want - have\) \* barSec\);/.test(multiPage),
     "the offset lives in the playhead (invariant 20) and is measured in the anchor's bar, "
     + "which only exists once matching has run");
  ok("a slot the candidate does not phase is reset, not left",
     /const want = c\.phases\.get\(e\.slot\.id\) \?\? 0;/.test(multiPage),
     "otherwise the previous suggestion's offbeat survives into the next suggestion");
  ok("one idea may not fill the list",
     /const MAX_PER_IDEA = 2;/.test(sug) && /if \(seen >= MAX_PER_IDEA\) continue;/.test(sug),
     "sorting by score alone put a dozen variants of one anchor-and-flavour at the top and "
     + "pushed the genuinely different ones off the bottom");
  ok("the row names the character",
     /flavour: string;/.test(sug) && /\{c\.label\.flavour\}/.test(transport),
     "a difference you can hear but cannot see is indistinguishable from no difference");
  ok("everything a suggestion wrote is persisted, from committed state",
     /setEntries\(\(prev\) => \{\n\s*for \(const e of prev\) persistMatchedState\(e, e\.isMatched \?\? false, e\.matchedBasePitch \?\? 0\);/.test(multiPage)
       && !/for \(const e of entriesRef\.current\) \{\n\s*persistMatchedState\(/.test(multiPage),
     "matching persists the slots it stretches; loops, tone and phase have no other writer "
     + "on this path and would vanish on refresh. It reads the updater's `prev` because a "
     + "`setTimeout(0)` is not a commit — proved headlessly on the decode path, where the "
     + "same shape wrote a stale value into storage two commits early");
}

section("12ao. a saved version keeps what the suggestion said");
{
  ok("the description is stored with the name",
     /from\?: \{\n\s*flavour: string;/.test(settings)
       && /\.\.\.\(applied \? \{ from: \{ \.\.\.applied\.label \} \} : \{\}\)/.test(multiPage),
     "\"v3\" six sessions later says nothing, and all four facts were on screen when it was saved");
  ok("and shown on the saved row",
     /\{v\.from\.flavour\} · \{v\.from\.loop\}/.test(transport));
  ok("the version saves the live stretch and relation, not the slot's stale copy",
     /slots: entriesRef\.current\.map\(\(e\) => \(\{\n\s*\.\.\.e\.slot,\n\s*stretch: e\.stretch,\n\s*tempoRelation: e\.tempoRelation,/.test(multiPage),
     "both live on the ENTRY — spreading the slot alone saved a version that restored at "
     + "the wrong tempo");
}

section("12ap. a brick wall between the mix and the speakers");
{
  // Five stems summing, plus Grit's +9dB net at full, go past 0dBFS on their own, and the
  // master was a bare Volume straight to the destination. That arrives as hard digital
  // clipping in the room and in every take, with nothing on screen to say why.
  const recorder = read("audio/multiRecorder.ts");
  ok("the live master ends in a limiter",
     /this\.masterLimiter = new Tone\.Limiter\(MASTER_CEILING_DB\)\.toDestination\(\);/.test(engine)
       && /this\.master = new Tone\.Volume\(this\.masterSettings\.gain\)\.connect\(this\.masterLimiter\);/.test(engine));
  ok("and so does the export, at the same ceiling",
     /new Tone\.Limiter\(MASTER_CEILING_DB\)\.toDestination\(\)/.test(render)
       && /import \{ MASTER_CEILING_DB \} from "\.\/multiEngine";/.test(render),
     "an export that clips where playback does not is not the mix you approved (invariant 2)");
  ok("the recorder taps POST-limiter",
     /multiEngine\.getRecordTap\(\)/.test(recorder) && !/getMasterNode\(\)/.test(recorder),
     "tapping the master Volume records before the limiter, so a loud take clips in the "
     + "file while the room stays clean — the one failure nothing on screen would explain");
  ok("it is disposed with the master",
     /this\.masterLimiter\.dispose\(\); this\.masterLimiter = null;/.test(engine),
     "a leaked limiter keeps a live node on the destination after teardown");
  ok("it has no knob",
     !/masterCeiling|limiterThreshold/.test(read("components/multi/MultiTransport.tsx")),
     "it is a safety net, not a sound — a control for it would invite using it as one");
}

section("12aq. Chop is a re-trigger, not an effect");
{
  // The distinction the whole feature turns on: a delay layers decaying copies OVER a track
  // that keeps playing, while a chop replays a slice at full level and you hear nothing
  // else. Faking it with delay gets the repeats and misses the abruptness entirely.
  ok("there is a second player, and the main one is never stopped",
     /slot\.chopPlayer = new Tone\.Player\(buf\)\.connect\(slot\.chopGate\)/.test(engine)
       && !/startChop[\s\S]{0,1800}slot\.player\.stop\(/.test(engine),
     "the main player running silently underneath is what makes release free — seek it "
     + "instead and every release owes the grid a resync");
  ok("both players meet at the chain input",
     /const chopGate = new Tone\.Gain\(0\)\.connect\(chain\.drive\)/.test(engine),
     "a chop routed anywhere else sounds like a separate box, not like that slot chopped");
  ok("the slice is given in BUFFER seconds by the caller",
     /startChop\(id: string, sliceSec: number/.test(engine)
       && /const chopSliceSec = rawGridBpm \? \(60 \/ rawGridBpm\) \* chopSettings\.sliceBeats : null;/.test(slotStrip),
     "loop positions are buffer offsets, so the slice comes off the FILE grid like Phase, "
     + "Move and Snap (invariant 28a) — the heard tempo is wrong here by the playback rate");
  ok("it repeats the slice that JUST PLAYED",
     /const chopEnd = Math\.max\(slot\.loopStart \+ len, Math\.min\(pos, slot\.loopEnd\)\);/.test(engine)
       && /const chopStart = chopEnd - len;/.test(engine),
     "the slice ENDS where you are rather than starting there — what a hand on a record "
     + "does, and the only version that answers your finger at the same speed every press. "
     + "Anchoring to the beat grid was tried twice: the boundary behind you rewinds a beat "
     + "on press, and the live position makes the first repeat wait for the next boundary, "
     + "so the response ranged from instant to a full beat depending on when you pressed");
  ok("entry and exit are crossfaded",
     /CHOP_XFADE = 0\.004/.test(engine) && /private crossToChop\(/.test(engine),
     "each slice should attack abruptly, but stepping between two unrelated points of a "
     + "waveform at full level is a click — worst at the edges");
  ok("the chop is momentary, not latched",
     /onPointerDown=\{\(e\) => \{ e\.currentTarget\.setPointerCapture\(e\.pointerId\); startChop\(\); \}\}/.test(slotStrip)
       && /onPointerUp=\{endChop\}/.test(slotStrip) && !/onPointerLeave=\{endChop\}/.test(slotStrip),
     "pointer capture already routes the release here, so pointerleave would only end it early");
  ok("and it cannot outlive the gesture",
     /window\.addEventListener\("blur", endChop\)/.test(slotStrip)
       && /useEffect\(\(\) => \(\) => \{ multiEngine\.stopChop\(slot\.id\); \}, \[slot\.id\]\)/.test(slotStrip),
     "a blurred window never delivers keyup — the slot would stay muted with no key left to release");
  ok("a held key does not restart it sixty times a second",
     /if \(slot\.chopActive\) return;/.test(engine),
     "keydown auto-repeats while a key is held");
  ok("release is immediate — a hold ends when you let go",
     /stopChop\(id: string\): void \{[\s\S]{0,200}this\.endChop\(slot\);/.test(engine)
       && !/chopMinUntil/.test(engine),
     "deferring the release so a tap could play out a figure made every HOLD end a slice "
     + "late, and the abrupt cut is the sound — it was tried and reverted");
  ok("the handback seek happens at the same instant as the crossfade",
     /this\.seekSlot\(slot\.id, this\.chopPositionNow\(slot\), t\);/.test(engine)
       && /const when = atTime \?\? Tone\.now\(\);/.test(engine),
     "seekSlot defaults to Tone.now() for transport actions that must share one timestamp "
     + "(invariant 22); Chop hands back at immediate(), so the default meant 0.3s of the "
     + "main player at its drifted position before the jump — heard as the chop picking "
     + "up some other section of the song");
  ok("the song can either roll on underneath or wait",
     /holdSong: boolean;/.test(settings) && /holdSong: true,/.test(settings)
       && /if \(slot\.chopHold && slot\.chopStart !== undefined && slot\.chopSliceLen\)/.test(engine),
     "waiting is the DEFAULT because it is what the technique is — Screw backspun the "
     + "record, so nothing was skipped and the tape came out longer. Rolling on keeps "
     + "every slot in the same place in the song, which is the concession to having five "
     + "stems that must stay together");
  ok("release hands back wherever the chop had got to",
     /this\.seekSlot\(slot\.id, this\.chopPositionNow\(slot\), t\);/.test(engine)
       && /private chopPositionNow\(slot: RuntimeSlot\): number \{/.test(engine),
     "what lifting your hand off a record does — the repeat stops repeating and runs on, "
     + "with no discontinuity. Resuming at the END of the slice was the first version and "
     + "it audibly skips: let go halfway through a repeat and the rest is cut");
  ok("and the position survives a rate change mid-chop",
     /slot\.chopAnchorPos = this\.chopPositionNow\(slot\);/.test(engine),
     "the position is an integral of rate over time, so it has to be re-anchored before "
     + "the rate moves or it is computed against a rate the chop never played at");
  ok("a live chop follows Speed and Master",
     /private syncChopRate\(slot: RuntimeSlot\): void \{/.test(engine)
       && (engine.match(/this\.syncChopRate\(slot\);/g) ?? []).length === 2,
     "four places write the main player's rate and none know this player exists — ride a "
     + "dial mid-chop and the chop stays at the rate it started with, out of time and out "
     + "of tune with the rest of the rack until you let go");
  ok("a stretch cannot leave the chop player on a stale buffer",
     /slot\.chopPlayer\.buffer !== buf/.test(engine),
     "swapBuffer replaces the MAIN player's buffer on every re-match and knows nothing "
     + "about this one — the chop then replays pre-stretch audio at pre-stretch positions, "
     + "which sounds like chopping a different part of the song");
  ok("the chop player and both gates are disposed",
     (engine.match(/slot\.chopGate\.disconnect\(\); slot\.chopGate\.dispose\(\)/g) ?? []).length === 2
       && (engine.match(/slot\.chopPlayer\.dispose\(\)/g) ?? []).length === 2,
     "both teardown paths — removing one slot, and disposing the engine");
  ok("settings are global, like Throw's",
     /chopSettings: ChopSettings;/.test(settings) && /CHOP_SETTINGS_KEY/.test(settings),
     "how a gesture behaves is not state belonging to one stem");
  ok("and the panel says Export will not have it",
     /Chop is played live, so ● Rec captures it/.test(transport),
     "the one thing about Chop that surprises you later rather than now");
  // The timing bug that made the first build useless. Tone.now() is currentTime +
  // lookAhead, and this engine runs 0.3s of it, so every chop was scheduled a third of a
  // second late. A press and release shorter than that collapsed into a few milliseconds
  // of audio — it sounded exactly like a skipping CD.
  ok("the gesture is scheduled against the real clock, not the lookahead",
     /const t = Tone\.immediate\(\);/.test(engine)
       && !/startChop[\s\S]{0,2000}const now = Tone\.now\(\);/.test(engine),
     "now() is right for sample-aligning a rack and wrong for answering a finger");
  ok("and the release cannot be ordered before the start",
     /Math\.max\(Tone\.immediate\(\), \(slot\.chopStartedAt \?\? 0\) \+ MultiEngine\.CHOP_XFADE\)/.test(engine),
     "a tap can land inside the crossfade; un-muting first plays the gesture backwards");
  ok("the slice is taken from what you are HEARING",
     /private audiblePosition\(id: string\)/.test(engine) && /const pos = this\.audiblePosition\(id\);/.test(engine),
     "getSlotPosition answers in now() terms — a third of a second ahead of the speakers, "
     + "which is most of a beat at these tempos");
  ok("nothing swallows a failed start",
     !/try \{ cp\.start\(/.test(engine),
     "a bare catch around the one call that makes sound is how the Essentia bug hid for months");
  ok("the default slice is a whole beat",
     /sliceBeats: 1,/.test(settings),
     "half a beat reads as texture rather than as a repeat — a Screw chop is a rewind onto "
     + "a word, so you have to be able to recognise what came back");
  ok("Chop has its own transport control, not a corner of Throw's",
     /ref=\{chopBtnRef\}/.test(transport) && /✂ Chop/.test(transport)
       && /Throw Character<\/span>/.test(transport),
     "settings for something you press on a slot do not belong behind a different button");
}

section("12ar. MIDI clock out makes vandelay the tempo master");
{
  const clock = read("lib/midiOut.ts");
  ok("pulses are SCHEDULED ahead, not fired by the timer that notices them",
     /out\.send\(\[byte\], atMs\)/.test(clock) && /const LOOKAHEAD_MS = 120;/.test(clock),
     "a JS interval is accurate to a few ms at best, and at 24 pulses a beat that is "
     + "audible as a wobbling tempo. send() takes a timestamp the browser honours, so a "
     + "loose timer scheduling precisely beats a precise timer");
  ok("24 pulses per quarter note",
     /const PPQ = 24;/.test(clock) && /60000 \/ \(this\.bpm \* PPQ\)/.test(clock),
     "it is in the MIDI spec, not a choice");
  ok("it follows the HEARD tempo",
     /midiOut\.setBpm\(anchorEffectiveBpm\)/.test(multiPage),
     "the raw detected BPM would hold the gear at the track's original tempo while the "
     + "track itself slowed away from it — the master speed dial is the whole point");
  ok("the interval is re-read each tick, so a tempo change lands",
     /const msPerPulse = 60000 \/ \(this\.bpm \* PPQ\);\n\s*\/\/ A backgrounded tab/.test(clock),
     "computing it once at start would freeze the clock at the tempo it began on");
  ok("a backgrounded tab cannot come back owing thousands of pulses",
     /if \(this\.nextPulseMs < now - 500\) \{ this\.nextPulseMs = now; this\.pulse = 0; \}/.test(clock),
     "timers freeze when the tab is hidden; without this the catch-up fires them all at once");
  ok("start and stop ride the transport",
     /midiOut\.start\(startAt\);/.test(multiPage) && /midiOut\.stop\(\);/.test(multiPage),
     "downstream sequencers need MIDI Start, not just clock");
  ok("the downbeat is measured AFTER the audio context is awake",
     /const downbeatMs = this\.wallClockMsFor\(t\);/.test(read("audio/multiEngine.ts"))
       && /return downbeatMs;/.test(read("audio/multiEngine.ts")),
     "play() awaits Tone.start() and resume() before it picks its start time, so a lead "
     + "measured by the caller beforehand is short by however long those took");
  ok("Play All re-anchors a clock the panel was already running",
     /if \(wasRunning\) this\.restart\(atMs\);/.test(clock),
     "auditioning a bassline holds the clock up on its own, so refresh() saw no change and "
     + "returned — the pattern kept the phase it picked up when you pressed Play bass, "
     + "which is unrelated to where the rack's bar 1 is");
  ok("the button says what tempo it is actually sending",
     /\{midiAnchored \? `\$\{Math\.round\(midiBpm\)\} bpm` : "no anchor"\}/.test(transport)
       && /isAnchored\(\): boolean/.test(clock),
     "with no tempo anchor the clock holds its last value, and a clock at 120 while the "
     + "rack plays at 73 is the kind of thing you notice an hour later");
  ok("clock goes to every output",
     /for \(const \[id, out\] of this\.access\.outputs\) \{/.test(clock)
       && /if \(byte === START && this\.sequenced\.has\(id\)\) continue;/.test(clock),
     "the whole rig shares one tempo; choosing ports for CLOCK is a setting nobody would "
     + "set differently — START is the single exception, see the sequencer section");
  ok("the button hides itself where Web MIDI does not exist",
     /midiOut\.isSupported\(\) && \(/.test(transport),
     "Safari has none, and a dead button is worse than no button");
  ok("enabling happens on a click",
     /onClick=\{\(\) => \{ void toggleMidi\(\); \}\}/.test(transport),
     "Chrome prompts for MIDI permission and will not prompt outside a gesture");
}

section("12as. outboard front panels: the app holds the patch");
{
  // `clock` is scoped to the section above; this one needs its own handle on the module.
  const midi = read("lib/midiOut.ts");
  const dev = read("lib/midiDevices.ts");
  const panel = read("components/multi/MidiSynthPanel.tsx");
  ok("CC goes to ONE port, unlike clock",
     /sendCC\(portId: string, channel: number, cc: number, value: number\)/.test(midi)
       && /this\.access\.outputs\.get\(portId\)/.test(midi),
     "74 is the filter cutoff on the TB-03 AND the SH-01A AND the JP-08 — broadcasting a "
     + "parameter would move three synths at once");
  ok("the CC map comes from Roland's own chart",
     /\{ label: "Cutoff", cc: 74/.test(dev) && /\{ label: "Resonance", cc: 71/.test(dev)
       && /\{ label: "Decay", cc: 75/.test(dev),
     "community lists disagree with Roland's in places, and a wrong number moves the wrong knob");
  ok("values are raw 0-127, with no second mapping invented on top",
     /min=\{0\}\n\s*max=\{127\}/.test(panel),
     "scaling here would make the number under the dial disagree with the number on the wire");
  ok("there is a push-all, because the synth cannot be read",
     /function sendAll\(\)/.test(panel) && /Push all/.test(panel),
     "no SysEx on any of these, so the hardware has no idea what the app shows until "
     + "something moves — recalling a patch would otherwise mean wiggling every dial");
  ok("the panel and its port survive a reload",
     /export function savePanel\(/.test(dev)
       && /panelStateRef\.current = \{ portId, channel, values, delayBeats, delayMaxMs \};/.test(panel),
     "the app holds the patch; losing it on refresh would defeat the point");
  ok("the echo row cannot display a division it is not sending",
     /if \(d\.beats === delayBeats\) return true;/.test(panel),
     "a <select> whose value matches no option shows the first one instead, so a tempo "
     + "change that pushed the division out of range made the row read Free while the app "
     + "carried on sending that division");
  ok("the synth's own delay can be timed to the anchor",
     /delay: \{ timeCc: 18, maxMs: 1000 \}/.test(dev)
       && /ms \/ Math\.max\(1, delayMaxMs\)/.test(panel)
       && /setDelayBeats\(null\)/.test(panel),
     "a slot's delay is ours and exact; this one is inside the box, on a CC whose meaning "
     + "Roland never published — so maxMs is a guess on screen, trimmed by ear, and the "
     + "knob hands itself back the moment it is touched");
  ok("more than one thing can watch the MIDI ports",
     /private listeners = new Set<\(\) => void>\(\);/.test(midi),
     "the transport counts them and every panel lists them; a single callback slot meant "
     + "whichever mounted last silenced the other");
  ok("the panel is docked, not floating",
     /<MidiSynthPanel\n/.test(multiPage) && !/MidiSynthPanel[\s\S]{0,300}absolute/.test(multiPage),
     "a floating menu closes the moment you reach for a knob");
}

section("12at. the bassline follows the anchors, and needs no 303 knowledge");
{
  const seq = read("lib/midiSequencer.ts");
  const grid = read("components/multi/MidiStepGrid.tsx");
  const panel = read("components/multi/MidiSynthPanel.tsx");
  const midi = read("lib/midiOut.ts");
  ok("steps hold SCALE DEGREES, not notes",
     /degree: number;/.test(seq) && /export function noteFor\(p: Pattern, step: Step, rootSemitone: number\)/.test(seq),
     "a grid of absolute notes is in tune once, against one track, and wrong the moment "
     + "the key anchor moves — degrees re-pitch themselves and have no wrong button");
  ok("the root is the real tonic, NOT the relative-major fold",
     /export function tonicOf\(/.test(seq) && /tonicOf\(anchorKey\)/.test(panel),
     "rootSemitone folds A minor to C, which is right for comparing stems and wrong here: "
     + "a bassline rooted on C under a track in A minor is the wrong note of the right scale");
  ok("it follows the KEY anchor, not the tempo anchor",
     /anchorKey=\{entries\.find\(\(e\) => e\.slot\.id === referenceSlotId\)\?\.detectedKey\}/.test(multiPage),
     "they are different slots by design, and the line has to agree with whatever defines the key");
  ok("there is a manual root for when detection fails",
     /root: number \| null;/.test(seq) && /Follow track \(not detected\)/.test(panel),
     "key detection fails on plenty of material and a dead sequencer is worse than a manual one");
  ok("notes ride the same scheduled pulses as the clock",
     /for \(const s of this\.steppers\.values\(\)\) \{\n\s*if \(this\.pulse % s\.pulsesPerStep !== 0\) continue;/.test(midi),
     "a sequencer timed by its own interval drifts against the clock the device is being "
     + "told to keep");
  ok("the note-off is scheduled with the note, not chased by a timer",
     /out\.send\(\[0x80 \| ch, n, 0\], atMs \+ Math\.max\(10, holdMs\)\)/.test(midi),
     "the whole point of the lookahead is that both ends land where they were put");
  ok("glide is note overlap, not a parameter",
     /const hold = next\?\.slide \? stepMs \* 1\.6 : stepMs \* 0\.5;/.test(panel),
     "on a 303 the portamento comes from one note still sounding when the next arrives");
  ok("a sequenced port gets clock but NOT Start",
     /if \(byte === START && this\.sequenced\.has\(id\)\) continue;/.test(midi)
       && /midiOut\.setSequenced\(portId, true\)/.test(panel),
     "Start runs the synth's OWN pattern, which would play underneath ours — clock still "
     + "goes everywhere so the tempo stays locked either way");
  ok("STOP is never withheld",
     !/if \(transport && this\.sequenced\.has\(id\)\) continue;/.test(midi)
       && /setSequenced\(portId: string, on: boolean\)[\s\S]{0,400}this\.sendTo\(portId, STOP\)/.test(midi),
     "withholding every transport message left a port that had already been started with "
     + "no message able to reach it — the rig could not be stopped from the app at all");
  ok("the sequencer can run the clock on its own",
     /setSequencerRunning\(key: string, on: boolean\)/.test(midi)
       && /midiOut\.setSequencerRunning\(device\.id, true\)/.test(panel),
     "writing a line means hearing it with the rack stopped; requiring Play All first made "
     + "the bassline button look dead most of the time");
  ok("notes and CC go out on a channel you can change",
     /midiOut\.sendCC\(portId, channel, cc, v\)/.test(panel)
       && /portId, channel,\n/.test(panel),
     "clock and Start carry no channel, so a wrong one looks like a working connection "
     + "until no knob moves and no note sounds");
  ok("snapping finds the beat, not just the bar length",
     /export function beatPhaseShift\(/.test(read("lib/loopSnap.ts"))
       && (read("lib/loopSnap.ts").match(/loopStart \+ beatPhaseShift\(buffer, loopStart, loopEnd, bpm\)/g) || []).length === 2,
     "quantize rounds the loop LENGTH and deliberately leaves loopStart alone, which makes "
     + "a loop repeat cleanly and agree with nothing. Play All starts every slot at its own "
     + "loopStart and the hardware sequencer's step 1 lands there too, so a start sitting "
     + "before the first kick puts the whole rack off that stem permanently. Both snapLoop "
     + "and quantizeToGrid have to land on a beat first");
  ok("the hardware downbeat waits for the rack's lookahead",
     /wallClockMsFor\(audioTime: number\): number \{/.test(read("audio/multiEngine.ts"))
       && /const startAt = await multiEngine\.play\(/.test(multiPage)
       && /midiOut\.start\(startAt\)/.test(multiPage)
       && /midiOut\.restart\(at\)/.test(multiPage),
     "Tone.now() is currentTime + a 0.3s lookAhead, so the rack is not audible for ~350ms "
     + "after play() returns. Starting the clock immediately put every outboard sequencer "
     + "most of a beat ahead of the track — the same lookahead trap as Chop");
  ok("queued column highlights are cancelled when the pattern changes",
     /for \(const t of pending\) window\.clearTimeout\(t\)/.test(panel),
     "the step effect re-runs on every edit; a lookahead of highlights queued by the "
     + "previous run lands on top of the new one and walks the marker off the beat");
  ok("the bassline is rooted on the HEARD key, not the detected one",
     /anchorPitchShift/.test(panel) && /12 \* Math\.log2\(slotRate\(/.test(multiPage),
     "a detected key describes the file; playback rate moves it. An anchor at 0.65x sounds "
     + "7.46 semitones below its own badge, so a bassline on that badge is a fifth out");
  ok("the leftover cents go to the synth's master tune",
     /tune: \{ cc: 104, centsRange: 50 \}/.test(read("lib/midiDevices.ts"))
       && /setAutoTune\(false\)/.test(panel),
     "a slowed track almost never lands on a semitone, and the nearest note is then up to "
     + "half a quarter-tone out; the knob hands itself back the moment it is touched");
  ok("the bassline starts and stops with the rack",
     /useEffect\(\(\) => \{ setSeqOn\(playing\); \}, \[playing\]\);/.test(panel)
       && /playing=\{hardwarePlaying\}/.test(multiPage),
     "a second transport you had to remember to arm was the whole confusion — Play All "
     + "plays the bassline, and the panel button only ever means 'just the bass'");
  ok("playing ONE slot does not start the hardware",
     !/playing=\{isPlayingAll\}/.test(multiPage)
       && /setHardwarePlaying\(true\)/.test(multiPage)
       && /setHardwarePlaying\(false\)/.test(multiPage),
     "isPlayingAll is polled off the engine, so auditioning a single stem turned it true "
     + "and dragged the whole rig in with it");
  ok("the panel owns the port for as long as it is open",
     /setSequenced\(portId, true\);\n    return \(\) => \{ midiOut\.setSequenced\(portId, false\); \};/.test(panel),
     "Start makes the synth run its OWN stored pattern; claiming the port only while a "
     + "line was playing meant Play All started a bassline the user had not written");
  ok("the playhead lights when the step sounds, not when it is queued",
     /setPlayingStep\(i\);\n\s*\}, Math\.max\(0, atMs - performance\.now\(\)\)\);/.test(panel),
     "steps are scheduled a lookahead early; lighting them on schedule runs the column "
     + "ahead of the sound");
  ok("stopping silences the synth",
     /midiOut\.allNotesOff\(portId\)/.test(panel),
     "a note held when the pattern stops drones until something else happens to clear it");
  ok("the grid never starts empty",
     /export const STARTERS: NamedPattern\[\]/.test(seq) && /STARTERS\.map\(\(st\)/.test(grid),
     "a blank grid is only useful to someone who already knows the idiom, which is exactly "
     + "what this is meant to spare the user");
  ok("and it is labelled in plain words",
     /"Louder"/.test(grid) && /"Glide"/.test(grid) && !/>Accent</.test(grid) && !/>Slide</.test(grid),
     "accent and slide are 303 vocabulary; the user said they do not know the box and "
     + "should not have to");
}

section("12au. a second and third front panel, from the same chart-reading rules");
{
  const dev = read("lib/midiDevices.ts");
  const panel = read("components/multi/MidiSynthPanel.tsx");
  const transport = read("components/multi/MultiTransport.tsx");

  /** The params array of one device, as source text. */
  const block = (name) => {
    const m = dev.match(new RegExp(`export const ${name}[\\s\\S]*?\\n\\};`));
    return m ? m[0].slice(m[0].indexOf("params: [")) : "";
  };
  const ccs = (name) => [...block(name).matchAll(/cc: (\d+)/g)].map((x) => Number(x[1]));

  ok("all three units are on the transport",
     /export const MIDI_DEVICES: MidiDevice\[\] = \[TB_03, SH_01A, JP_08\];/.test(dev),
     "the panel, the transport button and the auto-open are all driven off this one array, "
     + "so a device is added by adding a row and nothing else");

  for (const name of ["TB_03", "SH_01A", "JP_08"]) {
    const list = ccs(name);
    ok(`${name} never sends two things to the same CC`,
       list.length > 0 && new Set(list).size === list.length,
       "two dials on one CC means the second silently overwrites the first, and Push all "
       + "sends whichever came last");
    ok(`${name} leaves out the performance controllers`,
       !list.includes(1) && !list.includes(11) && !list.includes(64),
       "modulation, expression and hold are on every chart and belong on none of these "
       + "panels: they are what a player does while the patch sits still, so a dial for "
       + "one is a wheel you cannot let go of");
  }

  ok("the JP-08 numbers come from the normal chart, not Control Mode",
     ![50, 51, 59, 60, 61, 62, 79, 84, 85, 88, 89, 90, 96, 97, 103, 104, 108, 110, 112]
       .some((c) => ccs("JP_08").includes(c)),
     "the same PDF carries a second chart headed `JP-08 (Control Mode)` whose numbers are "
     + "completely different and transmit-only — it is the unit driving Roland's plugin, "
     + "not the other way round. Reading the wrong page moves the wrong knob on every dial");

  ok("the JP-08 claims no master tune, because it has none",
     !/tune: \{/.test(block("JP_08")) && !/name: "JP-08"[\s\S]*?tune: \{/.test(dev),
     "its chart lists no CC for master tune; CC 23 is VCO-2 TUNE, which detunes the second "
     + "oscillator AGAINST the first. Pressing that into service to chase the track's pitch "
     + "would beat the synth against itself instead of moving it");

  ok("and the JP-08 is tuned over pitch bend instead",
     /bend: \{ semitoneRange: 2 \}/.test(dev)
       && /sendPitchBendCents\(portId: string, channel: number, cents: number, semitoneRange: number\)/
            .test(read("lib/midiOut.ts"))
       && /\{\(tune \|\| bend\) && following && heardRoot !== null && Math\.abs\(heardCents\) >= 3 && \(/.test(panel),
     "pitch bend moves the whole instrument, which is all a master tune does — so the one "
     + "unit whose tuning MIDI cannot reach still lands on a slowed track's pitch, and the "
     + "user never has to know the two synths are corrected by different messages. The "
     + "button still hides itself on a device with neither route");

  ok("every panel stays mounted, so no synth is left running its own pattern",
     /\{MIDI_DEVICES\.map\(\(d\) => \(/.test(multiPage)
       && /className=\{synthPanel === d\.id \? "col-span-full" : "hidden"\}/.test(multiPage),
     "a closed panel released its port, and the next Play All sent that synth a Start — so "
     + "it ran whatever pattern was last written to the box, under the rack. It also means "
     + "three synths can hold three lines at once instead of only the open one");

  ok("...and Play All plays EVERY connected synth, with no switch in the way",
     !/seqArmed/.test(dev + panel),
     "an 'armed' flag was added here and removed the same hour. A synth silent through "
     + "Play All reads as a broken app, and the flag had already persisted `false` before "
     + "its default was reconsidered — so changing the default fixed nothing for the one "
     + "person using it. To silence a synth, clear its line");

  ok("a generic port name never beats the model written on it",
     /portFallbackHints\?: string\[\];/.test(dev)
       && /portHints: \["JP-08"\],\n\s*portFallbackHints: \["Boutique"\],/.test(dev)
       && /return !ownedByAnother\(device, portName\);/.test(dev)
       && /MIDI_DEVICES\.some\(\(d\) => d\.id !== device\.id && hasHint\(d\.portHints, portName\)\)/.test(dev),
     "the SH-01A's port is called `Boutique SH-01A`. With `Boutique` as an equal hint the "
     + "JP-08 matched it too, and since every panel is mounted BOTH sequencers fired down "
     + "the one cable — two lines at two divisions on one synth, so changing either Speed "
     + "changed nothing you could hear. The word still has to exist, because a first-gen "
     + "Boutique can enumerate as exactly that; it just must never win");

  ok("a stored port that belongs to another unit is given back",
     /export function ownedByAnother\(/.test(dev)
       && /if \(held && !ownedByAnother\(device, held\.name\)\) return;/.test(panel),
     "fixing the matching rule did nothing on its own: the JP-08 had already SAVED the "
     + "port called `Boutique SH-01A`, and the auto-pick only ran when no port was stored. "
     + "Both panels kept firing down one cable and the fix looked like it had failed");

  ok("and a port that matches nothing is not grabbed at all",
     !/portIsUnclaimed/.test(dev + panel)
       && !/ports\.length === 1/.test(panel)
       && /const guess = ports\.find\(\(p\) => matchesPort\(device, p\.name\)\);/.test(panel),
     "falling back to 'the only output there is' made sense with one panel. With three "
     + "mounted it is a choice — of which synth that cable goes to — and all three took it");

  ok("Reset drops every state that claims to be current",
     /setDelayBeats\(null\);\n\s*setAutoTune\(true\);/.test(panel),
     "it left an Echo row naming a division the delay knob no longer held, and auto-tune "
     + "switched off from whichever dial had last been touched. The Sound light needs no "
     + "resetting — it is read off the dials, so it goes out on its own");

  ok("a sound can be dialled with nothing plugged in",
     !/onClick=\{\(\) => applyPreset\(p\)\}\n\s*disabled=\{!live\}/.test(panel),
     "the panel is a patch editor first and a controller second — every knob works "
     + "offline, so the presets that move those same knobs must too");

  ok("the step highlight timers do not accumulate",
     /pending\.delete\(id\);/.test(panel),
     "one setTimeout per step, never removed once fired: at 12 squares a beat that is a "
     + "quarter of a million dead ids after an hour");

  ok("the bar grid divides out the anchor's own stretch",
     /anchorStretch: number,/.test(multiPage)
       && /\/ aStretch;/.test(multiPage)
       && !/anchorBarGridBpm\([^);]*\?\.slot,\s*(entry|e)\.slot/.test(multiPage),
     "anchorRawBpm is measured on the anchor's SOURCE audio while the engine plays a "
     + "stretched buffer, so the heard bar is longer by that ratio. Left out, a 97% anchor "
     + "read 82 bpm in the transport and handed Phase, Move, Snap and quantize an 80 bpm "
     + "bar — every one of them 3% off, and only when the anchor itself is stretched");

  ok("every way Match Tempo can do nothing says so",
     /\): Promise<string \| null> \{/.test(multiPage)
       && /return "still loading";/.test(multiPage)
       && /no tempo could be read from the anchor/.test(multiPage)
       && /nothing to stretch/.test(multiPage)
       && /const note = await stretchSlotToTempoAnchor\(entry\.slot\.id, undefined, true\);[\s\S]{0,700}quantizeAllToAnchorGrid\(entry\.slot\.id\);\n\s*if \(note\) setGridNote\(note\);/.test(multiPage),
     "three of its exits are legitimate no-ops — no anchor, no readable tempo, already on "
     + "the grid — and as bare returns they were indistinguishable from a dead button");

  ok("a slot already at the anchor's tempo reads as matched",
     /const tempoOnGrid = useMemo\(/.test(multiPage)
       && /tempoOnGrid=\{tempoOnGrid\.has\(entry\.slot\.id\)\}/.test(multiPage)
       && /const isTempoMatched = !isTempoAnchor && \(tempoOnGrid \|\| Math\.abs\(stretch - 1\) > 0\.005\);/
            .test(read("components/multi/SlotStrip.tsx")),
     "the badge was 'is this buffer stretched', which is only a proxy and fails on the "
     + "easiest case: a slot whose own tempo already agrees needs a ratio of exactly 1, so "
     + "it stayed grey however many times you pressed the button");

  ok("each synth keeps its own step division",
     /this\.steppers\.set\(key, \{ fn, pulsesPerStep:/.test(read("lib/midiOut.ts"))
       && !/setStepsPerBeat/.test(read("lib/midiOut.ts") + panel),
     "one synth on eighths under another on sixteenths is a rig; a single global divisor "
     + "meant the second panel to register silently restrode the first");

  ok("the SH-01A claims no delay, because it has none",
     !/delay: \{/.test(block("SH_01A")) && !/SH_01A[\s\S]{0,400}delay: \{/.test(dev),
     "the unit has no effects at all. Borrowing the TB-03's CC 18 would be worse than "
     + "nothing: on the SH-01A chart 18 is VCO BEND DEPTH, so every tempo change would "
     + "detune the synth");

  ok("one port-name test, used everywhere",
     /export function matchesPort\(/.test(dev)
       && !/portHint\b/.test(dev + panel + transport + multiPage)
       && /matchesPort\(device, p\.name\)/.test(panel)
       && /matchesPort\(d, n\)/.test(transport)
       && /matchesPort\(d, n\)/.test(multiPage),
     "the connected dot, the auto-open and the panel's own port guess must agree, or a "
     + "button lights up for a panel that then selects nothing. It is a LIST of hints "
     + "because the first-gen Boutiques enumerate as `Boutique`, not as the model");

  ok("only one panel opens per detection pass",
     /if \(!opened\) \{ setSynthPanel\(d\.id\); opened = true; \}/.test(multiPage)
       && /autoOpenedRef\.current\.add\(d\.id\);/.test(multiPage),
     "there is one panel slot. With the whole rig plugged in, three setSynthPanel calls in "
     + "a row just showed whichever device was last in the array; every one found is still "
     + "marked seen, so the others do not pop open later as ports re-enumerate");

  ok("forty dials are laid out as the unit's own front panel",
     /group\?: string;/.test(dev)
       && /const groups: \[string, MidiParam\[\]\]\[\] = \[\];/.test(panel)
       && /\{params\.map\(renderParam\)\}/.test(panel),
     "ten loose knobs is a TB-03; forty is a haystack. An ungrouped device still renders "
     + "as one unnamed row, which is what the TB-03 was before");

  ok("every synth ships sounds, not just settings",
     /export interface SynthPreset \{/.test(dev)
       && /name: "Deep Sub"/.test(dev) && /name: "Warm Pad"/.test(dev)
       && /function applyPreset\(/.test(panel)
       // No SH-01A preset may write CC 76 — the region between that device and its params.
       && !/76: \d/.test(dev.slice(dev.indexOf("export const SH_01A"), dev.indexOf('{ group: "LFO", label: "Rate", cc: 3'))),
     "the factory initials are a test tone: a VCA envelope with Sustain 0 and a short "
     + "Decay makes every note a blip, which is what the SH-01A sounded like out of the "
     + "box. A preset never writes the master tune (CC 76 here) — that belongs to the "
     + "key-following correction, and resetting it would detune the synth against the "
     + "track on every sound change");

  ok("a preset moves only the dials its sound needs",
     /setValues\(\(prev\) => \(\{ \.\.\.prev, \.\.\.preset\.values \}\)\)/.test(panel)
       && /for \(const \[cc, v\] of Object\.entries\(preset\.values\)\) send\(Number\(cc\), v\)/.test(panel),
     "sparse by design, and SENT as well as stored — the synth has no idea what is on "
     + "screen until something moves, which is the same reason Push all exists");

  ok("the outboard rides the state backup like everything else",
     /midiPanels\?: Record<string, Partial<PanelState>>;/.test(read("lib/multiExport.ts"))
       && /midiPanels: readAllPanels\(\),/.test(read("lib/multiExport.ts"))
       && /midiPatterns: readAllPatterns\(\),/.test(read("lib/multiExport.ts"))
       && /if \(data\.midiPanels\) writeAllPanels\(data\.midiPanels\);/.test(read("lib/multiExport.ts")),
     "none of these synths answer SysEx, so the app IS the patch — a backup that left the "
     + "panels out would lose a sound that cannot be read back off the hardware. Guarded "
     + "on presence for the same reason `versions` is: an older file carries neither, and "
     + "restoring an empty one would wipe what is there");

  ok("a named session carries the synth patches too",
     /midiPanels\?: Record<string, Partial<MidiPanelState>>;/.test(read("lib/multiSettings.ts"))
       && /saveNamedSession\(name, buildSessionSlots\(\), masterSettings, currentMidiState\(\)\)/.test(multiPage)
       && /if \(session\.midiPanels \|\| session\.midiPatterns\) \{/.test(multiPage),
     "a session is the rack as it sounded, and with no SysEx on any of these units the "
     + "patch exists nowhere else. Guarded on presence: a session saved before the "
     + "hardware existed has neither, and wiping live patches on it is unrecoverable");

  ok("...and the panels remount so the restored patch reaches the screen",
     /const \[midiEpoch, setMidiEpoch\] = useState\(0\);/.test(multiPage)
       && /setMidiEpoch\(\(n\) => n \+ 1\);/.test(multiPage)
       && /key=\{`\$\{d\.id\}:\$\{midiEpoch\}`\}/.test(multiPage),
     "a panel reads its stored state once, into a ref, because nothing else changes it "
     + "behind the panel's back. A session load does exactly that, so without the remount "
     + "the restored patch sits in storage while the screen and the synth keep the old one");

  ok("the panel store is not rewritten on every knob frame",
     /const t = window\.setTimeout\(\(\) => savePanel\(device\.id, panelStateRef\.current\), 300\);/.test(panel)
       && /savePanel\(device\.id, panelStateRef\.current\);\n\s*\}, \[device\.id, mountedAtEpoch\]\);/.test(panel),
     "`values` is a new object every knob frame, so this read, parsed, stringified and "
     + "wrote the whole store sixty times a second for the length of a drag. The unmount "
     + "flush is what makes debouncing safe — a patch lost by closing the page 200ms "
     + "after the last turn is not an acceptable trade");

  ok("silencing happens when the line stops, not when it is edited",
     /midiOut\.setSequencerRunning\(device\.id, false\);\n\s*midiOut\.allNotesOff\(portId\);/.test(panel)
       && !/for \(const t of pending\) window\.clearTimeout\(t\);\n\s*midiOut\.allNotesOff/.test(panel),
     "allNotesOff sat in the stepper's cleanup, which re-runs on every edit — so clicking "
     + "a cell cut the note that was sounding and writing a line while listening to it "
     + "stuttered on every change");

  ok("editing the line does not restart it",
     /\}, \[seqOn, enabled, portId, device\.id\]\);/.test(panel)
       && !/setSequencerRunning\(device\.id, false\);\n\s*for \(const t of pending\)/.test(panel),
     "holding the clock lived in the same effect as the stepper, whose deps include "
     + "`pattern` — so every Mood, cell or Speed click released the clock and took it "
     + "straight back, and taking it back zeroes the pulse counter. The line jumped to "
     + "step 1 on every edit. Hidden during Play All, where the transport holds the clock "
     + "too and the release does nothing");

  ok("a step division that does not fit the bar says so",
     /const wholeBeats = Number\.isInteger\(STEP_COUNT \/ pattern\.stepsPerBeat\);/
       .test(read("components/multi/MidiStepGrid.tsx"))
       && /walks against the track/.test(read("components/multi/MidiStepGrid.tsx")),
     "sixteen squares is 4 beats at 4 per beat and 1.33 at 12, so the triplet divisions "
     + "never line up with the bar and the line slides against the track forever. Worth "
     + "having on purpose; indistinguishable from a broken sequencer if unsaid");

  ok("Mood says when it has nothing to change",
     /const moodMatters = pattern\.steps\.some\(\(s\) => s\.on && s\.degree !== 1\);/
       .test(read("components/multi/MidiStepGrid.tsx"))
       && /this line is all root notes/.test(read("components/multi/MidiStepGrid.tsx")),
     "the root is 0 semitones in all six scales, so a line built only on degree 1 — Four, "
     + "Octaves, most of Drive — is identical in every mood. Correct, and indistinguishable "
     + "from a dead control: it was reported as one");

  ok("leaving the page stops the outboard too",
     /multiEngine\.dispose\(\);\n[\s\S]{0,400}?midiOut\.stop\(\);/.test(multiPage),
     "dispose() silenced the speakers and left the MIDI clock streaming at the last tempo "
     + "for as long as the tab stayed open — the rig kept playing after you had navigated "
     + "away from the page");

  ok("an import reaches the synth panels too",
     (multiPage.match(/setMidiEpoch\(\(n\) => n \+ 1\)/g) || []).length === 3,
     "three paths replace the panel store from outside — session load, the Import button "
     + "and the first-run restore from the server — and each needs the panels remounted "
     + "or the restored patch sits in storage behind a screen still showing the old one");

  ok("...and the outgoing panel does not write its old patch back over it",
     /export function panelStoreEpoch\(\)/.test(dev)
       && /panelStoreGeneration\+\+;/.test(dev)
       && /if \(panelStoreEpoch\(\) !== mountedAtEpoch\) return;/.test(panel),
     "a panel flushes its patch on unmount, and a restore unmounts it — so the flush ran "
     + "after the restore and undid it. Loading a session looked like it restored "
     + "everything except the synths");

  ok("the loaded sound and the loaded line both light up",
     /const activeSound = device\.presets\?\.find\(\(p\) =>/.test(panel)
       && !/setActiveSound/.test(panel)
       && /activeSound === p\.name/.test(panel)
       && /const activeStarter = STARTERS\.find\(/.test(read("components/multi/MidiStepGrid.tsx")),
     "Mood and Speed beside them already light, so a Sound and a Line that never did read "
     + "as buttons that had not worked. BOTH are matched by content rather than remembered "
     + "by name — a name in state is lost on reload, on a session load and on an import, so "
     + "the panel came back holding the patch with nothing lit, which reads as a preset "
     + "that did not save");

  ok("a switch reports the CC, not a position name it cannot know",
     /toggle: true, format: onOff/.test(block("SH_01A"))
       && /toggle: true, format: onOff/.test(block("JP_08"))
       && !/format: \(v\) =>/.test(block("SH_01A") + block("JP_08")),
     "Roland publishes the CC number and never which of the two positions is high. A "
     + "switch reading `-24dB` would be a guess wearing a fact's clothes");
}

section("13. expensive analysis is memoised");
{
  ok("estimateBpm results are cached", /WeakMap/.test(multiPage) && /sourceBpm/.test(multiPage),
     "~30ms per call; uncached it stalls every render");
}


section("14. Pulse — a pattern is data, not a gesture");
{
  const pulse = read("lib/pulse.ts");
  const generateSlots = read("lib/generateSlots.ts");

  // The whole reason this feature is allowed to exist alongside Chop: Chop cannot be
  // exported because the render reads knob values and knows nothing about presses. A
  // pattern is stored, so there is no excuse — and no second copy of the arithmetic.
  ok("live and export plan every step through the same helper",
     /export function planPulseStep\(/.test(pulse)
       && /planPulseStep\(\{/.test(engine)
       && /planPulseStep\(\{/.test(render),
     "two schedulers deriving the same note's time, level and slice independently is how "
     + "every bug in this area started: each formula correct on its own, the two surfaces "
     + "drifting apart. The engine schedules a horizon at a time off a clock and the render "
     + "plans the whole span up front, so the arithmetic cannot live in either of them");

  ok("steps are heard time and slices are file time",
     /pulseStepHeardSec/.test(engine)
       && /pulseStepFileSec/.test(engine)
       && /stepHeardSec: stepSec/.test(engine)
       && /stepFileSec: stepFile/.test(render),
     "a step is an event in the room, like a delay, so it divides the bar as HEARD; a slice "
     + "is a buffer offset, like Phase, so it is FILE time. Confusing them is wrong by "
     + "exactly the playback-rate factor and passes every per-function test");

  ok("one floor, not a gate depth beside a bed level",
     /bedLevel/.test(pulse) && !/\bdepth: number;.*gate/.test(pulse)
       && /mainLevel/.test(engine),
     "the bed under the hits and the level a gate step closes to are the same node and the "
     + "same question. Two dials for it left any pattern mixing both step types ambiguous "
     + "about which one owned mainGate");

  ok("the chop crossfade returns the main player to the bed, not to unity",
     /\[slot\.mainGate, toChop \? 0 : slot\.mainLevel\]/.test(engine),
     "hard-coding 1 on release would wipe the bed every time a chop ended on a pulsing slot");

  ok("Chop takes precedence over a running pattern",
     /if \(slot\.pulse\?\.on\) this\.releasePulseVoices\(slot, t\);/.test(engine)
       && /slot\.pulseNextStep = undefined;/.test(engine),
     "both re-trigger the same slot and Chop is answering a finger. Clearing pulseNextStep "
     + "on release is what makes the pattern rejoin on the grid instead of at the step it "
     + "was interrupted on");

  ok("steps are scheduled ahead, never fired from the timer",
     /PULSE_HORIZON/.test(engine) && /setInterval\(\(\) => this\.pulseTick\(\)/.test(engine)
       && /for \(let guard = 0; guard < \d+; guard\+\+\)/.test(engine),
     "a note placed where the event loop happened to be is audibly loose at sixteenths — "
     + "the same sloppy-timer-precise-timestamp trick midiOut.ts uses for MIDI clock. The "
     + "guard is for a backgrounded tab returning with an hour of steps owed");

  ok("every note is a one-shot source, capped, that disposes itself",
     /new Tone\.ToneBufferSource\(/.test(engine) && /new Tone\.ToneBufferSource\(/.test(render)
       && /onended: \(\) =>/.test(engine)
       && /if \(live\.length >= PULSE_VOICES\) return;/.test(engine)
       && !/voice\.player/.test(engine),
     "a reused Tone.Player carries a state timeline between notes: restarting one that is "
     + "still sounding has to cancel the old source, its stop and its envelope at exactly "
     + "the right times, and any one of those that did not take left a note playing on. "
     + "Nothing in the bookkeeping knew, so a slot accumulated voices until it was a dozen "
     + "copies of the track — clean for a few seconds, then noise, with the meter reading "
     + "+13dB from a source peaking at 0.45. A source that plays once has no state to get "
     + "wrong, and the cap bounds the worst case");

  ok("jitter is a seeded hash, not a random draw",
     /export function stepJitter/.test(pulse) && /seed: number/.test(pulse)
       && !/Math\.random\(\)/.test(fnBody(pulse, "export function planPulseStep") ?? ""),
     "re-rolled randomness makes the export differ from what was heard, which breaks "
     + "invariant 2. A hash needs no state, which matters because the two schedulers visit "
     + "the same steps in different orders");

  ok("patterns are copied per slot, never shared",
     /makePulse\(\{\s*\.\.\.d,\s*rotate: i \* spread,/.test(multiPage),
     "'one master figure rotated per voice' is what the generator DOES, not a structure to "
     + "keep in sync. A shared pattern object would need syncing, would orphan on removal, "
     + "and would stop a slot's figure being editable on its own");

  ok("the rack generator rotates, splits bands and clears the wash",
     /bandTiltFor\(i\)/.test(multiPage) && /Pulse Rack/.test(transport)
       && /grit: 0,/.test(multiPage) && /bassBoost: 0,/.test(multiPage)
       && /reverbDecay: Math\.min\(e\.slot\.effects\.reverbDecay, [\d.]+\)/.test(multiPage)
       && /reverbWet: Math\.min\(e\.slot\.effects\.reverbWet, [\d.]+\)/.test(multiPage)
       && /const gain = Math\.min\(e\.slot\.gain, \d+\);/.test(multiPage)
       && /PULSE_BUS_TRIM/.test(read("lib/pulse.ts")),
     "the same figure on every voice at the same offset is a flam, and three voices of "
     + "similar material in one band is the mud this music lives or dies by. Generate's "
     + "screw pass puts a long reverb, grit and a bass boost on every slot — right for a "
     + "slowed rack, fatal to a pulse, and taming it HERE keeps the two features from "
     + "negotiating over the same knobs");

  ok("Pulse Rack is its own pipeline, not Generate plus cleanup",
     /async function handlePulseRack\(\)/.test(multiPage)
       && /buildPulseSlots\(stemsLibrary, metas, viabilityMapRef\.current/.test(multiPage)
       && /const want = pendingPulseRef\.current;/.test(multiPage)
       && /await handleComputeSuggestions\(\);\n        if \(suggestionsRef\.current\.length > 0\) await handlePickSuggestion\(0\);/.test(multiPage)
       && /> MAX_PULSE_LOOP_SEC\) tooLong\.push\(e\.slot\.id\);/.test(multiPage)
       && /for \(const id of tooLong\) autoLoopSlot\(id\);/.test(multiPage)
       && /pendingPulseRef = useRef<string\[\] \| null>/.test(multiPage),
     "a pattern over a four-minute region is a wash with holes in it, so SOMETHING has to "
     + "pick the loops: Suggest does, and the pulse voicing runs after it so the tone it "
     + "writes is overwritten rather than undone. "
     + "chaining it onto Generate meant inheriting the screw pass — a long reverb, grit and a "
     + "bass boost on every slot — and then undoing most of it. Ids rather than a boolean "
     + "for the same reason Generate uses ids: a boolean fires against the previous rack");

  ok("the pulse picker prefers stems with attacks in them",
     /export function transientDensity/.test(loopSnap)
       && /function densityPenalty/.test(generateSlots)
       && /preferDense \? densityPenalty\(cand\) : 0/.test(generateSlots)
       && /stemTransients/.test(read("lib/trackMetaCache.ts")),
     "a pattern on a stem with no attacks is a tremolo on a drone, and no amount of key and "
     + "tempo agreement rescues it. findHits rather than a new detector, so the app has one "
     + "opinion about what a hit is");

  ok("a record measured before density existed counts as incomplete",
     /meta\?\.stemTransients\?\.\[stem\] !== undefined/.test(read("lib/analyzeLibrary.ts"))
       && /needsDensity/.test(multiPage),
     "the whole library was swept before this field existed, so gating the sweep on the BPM "
     + "alone would report every stem as done while Pulse had nothing to rank on — the same "
     + "trap the key-without-BPM records fell into");

  ok("speed is a rate multiplier, not the grid",
     /export const PULSE_RATES/.test(pulse)
       && /export function stepFileSeconds/.test(pulse)
       && /stepFileSeconds\(bar, pulse\)/.test(engine)
       && /stepFileSeconds\(barFile, pulse\)/.test(render),
     "changing steps-per-bar re-spreads the SAME hit count over a finer grid, so it sounds "
     + "identical and reads as a dead control. The rate divides the step itself, in both "
     + "time domains at once — divide only the heard one and the figure skips, because its "
     + "slices still advance at the old speed");

  ok("the trim falls as the pattern gets busier",
     /export function busTrimFor/.test(pulse)
       && /return PULSE_BUS_TRIM \/ overlap;/.test(pulse)
       && /new Tone\.Limiter\(PULSE_CEILING_DB\)/.test(engine)
       && /new Tone\.Limiter\(PULSE_CEILING_DB\)/.test(render)
       && /busGainFor\(slot\.pulse, this\.pulseStepHeardSec\(slot\)/.test(engine)
       && /busGainFor\(pulse, stepHeard, src\)/.test(render)
       && /export function bufferPeak/.test(pulse),
     "a fixed trim is right at exactly one density: sixty-four hits a second is twenty "
     + "voices summing into the same reverb, and the tail distorts long before the dry "
     + "signal does. Square root because voices sum incoherently");

  ok("nothing delays a stem's entry — Play All means play",
     /Entry delays are not honoured/.test(pulse)
       && !/if \(bar < pulse\.enterAtBar\) return null;/.test(pulse),
     "a stem silent for twenty seconds after the transport starts cannot be told apart from "
     + "a broken Play All, and the arrangement value never came close to paying for that");

  ok("voices slide and breathe rather than repeating exactly",
     /const drifted = i \* stepHeardSec \+ walk;/.test(pulse)
       && /% patternSec\) \+ patternSec\) % patternSec/.test(pulse)
       && /export function breatheLevel/.test(pulse)
       && /export const PULSE_CELL_BEATS/.test(pulse)
       && /function setCellBeats/.test(slotStrip)
       && /offsetBars: i \* 5/.test(multiPage),
     "a pattern on its own repeats exactly, forever. Drift accumulates with the bar count "
     + "so the figure walks, and WRAPS into one pattern length so it comes back rather than "
     + "growing forever — unwrapped it is a tempo ratio, so an hour at 3% schedules notes "
     + "two minutes out, or two minutes into the past where they all clamp to now; odd cell lengths slide against each other with "
     + "no stretch and no pitch change, which the 3:4 tempo relation cannot do; the swell is "
     + "the long pulse those records are mostly made of. Entry delays are stored but NOT "
     + "honoured: at slowed tempos a bar is six seconds, so a staggered entry is a stem "
     + "sitting silent after Play All, which is indistinguishable from a broken transport");

  ok("a slice is transposed by octaves and fifths, never by a scale step",
     /export function makeFigure/.test(pulse) && /export function makeMelody/.test(pulse)
       && /const DEGREE_SHIFTS = \[0, 12, -12, 7, -5/.test(pulse)
       && !/MINOR_PENT/.test(pulse)
       && /stepJitter\(pulse\.seed/.test(pulse),
     "a scale is right for single notes, which is what the hardware sequencer plays "
     + "(invariant 38). A slice is not a note: it is already a chord in the track's key, so "
     + "moving it a scale step makes it a DIFFERENT chord — a C major slice up three "
     + "semitones is E flat major, dissonant against the other stems and against the slices "
     + "either side of it. It was dissonant even soloed, which is what gave it away. Both "
     + "generators stay seeded off the pattern, so an export matches what played");

  ok("the per-slot Pulse button matches before it patterns",
     /if \(hasReference && !isReference && !isMatched\) onMatch\(\);/.test(slotStrip)
       && /if \(hasTempoAnchor && !isTempoAnchor\) onTempoMatch\(\);/.test(slotStrip),
     "a pattern is steps of the ANCHOR's bar, so one on an unmatched stem is a figure "
     + "counted in a bar that stem does not play — heard as the pulse being out of time, "
     + "fixable only by two other buttons nobody mentioned. Keys before tempos, as always");

  ok("the driver presses Pulse Rack and exports the result",
     /await attempt\("pulse"/.test(readDriver()) && /pulseRotations/.test(readDriver()),
     "npm test never runs the app. A pattern that plays fine live and exports as a drone is "
     + "the one failure that makes the feature pointless, and only a rendered file proves "
     + "otherwise — so the pulse step runs before the export step on purpose");

  ok("the lane draws the pattern as it SOUNDS",
     /rotatedSteps\(slot\.pulse\.steps, slot\.pulse\.rotate\)/.test(slotStrip),
     "drawing the unrotated steps makes the rotate buttons look like they do nothing");
}

console.log(`\n${checks - fails}/${checks} checks passed`);
if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
