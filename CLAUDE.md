# Vandelay — context for Claude

Personal-use "slowed + reverb" web app. Four routes: **`/`** (multi-slot stem layering with dub effects), **`/single`** (single track), **`/mix`** (multi-track + drums), **`/stems`** (demucs stem separation). Legacy `/multi` redirects to `/`, preserving `?slots=`.

**User-facing behavior** (features, defaults, export options): see `README.md`.  
**Implementation details** (limits, keys, presets): read the source — don't trust hardcoded values in this file.  
**What the music is supposed to sound like** (why these features exist, and what is still
unbuilt): see `docs/aesthetic.md`. Read it before proposing a feature — it is the
yardstick for whether one belongs here. Two areas have their own design docs:
`docs/idm-mode.md` (the chroma scanner and its scale scoring — **built**; re-rooting and
DROWN — not; cents detune is cut there, with the reason) and
`docs/under-beat.md` (the minimal groove layer, and why it is scheduled last).

**IDM mode** is the `NORMAL | IDM` switch in the multi transport, off by default and
persisted. On, `rankLoops` adds four terms from `web/src/lib/chroma.ts` — stillness and pull
ask whether the harmony *goes* anywhere, colour and withheld ask what it *is*, and the
**STILL ←→ ALIEN** slider beside the switch sets the balance between the two halves
(`idmWeights`, persisted; its midpoint reproduces the constants it replaced). It governs Suggest, Generate and Pulse
Rack, which tint with the switch; off is today's ranking byte for byte. Every number in that
file was forced by a measurement or a defect — read its header before changing one.

## Working in this repo

Four rules that are about this app, not about taste. Each one cost real time when ignored.

1. **Confirm before writing any file.** The dev server runs continuously and the user works
   in the browser. Any save triggers Vite HMR, which reloads the page and destroys the live
   session — loaded slots, decoded `AudioBuffer`s (in-memory only, never persisted) and
   unsaved knob positions. Recovering means re-downloading and re-separating tracks, which
   takes minutes. Reading, searching and hitting the API are free and trigger nothing. Say
   what you intend to change, wait for a go-ahead, and batch pending edits into one save.
2. **The user owns the dev server.** Do not start one — check whether `:5173` / `:5174` are
   already up and use those. A stray `vite` grabbing `[::1]:5174` shadows the API, and audio
   fetches then return HTML. If you did start something, take it down when you are finished.
3. **`multi-state.json` is live session data, not code.** It is tracked, so it shows up in
   every `git status` — never stage or review it without asking. Back it up before running
   anything that drives the app in a browser: a headless profile has empty localStorage and
   the app writes a backup on unmount, which can overwrite the real one.
4. **One number per control.** Every knob displays exactly its own value — no derived,
   combined or "total" readouts (printing speed x pitch x master on the Speed knob was tried
   twice and rejected both times; a number that disagrees with the dial beside it reads as a
   broken app). Where a hidden interaction matters, state it under the control that *causes*
   it, not the one it affects. Same rule for labels: name the outcome the user hears, never
   the mechanism — "auto", ratio notation (`3:4`) and musician's jargon ("half time") were
   all rejected for exactly that.

## Stack

npm workspaces: **`/web`** (Vite, React, TS, react-router, Zustand, Tailwind, Wavesurfer, Tone.js) and **`/server`** (Express, yt-dlp, ffmpeg-static). Node version in `.nvmrc`.

**No React StrictMode** — removed from `web/src/main.tsx` because audio engine singletons can't survive the dev double-mount cycle. Do not re-add it.

## Architecture

### Server role

YouTube URLs → cached WAV on disk + `history.json` index. Browser fetches bytes via `/api/audio/*`. Local uploads never hit the server. Duration cap and extract pipeline live in `server/src/lib/extract.ts`.

### Browser role

Decode → `AudioBuffer` → real-time Tone.js playback. Offline export via `Tone.Offline`. Same effect math should drive **live playback and export** — use shared helpers (`playbackRateForEffects`, `effectiveEffects` / `appliedAudioEffects`, etc.) rather than duplicating logic in UI.

### Routing & state

- **`?v=` is the source of truth** for which tracks are loaded. Single: one id. Mix: comma-separated ids.
- Each page has a **URL→store reconciler** (`useEffect` on `?v=`): load missing ids, remove extras. UI actions **navigate**; they don't write the store directly. No two-way URL sync.
- **Zustand**: `useStore` (single), `useMixStore` (mix). Mix **persists per-id settings** to localStorage but **not** the active track list (session-only; avoids hydration races).

### Persistence (four layers)

| Layer | What | Where to look |
| --- | --- | --- |
| Server disk | YouTube WAV cache, server history index | `server/cache/`, `server/history.json` |
| Server disk (multi) | Full multi state snapshot (gitignored JSON) | `multi-state.json` at repo root via `GET/POST /api/multi-state` |
| IndexedDB | Raw audio bytes, track metadata (Recent) | `audioCache.ts`, `trackMetaCache.ts` |
| localStorage | Per-track settings, presets, both anchors, master speed, active session name | `settings.ts`, `mixSettings.ts`, `*Presets.ts`, `multiSettings.ts` |

Decoded `AudioBuffer`s are **in-memory only** (per session). WAV bytes and metadata survive reloads; buffers don't.

### Audio engines (singletons)

| Engine | Scope | Graph sketch |
| --- | --- | --- |
| `engine` | Single track | `Player → Distortion → EQ → Delay → Reverb → Gain → destination` |
| `mixEngine` | Per audio strip | Same chain → `Volume → PauseGain → master` |
| `drumEngine` | Drums | Synths → separate kick/hat effect chains → master |
| `multiEngine` | Per slot | `Player → Drive → Distortion → Makeup → EqLo → EqMid → EqHi → Bass → TapeDelay → DualReverb → Gain → Volume → master → Limiter → destination` (+ parallel: `throwSend → throwFilter → throwDelay → throwReverb → master`) |

Loop regions are managed in engine code, not via the player's native loop points. Pitch/speed go through **`playbackRateForEffects`** on `Tone.Player`.

**Multi engine specifics**: each slot has independent playback position tracking (`startedAt` + `startOffset`). All timing uses `Tone.now()` — never mix with raw `AudioContext.currentTime`. Position formula: `loopStart + ((offsetInLoop + elapsed) % loopDur + loopDur) % loopDur` (positive modulo required). `play()`/`stop()` skip already-playing/paused slots so Play All / Pause All respect individual slot states.

**Slot sweep filter vs throw filter**: `EffectsState.sweepFreq` / `sweepRes` is the per-slot
resonant lowpass (the Freq/Res dials, 30Hz–20k, pre-delay so echoes carry the sweep).
`ThrowSettings.filterFreq` / `filterSweep` is a *different* filter on the throw send (80–8k,
default 700). Both dials are labelled Freq; they were both named `filterFreq` until the
collision made a grep in this area ambiguous. `sanitizeEffects` still reads the old
`filterFreq`/`filterQ` once, so a slot saved before the rename keeps its sweep.

**Multi effects**: `TapeDelay` (in `tapeDelay.ts`) stands in for `FeedbackDelay` in the multi chain. It kept its name from the RE-201 emulation it used to be — a feedback lowpass, saturation and a wow LFO, all driven by the S.ECHO knob — and is now a plain feedback delay, because removing that knob left those three nodes permanently transparent in every slot. **3-band EQ** (`eqLo/eqMid/eqHi`) sits pre-delay so echoes inherit the EQ'd tone. **Throw** (`throwSend → throwFilter → throwDelay → throwReverb → master`) is a momentary gated send per slot; throw character (delay + reverb settings) is global via `ThrowSettings` in `MultiMasterSettings`. The throw filter adds an env-swept resonant lowpass on the echoes.

**Lazy graph build**: audio context needs a user gesture. URL loads decode the buffer first; Tone graph builds on first Play (`ensureGraph` / `playAll`). **Re-apply settings after graph rebuild** (track switch, `engine.load`) or the chain stays at factory defaults.

