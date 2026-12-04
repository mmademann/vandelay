# IDM mode

Status: **planned, not built.** This is the design and the reasoning behind it.
`aesthetic.md` says why the app wants this at all; this says how it gets there.

---

## What we are chasing

The target is the melodic and harmonic quality of the 90s IDM records — Aphex Twin
(*Flim*, *Fingerbib*, *Alberto Balsalm*, *Xtal*), Autechre's *Amber*, Squarepusher's
*Port Rhombus* and *Tommib* — and EKT's *Paperclip* (2026), which is a clean modern example
and was analysed directly off the audio in the app.

**What that quality actually is**, from the Paperclip analysis:

- **D minor, 73.8 BPM, a 4-bar / 13.00s harmonic loop.**
- **Six notes: D E F G A C.** Both candidates for the 6th degree sit at the noise floor —
  B-flat at 1.0%, B at 1.5%. The track never plays the note that would decide whether it is
  Dorian or Aeolian. The mode is deliberately undeclared.
- **No progression.** It alternates Dm9 and Fmaj7/9, which are *the same pitch collection*
  (D F A C E) re-rooted by the bass stepping D to F and back. Nothing moves but the root.
- **No leading tone, no V chord.** Nothing pulls anywhere.

So the strangeness is not exotic scales. The note material is ordinary; what is withheld is the
**destination**.

## Two questions, not one: does it GO anywhere, and what IS it

The design below spent a long time on the first question only, and that was a mistake worth
recording because it was made deliberately.

Stillness and pull together say the harmony does not **move**. They say nothing about what the
harmony **is** — and that is the half you actually hear as the sound of these records. A static
window of plain C major is a loop, not a mood. The user's own framing, which is the right one:

> the melody and all that shit is the crux of idm. the magical/alien vibe of those scales and
> what they leave out or never return home

Three things in that sentence, and the scanner now scores all three:

| | What | Where |
| --- | --- | --- |
| the magical/alien vibe of those scales | `colour` | more modal than plain major/minor |
| what they leave out | `withheld` | the mode-deciding degree is absent |
| never return home | `pull` + `stillness` | no leading tone, no movement |

### The balance is a dial, not a constant

How much the scale half outweighs the stasis half started as three hardcoded numbers. That was
the wrong shape, and six listening rounds showed why: at the midpoint the racks came out
consistently listenable and consistently **ambient techno** rather than IDM. Static harmony is
what the stasis half asks for and is exactly what ambient techno is; IDM is odd-scaled melody
that still moves.

Which of those you want is taste with no right answer, so it is **one slider beside the switch,
STILL ←→ ALIEN** (`idmWeights` in `chroma.ts`, persisted). The user's objection to burying it is
the one that decided it: *"this would be the place to add the options for me to choose in the UI
instead of hard coding these parameters that I'll forget about."*

One dial rather than three, because three is the decision fatigue they ruled out, and because
the three only ever moved against each other. **0.5 reproduces the three constants exactly**, so
the racks judged at the midpoint stay reproducible — that is asserted, not assumed.

### `colour` — more modal than plain, not "is this Lydian"

The first instinct is to test for a named mode. Do not: that sells one route to the sound as
the rule, and it rejects Paperclip, which gets there by the opposite mechanism.

Instead, fit all six diatonic mode templates at all twelve rotations and ask **how much better
the best modal reading is than the best plain major-or-minor one**. The question that answers
is "is this more interesting than major or minor", which is the actual requirement. The mode
that wins is a by-product, and its characteristic degree is then checked to be genuinely
sounding so a near-tie between two templates cannot hand out a mode to anything.

### `withheld` — the Paperclip mechanism, generalised

The opposite route: the mode-deciding degree is simply absent, so nothing ever declares
itself. No 3rd at all is the strongest form and is also why quartal and sus voicings float; a
3rd present with no 6th is the weaker one, and is exactly what Paperclip does for its length.

Deliberately NOT including "no 7th" — it fires on every triad-only recording ever made.

## The rule is "nothing pulls home" — not "the 6th is missing"

An earlier draft of this design proposed scoring stems by whether they omit their 6th degree,
copying Paperclip directly. **That is too specific**, and it would have been wrong in two
directions:

- In a major-centred stem the deciding degree is the **4th** (Lydian vs major), not the 6th.
- **Lydian goes the opposite way.** It declares its mode perfectly clearly and still has no
  gravity. Scoring for ambiguity would have rejected it, and it is a classic route to this sound.

The property to measure is therefore not *which note is missing* but **whether anything pulls
toward a resolution**: a leading tone, a V chord, a cadence. Lydian qualifies because nothing
pulls. Paperclip qualifies because nothing pulls. Different mechanisms, same result, and a
"no pull" score admits both without betting on one trick.

The other common routes to the same place, worth recognising when they appear:

- **Lydian** — major with a raised 4th. Bright with no gravity.
- **Mediant motion** — chords a third apart instead of a fifth. Sliding sideways, not travelling.
- **Planing** — one chord shape dragged up and down in parallel, ignoring the key.
- **Non-equal tuning and deliberate detuning.** Richard D. James has been explicit about custom
  temperaments. This part cannot be notated and is a large share of the effect.

