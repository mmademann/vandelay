/**
 * The IDM stillness scorer, tested against synthetic input.
 *
 * Why this file exists, and why it is different from the other two suites:
 *
 * `surfaceCoverage` reads source text and `rackSync` mirrors formulas by hand, both because
 * the code they cover lives inside React components and is not exported. `chroma.ts` is a
 * plain library with exported pure functions, so this suite does the better thing and runs
 * THE REAL CODE — transpiled through esbuild, which is already a dependency. There is no
 * mirrored copy here to drift out of date.
 *
 * What it pins is the measured result from `scripts/idm-gate-*.py`, which ran over 66 real
 * tracks before any of this was written. Those numbers are the specification:
 *
 *     drones / minimalism      stillness ~0.88
 *     two-chord vamp           stillness ~0.68   <- the target
 *     songs with progressions  stillness ~0.57
 *
 * The scorer must preserve that ORDER and must put the vamp on top, because a drone gives
 * Pulse no attacks to re-trigger. A test that only checked "stiller scores higher" would
 * pass on a scorer that prefers drones, which is the exact mistake this encodes against.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function ok(name, cond, why = "") {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${why ? `\n        ${why}` : ""}`); }
}
function section(name) { console.log(`\n${name}`); }

// --- load the real module, types stripped ---------------------------------------------
const esbuild = require(join(here, "../../../../node_modules/esbuild"));
const srcPath = join(here, "../chroma.ts");
const js = esbuild.transformSync(readFileSync(srcPath, "utf8"), {
  loader: "ts", format: "esm", target: "node18",
}).code;
const mod = await import("data:text/javascript," + encodeURIComponent(js));
const { chromaProfile, stillnessIn, pullIn, stillnessScore, concentrationOf, STILL_BAND,
        scaleCharacterIn, scaleScore, idmWeights, IDM_BALANCE_DEFAULT } = mod;

// --- synthetic audio ------------------------------------------------------------------
const SR = 44100;
const NOTE = {}; // semitone offsets from C4 for readability
["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"].forEach((n, i) => { NOTE[n] = i; });
const hzOf = (pc, octave = 4) => 440 * Math.pow(2, (pc - 9 + (octave - 4) * 12) / 12);

/**
 * A fake AudioBuffer. `chromaProfile` touches only getChannelData and sampleRate, and keys
 * its cache on object identity, so a plain object is a faithful stand-in.
 */
function bufferOf(seconds, fill) {
  const data = new Float32Array(Math.round(seconds * SR));
  fill(data, SR);
  return {
    sampleRate: SR,
    length: data.length,
    duration: data.length / SR,
    numberOfChannels: 1,
    getChannelData: () => data,
  };
}

/** Sustain `chords` in sequence, each for `holdSec`. A chord is a list of pitch classes. */
function chordTone(seconds, chords, holdSec) {
  return bufferOf(seconds, (d, sr) => {
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      const chord = chords[Math.floor(t / holdSec) % chords.length];
      let v = 0;
      for (const pc of chord) {
        // Two octaves plus a weak third harmonic, so the folded chroma has something to see.
        v += Math.sin(2 * Math.PI * hzOf(pc, 3) * t) * 0.5;
        v += Math.sin(2 * Math.PI * hzOf(pc, 4) * t) * 0.4;
        v += Math.sin(2 * Math.PI * hzOf(pc, 5) * t) * 0.15;
      }
      d[i] = (v / (chord.length * 1.05)) * 0.8;
    }
  });
}

/**
 * A progression with a bass note on each chord root, so the tonic is unambiguous.
 *
 * `chordTone` alone is not good enough for the pull tests, and finding that out was the
 * point: a bare C-to-G7 alternation with no bass has G sounding in both chords, so G wins on
 * energy and key estimation calls the whole thing G major — at which point the leading tone
 * being looked for is F sharp, which is not there, and a textbook dominant reports no pull.
 * That is a fair reading of genuinely ambiguous input. Real tonal music puts the bass on the
 * root and dwells on home, so the fixture does too.
 *
 * `prog` is [chord, seconds] pairs, looped.
 */