**Multi pitch/speed**: `slotPlaybackRate(slot)` computes the Tone.Player `playbackRate`. When `linkPitch: true`, only `speed` drives rate; `pitch` is ignored. When `linkPitch: false`, rate = `speed * 2^(pitch/12)`. Octave shift buttons force `linkPitch: false` so pitch changes are audible.

**Loop bounds clamping**: `multiEngine.addSlot` clamps `loopStart/loopEnd` against the actual buffer duration before setting them on the Tone Player. This is the authoritative clamp — upstream code in `MultiPage` also clamps but the engine is the safety net.

### Key detection + auto-match (multi)

- **The worker must stub `document` before importing Essentia.** Emscripten probes for
  `importScripts` to detect a worker; a *module* worker has no such function, so it decides
  it is on a page and reads `document.currentScript` — which a worker has no more than the
  other. It threw on load, a bare `catch` ate the error, and every analysis returned
  `{key: null, bpm: undefined}` in ~50ms. Key and tempo matching therefore did nothing at
  all, silently, across 131 saved slots. `{ currentScript: null }` is enough; `locateFile`
  supplies the wasm path. Do not "fix" this by making it a classic worker — see invariant 27.
- **Essentia.js** runs in a **Web Worker** (`audioAnalysisWorker.ts`) — offloaded to avoid blocking the audio thread. `audioAnalysis.ts` manages the worker singleton and routes requests/responses via a pending-callback map. WASM loads once in the worker; subsequent calls reuse it. Results cached in `trackMetaCache` (`detectedKey`, `detectedBpm`). Detection is skipped if already cached (`detectedKey !== undefined`). `null` = ran and failed/low confidence.
- **Tempo detection runs on a 60s slice, not the whole file.** `RhythmExtractor2013` in its
  default multifeature mode exhausted the WASM heap on a multi-minute stem and threw; the
  throw went into a bare `catch {}`, so for a long time *every* BPM in the app was silently
  the rough `estimateBpm()` onset fallback while keys worked fine. The worker now slices,
  falls back to `PercivalBpmEstimator`, and logs the reason. A cached record holding a key
  but no BPM counts as incomplete so old tracks heal on load.
- **Pinning a tempo anchor re-measures its tempo from that slot's loop** (`redetectAnchorTempo`
  in `MultiPage.tsx`, via `redetectFromLoop` → `analyzeRegion`). Load-time detection reads the middle of the
  file, which guesses where the beat lives; by the time a slot is pinned, the loop has been
  chosen deliberately. Only on pinning — the anchor's BPM is the grid the whole rack sits on,
  so re-measuring it on every loop drag would restretch every slave mid-session. A short loop
  grows a ≥20s window around its centre rather than failing; a failed detection keeps the
  existing value.
- **Confidence threshold**: < 0.5 → show `?` badge, treat as no key for auto-match.
- **Keys fold to their relative major before comparing** (`rootSemitone`). A minor → C, so
  A minor and C major come out identical and need no shift — they are the same notes. This
  replaced reading the letter alone, which made that pair look 9 semitones apart and shifted
  the minor stem into C minor against a C major reference. Roughly half of all pairs are a
  major against a minor, so about half of every key match was wrong that way. Same fold
  Camelot / Open Key wheels use.
- **A `?` key is no key.** Essentia marks a low-confidence detection with a trailing `?`;
  `rootSemitone` returns null for it, so a guess cannot drive a pitch shift. Documented long
  before it was implemented.
- **The shift takes the shortest way round the circle**, wrapped into `[-6, +6]` — an
  11-semitone drop to reach a note one semitone up is nearly an octave of artefacts, and
  with `linkPitch` on it drags speed with it. `computeIsMatched` compares modulo 12, so the
  badge is unaffected.
- **Auto-match on load**: if a reference slot is pinned, incoming slot gets `speed` + `linkPitch` copied from reference, and `pitch` offset by `refSem - tgtSem`. If either side has no detected key, speed/linkPitch are still copied and the slot takes the **anchor's own pitch** — not 0. Zero was only ever right because the anchor was always at 0 too; once Generate can transpose the anchor, 0 means "several semitones away from the rest of the rack", and a drum stem never detects a key, so it is the likeliest slot to land there.
- **`computeIsMatched`**: slot is considered matched if speed matches reference and pitch is within any octave multiple (multiples of 12) of the auto-match target. This keeps the MATCHED badge visible after octave shifts.
- **Anchor persistence**: reference slot saved to localStorage (`loadAnchorKey`/`saveAnchorKey`). Restored synchronously at the top of the URL reconciler effect (before any `await`) so all async slot loads see it. Named sessions restore reference via `pendingReferenceIdRef` instead.

### Tempo matching + time stretch (multi)

Separate from key matching and deliberately orthogonal to it: **key matching moves pitch, tempo matching moves time**, so both apply to the same slot without fighting.

- **Order matters, and only one direction works**: key matching copies the key anchor's
  **Speed** onto every slave, and tempo matching *reads* Speed to derive the heard BPM. So
  keys-then-tempos holds and tempos-then-keys leaves every slave stale. `⚓ Lock All` exists
  to remove the choice; the transport used to list the two buttons in the wrong order.
- **Tempo anchor** is a second, independent anchor (`tempoAnchorId`, persisted via `loadTempoAnchorKey`/`saveTempoAnchorKey`, and on session slots as `isTempoAnchor`). Pinning a stretched slot as the anchor resets it to its own tempo — the anchor defines the grid, so it must play unstretched.
- **Stretch** (`stretchBuffer.ts`, SoundTouch) rebuilds the buffer at a new length without changing pitch. `slot.stretch` is the ratio; 1 = source. Always computed from `entry.sourceBuffer` (the untouched decode) so repeated adjustments never compound. SoundTouch holds a window internally, so the source is padded with silence and the result trimmed to `expectedFrames`.
- **`multiEngine.swapBuffer(id, buffer, ratio)`** installs a stretched buffer and rescales loop bounds *and* playhead by the same ratio. `ratio` is relative to what the engine currently holds, not to the source.
- **Match Tempos** = stretch every non-anchor slot to the anchor's BPM, then `quantizeAllToAnchorGrid()` rounds every loop (anchor included) to whole bars of the anchor's grid. Rate alone still drifts: a 3.8-bar loop and a 4-bar loop pull apart every pass however well their tempos agree. The per-slot Match Tempo button runs the same two steps via `quantizeAllToAnchorGrid(slotId)`.
- **Effective (heard) tempo**: `anchorEffectiveBpm = rawBpm × rate / stretch`, where `rate` folds in Speed, pitch-when-unlinked, and master speed. This — not the raw detected BPM — is what slaves match to and what the delay grid uses. Riding the anchor's Speed knob changes it, which is why that now marks slaves stale.
- **Tempo relation** (`slot.tempoRelation`, persisted): the slot's tempo as a multiple of the anchor's heard tempo — `TEMPO_RELATIONS` in `loopSnap.ts` is the ladder, ordered slow→fast: `Slower 4× / 2× / a bit (¾)` · `Same as anchor` · `Faster a bit (1⅓) / 2× / 4×`. Labels lead with the direction and carry the resulting BPM; ratio notation (`3:4`) and musician's terms (`half time`) were both tried and both make you stop and decode. **`tempoRelation` undefined means "auto", which is NOT the same as `1`** — a stored 1 reads as "always play at the anchor's tempo" and suppresses the octave fold, so a ratio of 1.86 that should fold to 0.93 ships as 1.86 (audibly double speed). `effectiveRelation` on the entry is the resolved value for display; only `tempoRelation` persists, and **it is re-derived after a reload, never stored**. An auto-matched slot comes back with `tempoRelation` undefined and so with `effectiveRelation` 1, while its restored stretch plays it at whatever Auto picked — a slot running at 4x labelled itself `Tempo Matched` with the tick on `Same as anchor`, and quantize read the same 1 when deciding whether the relation was grid-safe. An effect on `[autoRelations, tempoOnGrid]` re-resolves it once the anchor's tempo is known, returning the same array when nothing moved so it cannot re-run through its own dependencies. Persisting it instead would put a second relation field through `saveSlotSettings`, which is how the stored-1 bug above got in. It is gated on `tempoOnGrid`: on an unmatched slot Auto's pick is a proposal, not what is playing. Auto is what Match Tempos picks; a select beside the tempo button chooses it directly (arrows were tried and read as a mystery — you cannot see the next value, and half the ladder is polymetric). This exists because beat detection routinely lands on the wrong multiple — it is the ÷2/×2 button every DJ tool ships. A stepped slot keeps its relation across re-matches and re-locks; stale detection compares against the *chosen* relation, so half-time is not instantly dragged back to `1:1`. `gridSafe` marks the relations whose bar stays a whole multiple of the anchor's. `3:4` and `4:3` are polymetric, so `quantizeAllToAnchorGrid` **skips them** (`isGridSafeRelation`) and names them in the grid chip as `off-grid by choice` — rounding a slot to a bar it does not share produces a loop that is not a whole number of *its* bars and never repeats cleanly.
- **Stale detection**: `staleTempoIds` compares each stretched slot's ratio against what the anchor's *current* BPM implies. Mismatch → amber `↻ Re-lock Tempo`. Shares `tempoStretchRatio()` with the stretch itself so the two cannot disagree.
- **Re-match**: the transport shows `↻ Re-match N` only while slots are stale, and re-stretches just those (unlike Match Tempos, which rebuilds every slot). An `auto-match on/off` toggle, persisted, does it automatically 600ms after the anchor settles — debounced because dragging a knob would otherwise fire a cascade of buffer rebuilds per frame.
- **Phase** (`slot.phase`) is a pure *playhead* offset — it shifts **when** a slot lands against the anchor by a fraction of the anchor's bar, and never touches the loop bounds. The engine owns one implementation (`phaseOffsetFor`), exposed as `startPositionFor()` / `setPhaseBarSec()`; `applyPhase` in `SlotStrip` moves by the *difference* from the current phase via `multiEngine.nudgeSlot`.
- **Move** is the counterpart: it slides the loop **region** by ¼ bar at a time, length unchanged — so Move changes *what* is looped, Phase changes *when* it lands. It carries the playhead with the region (`updateSlot` preserves absolute position, so a bare bounds change would strand it).
- **`estimateBpm()`** (`loopSnap.ts`) measures tempo by onset autocorrelation when Essentia has no cached BPM. Costs ~30ms on a 3-minute stem, so results are memoised per buffer in a `WeakMap` (`sourceBpm`) — never call it in a render path.