## IDM-ify is a search, not a transform

**The central conclusion, and it took a while to get to.** You cannot make a recording stop
cadencing. The chords are printed into the audio; no effect removes them.

But **any record has seconds where the chords are not moving** — a held pad before the change, a
vamp, an intro, a breakdown. Those bars already have the quality. So the app's job is not to
transform material into IDM, it is to **find the windows where the material is already there**
and loop those.

That reframing is what makes this buildable at all, and it is why the headline feature is a
scanner rather than an effect.

---

## The build

### One measurement unlocks everything: chroma

The app has no **chroma** data — how much of each of the 12 pitch classes is sounding, frame by
frame. That single measurement buys four things:

| | What | Value |
| --- | --- | --- |
| 1 | **Still windows** — loop where the chords stop moving | the big one; removes the hunting |
| 2 | **"Nothing pulls home" scoring** — rank stems and racks by lack of resolution | the actual IDM lever |
| 3 | **Re-rooting** — slide a bass loop so the same chord re-reads | reproduces Paperclip's real mechanism |
| 4 | Mode / clash information for free | supporting |

**Detune is deliberately last and smallest.** An earlier draft led with it because it was
cheapest to implement; that was the wrong order. It is a timbre trick, not the harmonic content.

### The seam already exists

`rankLoops()` in `web/src/lib/suggestSetup.ts:316-394` already enumerates candidate windows and
scores each one. Every loop-choosing path funnels through it — Suggest, Generate, Pulse Rack, and
the per-slot `bestLoop` rescue (`suggestSetup.ts:402`). The current score, at `:378`:

```ts
const score = energy * 3 + density * 2 + evenness;
```

**One term added here reaches every caller for free.** No new system.

### Two risks that must be designed around, not discovered

1. **Silence is perfectly still.** A quiet bar scores top marks on stasis and has nothing in it.
   The stasis term must be **gated on energy** — reward static-*and*-busy. Weighting energy above
   stasis is necessary but not sufficient; a hard floor is needed, or the quietest window in a
   track wins on tie-break.
2. **A still window can still be a boring window.** Keep `density` and `evenness` in the score
   rather than letting stasis dominate.

### Three pitch domains — the trap that mirrors the three time domains

`CLAUDE.md` has had to state four times that confusing file time, heard time and bars produces an
error of exactly the playback-rate factor and passes every per-function test. **Chroma has the
same structure, in pitch.**

| Domain | What it is | Used for |
| --- | --- | --- |
| **File pitch** | the pitch classes in the decoded buffer | measuring a stem, caching it, picking a loop *within* it |
| **Matched pitch** | file pitch + the slot's `pitch` after key matching | nothing on its own |
| **Heard pitch** | matched pitch + unlinked-pitch rate effects | **any score computed across more than one slot** |

Scoring a *rack* — "does this combination pull home", "do these stems clash" — must rotate each
slot's cached chroma by its own semitone offset before summing. Score the raw cached vectors and
you are grading the source files, not the thing playing. Chroma rotation is a 12-bin array shift,
so this is cheap; it just has to be remembered.

Within-stem loop picking is **file pitch** and needs no rotation — the slot's own offset is
constant across its windows.

### Where the root comes from

The pull term needs a root. Essentia's detected key is the obvious source, but **a `?` key is no
key** (`rootSemitone` returns null for a low-confidence detection, and a guess must not drive
anything). So:

- Detected key present → use it.
- `?` or absent → derive the root from the window's own strongest chroma bin, and **weight the
  pull term down**, because a root we guessed is not a root.
- Never let an absent root zero the whole score — fall back to stasis alone, the same
  "never measured stays in the pool" semantics `generateSlots` already uses at `:180`.

### Drums have no chroma

A drum stem's 12 bins are broadband noise spread across all of them. A pull score on it is a
number that means nothing — and `↯ Pulse Rack` deliberately picks **drumless** shapes while
`✦ Generate` deliberately takes **one drums** stem, so both paths hit this.

The measurement therefore needs a **pitched-ness gate**: a scalar for how concentrated the chroma
is (entropy across the 12 bins, or peak-to-mean). Below threshold the stem is unpitched and the
pull term is skipped rather than scored. Same shape as `stemTransients` (`loopSnap.ts`, cached
per stem), cached the same way in the same sweep.

Consequence worth naming: **chroma cannot rank a drum stem at all**, so for Generate's drums slot
the IDM switch changes nothing. That is correct, not a bug — but the UI must not imply otherwise.

### Implementation route

- **Goertzel per pitch class on the main thread** — 12 resonators x ~5 octaves, no FFT, no new
  dependency, cached per buffer in a `WeakMap` exactly like `frameProfile` at
  `suggestSetup.ts:248-282`. `rankLoops` already runs on a decoded in-memory buffer and already
  builds a cached per-buffer frame profile, so this matches house style and sidesteps the worker
  heap question.
- **Rejected: Essentia `HPCP`/`Chromagram` in the worker via `FrameGenerator`** — it materialises
  every frame in the WASM heap at once (~100MB on a 5-minute stem), the same failure that killed
  `RhythmExtractor2013`. If the worker route is ever taken: frame in JS, `arrayToVector` one
  frame at a time, delete in a `finally`.