function tonalProgression(seconds, prog) {
  const total = prog.reduce((a, [, d]) => a + d, 0);
  const spans = [];
  let at = 0;
  for (const [chord, dur] of prog) { spans.push([at, at + dur, chord]); at += dur; }
  return bufferOf(seconds, (d, sr) => {
    for (let i = 0; i < d.length; i++) {
      const t = (i / sr) % total;
      const span = spans.find(([a, b]) => t >= a && t < b) ?? spans[0];
      const chord = span[2];
      let v = Math.sin(2 * Math.PI * hzOf(chord[0], 2) * t) * 0.8;
      for (const pc of chord) {
        v += Math.sin(2 * Math.PI * hzOf(pc, 4) * t) * 0.4;
        v += Math.sin(2 * Math.PI * hzOf(pc, 5) * t) * 0.15;
      }
      d[i] = (v / (chord.length * 1.1)) * 0.8;
    }
  });
}

const C_MAJ = [NOTE.C, NOTE.E, NOTE.G];
const F_MAJ = [NOTE.F, NOTE.A, NOTE.C];
const G_DOM = [NOTE.G, NOTE.B, NOTE.D, NOTE.F];   // V7 — carries the leading tone
const D_MIN9 = [NOTE.D, NOTE.F, NOTE.A, NOTE.C, NOTE.E];
const F_MAJ79 = [NOTE.F, NOTE.A, NOTE.C, NOTE.E, NOTE.G];
const C_LYD = [NOTE.C, NOTE.E, NOTE.G, NOTE.B, NOTE["F#"]]; // raised 4th, no leading-tone pull

const WIN = 24; // seconds of analysis window — comfortably more than 3 blocks

section("1. the chroma actually finds the right notes");
{
  const p = chromaProfile(chordTone(WIN + 4, [C_MAJ], 100));
  ok("a sustained triad yields blocks", p.count >= 8, `count=${p.count}`);
  const mean = new Array(12).fill(0);
  for (let b = 0; b < p.count; b++) for (let c = 0; c < 12; c++) mean[c] += p.blocks[b * 12 + c];
  const order = mean.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
  const top3 = new Set(order.slice(0, 3));
  ok("C major reads as C, E, G",
     top3.has(NOTE.C) && top3.has(NOTE.E) && top3.has(NOTE.G),
     `top3 = ${order.slice(0, 3).join(",")} (want 0,4,7)`);
  // Asserted RELATIVE to noise rather than against an absolute figure. `concentration` is
  // measured pre-sharpen, where the whole scale is small — a sustained triad sits near 0.15
  // and white noise near 0.008 — so an absolute threshold here would be a magic number that
  // silently rots the moment the pipeline is retuned. The property that matters is that music
  // and mush are far apart.
  let seed = 999;
  const noiseConc = chromaProfile(bufferOf(WIN + 4, (d) => {
    for (let i = 0; i < d.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      d[i] = (seed / 0x3fffffff - 1) * 0.5;
    }
  })).concentration;
  ok("and a triad is an order of magnitude more concentrated than noise",
     p.concentration > noiseConc * 8,
     `triad=${p.concentration.toFixed(4)} noise=${noiseConc.toFixed(4)} — if these are close, `
     + "the whitening has failed and every later stage is comparing flat vectors");
}

section("2. stillness separates the three bands the gate measured");
{
  // One chord held throughout = the drone case.
  const drone = stillnessIn(chromaProfile(chordTone(WIN + 4, [C_MAJ], 100)), 0, WIN);
  // Two chords sharing a pitch collection, alternating slowly = the Paperclip case.
  const vamp = stillnessIn(chromaProfile(chordTone(WIN + 4, [D_MIN9, F_MAJ79], 6)), 0, WIN);
  // A real progression, moving every 1.5s.
  const song = stillnessIn(chromaProfile(
    chordTone(WIN + 4, [C_MAJ, F_MAJ, G_DOM, [NOTE.A, NOTE.C, NOTE.E]], 1.5)), 0, WIN);

  ok("all three measured", drone !== null && vamp !== null && song !== null);
  ok("drone is stiller than a vamp", drone > vamp, `drone=${drone?.toFixed(3)} vamp=${vamp?.toFixed(3)}`);
  ok("a vamp is stiller than a progression", vamp > song, `vamp=${vamp?.toFixed(3)} song=${song?.toFixed(3)}`);
  ok("and the spread is real, not noise", drone - song > 0.08,
     `drone=${drone?.toFixed(3)} song=${song?.toFixed(3)} — a gap this small is the +0.002 `
     + "failure of measuring frame-to-frame instead of over ~1.5s blocks");
}