### Export

- Single: `render.ts` + `encodeExport.ts`
- Mix: `renderMix.ts` + `encodeExport.ts` (respects pause/mute/effects-bypass the same way live audition should)
- Multi: `renderMulti.ts` + `encodeExport.ts` (master loop length × loop count; respects mute/solo/effects per slot)
- Format/quality options: `exportOptions.ts`

### Where code lives

```
server/src/          API routes, yt-dlp/ffmpeg extract, server history, stems library
  routes/multiState.ts  GET/POST /api/multi-state — reads/writes multi-state.json at repo root
web/src/
  main.tsx           Entry point — no StrictMode
  pages/             Route shells + URL reconcilers
  store.ts           Single state, EFFECTS_LIMITS, effect sanitization/bypass
  mixStore.ts        Mix state
  audio/             Engines, offline render, encode
    multiEngine.ts  Per-slot playback engine (independent position tracking, effects, throw)
    multiChain.ts   Multi effects chain factory (live + offline); TapeDelay wiring, 3-band EQ, Phaser, Chorus
    tapeDelay.ts     TapeDelay class — feedback delay (the tape character went with S.ECHO)
    stretchBuffer.ts SoundTouch offline time stretch — length without pitch; pads then trims to flush the tail
    multiRecorder.ts Raw float capture of the master node — live takes, encoded via encodeExport
    renderMulti.ts  Offline render for / (multi) export
    graph.ts         Shared effects chain (Distortion → EQ → Delay → Reverb → Gain)
  workers/
    audioAnalysisWorker.ts  Essentia WASM runs here (key + BPM extraction off main thread)
    reverbSlot.ts    DualReverb nodes + synthesizeSpringImpulse + createOfflineEqChain (single/mix)
  components/        UI (mix/ subfolder for mixer, multi/ subfolder for multi)
    multi/
      SlotStrip.tsx       Per-slot UI (waveform, knobs, presets, play/pause/rewind, THROW button, key badge, octave shift, MATCHED badge)
      SlotStrip: one tempo dropdown — the relation ladder, each row carrying the delay whose
                          pulse both beat grids divide (`lockingDelays()` in loopSnap.ts, marked
                          ⚡). Picking a row sets the relation always, and the delay **only if
                          the delay is already on a division** — the same rule the delay re-sync
                          uses, so an x2 correction never costs you a hand-dialed delay. Phase is
                          left alone deliberately. This was two adjacent dropdowns over the same
                          seven relations; merged, because with the list closed nothing
                          distinguished them.
      SlotPicker.tsx      Inline track+stem picker panel (YouTube URL input above search; youtu.be short-link parsing)
      MultiTransport.tsx Transport bar: Sessions dropdown · Play All · Rewind All · Throw (floating panel) · Match All · Export (floating panel) · Clear
  lib/               Loaders, caches, persistence, format helpers, presets
    multiSettings.ts    MultiSlot/Session types, per-slot localStorage CRUD, named sessions, anchor key, throw settings
    multiExport.ts      MultiExportFile type, buildExport/saveExportToServer/loadExportFromServer/applyImport — full state backup to server
    vibePresets.ts       DEAD CODE — zero importers. GENRE_PRESETS, STEM_AUTO_PRESETS,
                         randomizeEffects(), RANDOMIZE_RANGES. Nothing in the app reads this
                         file; kept only because the recipe values are useful reference.
                         Do not build on it.
    generateSlots.ts      buildGenerateSlots() — picks THREE stems that fit, scored on cached key + BPM from
                         trackMetaCache using Suggest's own keyDistance/stretchCost. Replaced randomCombinator,
                         which shuffled. Picking is metadata-only (a library-wide search cannot decode); the
                         rack is then set up by the normal Suggest path once the buffers exist.
    pulse.ts             Pulse patterns + every pure function over them — euclid(), rotatedSteps(),
                         planPulseStep() (the ONE step planner live playback and the offline
                         render share), bandTiltFor(), stepJitter(), sanitizePulse()
    audioAnalysis.ts     Web Worker manager for Essentia — analyzeAudio(), rootSemitone(), preloadEssentia()
    loopSnap.ts          snapLoop(), quantizeToGrid(), phaseShiftLoop(), estimateBpm(), DELAY_DIVISIONS, PHASE_DIVISIONS, TEMPO_RELATIONS + autoTempoRelation()/stretchForRelation()/stepTempoRelation()
    trackMetaCache.ts    IndexedDB track metadata including detectedKey/detectedBpm
```

## Multi UI layout (current)

**Transport bar** (top): `Session <name>` button (names the active session; falls back to `Sessions (N)`) · `▶ Play All` / `⏸ Pause All` (+ `Fade` half) · `⏮` (Rewind All) · `● Rec` · master speed slider · `✨ Suggest` (floating panel: ranked whole-rack proposals, saved versions, undo) · `⚓ Match All` (keys then tempos — the order that holds; the two below are the single-dimension fallbacks) · `↻ Match Keys` · `↻ Match Tempos` (with an inline result chip after quantizing) · `↻ Re-match N` (only while slots are stale) · `auto-match on/off` · `↓ Export` (floating panel) · `✦ Generate` · `↯ Pulse Rack` · `↯ Throw` (floating panel)

The π home link at the far left empties the rack — it navigates to a bare `/`, and the reconciler unloads every slot while an effect clears the session label. A separate `Clear` button did exactly this and was removed as a duplicate.

