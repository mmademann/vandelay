# What the app is for

Not a spec — a statement of what the music is supposed to sound like, so that feature decisions
have something to be measured against. `pulse-mode.md` says how the pulse works; this says why it
exists.

Four of these are built, one of them partly. The remaining one has its own doc, as does the
unfinished part: `idm-mode.md` and `under-beat.md`.

---

## The through-line

Every one of these does the same thing in a different dimension: **it removes the thing that
tells you where you are.**

| | What it removes |
| --- | --- |
| Screwing | the record's original tempo and pitch |
| Pulse | the drummer |
| IDM harmony | the cadence — the sense of heading somewhere and arriving |
| The under-beat | the announcement that a beat is happening |

That is the whole aesthetic in one line. Anything that *adds* a locator — a snare on 2 and 4, a
resolving chord, a tempo that announces itself — is working against the app, however good it
sounds on its own.

### These stack; they are not roles

An earlier version of this doc read as though each trait belonged to a different slot — one stem
pulses, another carries the harmony, a third carries the beat. **That is wrong, and it was the
user's own correction.** They are **stackable properties**, and the interesting results come from
combining them on the same slot:

- A slot can **pulse** *and* carry the **IDM colour** at once. Nothing cancels: Pulse decides
  *when* the slot re-attacks, the harmony policy decides *which notes* are in it and *where* its
  loop sits. They act on different axes.
- Screwing is underneath all of it, always — it is not a trait a slot has, it is the condition
  everything is heard in.
- The under-beat is the one genuinely separate layer, because it is synthesized rather than taken
  from a stem.

So think in **tags on a slot**, not in roles across the rack.

---

## 1. Screwing — the foundation (built)

Everything sits on top of slowing down. It is not an effect applied to the music; it is the
condition the music is heard in.

Slowing does three things at once, and all three matter:

- **Pitch falls with it** when Speed and Pitch are linked, which is the classic screw sound — the
  record sags, voices thicken, and the source stops sounding like a performance and starts
  sounding like a memory of one.
- **Texture surfaces.** Detail that passed too fast to register — room tone, tape hiss, the decay
  of a chord — becomes the foreground. Much of what the app is for is making that audible.
- **It decouples from the original.** Nothing is at its intended tempo, so no slot has a prior
  claim on the grid. Everything is equally displaced, which is what makes layering unrelated
  records viable at all.

`Stretch` is the counterpart: length without pitch. Useful for matching, but it is a *utility*,
not the sound. The sound is the rate change.

## 2. Pulse — rhythm from the source, not from a drum machine (built)

The aim is **propulsion with no beat underneath it**: rhythm that comes from re-attacking pitched
material on a grid, so the groove is made of the record itself.

The reference points are Reich and Riley, and specifically the phase-music idea — several copies
of similar material at slightly different lengths, sliding against each other until they come
back round. In practice that means:

- Patterns of **odd beat lengths** (`PULSE_CELL_BEATS`) against a four-beat grid, so two slots at
  the *same tempo* still slide. No stretch, no pitch change, no polymeter needed.
- **Drift that wraps**, so the sliding is cyclical and the piece returns rather than dissolving.
- **Long loops** — up to 64 beats — so the source itself develops under a figure that repeats
  every bar. That is the difference between a loop and a piece of music.
- **Swells** rather than entries, because a stem sitting silent for half a minute reads as a
  broken transport, not as a Reich canon.

See `pulse-mode.md` for the mechanics and the decisions behind them.

## 3. Chop — kept, not central (built)

A hand on the record. It is live-only, it is a gesture rather than data, and it is not part of the
core idea. Nice to have; do not spend design effort protecting it, and do not let it drive
decisions about the pulse system it shares machinery with.

---

## 4. IDM harmony and texture (the scanner is built — see `idm-mode.md`)

The target is the melodic and harmonic quality of the 90s IDM records: Aphex Twin (*Flim*,
*Fingerbib*, *Alberto Balsalm*, *Xtal*), Autechre's *Amber*, Squarepusher's *Port Rhombus* and
*Tommib*. The goal is to be able to *steer toward* that quality, not just stumble into it.

**This is a pitch and harmony *policy*, not a slot role.** It governs which notes a slot
contributes and where its loop sits — so a pulsing slot obeys it at the same time as pulsing, and
`DEGREE_SHIFTS` in `pulse.ts` is already a control surface of exactly this kind.

### What the quality actually is