section("3. the score targets the vamp, NOT the maximum");
{
  // The headline rule, and the one that is easiest to regress into "stiller is better".
  ok("the measured vamp beats the measured drone",
     stillnessScore(0.68) > stillnessScore(0.88),
     `vamp(0.68)=${stillnessScore(0.68).toFixed(3)} drone(0.88)=${stillnessScore(0.88).toFixed(3)} — `
     + "scoring the maximum optimises for drone, which gives Pulse nothing to re-trigger");
  ok("the measured vamp beats the measured song",
     stillnessScore(0.68) > stillnessScore(0.57));
  ok("the band plateaus", stillnessScore(STILL_BAND.lo) === 1 && stillnessScore(STILL_BAND.hi) === 1);
  ok("a progression scores nothing", stillnessScore(STILL_BAND.floor) === 0
     && stillnessScore(STILL_BAND.floor - 0.1) === 0);
  ok("a drone still scores something, just least",
     stillnessScore(0.99) === STILL_BAND.droneFloor && STILL_BAND.droneFloor > 0,
     "zero would reject ambient material outright rather than deprioritising it");
  ok("the curve is monotonic up to the band and down after it", (() => {
    for (let v = 0.40; v < STILL_BAND.lo; v += 0.01) {
      if (stillnessScore(v + 0.01) < stillnessScore(v) - 1e-9) return false;
    }
    for (let v = STILL_BAND.hi; v < STILL_BAND.ceil; v += 0.01) {
      if (stillnessScore(v + 0.01) > stillnessScore(v) + 1e-9) return false;
    }
    return true;
  })(), "a kink would make the pick jump between neighbouring windows for no audible reason");
}

section("4. pull finds a leading tone, and refuses to guess from mush");
{
  // C major that dwells on home and passes through its own dominant.
  const withV = chromaProfile(tonalProgression(WIN + 6,
    [[C_MAJ, 6], [F_MAJ, 3], [G_DOM, 2], [C_MAJ, 6], [F_MAJ, 3], [G_DOM, 2]]));
  const noV = chromaProfile(tonalProgression(WIN + 6, [[C_LYD, 100]]));
  const pV = pullIn(withV, 0, WIN);
  const pL = pullIn(noV, 0, WIN);
  ok("both measured", pV !== null && pL !== null);
  ok("a V7 in the window pulls", pV > 0.05,
     `pull=${pV?.toFixed(3)} — the tonic has to come from key profiles, not from the loudest `
     + "pitch class, or the dominant's own root is mistaken for home");
  ok("Lydian does not pull, though it is perfectly well declared", pL < pV,
     `lydian=${pL?.toFixed(3)} vs V7=${pV?.toFixed(3)} — scoring for mode AMBIGUITY instead of `
     + "for absence of pull would reject Lydian, which is a classic route to this sound");

  // Noise has no root, so a claim about one scale degree has nothing to stand on. The
  // concentration weighting is what stopped dub techno being penalised for its reverb.
  const noise = chromaProfile(bufferOf(WIN + 4, (d) => {
    let seed = 12345;
    for (let i = 0; i < d.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      d[i] = (seed / 0x3fffffff - 1) * 0.5;
    }
  }));
  ok("broadband noise reads as unpitched", noise.concentration < 0.15,
     `concentration=${noise.concentration.toFixed(3)}`);
  const pN = pullIn(noise, 0, WIN);
  ok("so its pull is suppressed rather than invented", pN !== null && pN < 0.05,
     `pull=${pN?.toFixed(3)} — unweighted, broadband energy lands in the leading-tone bin like `
     + "every other bin and reads as a cadence that is not there");
}

section("5. degenerate input does not throw or lie");
{
  const tiny = chromaProfile(bufferOf(0.2, () => {}));
  ok("a buffer shorter than one block yields no blocks", tiny.count === 0);
  ok("and scoring it returns null rather than a number",
     stillnessIn(tiny, 0, 1) === null && pullIn(tiny, 0, 1) === null,
     "a fabricated 0 or 1 here would silently rank an unanalysable stem");
  const silent = chromaProfile(bufferOf(WIN + 4, () => {}));
  const sS = stillnessIn(silent, 0, WIN);
  ok("digital silence is handled", sS === null || Number.isFinite(sS), `got ${sS}`);
  ok("silence has no concentration", concentrationOf(new Array(12).fill(0)) === 0);
  ok("a window narrower than three blocks is refused",
     stillnessIn(chromaProfile(chordTone(WIN + 4, [C_MAJ], 100)), 0, 2) === null,
     "two blocks is one transition, which says nothing about whether harmony moves");
}