**Per-slot (SlotStrip)**:
- Header row: key badge (`C# min`, BPM on hover, `?` if unknown) · tempo anchor button (`⚓ Tempo Anchor` / `Set Tempo Anchor` / `Tempo 1:1 ↻` / `↻ Re-lock Tempo`) · tempo dropdown (`↻ Tempo — change…` / `⚡ Sweet spot — change…`; relation + its locking delay, non-anchor slots only) · key anchor button (`⚓ Key Anchor` / `Set Key Anchor` / `Key Matched ↻` / `Match Key`) · semitone interval group (`1 7 12` + `▼▲`) · `⇥ Snap` · `Move ◀ 1/4 | 1/4 ▶` · stem/track label · track title · remove (✕)
- Knob row 1 (timing + pitch): Pitch (+ `Link`) · Speed (+ `master: on/off`) · Stretch · Phase (`0 1/8 1/4 1/3 3/8 1/2 2/3 3/4`)
- Knob row 2 (level + tone): Gain · Reverb · Decay · Delay · D.Time · D.Feedbk · Bass · Grit · Phaser · Chorus
- Waveform with loop region handles
- Footer: Play/Pause · Rewind · Throw · Chop · `↯ Pulse` · Screw · Reset / Presets (name · 💾 · [spacer] · ✕)
- Pulse lane (only on slots with a pattern, under the waveform): Euclidean hit count · rotate ◀▶ · steps/bar · step cells (click toggles, alt-click switches hit/gate) · Bed · Tail

`S.Echo` and `B.Knob` are gone — see the gotcha below. `+ GENRE` was removed from the transport.

**SlotPicker panel**: YouTube URL input (top) → Add button · Search input · Track list with stem buttons (Drums / Bass / Vocals / Other / Full track)

## Multi URL format

```
?slots=trackId:stemName,trackId:stemName,...
?slots=trackId,...          ← bare trackId = full track slot (stemName = null)
```

Slot IDs are UUIDs generated at runtime, not derived from trackId+stemName. Parser: token with colon = stem slot; bare token = full track. Full track audio loaded from `/api/audio/{trackId}` (shared cache with single/mix pages).

## Generate (was Conjure, before that Random)

Two halves, deliberately separate. **Picking** runs on cached metadata only
(`getAllTrackMeta` → `buildGenerateSlots`), because a library-wide search cannot decode
hundreds of stems; it scores key distance and stretch cost with Suggest's own helpers so the
pick and the ranking that follows cannot disagree, and takes one drums, one bass and one of
vocals/other from three different records. **Setup** waits for the decode (an effect on
`entries`, not an await — the slots load in the URL reconciler) and then goes through
`handleComputeSuggestions` + `handlePickSuggestion(0)`, so a generated rack lands in exactly
the state a hand-picked suggestion does: same undo snapshot, same note, and the panel can
step through the rest of the ranking.

The seed is random, the partners are not: it starts from a random drum stem and chooses the
best fit for *it*, so pressing twice gives a different rack without giving a worse one.

No key anchor is pre-pinned — Suggest chooses both anchors, and seeding one only constrained
the ranking about to run. That was the old Random behaviour.

## Testing

`npm test` from `/web` runs both suites. **Run it after any change to multi**, and add to it
rather than relying on the prose below — documentation drifts, these do not.

### `surfaceCoverage.test.mjs` — the checklist, enforced

Reads the actual source and fails when a slot property is missing from a surface that must
carry it. This is the real checklist; the table further down is a human-readable summary of
what it already enforces.

It holds a `PROPERTIES` table naming every persisted slot property and which surfaces it has
to reach — session snapshot, `MultiSlotSavedSettings`, every `saveSlotSettings` call site,
the engine, the offline render. **Adding a property means adding a row.** An exemption is
allowed but must carry a written reason, so "this one doesn't need to reach the engine" can
never be a silent omission.

It also pins the mistakes that have actually recurred: live and export rate math being
character-identical, the three tempo domains staying distinct, transport re-anchor paths not
subtracting an offset from `loopStart`, Phase calling `nudgeSlot` so it is audible before the
loop wraps, Phase and Move working on the **anchor** and not only on slaves (regressed
twice), and octave folding using `round(log2())` rather than a hand-picked band.

On its first run it found four real bugs: every `saveSlotSettings` call site was dropping
`bypassMasterSpeed` and `pitchInterval`.

### `rackSync.test.mjs` — the playback simulation

Models a five-slot rack with mixed speeds, stretches, phases and master speed through the
full Match Tempos pipeline, then asserts on what a listener would notice: whole-bar loops in
*heard* time, zero drift over 256 bars, equal delay divisions across slots, phase landing
where it claims, idempotent matching, gapless export tiling, offsets surviving save/reload.

Why it exists: every bug in this area came from a function that was individually correct but
used the wrong **time domain**. Per-function tests all passed while the feature was wrong.
Only a whole-system model catches that — it found the non-idempotent phase bug on its first
run.

### `.claude/skills/run/drive.mjs` — the only check that runs the real app

`npm test` never executes the app. The driver launches it in headless Chromium and drives
the transport, Phase, Move, mute/unmute and Match Tempos. Beyond that it **renders a real
export** and asserts the file is neither tiny nor silent, fires **Generate** and **Pulse**,
and runs a **persist** step: it seeds a slot carrying a stretch, loads the page twice, and
asserts both localStorage and the rendered `STRETCH n%` survive each load — the regression
that reverted a whole session's tempo work and survived four reasoned fixes.

`playwright-core` is a root devDependency, so `npm install` is the whole setup and
`npm run drive -- --shots <dir>` runs it. A clean exit is necessary, not sufficient:
**open the screenshots**. The page renders its shell perfectly while every slot fails to
decode, and nothing here says anything about how any of it *sounds*.

### Adding to the suite

Prefer a **new property in the simulation** over a per-function test. Ask "what would a
listener notice?" and assert that, rather than asserting the arithmetic of one helper.

Prefer a **new row or rule in surfaceCoverage** over adding a line to the prose checklist. If
a rule can be enforced against the source, enforce it; if it cannot, only then write it down.

Two real limits:

- **The simulation mirrors formulas rather than importing them** — the app code lives inside
  React components and is not exported. Each mirrored function names where the real one
  lives. Change a formula in the app and you must change it in the test, or it will keep
  passing while describing code that no longer exists. `surfaceCoverage` does not have this
  problem: it reads the source directly.
- **Both verify structure and timing, not sound.** A wrong BPM detection or a stretch
  artifact passes every check. Listening remains the only test for those.

An assertion can also encode a wrong belief and pass. That happened here: a transport
assertion was written to match a mistaken idea of how Phase should re-anchor, and 84/84 went
green while the playhead landed at the end of the loop. When a test and the user disagree,
the user is right.

## Changing multi: the surface list

Summarised from what `surfaceCoverage.test.mjs` enforces — **change the test, not this table**.
It exists so you know what to think about; the test is what stops you shipping it broken.

A slot's state is consumed by many independent surfaces that do not share a code path. A
change that is obviously correct in one is routinely wrong or absent in the others.

| Surface | What to check | Where |
| --- | --- | --- |
| Live playback | Reaches the engine; audible immediately, not only after the loop wraps | `multiEngine.updateSlot`, `nudgeSlot` |
| Transport re-anchor | Survives Play All, Rewind All, unmute-into-playback | `play(fromLoopStart)`, `rewindAll`, `startSilencedSlots` |
| Per-slot play | A single slot started mid-session joins in phase | `playSlot` |
| Refresh | In `MultiSlotSavedSettings`, written by **every** `saveSlotSettings` call site | `multiSettings.ts`, decode path |
| Session save/load | In `buildSessionSlots()`; note `saved` is null on that path | `MultiPage.tsx` |
| Export | Present in the offline render, using the same helpers as live | `renderMulti.ts` |
| Recording | Taps the live master, so it inherits playback | `multiRecorder.ts` |
| Match / quantize | Preserved or deliberately recomputed by Match Tempos, Snap, Re-lock | `MultiPage.tsx` |
| Stretch | Rescaled into the new timebase, or explicitly independent of it | `reapplyStretch` |
| Anchor parity | Works on the tempo anchor, not only on slaves | `rawGridBpm` vs `anchorBpm` |

