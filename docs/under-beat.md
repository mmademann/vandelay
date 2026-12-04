# The under-beat (BEAT)

Status: **planned, deliberately deferred, not built.** This is the research and the reason it is
last. A deferred design that is not written down gets re-derived badly later.

---

## What it has to be

References: **Gas** (Wolfgang Voigt), **The Field**, **Burger/Ink — *Las Vegas***, and the more
propulsive, stripped **Loidis** tracks (*A Parade*). *Possession Center* is the right *mechanism*
but too far toward house to be the target.

- **Slow and buried.** It sits under everything. If you notice it as a drum pattern it is wrong;
  you should notice that the track *moves*.
- **It has to groove.** This is the whole difficulty. A metronomic four-to-the-floor does not
  groove — groove comes from micro-timing, from ghost notes and from side-rhythms pulling against
  the main pulse, not from the main pulse itself.
- **Serious, not euphoric.** No build-and-release, no peak-time gestures, no hands-in-the-air
  payoff. The energy is forward motion, held flat, for a long time. Burger/Ink is the exact
  register: insistent and completely unshowy.
- **Optional, and off by default.** The point of the pulse system is rhythm *without* a beat.
  This is an alternative, not an upgrade.

---

## Why it is last

It is the part the user described most vividly, so deferring it is **not** a neutral call — it
postpones the most-wanted item. The reasons, stated plainly so the trade-off stays visible:

- **It is the only part built from scratch.** Everything else in `idm-mode.md` adds a term to an
  existing scorer or a preset to an existing preset system. This needs new synth voices and a new
  scheduling branch.
- **"It has to groove" is not testable.** Groove is micro-timing that is deliberately slightly
  wrong, hits that vary in weight, and sounds that sit right. All ear work.
- **Pulse is the precedent and the warning.** It needed many rounds of listening and reverting;
  the invariant-39 block in `CLAUDE.md` is the record of how many approaches were tried and
  thrown away. BEAT is the same shape of problem.
- **Bundling it means it lands half-finished**, which is explicitly the thing to avoid.

One genuine benefit to going last: **DROWN gets built first**, and BEAT's "bury it under the rack"
routing is the same thing, so it will already exist.

The alternative, if the order turns out to be wrong: do BEAT **first** and accept that it alone
takes as long as all of `idm-mode.md` together.

**When it is picked up, budget repeated listening rounds, not a single pass**, and write success
criteria first — "it has to groove" needs turning into something checkable before any code.

---

## `drumEngine` cannot be reused

`web/src/audio/drumEngine.ts` is coupled three ways:

- it outputs to `mixEngine.getMasterNode()`,
- its API takes `DrumTrackSettings` from mix-land,
- and **it owns the global `Tone.Transport`** — setting its BPM, starting it, and calling `stop()`
  unconditionally.

The multi engine uses no transport at all (`Tone.now()` + `setInterval`). Dropping `drumEngine`
in means a second, unsynchronised clock.

What **is** worth taking: its two voices — a `Tone.MembraneSynth` kick (`:31-35`) and a
`Tone.MetalSynth` hat (`:40-47`).

---

## Build on the Pulse clock instead

`pulseAnchorAt` (`multiEngine.ts:187`) is a rack-wide origin in `Tone.now()` seconds, re-set at
`playAll`, `rewindAll` and lazy single-slot play. The tick loop (`:1127-1158`) is a generic
"schedule step *i* at `anchor + i*stepSec` within a 120ms horizon" with a runaway guard.

A layer scheduled off it **cannot drift against the rack** and inherits every re-anchor path for
free — which is invariant 20's whole problem solved in advance.

Two things to solve:

1. The tick loop iterates `this.slots.values()` and a synth layer is not a slot. It needs its own
   branch, or a pseudo-slot.
2. `stepSec` is derived per slot from `phaseBarSec / slotPlaybackRate`. A master-level layer needs
   the anchor's bar in **wall-clock** seconds, which `MultiPage.getSlotsAndBuffers` already
   computes at `MultiPage.tsx:2406-2411`.

---

## Discipline the test suite will require

Live and export must plan every event through **one shared helper**, the way `planPulseStep`
serves both `firePulseStep` and `renderMulti.ts:165`. Two surfaces deriving one note's time, level
and slice independently is how every bug in the pulse area started.

So **the micro-timing/swing offset — the thing that actually makes it groove — lives inside the
planner**, not in the engine tick.

Jitter must be a seeded hash (`stepJitter`), never `Math.random()`: the live scheduler and the
render visit steps in different orders, so re-rolled randomness makes an export differ from what
was heard, violating invariant 2.

---

## Routing

One switch:

- **bury** — through the rack's reverb, Gas-style (shares DROWN's path),
- **forward** — straight to master, Field-style.

Off by default.

---

## UI

A `♪ BEAT` button in the transport row opening a floating panel, the same pattern as `↯ Throw`
and `↓ Export`. Costs no screen space when unused, and the panel is where the micro-timing,
side-rhythm and bury/forward controls live.

Not a per-slot control: it is one layer under the whole rack, not a property of a stem.
