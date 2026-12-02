# Pulse mode — spec

A per-slot step sequencer that **re-plays note-length slices of a stem on the rack's grid**,
so a dulcimer, autoharp or Juno recording becomes a pulsing, interlocking part. You set it up
once and it runs itself: no held buttons, it saves with the session and it renders in exports.

**Status: built, all five phases.** This document is the spec it was built from, kept because
the reasoning behind each decision is worth more than a feature list. Where the build
disagreed with the spec, the spec has been corrected and the reason noted — those are the
interesting parts. For the invariants that must not be broken, see `CLAUDE.md` 39; for the
shipped data shape, `pulse.ts` is authoritative.

## What it is, and what it is not

The core is **retriggering**: every step starts a slice of the stem, so every step has the
sample's own attack. That is what makes it pop. Carving holes in a continuous playback — a
gate — is also offered, but it is a tremolo: on plucked material it works because the attacks
are already there, and on a pad it sounds like a fan. Gate is the cheap step type. Hit is the
feature.

It is **not** a granular or glitch engine. Two rules keep it on the right side of that line:

- Slices are **notes, not grains** — a step is a musical division of the anchor's bar, and the
  shortest useful slice is about a sixteenth, never tens of milliseconds.
- Everything is **locked to the anchor's grid**. No free-running rates, no per-step random
  source positions by default.

Shrink the slices and randomise the positions and you have built a different app.

## The sound, and the mechanism under it

Every reference is one short cell repeated with something slowly moving against it, and none
of them need a drum, because the pulse comes from **re-attack and amplitude**, not from a kit.

| Reference | What you hear | The mechanism to build |
| --- | --- | --- |
| Reich, Six Marimbas | One figure played against itself, voices sliding apart and meeting again | One source cloned into several slots at even phase offsets, one voice drifting a fraction of a step per bar |
| Reich, Music for 18 Musicians | Interlocking figures in different registers, whole sections breathing in and out | Patterns rotated per voice, each voice in its own EQ band, a slow gain envelope over 8–32 bars |
| Mark Isham, Sympathy and Acknowledgement | Sustained material made rhythmic, no percussion | Retriggered slices with a long release, so each note overlaps the next |
| Hiroshi Yoshimura, Feel | Sparse repeated notes, long decays, almost no change | A sparse pattern, long release, delay and reverb *after* the slice so each note rings out |

## Where it lives

A mode on the existing multi page, not a fifth route. This music *is* the rack that already
exists plus one thing it cannot do, so a new page means rebuilding what already works.

Inherited by staying in place:

- The slot engine — a pulse slot is an ordinary slot with a pattern attached
- `anchorBarGridBpm` / `phaseBarSec`, the one grid helper Phase, Move, Snap and quantize share
- Key and tempo matching, so voices are in tune and on one grid before any pattern runs
- `renderMulti.ts`, `multiRecorder.ts`, named sessions, per-slot autosave
- The MIDI clock, so outboard gear pulses with the patterns instead of against them

Added: a `Pulse` panel in the transport (generators and global defaults) and a step lane per
slot, shown only for slots that have a pattern.

## Hit: the core

**Chop, sequenced.** Chop already proves the whole mechanism: a second `Tone.Player` over the
same buffer into `chopGate` while the main player runs on silently behind `mainGate`, slice
positions handed in as buffer seconds, playback rate mirrored by `syncChopRate`, and the chop
player's buffer re-pointed after a stretch. Pulse mode schedules that instead of holding it.

Two things Chop does not need and this does:

- **A voice pool** — 4–8 players per slot reused with voice stealing, so a long release can
  overlap the next step. One player per step is the only real performance trap in here.
- **Offline rendering** — Chop is live-only because the render reads knob values and knows
  nothing about presses. A pattern is stored data, so there is no excuse.

**Where a slice comes from.** The default is the honest one: the slice starts at the same place
in the loop the step sits at, so the stem plays *straight* but re-attacked every step. That
already sounds like the music, just articulated. From there:

- `straight` — slice start follows the step's own position in the loop (default)
- `figure` — each step names which slice of the loop it plays, so you rearrange the cell into
  a figure the source never played
- `fixed` — every step plays one chosen slice, the most "sequenced instrument" of the three

**Snap slice starts to onsets.** Reuse the onset envelope `estimateBpm` already builds: nudge
each slice start to the nearest detected attack, so a hit begins on the pluck rather than
0.03 s before it. This is the "deconstruct the source" idea, and it is what keeps hits clean
on material that is not perfectly on the grid.

**Pitch as degrees.** A step can carry a degree offset, played by rate. The spec reused the
hardware sequencer's scale degrees (invariant 38) — *built, and corrected*: on slices of a
finished record the shifts must be octaves, fifths and fourths only, never scale steps. See
"What the build changed".

## Gate: the cheap step type

Opens the slot's level on the *running* playhead, source continuing underneath. Honest
description: a step-sequenced tremolo.

Worth having because it is nearly free, it preserves the source's own evolution, and on
plucked or struck material it is indistinguishable from Hit in the good way — the attacks are
already under the steps. Use it for pads that should breathe rather than articulate, and for
half a pattern where Hit does the accents.

Mode is per **step** and per slot, so a pad can gate while a plucked stem hits. Mixed is the
intended use.

## Effects come after the pulse

The pulse is built at the front of the chain, where `mainGate` / `chopGate` already sit:

```
Player ┬→ mainGate ┐
       └→ chopGate ┴→ Drive → Distortion → Makeup → Eq(Lo/Mid/Hi) → Bass
                      → TapeDelay → DualReverb → Gain → Volume → master → Limiter
```

(The parallel spring send off Gain was in this diagram until Big Knob, the only control that
drove it, was removed.)

So the slot's existing Reverb, Decay, Delay, D.Time and D.Feedbk knobs land **on the pulse**,
and every hit rings out past its own step. That tail is most of the Yoshimura and Isham sound,
and it costs nothing to build because the chain is already there.

Gating *after* the reverb would cut the tails off and sound like a stutter plugin. Worth a
per-slot `gate after effects` toggle later; not the default, not in phase 1.

## One gate, one floor

The main player has **one** level envelope, and `bedLevel` is its floor. This replaces a
separate gate depth, which would have put two controls on the same node and left any pattern
mixing both step types ambiguous:

- A **gate** step raises the main player to the step's `level`, then releases back to the floor.
- A **hit** step leaves the main player sitting at the floor and fires a voice into `chopGate`.
- `bedLevel: 0` therefore means both "no bed under the hits" and "a gate step closes to
  silence" — the same thing said once.

So one dial, Bed, covers what `depth` and a bed level would have covered separately, and there
is no precedence question to get wrong.

## Patterns are copied, not shared

"One master pattern rotated per slot" is a **generator behaviour, not a data structure**: the
generator writes a copy of the figure into every slot and sets a different `rotate` on each.
Nothing points at a shared pattern object, so there is no sync layer, no stale reference after
a slot is removed, and a slot's pattern is editable without detaching it from anything.