Traps that have each actually bitten:

- **`saveSlotSettings` replaces the whole record.** Omitting a field at any one of the five
  call sites wipes it on the next knob turn.
- **Session load leaves `saved` null** and supplies `pendingSlot`. Reading only `saved?.x`
  silently drops the value on every session load.
- **Session bounds are absolute seconds, per-slot settings are fractions.** A stretched slot
  saves seconds in its *stretched* timebase; session load must divide by `stretch` first.
- **`entriesRef.current` is a render behind** immediately after `setEntries`. Derive from the
  updater's `prev`, or read live values from the engine.
- **Moving loop bounds does not move the playhead.** `updateSlot` preserves position across a
  bounds change, so a change meant to be heard now needs `nudgeSlot`.
- **Three time domains.** File time, heard time, and bars. Confusing them produces an error of
  exactly the playback-rate factor, and per-function tests will not catch it.
- **`anchorBpm` is withheld from the anchor slot.** Gating anything but Snap on it disables
  that control on the anchor.

## Invariants (don't break these)

1. **URL drives loaded tracks** — navigate, don't mutate store to add/remove.
2. **Export matches audible settings** — same bypass/rate helpers as playback.
3. **Settings merge with defaults on load** — `{ ...DEFAULT_EFFECTS, ...saved }` + `sanitizeEffects()` so new fields don't break old saves.
4. **Loop bounds clamped in `addSlot`** — engine clamps `loopStart/loopEnd` against buffer duration; upstream MultiPage also clamps but engine is the safety net.
5. **Mix pause = `pauseGain` to 0**, not stop — keeps phase on resume.
6. **`dispose()` / `removeTrack` hard-stops** before disconnecting — prevents ghost audio.
7. **Effects bypass preserves slider values** — `effectiveEffects` / `appliedAudioEffects` return dry/unity when disabled.
8. **Track switch / history remove** — stop engine and reconcile URL if the removed id is currently loaded.
9. **Mix `addTrack` / loaders idempotent** — StrictMode-safe (though StrictMode is off).
10. **ArrayBuffers consumed by decode/IDB** — `.slice(0)` before handoff (`audioBufferStore.ts`).
11. **Multi position tracking** — always use `Tone.now()`, never `AudioContext.currentTime`. `startedAt` is set at the scheduled start time (`Tone.now() + 0.05`), not wall clock. Use positive modulo for loop wrap.
12. **Effects chain includes Distortion** — `Tone.Distortion` is the first node after Player in all engines. `wet = grit`, `distortion = Math.pow(grit, 0.5)`. `createOfflineEqChain` (single/mix, in `reverbSlot.ts`) and `createOfflineMultiEqChain` (multi, in `multiChain.ts`) both return the distortion node as the chain input.
13. **Multi `addSlot` auto-join** uses `this.running` (private flag), not `isRunning()` — so manually-paused slots don't auto-join when a new slot is added mid-session.
14. **Anchor restored synchronously** — `loadAnchorKey()` is called at the top of the URL reconciler effect before any `await`, and both `setReferenceSlotId` + `referenceSlotIdRef.current` are updated together so the async decode loop sees the value immediately.
15. **Octave shift forces `linkPitch: false`** — pitch changes are only audible when unlinked; octave shift buttons set `linkPitch: false` in the same patch.
16. **`computeIsMatched` allows octave multiples** — lives in `MultiPage.tsx`; uses `((diff % 12) + 12) % 12 < 0.01` so the MATCHED badge stays after octave shifts. Only speed must match exactly; linkPitch is not checked. Re-evaluated on any speed *or* pitch change — clearing only on speed left the badge on after an off-key pitch nudge.
17. **Never read `entriesRef.current` right after `setEntries`** — the ref only updates on render, so it still holds the previous array. This caused four separate bugs (stretch restore silently no-opping, quantize using pre-stretch bounds, loop fractions saved against the wrong duration, stale persist in `handleStretchChange`). Derive from the updater's `prev` callback, or read live values from the engine (`getLoopStart`/`getLoopEnd`/`getBuffer`), which `swapBuffer` keeps current.

17a. **A yield is not a commit — and neither is a `setEntries` updater running.** The
    corollary to 17, and it cost five "fixed" claims in a row before a headless repro found
    it. Three shapes all look safe and are not:

    - **`await new Promise((r) => setTimeout(r, 0))` then read `entriesRef`.** The timer
      fires on the macrotask queue; React's commit is not scheduled against it. On the
      decode path `stretching: true` commits only AFTER the whole synchronous rebuild has
      run, so the first commit a watcher sees still carries `stretch: 1`.
    - **Capturing a value inside an updater and reading it on the next line**
      (`setEntries((prev) => { x = next; return next; }); save(x);`). React runs the updater
      eagerly only while the fiber has no update queued, which is never true on these paths,
      so `x` is still null.
    - **Reading `entriesRef` after an `await` of something that writes state.**
      `await handleLockAll()` rewrites effects and changes the anchor's stretch; the read
      straight after it is a render behind, and nothing in the shape says so.

    The two allowed shapes: **persist from a `useEffect` on `[entries]`**, skipping commits
    where the slot is still mid-flight (`if (e.stretching) continue;`), or **read inside an
    updater that hands back `prev` unchanged** —
    `setEntries((prev) => { committed = prev; return prev; });`. The second is a no-op React
    bails on, so it costs no render. `surfaceCoverage` enforces both shapes; do not reason
    per-site about which fields the previous write happened to touch.

17b. **`holdSlotStretch` / `releaseSlotStretch` guard the restore window inside
    `saveSlotSettings` itself** (`multiSettings.ts`), not at the call sites. A restoring slot
    is published at `stretch: 1` and rebuilt a second later; every writer in that gap would
    save the 1 over the restored ratio, and once saved, `restoreStretch` evaluates to `null`
    on the next load and the field is dropped — unrecoverable. Guarding the six callers does
    not work: the one that bites is whichever was overlooked. The hold is released in the
    `.finally` of `reapplyStretch`, and an explicit stretch or match during the window
    supersedes it.
18. **Sessions store loop bounds as absolute seconds; per-slot settings store fractions** — the two layers disagree by design. A stretched slot saves seconds in its *stretched* timebase, so session load must divide by `slot.stretch` before clamping against the freshly decoded (unstretched) buffer. Skipping the division truncated loops and compounded on every save/load cycle.
19. **Phase offsets do not scale with the buffer** — a phase is a fraction of the *anchor's* bar, and the anchor's tempo does not change when a slot is stretched. So a stretch needs no phase bookkeeping at all: `swapBuffer` rescales the loop region and the playhead, and the bar length is unchanged. Applying phase *before* a stretch is wrong for the same reason — the offset gets scaled with the buffer. `applyRestoredPhase` runs after `reapplyStretch` on the decode path.
20. **Phase lives only in the playhead, so every re-anchor path must add it back** — bounds reload from storage on their own, a read position does not. Five paths: `rewindAll`, `play(fromLoopStart)`, per-slot rewind (`startPositionFor`), and `playSlot` / `startSilencedSlots` (both via `matchingLoopPosition`). `matchingLoopPosition` must also *subtract* the peer's own offset before reading its progress — the peer is whichever slot is first in the map, so unsubtracted its phase becomes everyone else's downbeat. Missing any one of these silently returns a phased slot to the beat while the UI still shows its fraction.
21. **`saveSlotSettings` replaces the whole record** — every call site must pass `stretch`, `tempoRelation`, `phase`, `soloed`, `bypassMasterSpeed` and `pitchInterval` or a knob turn silently wipes them. There are eight call sites (seven in `MultiPage.tsx`, one in `SlotStrip.tsx`); audit all of them when adding a field. See 17b for the one window where this guard is not enough.
22. **Transport actions that must be sample-aligned read `Tone.now()` once** — `rewindAll()` and `play(instant, fromLoopStart)` apply one timestamp to every slot. Looping per-slot `seekSlot` calls re-reads the clock each time and smears the start by ~1ms across a full rack.
23. **Muted / non-soloed slots still run, silently** — they start with Play All at `-Infinity` so unmuting drops them in on the grid. Costs a voice and an effects chain per hidden slot.
24. **Blocking UI work must yield a frame first** — `stretchBuffer` and `encodeExport` are synchronous and long. Set the spinner state, `await` a frame (`requestAnimationFrame` + `setTimeout`), *then* start the work, or the state is set but never painted and the UI just appears frozen.