- **Cost check before committing.** `rankLoops` runs per slot over many windows, and Suggest runs
  it across a whole rack. Frames must be built **once** per buffer and each window must be a cheap
  reduction over that array, never a re-analysis. `estimateBpm` is the precedent and the warning:
  ~30ms per stem, memoised in a `WeakMap`, and `CLAUDE.md` says never to call it in a render path.
  Measure the frame pass on a 5-minute stem first; if it is not comfortably under ~100ms it
  belongs in the worker after all.

### Caching for the library sweep

Follow the `stemTransients` precedent exactly — most recent addition, best documented:

- Add `stemChroma?: Record<string, number>` to `CachedTrackMeta`
  (`web/src/lib/trackMetaCache.ts:3-26`). A **separate map**, not a field inside `stemAnalysis`;
  absence must read as *not measured*, never as zero. **No `DB_VERSION` bump** — every new field
  is optional for exactly this reason.
- Extend the completeness gate `alreadyMeasured` (`web/src/lib/analyzeLibrary.ts:60-66`) so old
  records heal on the next sweep.
- Always re-read `getTrackMeta` immediately before `putTrackMeta` and spread — four stems share
  one row and write concurrently. Both existing write sites document this.
- Feed it into `Candidate` in `web/src/lib/generateSlots.ts:72-79` alongside `density`, keeping
  "never measured stays in the pool" semantics (`:180`).
- **Two scalars per stem, not one**: the stasis/pull summary *and* the pitched-ness gate. Both in
  the same sweep, or it is a second pass over the library later.

**Sweep cost**: time one stem end to end (fetch + decode + chroma) and multiply by the stem count
before building. A long sweep is acceptable only because `alreadyMeasured` makes it resumable and
incremental — it must never block the UI, and an interrupted sweep must leave every record it
finished permanently measured. Confirm the existing sweep already behaves that way rather than
assuming.

---

## Wiring: nothing silent, nothing changed by default

**The decision that matters most.** No existing behaviour may change without the user flipping
something visible.

`Generate` (`MultiPage.tsx:2665-2686`) and `↯ Pulse Rack` (`:3218-3293`) both run
`handleComputeSuggestions()` and then silently take `handlePickSuggestion(0)` — neither shows the
list. A scoring change would therefore alter both one-press buttons invisibly. Not acceptable.

Instead:

- **An `IDM on/off` toggle in the transport, beside Generate, default OFF.** Mirror the existing
  `auto-match on/off` control — same shape, same persistence. Off = today's behaviour byte for
  byte. On = Generate and Pulse Rack prefer still, low-pull windows. (The switch was also going to
  apply a cents detune; that half is cut — see **Cents detune — CUT**.)
- **The Suggest panel labels the still racks** in its existing proposal chip (the
  `tight · 6-8 bar · tempo bas…` note), so flipping through the list shows which is which. The
  panel's own ordering is untouched either way.
- Stasis and pull weight **below energy** when on: loudness still wins, they break ties. A
  preference, never a gate — on a track with no still section nothing gets rejected.

Reversibility already exists: `handlePickSuggestion` takes an undo snapshot before applying, and
saved sessions are never touched by any of this.

### What flipping the toggle does to a rack already loaded

This decides whether the control feels broken:

- **Loop preference applies to the next pick only.** It must **not** retroactively re-loop a rack
  the user has arranged — that would discard hand-set loops with no undo.

### Toggle persistence

Mirror `auto-match on/off`: a localStorage key, restored on load, and included in
`MultiMasterSettings` so it reaches the `multi-state.json` snapshot via `buildExport`. A rack
reloaded with the switch silently off would sound different from the one that was saved.

---

## Re-rooting

The only item here that reproduces the **actual mechanism** of the reference track rather than
approximating its character — and for a while it was buried as a footnote, which undersold it.

Paperclip's entire "progression" is one pitch collection (D F A C E) with the bass stepping
D to F, re-reading it as Dm9 then Fmaj7/9. No new notes, no pitch shift, no stretch. The only
thing that moves is which note the bass sits on.

**The app can already do this.** `Move` slides a loop region by a quarter bar at a time, length
unchanged ("Move changes *what* is looped, Phase changes *when* it lands"). Slide a bass slot so
its loop lands on a different note under the same chord and the effect is there.

What chroma adds is **knowing which offsets land where** — the per-frame pass already gives the
dominant pitch class at every point in the buffer, so it can say "move this bass loop forward
three quarters of a bar and its root becomes the fourth". That turns a blind nudge into a
labelled choice.

Shape: a small readout or picker on a bass-ish slot offering the two or three loop offsets whose
roots sit on consonant degrees of the key anchor's chord. Not a new audio path, not a new
persisted field — it writes `loopStart`/`loopEnd`, which `Move` already does.

**Sequence it right after the scanner.** If the chroma scorer is good enough to pick still
windows it is good enough to label roots, and it reuses the same per-buffer pass.

---

## Cents detune — CUT

**Not built, and not buildable as designed.** Kept here because the reason is a property of
this app that will catch the next idea in this area too.