The rack-level defaults a new pattern starts from (`stepsPerBar`, the generator's `k` and `n`)
live in `MultiMasterSettings.pulseDefaults`, alongside `ThrowSettings` and `ChopSettings`.

## Voices, and what carries the tail

**Twenty-four voices per slot, oldest stolen first.** `release` is capped at 1.2 s for exactly this
reason: sixteenths with a 3 s release would need dozens of simultaneous players, and stealing
would cut the tails anyway. The long tail is the **reverb and delay's** job — they sit after
the gate, so a 0.25 s note with a 6 s reverb rings for 6 s on one voice.

**Chop wins over a running pattern.** Both want the same second player, and Chop is a gesture
answering a finger. Holding Chop suspends the pattern (voices released, no new steps
scheduled); letting go resumes it at the step the grid has reached, since the main playhead
was never moved.

**`enterAtBar` counts from the transport**, not from a slot: the engine records when Play All
started and divides by the anchor's heard bar length. *Built and then switched off* — the
field is stored, nothing acts on it. See "What the build changed".

## Data shape

Per slot, `slot.pulse`, absent on a slot with no pattern:

```ts
interface PulseSettings {
  on: boolean;
  steps: PulseStep[];          // pattern length = steps.length, NOT the loop length
  stepsPerBar: 8 | 12 | 16 | 24 | 32 | 48 | 64;
  rateMul: number;             // 0.25-8: the figure's speed, independent of its grid
  sliceSource: "straight" | "figure" | "fixed";
  fixedSliceStep: number;      // which step of the loop `fixed` plays
  snapToOnsets: boolean;       // nudge slice starts to detected attacks
  attack: number;              // s, 0.002–0.05  — a click guard, not a swell
  release: number;             // s, 0.01–1.2    — the tail; the reverb carries anything longer
  bedLevel: number;            // 0–1: the main player's floor — the bed under hits AND the
                               //      level a gate step closes to. 0 = pulses alone.
  rotate: number;              // whole steps the pattern is rotated by
  rotateEveryBars: number;     // 0 = never
  drift: number;               // steps per BAR, signed, wrapped into one pattern
                               //      length; 0 = off
  breathe: { bars: number; depth: number; offsetBars: number } | null;
  enterAtBar: number;          // 0 = immediately
  jitter: number;              // 0–1 micro-timing and level humanise
  seed: number;                // fixed per slot, so jitter is identical live and in export
}

interface PulseStep {
  on: boolean;
  mode: "hit" | "gate";
  level: number;               // 0–1 accent
  lengthSteps: number;         // how long it sounds before release; 1 by default
  sliceStep?: number;          // `figure` mode: which slice of the loop this step plays
  degree?: number;             // scale-degree offset; undefined = no transpose
}
```

Defaults for a freshly pulsified slot: `stepsPerBar: 16`, 16 steps from the Euclidean
generator all in `hit` mode, `sliceSource: "straight"`, `snapToOnsets: true`, `attack: 0.004`,
`release: 0.25`, `bedLevel: 0.25`, everything else off.

## Scheduling and timing

**One look-ahead scheduler for the whole rack**, not one per slot: a ~25 ms timer scheduling
every step due in the next ~120 ms with explicit times. That is the shape `midiOut.ts` already
uses for MIDI clock, and it is the only way the pulse, the clock and the hardware sequencer
agree.

**Steps are in heard time; slice positions are in file time.** A step lands in the room, like
a delay, so step duration comes from `gridBpm` (raw × speed × master ÷ stretch). A slice
position is a buffer offset, like Phase and Chop, so it comes from `rawGridBpm`. Mixing the
two is wrong by exactly the playback-rate factor and will pass every per-function test — see
the three-domains note in `CLAUDE.md`.

**Scheduling clock.** `Tone.now()` for anything sample-aligned across the rack (invariant 22),
`Tone.immediate()` for a step that must land now. This engine runs a 0.3 s lookahead, which is
the bug that shipped in Chop.

**Rate changes.** Speed, unlinked Pitch and the master dial all write `playbackRate`; a live
pulse must mirror them the way `syncChopRate` does, or a dial ride leaves the pattern at the
old rate.

## Evolution over time

So a rack does not repeat. The first two cost nothing to run:

1. **Pattern length ≠ loop length.** A 5-step pattern over a 4-beat loop phases the figure
   against the audio for free — no drift setting, no stretch.
2. **Unequal cells.** Loop 3 beats against 4 at the same tempo: they slide and realign after
   12. The phasing effect without the artefacts the 3:4 tempo relation brings.
3. **Phase drift.** The figure is displaced by `drift` steps per bar, wrapped into one
   pattern length. Piano Phase, exactly; the engine already re-anchors on each wrap.
4. **Rotation.** The pattern rotates a step every `rotateEveryBars`, so the figure evolves
   rather than only its position.
5. **Breathe.** A slow gain envelope, 8–32 bars, with a per-slot offset so voices swell in and
   out at different times. This is the long pulse in Music for 18 Musicians and most of what
   Yoshimura and Isham are doing; without it a rack is propulsive but static.
6. **Staggered entry.** `enterAtBar` per slot, so voices arrive one at a time. The Reich canon
   form — and the one item on this list that did not survive use.

## Generation, and keeping it out of the mud

**Euclidean figures.** Generate `E(k, n)` — 3-in-8, 5-in-16 — rather than drawing cells by
hand. Those are the interlocking patterns this music is made of.

**Rotate per slot, do not duplicate.** Each slot gets the same figure at a different rotation,
so voices interlock instead of coinciding. Two lines of code, and it is the difference between
music and everyone hitting at once.

**Accents, not just on and off.** A level per step gives a figure rather than a machine gun,
and in Reich the melody you actually hear is the *resultant* of accents across voices.

**One band per voice.** Auto-set `eqLo/eqMid/eqHi` so each slot owns a register, the way each
marimba in Reich sits in a different octave. This is the mud fix, and it is also what stops
three voices of the same stem sounding like one blurred voice.

**Transient density per stem**, stored in `trackMetaCache` beside `detectedKey` /
`detectedBpm`, measured from the onset envelope. Then the picker can say which library stems
will pulse and which will turn to mud, and Generate can prefer them.

## Persistence, export parity, determinism

`pulse` is a persisted slot property, so it has to reach every surface in the `CLAUDE.md`
surface list:

- `MultiSlotSavedSettings` and **every** `saveSlotSettings` call site (seven — it replaces the
  whole record, so one omission wipes the pattern on the next knob turn)
- `buildSessionSlots()` for named sessions, where `saved` is null and `pendingSlot` supplies it
- `multiEngine.updateSlot`, audible immediately rather than only after the loop wraps
- `renderMulti.ts`, reproducing the same steps from the same helper
- A row per new property in `surfaceCoverage.test.mjs` `PROPERTIES`, plus rules pinning the
  heard-vs-file domain split and live/offline parity

**Export parity is a hard rule.** The pattern is stored data, the slices are deterministic,
and the offline render must schedule the same voices at the same times. A pulse rack that
exports as a drone is the one failure that makes the feature pointless.

**Any randomness is seeded and stored.** `jitter` re-rolled per playback would make the export
differ from what you heard, which breaks the app's one hard audio rule.

## UI

**Transport `Pulse` panel** (same floating-panel shape as Throw, Chop and Export): the
generators (`Euclidean k-in-n`, `Rotate voices`, `Split bands`, `Pulsify rack`), step
resolution, and the defaults a new pattern starts from.

**Per-slot step lane**, under the waveform, only for slots with a pattern: steps as cells,
accent as cell height, gate steps marked differently from hit steps, plus four dials — Tail
(release), Bed, Drift, Swell (breathe bars).

Labelling follows the rules the app already holds to: one number per control, no derived
readouts, and name what you hear rather than the mechanism — "Tail" and "Swell", not "release"
and "LFO period".

## Build order — all five shipped

1. **Hit + Gate together** — eight-voice pool, straight slices, onset snapping via `findHits`,
   one gate with a bed floor, Euclidean generator, rotation per slot, band split, Chop
   precedence, and offline parity. This was the feature; everything else is movement on top
   of it.
2. **Figure mode + accents + degrees** — rearranging the cell, and pitch per step.
3. **Unequal cells + drift** — loop length in beats, drift per bar.
4. **Breathe + staggered entry** — the long pulse. Staggered entry was built and then
   **switched off**: see the entry note below.
5. **Transient density** — scores the library and drives `↯ Pulse Rack` and Generate.

## What the build changed

Each of these overrides something above, and each is in the code with its reasoning.

- **Entry delays are not honoured.** `enterAtBar` is still stored so a saved pattern does not
  lose it, but nothing acts on it. A bar at these tempos is six seconds or more, so "enter at
  bar 4" is a stem silent for half a minute after every Play All and every rewind — which
  reads as a broken transport, not an arrangement. Offset *swells* still stagger the rack.
- **Degrees are octaves, fifths and fourths, not a scale.** `DEGREE_SHIFTS`, weighted toward
  the unison and the octaves. The spec borrowed the hardware sequencer's scale-degree rule
  (CLAUDE.md 38), and that is right for single notes and wrong here: a slice of a finished
  record is already a chord in the track's key, and moving a chord by a scale step moves it
  to a different chord — a C major slice up three semitones is E flat major. That is why the
  first version sounded dissonant on everything.
- **`makeFigure` notes sound four steps, not one**, and it picks five hits rather than four.
  At x4 a step is about thirty milliseconds of tape; one step per note is a stutter of
  fragments too short to be notes. The pattern's own spacing still decides when the next note
  lands, so this lengthens notes without making them denser.
- **The swell starts at the top.** A cosine beginning at its trough fades a stem in from near
  silence on every Play All, which on a rack with the bed at zero reads as Play All not
  working.
- **`PULSE_CELL_BEATS` runs to 64**, not 8. The long end matters as much as the odd one: a
  sixteen-bar loop is long enough that the source develops — a chord change, a phrase — under
  a figure repeating every bar, which is the difference between a loop and a piece of music.
- **Auto-gain was removed and the gain knob raised to +28dB.** `computeAutoGain` set a level
  per slot from the buffer; defensible on paper, wrong in use — every stem arrived at a number
  nobody chose, and where level is the difference between a pulse and a wash, an invisible
  per-stem offset is something to undo before anything else can be judged.
- **The per-slot `↯ Pulse` button matches before it patterns**, keys then tempos then the
  figure, so one press joins a stem to the rack. A pattern is steps of the *anchor's* bar, so
  patterning an unmatched stem gives a figure counted in a bar that stem does not play.
- **The export runs on past the last loop pass by the longest release**, or a pattern's final
  notes are cut mid-decay and the file sounds like it ends early.

## Decisions

Settled, with the reason being how each one sounds. All are defaults you can override by ear.

- **Step resolution is per slot**, inheriting the rack's. Different densities per voice — one
  on sixteenths, one on eighths, one on twelfths — is what makes an ensemble; one resolution
  everywhere gives every voice the same rhythm.
- **`straight` is the default slice source.** It sounds like the source articulated, which is
  right most of the time. `figure` is a musical decision, and most rearrangements sound
  arbitrary, so it belongs behind a generator that picks slices off onsets.
- **The main player keeps running silently**, as Chop does: nothing drifts, and switching a
  pattern off leaves the stem exactly where the rack expects it.
- **Bed level per slot** (`bedLevel`, 0–1, one dial, 0 = off): the untouched stem playing
  quietly under the hits, so you get attack *and* body rather than a bare clicking figure.
  The biggest texture control in the feature, which is why it is a dial and not a checkbox —
  0 is the off position, and it doubles as the level a gate step closes to.
- **One master pattern, rotated per slot**, with a free pattern allowed per slot. Rotation of
  a shared figure is the Reich interlock; independent patterns collide and sound random.
- **Pulse mode sets the EQ bands itself**, as broad tilts rather than surgical cuts, written
  onto the visible dials so they can be seen and overridden. Three voices in one band is the
  mud.
- **Drift walks all the way round, then wraps at one pattern length.** The spec said
  unbounded, and that shipped and was wrong: drift is proportional to how long the transport
  has been running, so 0.5 steps a bar is 3%, which after an hour schedules notes two minutes
  into the future — or with a negative drift two minutes into the past, where every note
  clamps to `now` and the pattern collapses into a buzz. Wrapping at one *pattern* length
  still gives the Piano Phase journey (out of alignment, round, back to unison); wrapping at
  a *bar*, which the spec was arguing against, would be the thing that caps it.