25. **Solo persists alongside mute** — `soloed` is in `MultiSlotSavedSettings` and every `saveSlotSettings` writer. It was missing for a long time, so a soloed slot came back with everything audible.
26. **Per-slot play joins in phase** — `playSlot` and `startSilencedSlots` both derive their start from `matchingLoopPosition()`, a peer's progress through its own loop. Resuming from the slot's parked `startOffset` put it off the shared downbeat with nothing in the UI to say so. That helper applies the phase offset too — see invariant 20.
27. **`worker.format: "es"` in `vite.config.ts` is load-bearing** — the analysis worker dynamically imports Essentia, which forces a code-split, and Vite's default IIFE worker format cannot code-split. Removing it breaks `vite build` while leaving dev working.

28a. **One grid helper, four consumers** — `anchorBarGridBpm(anchorRaw, anchorSlot, slot,
    masterSpeed)` in `MultiPage.tsx` returns the anchor's bar measured in *that slot's* buffer
    seconds (`anchorRaw × anchorRate / slotRate`). **Phase, Move, Snap and quantize must all
    use it.** Quantize did and the other three did not, so a slot carrying its own Speed was
    quantized to one bar and phased/snapped against another — a ½-bar Phase landing ~7% early
    at Speed 0.70 against 0.75. Master speed hides this (it scales both sides equally); a
    Speed knob or an unlinked Pitch does not. It reaches the engine as `phaseBarSec`, which is
    also what the offline render reads, so getting it wrong desyncs exports too.
28b. **Joining a running rack is matched in bars, not loop fractions** —
    `multiEngine.matchingLoopPosition` converts the peer's progress through `phaseBarSec`.
    A fraction is only a musical position when both loops are the same length: 30% of a 4-bar
    loop is 1.2 bars, 30% of a 6-bar loop is 1.8 — the joining slot lands 0.6 of a bar off the
    beat. Falls back to the fraction when no bar length is known.
29. **Quantize uses a per-slot grid, not one shared BPM** — bars must be equal in *heard*
    time, and every slot plays at a different rate. `slotGridBpm = anchorRawBpm × (anchorRate
    / slotRate)`. Quantizing every slot to the same file-domain bar made bars last different
    wall-clock durations — 6s of drift over 32 bars at Speed 0.70 vs 0.75, while every slot
    still displayed `TEMPO MATCHED`.
30. **Quantize rounds the region only — it must not touch phase** — live loop bounds are
    already un-phased (the offset lives in the playhead), so quantize just rounds them.
    Adding the offset here as well applies it twice, and a phased slot walks forward one
    phase step on every Match Tempos. This was the bug that made phase a bounds shift in
    the first place; keep the two separate.
31. **Tempo matching picks a *relation*, and the automatic choice must stay the unbounded
    octave fold** — `autoTempoRelation` returns `2^round(log2(targetBpm/anchorBpm))`, which
    keeps the stretch inside `[1/√2, √2]` for any input. The old `while (s > 1.45) s /= 2;
    while (s < 0.7) s *= 2` band spanned 2.07×, so a 1 BPM difference flipped the result by a
    factor of two (127→1.440 but 128→0.726) and the same track matched at 130% one session
    and 93% the next. Two things that look like improvements are not: searching
    `TEMPO_RELATIONS` instead of rounding the log2 cannot fold a ratio beyond the ladder's
    ends, and letting `3:4`/`4:3` into the automatic set makes polymeter the default, because
    they almost always need a *smaller* stretch than `1:1`.
32. **Delay re-sync must be debounced** — it watches the heard tempo, which master speed and
    Speed both move continuously while dragging. Rewriting `delayTime` per frame pushed a new
    value into the audio graph every frame and was audible as the delay warbling. 400ms.
33. **The anchor's grid applies to every slot, matched or not** — a shared grid is the point
    of a tempo anchor. Giving an unmatched slot its own delay grid was tried and reverted: it
    made that slot's echoes sound isolated from the rest of the rack.

34. **The master ends in a limiter, and the recorder taps AFTER it** — `MASTER_CEILING_DB`
    (-0.5dB) in `multiEngine.ts`, mirrored in `renderMulti.ts` so an export cannot clip where
    playback does not. Five stems summing plus Grit's +9dB net at full go past 0dBFS on their
    own; the master used to be a bare `Volume` straight to the destination. `getRecordTap()`
    returns the limiter — `getMasterNode()` returns the Volume, and tapping that records
    PRE-limiter, so a loud take clips in the file while the room stays clean. It has no
    control and is not a sound.

35. **Chop re-triggers the playhead; it is not an effect** — a delay layers decaying copies
    OVER a track that keeps playing, a chop replays a slice at full level and you hear
    nothing else. `startChop`/`stopChop` in `multiEngine.ts` run a **second** `Tone.Player`
    over the same buffer into `chopGate`, while the main player keeps running silently
    behind `mainGate`. That is the whole design: on release the slot is already where it
    should be, in phase with every other slot, with nothing to resync. Seeking the real
    playhead instead buys a drift problem on every release. The slice is handed in as
    **buffer seconds** by `SlotStrip` off `rawGridBpm` — the same file-time grid Phase, Move
    and Snap use (invariant 28a) — because loop positions are buffer offsets. It is
    momentary — **held, and it ends the instant you release**. Deferring the release so a
    tap could play out a whole figure was tried and reverted: it made every hold end a
    slice late, and the abrupt cut is the sound. It has its own transport control rather
    than a corner of Throw's panel, and is **live-only: `● Rec` captures it, `↓ Export` cannot**, because the
    offline render reads knob values and knows nothing about what you pressed.

    **It schedules against `Tone.immediate()`, not `Tone.now()`** — and this is the one that
    actually shipped broken. `Tone.now()` is `currentTime + lookAhead`, and this engine runs
    a 0.3s lookAhead, so every chop landed a third of a second late. A press and release
    shorter than that collapsed the mute and the un-mute into a few milliseconds of audio:
    the whole feature sounded like a skipping CD. Invariant 22 says transport actions read
    `Tone.now()` once, and that is still right for sample-aligning a rack — but a gesture
    answering a finger cannot afford the lead. For the same reason the slice comes from
    `audiblePosition()`, which is `getSlotPosition()` minus the lookahead: a third of a
    second is most of a beat at these tempos.

    **The slice ENDS where you are; it does not start there.** It repeats what just
    played, which is what a hand on a record does and the only version that answers your
    finger at the same speed every press. Anchoring the loop to the beat grid was tried
    twice and both ways are wrong: starting at the boundary behind you rewinds by up to a
    whole beat the instant you press, and starting at the live position makes the first
    repeat wait for the next boundary, so the response ranges from immediate to a full beat
    depending on when you happened to press. The repeats line up with your hand rather than
    with the bar, and nothing drifts from that — the main playhead is never touched.

    **`holdSong` decides whether the track waits.** Off, the slot's playhead runs on
    silently and you land where it would have been — nothing drifts, but what you chopped
    over is gone. On, `endChop` hands the playhead back wherever the chop had got
    to (`chopPositionNow`), which is what lifting your hand off a record does — the repeat
    stops repeating and runs on, with no discontinuity. Nothing is skipped, the track gets
    longer, and the slot falls behind the rest of the rack by however long you chopped,
    cumulatively. Resuming at the END of the slice was tried first and audibly skips:
    release halfway through a repeat and the rest of it is cut.

    **Nor does anything that writes the playback rate.** Four places set
    `slot.player.playbackRate` — Speed, Pitch, and the master dial — and `syncChopRate`
    mirrors it onto a live chop, or riding a dial mid-chop leaves the chop at the rate it
    started with.

    **`swapBuffer` does not touch the chop player**, so `startChop` re-points its buffer
    whenever the main player's has changed. Without that, the first stretch or re-match
    leaves Chop replaying pre-stretch audio at pre-stretch positions — it chops a different
    part of the song, which is exactly how the bug was found.