**In vandelay, pitch IS playback rate.** There is no separate pitch control — `slotPlaybackRate`
folds `pitch` into the rate, which is why `linkPitch` exists at all. So a detune of +10 cents
also makes the slot run **0.58% fast**, and that collides with the app's central guarantee:
`rackSync.test.mjs` §2 asserts **under 1ms of accumulated drift over 256 bars**, and a 0.58%
rate difference drifts roughly **nine seconds** over that span. At 17 cents it also exceeds the
0.01 stretch-ratio threshold in `staleTempoIds`, so auto-match would flag every detuned slot
stale and re-stretch it — the feature fighting the matcher, every time the knob moved.

Three escapes were considered and all cost more than the feature is worth:

| Escape | Why not |
| --- | --- |
| Compensate by lengthening the loop region by the same ratio | Keeps wall-clock loop duration, so no drift — but it rewrites loop bounds behind the user's back and fights Snap/quantize, which round regions to whole bars (invariant 30 keeps those concerns separate for good reason) |
| Compensate with `stretch` | `stretch` is a synchronous SoundTouch buffer rebuild wrapped in the hold/release machinery of invariant 17b. Driving it from a knob is unusable |
| A real pitch-shifter node (`Tone.PitchShift`, available in Tone 15.1.22) | The honest option, and the one to revisit. It gives pitch without touching time, and never goes near the rate formulas. But it is granular, so it warbles; and it must sit in **every** slot's chain at all times, because a shifter on only the detuned slots delays those slots by roughly its window (30–80ms) and that relative offset is an audible flam against the rest of the rack |

The pitch-shifter route is viable and is where to start if this is picked up again. It was
skipped because detune was always the smallest item here — a timbre trick, not the harmonic
content — and paying for a node in every slot, always running, to get it is the wrong trade
before the scanner exists.

**If it is ever picked up again**, these are the constraints that were already worked out, kept
short because none of them is actionable until the mechanism question above is settled:

- **A uniform offset does nothing.** The blur exists only in the *disagreement* between slots —
  one up 6 cents, another down 4 — so any switch must **spread** values across the rack, not
  apply one. A detune that moves the whole rack together just transposes it.
- **It cannot ride on `pitch`.** `computeIsMatched` tests `(((diff % 12) + 12) % 12) < 0.01`, and
  0.07 semitones fails that, so folding cents into `pitch` drops the MATCHED badge on every
  detuned slot and fires `clearMatch`. It needs its own field.
- **Eight `saveSlotSettings` call sites** would each have to carry it (invariant 21), plus the
  session snapshot and the undo snapshot in `handlePickSuggestion`. Match Keys, Match All, the
  octave buttons and `handleApplyPreset` all write whole slot patches and would each need to
  leave it alone.
- **Whatever produces the spread must be deterministic**, derived from the slot id rather than
  `Math.random()`, or an export differs from what was heard (invariant 2, and the reason
  `stepJitter` is a seeded hash).
- With the `PitchShift` mechanism, **none of the rate-formula work applies** — that was the
  largest piece of the original plan and it evaporates, because the shifter never touches rate.


## DROWN — the Gas texture, per-slot

A per-slot button, **not** transport-wide: a rack-wide version would re-add the `+ GENRE` button
that was deliberately deleted.

### Ship it as a built-in `MultiPreset`

The live preset system is `MultiPreset` (`web/src/lib/multiSettings.ts:133-140`) applied by
`handleApplyPreset` (`MultiPage.tsx:2371-2400`), which already preserves stretch and tempo
relation. Reuse it wholesale. The gap to close: `loadMultiPresets` only reads localStorage, so
built-ins need merging into that list.

**`vibePresets.ts` is dead (zero importers) and must not be built on.**

### The recipe is NOT specified

The *plumbing* is low risk — an existing preset mechanism plus one new node. **The recipe is not
written and cannot be written from a desk.** What cutoff, how resonant, how long a tail, how wet,
how much saturation, how slow an attack: every one is a number to be found by ear, and
`vibePresets.ts` has Gas-ish values that **were never heard in this app**, so they are a starting
point and nothing more.

Budget a listening pass, not just an implementation pass. Practical approach: wire the preset
mechanism with placeholder values, dial the six numbers live on a real rack, save what sounds
right as the built-in. One short session rather than a guess.

### What it sets, and the one thing missing

Available today: `sweepFreq`/`sweepRes` (lowpass, 30Hz–20k — **unused by every existing preset**,
and exactly what this needs), `eqHigh`, `reverbDecay` (to 10s) + `reverbWet`, `grit` for
saturation.

Missing: **nothing in the app softens transients.** There is no compressor or envelope shaper;
the only attack control is `attackFor` inside Pulse, which applies only within a pattern. This is
the one genuinely new audio node — a slow-attack shaper in the slot chain. Keep it small and
default to off so it costs nothing on slots that do not use it.

### DROWN fights Pulse, and one of them has to win

**An unstated ordering that would have shipped broken.** `↯ Pulse Rack` writes its voicing pass
**last** and deliberately caps exactly what DROWN raises: invariant 39 records it setting reverb
to **≤1.6s / 18%**, grit and bass boost to 0, chain gain to unity, slot gain capped at 0dB —
"every one of those is a thing Generate's screw pass does in the opposite direction, which is why
chaining the two meant undoing most of the first."