section("6. scale character — the alien half, and what it must NOT fire on");
{
  // Every fixture here goes through tonalProgression, which puts a bass note on the root.
  //
  // That is not a convenience. A pitch collection cannot name its own mode: C Lydian and E
  // natural minor are the same seven notes, and a template fit on the collection alone picked
  // E minor for a C Lydian pentad. It is not a wrong answer, it is an unanswerable question.
  // What settles it on a record is the bass, so the fixture has to have one — the same lesson
  // tonalProgression already exists to record for the pull tests.
  const held = (chord) => chromaProfile(tonalProgression(WIN + 4, [[chord, 100]]));

  // The four modal colours, each by its own characteristic degree.
  const lyd = scaleCharacterIn(held(C_LYD), 0, WIN);
  // C Phrygian: the flat 2nd is the giveaway and nothing else in common use has it.
  //
  // A voicing, not the full seven-note scale. Sounding a whole scale at once is a tone
  // cluster, and the first version of this fixture did exactly that — fourteen partials
  // fighting for the same whitened spectrum, with the flat 2nd coming out at 0.1 against its
  // neighbours' 2.6 and the mode therefore unreadable. No record plays a scale as a chord.
  const PHRYG = [NOTE.C, NOTE["C#"], NOTE["D#"], NOTE.G, NOTE["A#"]];
  const phr = scaleCharacterIn(held(PHRYG), 0, WIN);
  // D Dorian: minor 3rd (F) with a NATURAL 6th (B) over it. The B is what separates it from
  // plain D minor, which would have B flat.
  const DORIAN = [NOTE.D, NOTE.F, NOTE.A, NOTE.B, NOTE.C];
  const dor = scaleCharacterIn(held(DORIAN), 0, WIN);

  ok("Lydian reads as coloured", lyd !== null && lyd.colour > 0.2, `got ${lyd?.colour.toFixed(3)}`);
  ok("Phrygian reads as coloured", phr !== null && phr.colour > 0.2, `got ${phr?.colour.toFixed(3)}`);
  ok("Dorian reads as coloured", dor !== null && dor.colour > 0.2, `got ${dor?.colour.toFixed(3)}`);

  // The regression that matters most. A sustained major triad is the most ordinary sound
  // there is, and it has no 6th for the simple reason that a triad has three notes. Score it
  // as "withholding" and the switch becomes a pad detector, which is what every sustained
  // chord in the library would then win.
  const triad = scaleCharacterIn(held(C_MAJ), 0, WIN);
  ok("a bare triad does NOT count as withholding anything",
     triad !== null && triad.withheld < 0.2,
     `got ${triad?.withheld.toFixed(3)} — a three-note chord omits most of the scale by `
     + "definition; withholding is only a choice once the rest of the scale has turned up");

  // A populated scale that declines to play its 6th. This is the Paperclip mechanism, and the
  // only difference from the triad above is that the rest of the scale is present.
  const NO_SIXTH = [NOTE.C, NOTE.D, NOTE["D#"], NOTE.F, NOTE.G, NOTE["A#"]]; // no 6th at all
  const nos = scaleCharacterIn(held(NO_SIXTH), 0, WIN);
  ok("a populated scale missing its 6th DOES",
     nos !== null && nos.withheld > triad.withheld,
     `withheld ${nos?.withheld.toFixed(3)} vs triad ${triad?.withheld.toFixed(3)}`);

  // Sus / quartal — no 3rd at all, so nothing says major or minor. The strongest form.
  // Five notes, not three: a bare sus triad would be caught by the `fill` gate above, which
  // is correct, and would then test nothing. Note this was first written as a stack of fourths
  // C-F-Bb-Eb-Ab, which is five notes and therefore a pentatonic — it has a third over
  // whichever note you call home, so it tested the opposite of what it claimed to.
  const QUARTAL = [NOTE.C, NOTE.D, NOTE.F, NOTE.G, NOTE["A#"]];
  const qrt = scaleCharacterIn(held(QUARTAL), 0, WIN);
  ok("stacked 4ths withhold the most — nothing declares major or minor",
     qrt !== null && qrt.withheld > 0.2, `got ${qrt?.withheld.toFixed(3)}`);

  // Noise gate, same as pull. A drum stem must not report a confident mode.
  let seed = 7;
  const noise = chromaProfile(bufferOf(WIN + 4, (d) => {
    for (let i = 0; i < d.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; d[i] = (seed / 0x7fffffff) * 2 - 1; }
  }));
  const nz = scaleCharacterIn(noise, 0, WIN);
  ok("broadband noise reports no scale character",
     nz !== null && nz.colour < 0.1 && nz.withheld < 0.1,
     `colour ${nz?.colour.toFixed(3)} withheld ${nz?.withheld.toFixed(3)} — a drum stem's `
     + "twelve bins are noise, and every degree test over noise is confident about nothing");

  // The discrimination test, which is the one that decides whether any of this is a feature.
  // Plain tonal music has to score LOW, or "prefers modal material" just means "prefers
  // material", and the switch changes the ranking without changing the sound.
  const plain = scaleCharacterIn(
    chromaProfile(tonalProgression(WIN + 4, [[C_MAJ, 3], [F_MAJ, 3], [G_DOM, 3], [C_MAJ, 3]])), 0, WIN);
  ok("a I-IV-V-I in plain major scores less colour than any of the modes",
     plain !== null && plain.colour < lyd.colour && plain.colour < phr.colour && plain.colour < dor.colour,
     `plain ${plain?.colour.toFixed(3)} vs lyd ${lyd.colour.toFixed(3)} `
     + `phr ${phr.colour.toFixed(3)} dor ${dor.colour.toFixed(3)}`);
  ok("and the same cadence still reads as pulling home",
     pullIn(chromaProfile(tonalProgression(WIN + 4, [[C_MAJ, 3], [F_MAJ, 3], [G_DOM, 3], [C_MAJ, 3]])), 0, WIN) > 0,
     "the two halves have to agree on ordinary music or they are measuring noise");

  // The weighting, which is the decision rather than the measurement.
  // The dial. Its endpoints are taste, but its SHAPE is not: it has to actually move the
  // balance, and the midpoint has to reproduce the constants it replaced, or every rack the
  // user judged at the midpoint becomes unreproducible.
  const mid = idmWeights(IDM_BALANCE_DEFAULT);
  ok("the midpoint reproduces the three constants the dial replaced",
     Math.abs(mid.stillness - 1.5) < 1e-9 && Math.abs(mid.colour - 2.0) < 1e-9
     && Math.abs(mid.withheld - 1.2) < 1e-9,
     `got stillness ${mid.stillness} colour ${mid.colour} withheld ${mid.withheld} — rounds 3 `
     + "to 6 were judged at the midpoint and have to stay reproducible");
  const still = idmWeights(0), alien = idmWeights(1);
  ok("all the way to STILL, stasis outweighs the scale",
     still.stillness > still.colour && still.stillness > still.withheld);
  ok("all the way to ALIEN, the scale outweighs the stasis",
     alien.colour > alien.stillness && alien.withheld > alien.stillness);
  ok("the dial is monotonic in both directions",
     still.colour < mid.colour && mid.colour < alien.colour
     && still.stillness > mid.stillness && mid.stillness > alien.stillness);
  ok("out-of-range and NaN fall back to the default rather than inverting the dial",
     JSON.stringify(idmWeights(-5)) === JSON.stringify(still)
     && JSON.stringify(idmWeights(99)) === JSON.stringify(alien)
     && JSON.stringify(idmWeights(NaN)) === JSON.stringify(mid),
     "a bad localStorage value must not silently become a different feature");
  ok("scaleScore combines both halves and nothing else",
     Math.abs(scaleScore({ colour: 1, withheld: 1 }, mid) - (mid.colour + mid.withheld)) < 1e-9);
  ok("a window too short for three blocks is refused, as everywhere else",
     scaleCharacterIn(held(C_MAJ), 0, 2) === null);
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail > 0) { console.log(`${fail} FAILED`); process.exit(1); }