37. **Outboard front panels: the app holds the patch** — `midiDevices.ts` carries a CC map
    per synth, read off **Roland's own MIDI Implementation Chart** rather than a community
    list, because the two disagree and a wrong number moves the wrong knob. None of the
    Boutiques support SysEx (their charts all say `x / x`), so a sound cannot be read back
    off the hardware — but every parameter is writable, so what is on screen IS the patch
    and `Push all` sends the lot after power-on. `sendCC` addresses ONE port, unlike clock,
    which broadcasts: CC 74 is the filter cutoff on all three synths, so a broadcast would
    move the whole rig. Panels are docked above the rack, not floating, because a menu that
    closes when you reach for a knob is useless.

38. **The hardware bassline is written in SCALE DEGREES, not notes** — `midiSequencer.ts`.
    A step holds "the fifth, an octave down", so one pattern follows the key anchor
    wherever it goes and re-pitches itself when that anchor changes; a grid of absolute
    notes is in tune once and wrong the moment anything moves. It also means no cell is a
    wrong note, which matters because the user does not know the synth and should not have
    to. The root comes from **`tonicOf`, never `rootSemitone`**: that one folds A minor to
    C, which is right for comparing stems and wrong here — a bassline rooted on C under a
    track in A minor is the wrong note of the right scale. It follows the **key** anchor,
    not the tempo anchor. Notes are scheduled on the same pulses as the clock (a sequencer
    on its own interval drifts against the clock the device is keeping), the note-off is
    scheduled with the note, and a glide is note OVERLAP because on a 303 the portamento
    comes from one note still sounding when the next arrives. A sequenced port gets clock
    but **not Start**, or the synth's own pattern plays underneath ours.

36. **MIDI clock out follows the HEARD tempo, and its pulses are scheduled, not fired** —
    `midiClock.ts`, wired to `anchorEffectiveBpm` in `MultiPage`. Sending the raw detected
    BPM would hold outboard gear at the track's original tempo while the track slowed away
    from it; the master speed dial dragging the hardware with it is the entire point. MIDI
    clock is 24 PPQ, so a JS interval firing each pulse is audibly wobbly — instead a loose
    25ms timer schedules every pulse due in the next 120ms with an explicit timestamp,
    which Web MIDI honours (same trick as the Web Audio metronome). `msPerPulse` is re-read
    each tick so a tempo change lands within a tick, and a catch-up guard stops a
    backgrounded tab returning with thousands of pulses owed. Chrome only — Safari has no
    Web MIDI — and the button hides itself rather than appearing dead. With no tempo
    anchor it keeps sending at the last good tempo rather than lurching the hardware to a
    default, and the button says `no anchor` instead of a BPM, because a clock at 120 while
    the rack plays at 73 is the kind of thing you notice an hour later.