DROWN sets long reverb and a low cutoff. So on a pulsing slot:

- DROWN then Pulse → Pulse's voicing pass undoes DROWN.
- Pulse then DROWN → DROWN buries the pattern and the hits stop reading as hits.

Neither is a bug in either feature. **Decide and document the order.** Recommendation: **DROWN
wins, but respects the pulse voicing ceilings** — a DROWN applied to a slot carrying a pattern
uses a reduced recipe (shorter reverb, cutoff still low, voice bus trim untouched) rather than the
full one. A long tail on short slices is a wash with holes in it, which is the thing invariant 39
says Pulse Rack exists to avoid.

Whatever is chosen needs a line in `pulse-mode.md` and a rule in `surfaceCoverage` — this is
precisely the kind of cross-feature interaction that passes every test and sounds wrong.

### Node placement — one factory, two contexts

The transient shaper goes in `multiChain.ts`, which builds the chain for **both** live and offline
(`createOfflineMultiEqChain`). Adding it to one and not the other is the
export-does-not-match-playback failure (invariant 2). §12 of surfaceCoverage enforces that
`Tone.Distortion` is the **first node after Player** and that both offline chain factories return
the distortion node as the chain input — so the shaper goes **after** distortion, not before, or
it breaks an enforced rule.

Also: `rawContext.createConvolver()`, not `getContext().createConvolver()`, if any convolution is
involved — the latter delegates silently live and breaks in `Tone.Offline`, which is how the
spring reverb was found to be missing from every export.

---

## Build order

| | What | Why here |
| --- | --- | --- |
| — | Throwaway gate script | **DONE** — five iterations, see below |
| 0 | Documentation corrections | **DONE** |
| 1 | **Chroma → still windows + stillness scoring** | **BUILT** — `web/src/lib/chroma.ts`, wired into `rankLoops`, `NORMAL / IDM` switch in the transport |
| 1a | **Scale character — `colour` + `withheld`** | **BUILT** — same chroma pass, same switch. Four defects found building it, below |
| 1b | **Re-rooting** | reproduces the reference track's actual mechanism; same machinery |
| — | ~~Cents detune~~ | **CUT** — pitch is rate here, so it drifts the rack. See its section above |
| 3 | DROWN | plumbing is easy, the recipe needs ears |
| — | BEAT | separate; see `under-beat.md` |

### The gate: RUN over 66 tracks, five iterations — here is the converged answer

A standalone script (numpy + ffmpeg, no app code, nothing persisted) over every separated
track in the library, iterated five times against what the numbers showed. Three iterations
found real defects. **Read this before touching the scorer** — most of it is things that look
right and are not.

#### The answer: use the CONTINUOUS stasis term as the primary signal

Ranked by stasis alone over 66 tracks, the ordering is graded and correct, with no overlap
between the three bands:

| band | tracks | stasis |
| --- | --- | --- |
| drones / minimalism | Reich *Six Marimbas*, SCSI 9, *Crossing*, *Slipping Beauty*, Organum | **0.881** (0.744–0.893) |
| **two-chord vamp** | **EKT *Paperclip*** | **0.677** |
| songs with progressions | Grieg, Strauss, Whitney, *You're Still The One*, *Ettrick Lady* | **0.568** (0.529–0.599) |

Paperclip lands 43rd of 66 — below every drone, above every ballad and every orchestral piece.
**Musically exactly right**: it is a two-chord vamp, not a drone, and the metric says so. The
premise of this whole document therefore holds: **harmonic stasis is measurable off chroma and
it separates the material we want from the material we don't.**

#### Five findings, in the order the numbers forced them

1. **The timescale is load-bearing, and the obvious choice gives nothing.** Measuring chroma
   movement between adjacent 186ms frames separated nothing — gap **+0.002**, with Grieg (0.884)
   scoring *above* Paperclip (0.885). Frame-to-frame distance measures texture jitter, which
   every recording has in equal amount. Averaging into **~1.5s blocks** first took the gap to
   **+0.173**. Harmony moves over seconds; measure it over seconds.
2. **The chroma must be whitened, or everything downstream is built on mush.** Summing raw FFT
   magnitude gave a near-flat vector — concentration **0.028** on Paperclip. The right notes were
   on top (its actual collection) but barely above the floor, and cosine similarity between two
   nearly-uniform vectors is always high. Log-compressing, subtracting the per-frame spectral
   median, then sharpening the chroma by its own mean took concentration to **0.19–0.45**.
   **Plain `log` without whitening is worse than raw** (concentration 0.005, top notes become
   garbage) — so this is not an optional polish step.
3. **"Count the distinct chords" is a DRONE detector, not a stasis measure. Do not use it as the
   primary term.** It looked like the best signal on the first seven tracks (static 2.0 vs
   cadential 5.0) and that was an artefact of having no vamp in the sample. Across 66 tracks it
   is effectively binary — **1–2 states for drones, 6–7 for everything else** — and it puts
   Paperclip at 6, identical to a pop ballad. A sweep of the sharpening exponent showed the
   boundary is a **cliff, not a gradient**: at 1.0 everything collapses to 1–3 states; at 1.1 and
   above the vamp jumps straight to 6 and sits on the songs. The song-minus-vamp gap is **0.0 at
   every setting above 1.0**. No tuning separates a vamp from a song. Keep it *inverted and
   demoted* — a window at 1 state is a drone, which is a reason to look elsewhere if IDM rather
   than ambient is wanted — but it cannot carry the score.