Analysis of EKT's *Paperclip* (Dec 2026), done on the audio in the app:

- **D minor, 73.8 BPM, a 4-bar / 13.00s harmonic loop.**
- **Six notes: D E F G A C.** Both candidates for the 6th degree sit at the noise floor. The
  track never plays the note that would decide whether it is Dorian or Aeolian.
- **No progression.** It alternates Dm9 and Fmaj7/9 — *the same pitch collection* (D F A C E),
  re-rooted by the bass stepping D to F. Nothing moves but the root.
- **No leading tone, no V chord.** Nothing pulls anywhere.

So the strangeness is not exotic scales. The note material is ordinary; what is withheld is the
**destination**.

### The general rule is "nothing pulls home"

Paperclip withholds its 6th, and an earlier draft of this doc treated that as the rule. **It is
not.** It is one route:

- In a major-centred stem the deciding degree is the **4th** (Lydian vs major), not the 6th.
- **Lydian goes the opposite way** — it declares its mode perfectly clearly and still has no
  gravity.

What the two have in common is that **nothing pulls toward a resolution**: no leading tone, no V,
no cadence. That is the property to recognise and to steer by. Scoring for *ambiguity* instead
would have rejected Lydian, which is a classic route to this sound.

### But "nothing pulls" is only half of it

That rule was taken too far in the first build: the scanner scored *movement* and nothing else,
so a static window of plain C major rated as highly as a modal one. Stillness says the harmony
does not go anywhere; it says nothing about what the harmony is, and **what it is** is the half
you actually hear.

So the scanner scores two questions, and the scale half outranks the stasis half:

| Question | Terms |
| --- | --- |
| Does it go anywhere? | stillness, pull |
| **What is it?** | **colour** (more modal than plain major or minor), **withheld** (the mode-deciding degree is absent) |

`colour` is deliberately not a test for a named mode — that sells one route as the rule, and it
rejects Paperclip, which arrives by the opposite mechanism. It asks how much better the best
modal reading fits than the best plain one. `withheld` is Paperclip's trick generalised past the
6th. Both are in `web/src/lib/chroma.ts`; `idm-mode.md` has the four defects found building
them, each of which returned a confident number about nothing rather than an error.

Other routes worth recognising: **mediant motion** (chords a third apart — sliding sideways
rather than travelling), **planing** (one shape dragged in parallel, ignoring the key), and
**non-equal tuning / deliberate detuning**, which cannot be notated and is a large share of the
effect.

The detuning route is **closed in this app**, and the reason is worth knowing before anyone
proposes it again: here **pitch is playback rate**, so detuning a slot also speeds it up, and the
rack drifts apart. `docs/idm-mode.md` has the arithmetic and the three escapes that were weighed.
The harmonic routes above do not have this problem, which is why the build goes after them.

### The conclusion: IDM-ify is a search, not a transform

**The thing it took longest to see.** You cannot make a recording stop cadencing — the chords are
printed into the audio and no effect removes them.

But **any record has seconds where the chords are not moving**: a held pad before the change, a
vamp, an intro, a breakdown. Those bars already have the quality. So the app's job is to **find
the windows where the material already is what you want** and loop those.

That is why the headline feature is a *scanner*, not an effect — and why it removes the legwork
rather than adding another knob. Design and build order: `idm-mode.md`.

## 5. An optional minimal under-beat (not built — see `under-beat.md`)

References: **Gas** (Wolfgang Voigt), **The Field**, **Burger/Ink — Las Vegas**, and the more
propulsive, stripped **Loidis** tracks (*A Parade*). *Possession Center* is the right *mechanism*
but too far toward house to be the target.

- **Slow and buried.** If you notice it as a drum pattern it is wrong; you should notice that the
  track moves.
- **It has to groove** — from micro-timing, ghost notes and side-rhythms pulling against the main
  pulse, not from the main pulse itself. This is the whole difficulty.
- **Serious, not euphoric.** No build-and-release. Forward motion, held flat, for a long time.
- **Optional, and off by default.** The point of the pulse system is rhythm *without* a beat.

This is the one item here that is a **separate layer** rather than a property of a stem, because
it is synthesized rather than taken from a record. Research, and why it is scheduled last:
`under-beat.md`.

---

## Using this

When a feature is proposed, the question is: *does it remove a locator, or add one?* Both unbuilt
items above are attempts to remove one more — the cadence, and the announced beat. A feature that
makes the app better at sounding like finished dance music is, for this app, a regression.