39. **A pulse is a pattern, not a gesture — and both schedulers plan it through one
    helper** — `planPulseStep` in `pulse.ts`. Pulse mode re-attacks a slot on the anchor's
    grid so a sustained stem becomes a rhythmic part: a **hit** step fires a slice into one
    of eight pooled voices (Chop's mechanism, sequenced), a **gate** step opens the slot's
    own playhead, which is a tremolo and only sounds percussive on material that already has
    attacks under the steps. Unlike Chop and Throw it is stored data, so it persists,
    restores **and renders** — `renderMulti` schedules the same notes from the same planner,
    because two surfaces deriving one note's time, level and slice independently is how
    every bug in this area started.

    **Steps are heard time, slices are file time.** A step is an event in the room, like a
    delay (`gridBpm`); a slice is a buffer offset, like Phase (`rawGridBpm` via
    `phaseBarSec`). Confusing them is wrong by exactly the playback-rate factor and passes
    every per-function test — the fourth time this file has had to say so.

    **One floor, not two dials.** `bedLevel` is the main player's level under the hits AND
    the level a gate step closes to; they are the same node and the same question. It
    reaches the chop crossfade as `slot.mainLevel`, or ending a chop on a pulsing slot would
    return the main player to unity and wipe the bed.

    **Chop wins.** Holding Chop releases the voices and stops scheduling; the release clears
    `pulseNextStep` so the pattern rejoins on the grid rather than at the step it was
    interrupted on. Same reason `swapBuffer` forces a buffer re-point on the voices: it
    replaces the main player's buffer on every re-match and knows nothing about theirs.

    **Speed is `rateMul`, not the grid.** `stepsPerBar` (8–64) chooses the division hits can
    land on; changing it re-spreads the same hit count, so it sounds identical and read as a
    dead control. `rateMul` (÷4 → ×8) divides the step itself through `stepFileSeconds`, in
    the file and heard domains at once — divide only the heard one and the figure skips,
    because its slices still advance at the old speed. The voice bus trim is not fixed
    either: `busTrimFor` divides by the square root of the voices expected to overlap, so a
    64-hits-a-second blur does not drive the slot's reverb into distortion while an x1
    pattern stays at full level.

    **Jitter is a seeded hash** (`stepJitter`), never `Math.random()` — the live scheduler
    and the render visit the same steps in different orders, and re-rolled randomness makes
    an export differ from what was heard (invariant 2).

    **Patterns are copies.** "One figure rotated per voice" is what `handlePulsify` does,
    not a shared structure: nothing to sync, nothing orphaned when a slot is removed, every
    slot's figure still editable on its own. The rotation is spread across the pattern
    (`n / slots`), because the same figure a sixteenth apart is a flam, not three parts.

    **`↯ Pulse Rack` is its own pipeline, not Generate plus cleanup** — `buildPulseSlots`
    picks from drumless shapes (the rhythm comes from re-attacking pitched material; a drum
    stem replaces that pulse rather than reinforcing it) and ranks on `transientDensity`
    (`loopSnap.ts`, cached per stem as `stemTransients`), because a pattern on a stem with no
    attacks is a tremolo on a drone. It then runs Suggest for loops, relations and both
    anchors — a pattern over a four-minute region is a wash with holes in it — and writes its
    voicing LAST: grit and bass boost to 0, chain gain to unity, slot gain capped at 0dB,
    reverb to ≤1.6s/18%, one EQ band per voice. Every one of those is a thing Generate's
    screw pass does in the opposite direction, which is why chaining the two meant undoing
    most of the first. Voices are trimmed by `PULSE_BUS_TRIM` because hits sum on top of a
    bed that never stops — untrimmed, the slot's own reverb is driven far harder than
    straight playback and the tail distorts.

    **Nothing repeats exactly — but the walk WRAPS.** `drift` displaces the figure by a
    fraction of a step per bar so it slides against the rack and comes all the way round,
    wrapped into one pattern length. Unwrapped it grows with the transport's running time:
    0.5 steps a bar is 3%, which after an hour schedules notes nearly two minutes into the
    future, and with a negative drift two minutes into the *past*, where every note clamps
    to `now` and the pattern collapses into a buzz. No five-minute test finds that.
    `PULSE_CELL_BEATS` sets a loop to an odd number of beats, which slides against a
    four-beat one at the SAME tempo and costs no stretch and no pitch change (the 3:4 tempo
    relation cannot do that); it now runs to 64, because a sixteen-bar loop is long enough
    that the SOURCE develops — a chord change, a phrase — under a figure repeating every
    bar, which is the difference between a loop and a piece of music. `breatheLevel` is the
    long swell those records are mostly made of, and it **starts at the top of the swell**:
    a cosine beginning at its trough fades a stem in from near silence on every Play All,
    which on a rack with the bed at zero reads as the transport being broken.

    **`enterAtBar` is stored but NOT honoured.** Entries a bar apart are the Reich canon
    form, but a bar here is six seconds or more, so "enter at bar 4" is a stem sitting
    silent for half a minute after every Play All and every rewind — indistinguishable from
    a broken transport. The field is kept so a pattern saved with one does not lose it;
    nothing acts on it. Offset *swells* still stagger the rack.

    **Melody shifts are octaves, fifths and fourths — NOT a scale, and this is the one
    place invariant 38's rule is deliberately inverted.** A scale works when you play single
    notes, which is what the hardware sequencer does. These are slices of a finished record:
    whatever is in one is already a chord in the track's key, and moving a chord by a scale
    step moves it to a different chord — a C major slice up three semitones is E flat major,
    out of key against every other stem and against the slices either side of it. That is
    why the first version sounded dissonant on everything. `DEGREE_SHIFTS` is weighted
    toward the unison and the octaves, because a figure where every note is transposed is
    not a melody, it is a different track. `makeFigure` reorders the slices into something
    the source never played, with each note sounding four steps rather than one — at x4 a
    step is about thirty milliseconds of tape, and one step per note is a stutter of
    fragments too short to be notes. Both are seeded off the pattern so an export matches
    what played.

    **A new stem loads at unity.** `computeAutoGain` measured the buffer and set a level per
    slot; it is defensible on paper and was wrong in use — every stem arrived at a number
    nobody chose, and once patterns were involved, where level is the difference between a
    pulse and a wash, an invisible per-stem offset was something to undo before anything
    else could be judged. The gain knob runs to **+28dB**, because a pulsing slot plays
    short slices under a bed and needs the room.

    **The per-slot `↯ Pulse` button matches before it patterns.** Keys, then tempos, then
    the figure. A pattern is steps of the ANCHOR's bar, so putting one on an unmatched stem
    gives a figure counted in a bar that stem does not play — heard as the pulse being out
    of time, fixed by two other buttons nobody told you to press. Both handlers no-op when
    the slot is already matched, so pressing them costs nothing.

    **The export runs past the last loop pass by the longest release.** A pattern's final
    notes ring out by their own release; without the extra tail the file cuts them
    mid-decay, which is audible as the export ending early.

    Spec and the decisions behind it: `docs/pulse-mode.md`. All five phases are built.

## Known gotchas

- `yt-dlp` on PATH; Rosetta: `arch -arm64 brew install yt-dlp`.
- YouTube blocks cloud IPs — local-only by design.
- Browsers block audio until user gesture. Tone.js creates its AudioContext eagerly on module import — the "AudioContext not allowed to start" console warnings on page load are expected and stop once the user clicks Play.
- `charCodeAt` in `wav.ts` is intentional for ASCII header bytes.
- Drum pattern names (e.g. "custom") are labels; playback only cares whether pattern is off.
- Multi URL format: `?slots=trackId:stemName,...` — slot IDs are UUIDs generated at runtime, not derived from trackId+stemName.
- `GET /api/stems/library` returns all previously-separated track IDs + titles (scans `server/stems/htdemucs/`, joins with `history.json`).
- **Delay re-syncs when the tempo moves** — `delayTime` is stored in seconds, so a tempo change silently stops it being the division it claims to be. `SlotStrip` watches `delayBpm` and re-derives the time from whichever division the value currently sits on. Only corrects values already within 5ms of a division, so a deliberately free delay is left alone.
- **Delay time snaps to musical divisions** — `snapDelayToTempo()` rounds `delayTime` to the nearest division of the anchor's bar (`DELAY_DIVISIONS`, 0.06 through 16 beats, including dotted and triplet). **Labels are a plain beat count (`0.33`, `0.5`, `1`, `1.5`), not note values.** `1/8` is only a length if you read music — it means an eighth *note*, which is half a beat. Note names with spelled-out suffixes (`1/16 dot`, `1/8 trip`) were the previous attempt and still required decoding; numbers also make the uneven spacing visible. Arrow keys step by division *index* via `stepDelayDivision()` — a fixed seconds step is either too small to escape the current division (the snap pulls it back, so the key looks dead) or large enough to skip several.
- **Three tempo props, three time domains** — getting these confused has caused the same bug twice. `anchorBpm` is the anchor's raw tempo, deliberately withheld from the anchor slot so its Snap uses its own; `gridBpm` is the *heard* tempo (raw × speed × master ÷ stretch) and drives **Delay**, because an echo happens in real time; `rawGridBpm` is the *file* tempo including the anchor and drives **Phase**, because loop bounds are buffer positions that playback rate does not move. Snap and quantize also work in file time. Using the heard tempo for Phase, or the raw tempo for Delay, is wrong by exactly the speed factor.
- **S.ECHO and B.KNOB are removed, nodes and all.** They were hidden from the rack first and
  the effects left running, which is the state to avoid — an effect with no control cannot be
  turned down or undone, and nothing in the UI says it is there. (`GENRE_PRESETS` and
  `RANDOMIZE_RANGES` in `vibePresets.ts` also still wrote them, `bigKnobWet` up to 0.6, but
  that file has zero importers and is dead, so it was never a live path to the bug — the
  running nodes were.) Gone
  from `EffectsState`, so a saved slot or preset holding one is ignored on load and loses the
  field on its next save. `spaceEchoWow` was `TapeDelay`'s only input, so its feedback filter,
  saturation and wow LFO went too, and the Throw panel's headings — which borrowed the two
  knob names for throw's *own* delay and reverb — are now just `Delay` and `Reverb`.
- **Named session load vs. per-slot autosave**: two separate systems. `pendingSessionSlotsRef` in `MultiPage.tsx` stages session slot data before navigation so the URL reconciler reads from the session snapshot, not per-slot autosave. `isReference` is stored in named sessions only, not per-slot autosave.
- **Throw reverb decay changes require `reverb.generate()`** — debounced 300ms in `multiEngine.setThrowSettings`.
- **youtu.be short-link parsing**: `extractVideoId()` in `SlotPicker.tsx` handles both `youtube.com/watch?v=ID` and `youtu.be/ID` formats.
- **Viability map**: `viabilityMapRef` in `MultiPage` tracks `"trackId:stemName" → boolean` for whether a stem has meaningful audio (via `computeStemViability`). Used by `buildGenerateSlots` to skip dead stems. Populated lazily as stems load — absence means uncached (included), `false` means explicitly non-viable (skipped).
- **`SlotStrip.update()` vs `onChange()`**: always call the local `update()` function (engine + state + persist) not `onChange()` directly (state only) when changing slot properties from within SlotStrip.
- **`rawContext.createConvolver()` required in offline context**: always use `Tone.getContext().rawContext.createConvolver()`, not `Tone.getContext().createConvolver()`. The latter delegates silently in the live context but breaks in `Tone.Offline()`, so a convolution reverb drops from exports. See `createDualReverb` in `reverbSlot.ts` — this is how the spring reverb, now removed, was found to be missing from every export.
- **Tone.js context config is module-level in `multiEngine.ts`**: `Tone.setContext(new Tone.Context({ latencyHint: "playback", lookAhead: 0.3, updateInterval: 0.08 }))` runs before any imports that create nodes. Do not move it or duplicate it — must stay at the very top of that file.
- **POST `/api/stems` returns 202 (not 200) when separation is needed**: blocks only for `extractAudio` (WAV download), then fires demucs in the background and returns immediately. Client polls `GET /api/stems/:id/status` every 2s. Returns 200 with full data only when already fully cached.
- **Multi state backup**: `buildExport(masterSettings)` + `saveExportToServer()` in `multiExport.ts` snapshot all localStorage multi keys to `multi-state.json` at repo root. Auto-fires on page unmount (if any slots loaded). Import via Sessions panel `↑ Import` button — writes localStorage then syncs live React state.

## Run

From repo root:

```bash
nvm use
npm install   # first time
npm run dev   # web + server (ports in vite.config.ts / server/src/index.ts)
```

## Out of scope

Auth, multi-user, cloud deploy, traditional database. Deliberately personal/local.

No general test suite either. The two files under `web/src/lib/__tests__/` are the exception
— see **Testing** — and cover only the multi timing/persistence area, which proved impossible
to get right by inspection.