4. **The leading-tone term false-positives on reverb-dense material, and the fix works.**
   DeepChord *dc14* — archetypal dub techno — scored 0.500 on leading tone, the highest of any
   static track, and fell to 39th of 66. Dense reverb smears broadband energy into every bin
   including the leading tone. Weighting the reading by chroma concentration (the pitched-ness
   gate this document already calls for) moved it to **15th**, its reading going 0.500 raw to
   0.028 weighted.
5. **The silence risk is real, and now measured rather than assumed.** Grieg's quietest window
   (3.7% of peak energy) scores stasis **0.853 against its own median of 0.760** — the stillest
   part of the track is the part with nothing in it. The energy gate is mandatory.

#### Two hypotheses tested and REFUTED

Recorded so they are not re-proposed as improvements:

- **Comparing pitch-class SETS instead of weighted chroma.** The reasoning was sound — re-rooting
  keeps the note set and changes only the weights, so binarising should see Dm9 and Fmaj7/9 as
  one thing. It destroyed the signal instead: Reich went to 3 states, DeepChord 6, Paperclip 7,
  and the progressions stayed at 7–8. Binarising discards exactly the information that worked.
- **Analysing stems instead of full mixes.** `rankLoops` runs on a stem, so this *should* have
  helped, since drums and vocals smear the chroma. Paperclip's `other` stem does read its
  collection correctly (A F C D E) and its stasis separates from the progressions (0.700 vs
  Grieg 0.591, Strauss 0.618) — but its state count stayed at 5. Stems are the right operating
  condition and should be used; they are **not** a fix for finding 3.

#### What this changes in the design above

- **Primary term: continuous stasis** over ~1.5s blocks of whitened chroma, weighted below
  `energy` as already specified.
- **Secondary: leading-tone prominence, concentration-weighted.** Corroboration only; it is the
  weak half of the measurement.
- **State count: inverted and demoted**, as a guard against drones rather than a stasis score.
- **Drop the V-I cadence detector entirely.** It fired on zero windows across all 66 tracks,
  including a Romantic concerto that cadences every few bars. Block-level matching is too coarse
  to catch root motion by fifth.
- **Target a BAND, not a maximum — decided.** Ranking on stasis alone biases the library-wide
  picker toward drones, because drones legitimately score highest (0.88+ against Paperclip's
  0.677). **Aim for roughly 0.65–0.80, i.e. Paperclip's register, and score a near-1.0 window
  DOWN rather than up.**

  Why: a drone has nothing happening inside it, so Pulse has no attacks to re-trigger and the
  layering has nothing to chew on — the two-chord vamp is what gives movement without
  resolution, which is the entire point of this document. Scoring maximum stasis optimises for
  the one kind of material the rest of the app cannot do anything with.

  This is a **reasoned guess, not a measured result**: the numbers establish the three bands and
  say nothing about which is better to listen to. It is one constant, so revise it on first
  listen — and if a drone-heavy rack turns out to sound right after all, the change is removing
  the upper bound, not rebuilding anything.

**Scope note:** all of the above measures whole-track medians. The feature picks the best
*window within one stem*, which is an easier problem — so these numbers are a generalisation
check, not a forecast of loop-selection quality. **That still needs ears.**

#### Two more defects the TypeScript port found

The gate was Python. Porting it turned up two bugs the whole-track medians had hidden, both
now pinned by `chromaScore.test.mjs`:

6. **`concentration` has to be measured BEFORE sharpening, or it measures nothing.** Sharpening
   subtracts the mean and clamps, so it manufactures peaks out of whatever happened to sit above
   average — including pure noise, which scored **0.34** post-sharpen and so read as *more*
   pitched than real music, defeating the very gate it exists to feed. Pre-sharpen the scale is
   small but honest: white noise 0.008, ordinary tonal material 0.07, a sustained triad 0.16.
   The Python gate measured post-sharpen and got away with it only because it never tested an
   unpitched input — its relative ordering across real music survived.
7. **The tonic is NOT the loudest pitch class, and the pull term needs the tonic.** A bare
   C-major-to-G7 alternation has G sounding in both chords, so G wins on energy, an argmax root
   calls the piece G major, and the leading tone being looked for becomes F sharp — which is not
   there. A textbook dominant reported **zero pull**. Fixed with Krumhansl-Schmuckler key
   profiles, which weight scale function rather than loudness. With a proper tonal fixture
   (bass on the chord root, dwelling on home) the same progression now reads 0.18 while a
   Lydian drone reads 0.

Both are the same class of error as finding 3: a measurement that looks correct, passes on the
sample you happened to try, and is meaningless on the input it was built to judge.

#### Four more defects the scale half found

Every one of these passed its own unit test while being wrong, and three of them failed
*silently* — a confident number about nothing rather than an error.

1. **Krumhansl cannot find a modal tonic, and fails in the shape of a working feature.** Its
   two profiles are major and minor, so a C Lydian collection — which IS the G major
   collection — comes back as G major, and the test for the raised 4th then asks about C sharp
   and returns a confident zero. Dorian passed while Lydian and Phrygian scored EXACTLY 0.000.
   An exact zero across several fixtures is the signature of asking about the wrong note.
2. **A pitch collection cannot name its own mode at all.** C Lydian and E natural minor are the
   same seven notes; which you hear depends on where home is, and nothing in a folded chroma
   says where home is. The template fit picked E minor for a C Lydian pentad, which is not a
   wrong answer so much as an unanswerable question. What settles it on a record is the bass,
   so the low band (`BASS_HI_HZ`, 200Hz) now gets its own chroma and supplies a **soft** tonic
   prior — soft because a vocal stem has no bass and a wrong prior must not override a clear
   reading.
3. **Unequal template norms let the shape of a template decide the fit.** Giving the four
   colour modes a characteristic degree and the two plain modes none made the plain templates'
   norms smaller, so they won ties they should lose: Phrygian scored 4.70 against Aeolian's
   4.71 on a textbook flat-2nd voicing, i.e. *declaring the mode made it fit worse*. All six
   templates now carry identical weights in a different order. Which degree gets the extra
   weight matters too, and the obvious choice is wrong — Ionian's characteristic degree is the
   **natural 4th** (the note Lydian raises), not the major 7th. Using the 7th made every maj7
   chord read as plain Ionian and collapsed Lydian from 0.35 to 0.03, because a Lydian voicing
   has a major 7th in it as well.
4. **A bare triad withholds almost everything, and means nothing by it.** `withheld` scored
   full marks on a sustained major triad, because a three-note chord has no 6th by definition —
   every held pad in the library would have won. Withholding is only a choice once the rest of
   the scale has turned up and declined to include that one note, so the term is scaled by how
   populated the scale is at all (`fill`, 0 at a triad, 1 by about five degrees).

Two fixture lessons from the same session, both of which made a test assert the opposite of
what it claimed:

- **Sounding a whole seven-note scale at once is a tone cluster, not a mode.** Fourteen
  partials fight for the same whitened spectrum and the flat 2nd came out at 0.1 against its
  neighbours' 2.6. No record plays a scale as a chord — the fixtures are voicings.
- **A five-note stack of fourths is a pentatonic.** C-F-B♭-E♭-A♭ has a third over whichever
  note you call home, so it tested the opposite of the "no third" property it was named for.

#### Scripts

| | |
| --- | --- |
| `scripts/idm-gate-check.py` | first labelled-control run (7 tracks, verbose per-metric output) |
| `scripts/idm-gate-wide.py` | whole-library run and the cluster-threshold sweep |
| `scripts/idm-gate-sharpen.py` | the sharpening sweep that killed the state-count term |

## Success criteria

Deliberately things the user can judge, not numbers only the code can see.

| Part | Done when |
| --- | --- |
| **Gate** | the score separates a static track from one that cadences, and a quiet intro does not win |
| **Scanner** | press `✦ Generate` ten times with IDM on and ten off; **you can tell which is which without being told.** If the two sets are indistinguishable the feature does nothing, whatever the numbers say |
| **Scale half** | the racks it picks sound *modal* — floating, neither happy nor sad — rather than merely static. A static plain-major loop means `colour` is not carrying enough weight; a rack that sounds out of key means it is carrying too much |
| **Re-rooting** | on a bass slot, the offered offsets land on notes that sound right under the rack |
| **DROWN** | one press turns a loop into one continuous object instead of an audibly repeating sample, and pressing it on a pulsing slot does not destroy the pulse |

**Every criterion above is a listening test.** That is the nature of the work, but it means each
part needs a session with the user, not a green test run.

---

## Testing

**Neither existing suite can hear.** Both verify structure and timing only. A dead still-window,
a loop that technically scores well and sounds like nothing — both pass green.

### But the scorer itself IS testable, and this is the belt

The stasis/pull score is a **pure function over a chroma array**. Unlike everything else here it
can be tested properly, with synthetic input and no audio at all:

| Synthetic input | Must score |
| --- | --- |
| a constant chroma vector | high stasis |
| **a constant vector at near-zero energy** (silence) | **low** — the silence-floor guard, asserted, not hoped for |
| a ii–V–I rotation with a leading tone | low (high pull) |
| a static Dm9 ↔ Fmaj7 re-rooting (same collection, root alternating) | **mid-high on stasis** — above any progression, below a drone. It must NOT be required to score as one chord: the wide run showed no chroma setting does that (finding 3) |
| a Lydian vector (raised 4th, no leading tone) | high — guards the "ambiguity" misreading |
| broadband noise across all 12 bins | flagged unpitched, pull term skipped |
| Lydian, Phrygian, Dorian voicings **with a bass on the root** | `colour` high — and the bass is not optional, see defect 2 |
| a sustained major triad | `withheld` **near zero** — it omits most of the scale by definition |
| a populated scale missing its 6th | `withheld` high — the Paperclip mechanism |
| a I–IV–V–I in plain major | `colour` **below every mode**, and `pull` above zero |

The last row is the one that decides whether any of this is a feature. If ordinary tonal music
also scores, "prefers modal material" just means "prefers material", and the switch reorders the
ranking without changing the sound.

That table is the real specification of the feature and belongs in the test suite, not in prose.
It is also the only part of the scanner that can regress silently, so it is worth pinning hardest.

**Built as `web/src/lib/__tests__/chromaScore.test.mjs`** (35 checks, in `npm test`). It runs the
REAL module rather than a mirrored copy — `chroma.ts` is a plain library with exported pure
functions, so the test transpiles it through esbuild (already a dependency) and imports it. None
of the drift problem `rackSync` has. The assertion that matters most is that
`stillnessScore(0.68) > stillnessScore(0.88)`: the measured vamp must beat the measured drone, or
the feature has quietly become a drone finder again. Section 6 adds the scale half, and its
load-bearing assertion is the plain-major row above — three of the four defects it found
returned a confident number about nothing rather than an error, so a test that only checks
"modal material scores" would have passed throughout.

### Rules to add to `surfaceCoverage`

Per the repo's own instruction — prefer a rule in `surfaceCoverage` over a line of prose:

- The stillness term is additive and weighted below energy; it defaults off. **Added.**
- The scale terms ride in the same switch and go through the one weighting helper, so two
  callers cannot disagree about which half of the scale matters. **Added.**
- The balance is one dial the user can see, not three buried constants. **Added.**
- The dial's midpoint reproduces the constants it replaced, so judged racks stay
  reproducible; it is monotonic, and a bad stored value falls back rather than inverting.
  **Added** (in `chromaScore`).
- Every IDM call site reads the dial, not just the switch. **Added.**
- `colour` asks "more modal than plain", never "is this Lydian". **Added.**
- All six mode templates carry identical weights, so a norm cannot decide a fit. **Added.**
- The tonic takes a prior from the bass band. **Added.**
- Both scale terms are gated on pitchedness, like pull. **Added.**
- The **three pitch domains** stay distinct, mirroring the three-tempo-domains rule.
- A rack-level chroma score **rotates** each slot's cached vector by its own offset before summing.
- Rack-wide chroma scoring never runs on a stem flagged unpitched.
- DROWN's recipe respects the pulse voicing ceilings.

### Other verification

- `cd web && npm test`, `npx tsc --noEmit`, `npm run build`.
- `npm run drive -- --shots <dir>` and **open the screenshots** — a clean exit only proves the
  shell rendered.
- Back up `multi-state.json` before any driver run and check its sha afterwards.

---

## Backing out

| Part | How it backs out | What it leaves behind |
| --- | --- | --- |
| chroma | the `IDM` toggle off = today's scoring byte for byte | cached `stemChroma` rows (harmless optional fields) |
| DROWN | it is a preset; not applying it costs nothing. The shaper defaults to off | one extra node per slot, transparent at default |

The precedent to avoid is S.ECHO/B.KNOB: a control hidden from the UI while its nodes kept
running, so presets could still write values with nothing visible to undo them. **A feature
switched off here must be switched off in the audio graph, not just in the UI.**

Sessions and presets are never rewritten by any of this, and `handlePickSuggestion`'s undo
snapshot covers the rack-level changes.

---

## Open questions — resolve by measurement, not discussion

1. **Is the main-thread chroma pass fast enough?** Time one 5-minute stem. Over ~100ms and it
   moves to the worker, which changes the implementation route.
2. **How long is a full library sweep?** Time one stem end to end, multiply by the stem count. If
   it is hours rather than minutes, the sweep needs to be opt-in.
3. ~~**Does the no-pull score correlate with the sound?**~~ **ANSWERED — yes**, over 66
   tracks. See the gate section for the numbers, the five findings and the two refuted
   hypotheses. Two things remain open inside it: whether the *chosen loops* sound right (ears
   only), The band-vs-maximum question is now DECIDED in favour of a 0.65–0.80
   band (Paperclip's register) — see the design note; that one is a reasoned guess awaiting a
   listen, not an open investigation.
4. ~~**How many cents is the right spread?**~~ **MOOT** — detune is cut, see its section.
5. **DROWN vs Pulse ordering** — the recommendation above is a guess; one listen settles it.
6. ~~**Are the scale weights right?**~~ **ANSWERED by making it the user's call.** Six rounds at
   the hardcoded midpoint were consistently listenable and consistently ambient techno rather
   than IDM. It is now the STILL ←→ ALIEN slider; the remaining question is only where on it
   each kind of material wants to sit, which is a listening note rather than a design one.
7. **Does the bass prior survive real stems?** It is validated on fixtures with a clean bass
   note. A drums-and-bass stem where the kick dominates the low band is the case to check; the
   `1.6 / 12` flatness guard exists for it but has not been measured against real audio.

---

## Naming

Rejected candidates, recorded so they are not re-proposed: `still loops` (both words read as
several parts of speech), `HOVER` (vague), `modal` / `modality` / `mode` (overloaded, and "modal"
means a popup in a web codebase), `diatonic` (describes nearly all music, so says nothing),
`Lydian` (would be a lie — the feature does not do Lydian), `vamp` (unfamiliar term, fails the
intuitiveness test), `drone` (reads as the genre, which is not IDM), `GAS` (just the band's name).

**IDM** won because it is what the user called it unprompted throughout. **DROWN** likewise.
