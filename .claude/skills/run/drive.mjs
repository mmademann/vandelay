/**
 * Headless-browser smoke driver for the multi page.
 *
 * Not a test suite — a way to confirm the real app launches, decodes audio, builds the Tone
 * graph and survives the transport actions without throwing. It asserts nothing about how
 * anything *sounds*; see CLAUDE.md "Testing" for why that gap is deliberate.
 *
 * Usage (see SKILL.md for the full recipe):
 *   node skills/run/drive.mjs --slots "id:drums,id:bass" --shots /tmp/shots
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * playwright-core is a root devDependency, so the bare specifier resolves after a plain
 * `npm install`. The other two entries are legacy: an explicit override, and the old
 * out-of-tree install this used to require. ESM ignores NODE_PATH, hence the explicit list.
 */
async function loadChromium() {
  const tries = [
    process.env.PLAYWRIGHT_CORE,
    "playwright-core",
    "/tmp/vandelay-drive/node_modules/playwright-core/index.mjs",
  ].filter(Boolean);
  for (const t of tries) {
    try { return (await import(t)).chromium; } catch { /* next */ }
  }
  throw new Error("playwright-core not found — run `npm install` at the repo root");
}
const STARTED = Date.now();
const chromium = await loadChromium();

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};

const WEB = arg("url", "http://localhost:5173");
const API = arg("api", "http://localhost:5174");
const SHOTS = arg("shots", path.join(os.tmpdir(), "vandelay-shots"));

/**
 * Playwright pins a browser revision, so the path carries a build number that changes on
 * every upgrade. Glob for it rather than hardcoding, and fall back to the system Chrome —
 * the app needs no Playwright-specific browser behaviour.
 */
function findBrowser() {
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(cache)) {
    for (const dir of fs.readdirSync(cache).filter((d) => d.startsWith("chromium-")).sort().reverse()) {
      for (const name of ["Google Chrome for Testing", "Chromium"]) {
        const p = path.join(cache, dir, "chrome-mac-arm64", `${name}.app/Contents/MacOS/${name}`);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  const sys = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(sys)) return sys;
  throw new Error("No Chromium found. Run: npx playwright install chromium");
}

/** Two real stem-separated tracks, so the run exercises decode rather than an empty rack. */
/**
 * The two SHORTEST separated tracks, not the first two.
 *
 * The export step renders the master loop, which is the longest slot loop, so the driver's
 * runtime was set by whatever happened to sit at the top of the library — a 9m24s track
 * meant a 352MB render and ~8 minutes of the wall clock. Nothing about the offline path is
 * better proven by a long track than a short one, so pick the cheapest pair that still
 * exercises it.
 */
function defaultSlots() {
  const lib = JSON.parse(execSync(`curl -sf ${API}/api/stems/library`, { encoding: "utf8" }));
  if (lib.length < 2) throw new Error("Need at least 2 separated tracks in the stems library");
  let durations = new Map();
  try {
    const history = JSON.parse(execSync(`curl -sf ${API}/api/history`, { encoding: "utf8" }));
    durations = new Map(history.map((h) => [h.id, h.duration]));
  } catch { /* no history: fall back to library order */ }
  const sorted = [...lib].sort((a, b) => (durations.get(a.id) ?? Infinity) - (durations.get(b.id) ?? Infinity));
  return `${sorted[0].id}:drums,${sorted[1].id}:bass`;
}

const slots = arg("slots") ?? defaultSlots();
fs.mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({
  executablePath: findBrowser(),
  // Autoplay policy: the app gates audio behind a real click anyway, but without this the
  // context stays suspended in headless and every position reads 0.
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
});
const page = await (await browser.newContext({
  viewport: { width: 1280, height: 900 },
  // The export step saves a real file; without this Chromium cancels the download.
  acceptDownloads: true,
})).newPage();

const errors = [];
/** App traces (anything the app logs with a [tag] prefix), for diagnosing a failing step. */
const logs = [];

/**
 * Wait for a trace line the app emits when a stage genuinely finishes.
 *
 * Reading the array at assertion time was not enough: these stages run for tens of seconds
 * after the click returns, so the line simply was not there yet and the check fell back to
 * scraping — reporting a uniform tone on a rack whose tone the app had not written yet.
 * Waiting for the line is also a better finish signal than any DOM state, because the app
 * only prints it once the pass it describes has actually committed.
 */
async function waitForLog(prefix, ms = 120000) {
  const until = Date.now() + ms;
  for (;;) {
    const hit = [...logs].reverse().find((l) => l.startsWith(prefix));
    if (hit) return hit;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

page.on("pageerror", (e) => errors.push(`PAGEERROR: ${e.message}`));
page.on("console", (m) => {
  // "Failed to load resource" duplicates the response handler, which has the URL and can
  // filter the favicon; drop the console copy so a missing favicon is not reported twice.
  if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`CONSOLE: ${m.text()}`);
  // Anything the app tags, kept for the report. Diagnosing a failing step by inferring from
  // the rendered UI is how the last three rounds of this went; the app's own trace is the
  // cheaper answer, and keeping it costs one array.
  if (/^\[[a-z]+\]/.test(m.text())) logs.push(m.text());
});
page.on("response", (r) => {
  if (r.status() >= 400 && !/favicon\.ico$/.test(r.url())) errors.push(`HTTP ${r.status()}: ${r.url()}`);
});

const step = {};
const shot = (n) => page.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: true });

/**
 * A wall-clock budget for the whole run, and a per-step share of it.
 *
 * This run used to take two minutes and currently takes about seventy seconds. Every
 * feature since has added a step with its own generous timeout — Generate alone can wait
 * three minutes three times over — and the failure mode that matters is not a step failing,
 * it is the whole thing sitting there while nobody can tell a slow render from a hung one.
 * So: a deadline. When it passes, the remaining steps are skipped rather than run, the JSON
 * prints what was actually measured, and the exit code says it was cut short.
 *
 * Four minutes total, which is roughly three times a normal run. Set generously enough that
 * a slow pick does not fail a healthy run, and tightly enough that a hang is obvious within
 * a tea break rather than ten minutes later.
 *
 * Per step as well as overall, because one stuck step should not eat the budget of the ten
 * after it.
 */
const BUDGET_SEC = Number(arg("budget", "240"));
const STEP_BUDGET_SEC = Number(arg("step-budget", "60"));
const DEADLINE = Date.now() + BUDGET_SEC * 1000;
let timedOut = false;

const left = () => Math.max(0, DEADLINE - Date.now());

/**
 * Per-step caps. The default suits a step that clicks something and reads the result; the
 * three that build or render a whole rack need far longer, and capping THEM at the default
 * is not a timeout, it is a false failure — Generate reported "every slot got the same
 * tone" purely because the cap cut it off before its final tone pass ran.
 */
const STEP_CAPS = { generate: 150, pulse: 150, export: 120, decode: 90, persist: 150 };

async function attempt(name, fn) {
  if (left() === 0) { step[name] = "SKIPPED: out of time"; timedOut = true; return; }
  const cap = Math.min(left(), (STEP_CAPS[name] ?? STEP_BUDGET_SEC) * 1000);
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`step budget of ${Math.round(cap / 1000)}s exceeded`)), cap).unref?.(),
      ),
    ]);
    step[name] = "ok";
  } catch (e) {
    const msg = e.message.split("\n")[0];
    if (/budget/.test(msg)) timedOut = true;
    step[name] = `FAILED: ${msg}`;
  }
}

const MAX_TRACK_SEC = arg("max-track", "240");
await page.goto(`${WEB}/?maxTrackSec=${MAX_TRACK_SEC}&slots=${slots}`, { waitUntil: "domcontentloaded", timeout: 60000 });

// One waveform canvas appears per decoded slot. Decode is the slow part (fetch + decode of a
// full WAV), so this is the wait that matters — wait-idle never settles here.
const want = slots.split(",").length;
await page.waitForFunction((n) => document.querySelectorAll("canvas").length >= n, want, { timeout: 120000 });
await page.waitForTimeout(2000);
await shot("01-loaded");

/**
 * Every slot shows a real title, not its own trackId.
 *
 * This has regressed repeatedly and no test caught it, because the failure is a *race* —
 * the slot decodes before the library fetch resolves and bakes the raw id in. Only the real
 * app, loading real slots against a real server, can reproduce that. Asserting on the
 * rendered strip is the only honest check.
 */
await attempt("titles", async () => {
  const ids = slots.split(",").map((s) => s.split(":")[0]);
  const lib = JSON.parse(execSync(`curl -sf ${API}/api/stems/library`, { encoding: "utf8" }));
  const body = await page.locator("body").innerText();
  const bare = ids.filter((id) => {
    const known = lib.find((e) => e.id === id);
    // Only meaningful when the server actually has a title to show.
    if (!known || known.title === id) return false;
    return !body.includes(known.title);
  });
  if (bare.length) throw new Error(`slot title still showing a raw id for: ${bare.join(", ")}`);
  step.titlesChecked = ids.length;
});

await attempt("tempoAnchor", async () => {
  await page.getByRole("button", { name: /Set Tempo Anchor/i }).first().click({ timeout: 10000 });
  await page.waitForTimeout(800);
});

// First Play is also what builds the Tone graph — nothing before this proves audio works.
await attempt("playAll", async () => {
  await page.getByRole("button", { name: /Play All/i }).first().click({ timeout: 10000 });
  await page.waitForTimeout(3000);
});
await shot("02-playing");

await attempt("phase", async () => {
  // Phase is a stepped knob, not the button grid it used to be. Knobs take arrow keys while
  // hovered (no focus), so hover the last slot's Phase and step it up four divisions.
  const phaseKnob = page.locator("div").filter({ has: page.locator("span", { hasText: /^Phase$/ }) }).last();
  await phaseKnob.locator("svg").hover({ timeout: 10000 });
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(1200);
  const shown = await phaseKnob.locator("span").last().innerText();
  if (/on beat/.test(shown)) throw new Error(`phase knob did not move: ${shown}`);
  step.phaseValue = shown;
});
await attempt("move", async () => {
  await page.getByRole("button", { name: /1\/4 ▶/ }).last().click({ timeout: 10000 });
  await page.waitForTimeout(1000);
});
await attempt("rewindAll", async () => {
  await page.getByRole("button", { name: /^⏮/ }).first().click({ timeout: 10000 });
  await page.waitForTimeout(1200);
});
await shot("03-phase-move-rewind");

// Mute then unmute: the path where a phased slot rejoins a running rack. Historically this
// silently dropped the phase offset (see CLAUDE.md invariant 20).
await attempt("muteUnmute", async () => {
  // Match MUTE *and* MUTED. The label flips on the first click, so a locator anchored to
  // "MUTE$" stops matching this slot and the second click silently lands on a different
  // slot's button — muting two slots instead of toggling one, while still reporting ok.
  const m = page.getByRole("button", { name: /^\W*MUTED?$/i }).nth(1);
  await m.click({ timeout: 10000 }); await page.waitForTimeout(900);
  step.mutedLabels = await page.getByRole("button", { name: /^\W*MUTED?$/i }).allInnerTexts();
  await m.click(); await page.waitForTimeout(1200);
  step.unmutedLabels = await page.getByRole("button", { name: /^\W*MUTED?$/i }).allInnerTexts();
});

// The Fade half of the split mute control. Mute never stops the player, so this is a level
// ramp — the slot has to still be running (and still in phase) when it comes back.
await attempt("muteFade", async () => {
  const slot = page.locator("span").filter({ has: page.getByRole("button", { name: /^\W*MUTED?$/i }) }).nth(1);
  const fade = slot.getByRole("button", { name: /^Fade$/ });
  await fade.click({ timeout: 10000 });
  await page.waitForTimeout(1200);
  step.mutedAfterFade = await slot.getByRole("button", { name: /^\W*MUTED?$/i }).innerText();
  if (!/MUTED/i.test(step.mutedAfterFade)) throw new Error(`fade did not mute: ${step.mutedAfterFade}`);
  await fade.click();
  await page.waitForTimeout(1200);
  const back = await slot.getByRole("button", { name: /^\W*MUTED?$/i }).innerText();
  if (/MUTED/i.test(back)) throw new Error(`fade did not unmute: ${back}`);
  // The slot must still be running: a faded mute that stopped the player would leave the
  // rack's loops out of phase with each other, which is the whole reason it is a ramp.
  // Case-insensitive: the transport button is styled `uppercase`, so innerText comes back
  // as "PAUSE ALL" and a literal match never succeeded — this step reported a stopped rack
  // on every run while the rack was in fact still playing.
  const playing = await page.evaluate(() => /pause all/i.test(document.body.innerText));
  if (!playing) throw new Error("rack stopped during a faded mute");
});

await attempt("matchTempos", async () => {
  // Match All / Match Keys / Match Tempos live inside the ⚓ Match dropdown now — three loose
  // buttons in the bar was the thing that consolidation removed. Clicking straight for the
  // inner button times out on a panel that was never opened, which is what this step was
  // doing: a test failure that described the UI as it used to be.
  await page.getByRole("button", { name: /^⚓ Match$/ }).first().click({ timeout: 10000 });
  await page.getByRole("button", { name: /Match Tempos/i }).first().click({ timeout: 10000 });
  await page.waitForTimeout(9000);   // stretch is synchronous and slow — one buffer per slot
  await page.keyboard.press("Escape"); // leave the panel closed for the steps below
});
await shot("04-matched");

// The merged tempo dropdown — one control per non-anchor slot that sets the relation and,
// when the delay is already on a division, the delay that shares a pulse with it. Two
// separate dropdowns used to do this; the count below is what stops them coming back.
await attempt("tempoDropdown", async () => {
  const picker = page.locator("select").filter({ hasText: /bpm/ });
  const n = await picker.count();
  step.tempoPickers = n;
  // One slot is the anchor and has no relation to itself, so a two-slot rack has exactly one.
  if (n !== want - 1) throw new Error(`expected ${want - 1} tempo dropdowns, found ${n}`);
  const sel = picker.first();
  // The select is parked on "" on purpose, so every row stays selectable even the one you
  // are already on (SlotStrip explains why). Its inputValue is therefore always "" and the
  // old before/after comparison could only ever fail. Assert on what the pick actually
  // does instead: the slot's Stretch knob moves, because the relation sets the ratio.
  const values = await sel.locator("option").evaluateAll((os) =>
    os.map((o) => o.value).filter((v) => v !== ""));
  if (values.length < 2) throw new Error("dropdown offered no relations");
  step.tempoRows = values.length;

  const stretchKnob = page.locator("div").filter({ has: page.locator("span", { hasText: /^Stretch$/ }) }).last();
  const readStretch = async () => (await stretchKnob.locator("span").last().innerText()).trim();
  const before = await readStretch();
  // Pick a row that is not 1:1, so the stretch is guaranteed to move off whatever it is.
  const next = values.find((v) => Number(v) !== 1) ?? values[0];
  await sel.selectOption(next);
  await page.waitForTimeout(6000);   // picking a row re-stretches the slot
  const after = await readStretch();
  step.relationBefore = before;
  step.relationAfter = after;
  if (after === before) throw new Error(`stretch did not move: still ${after}`);
});
await shot("05-tempo-row");

// Position readout under each waveform ("0:04/9:16"). Whole seconds only, so this catches a
// slot that is grossly adrift but NOT a sub-second phase error — read the shots for those.
step.positions = await page.evaluate(() =>
  [...document.querySelectorAll("canvas")].map(
    (c) => c.closest("div")?.parentElement?.querySelector("div.pointer-events-none")?.textContent?.trim() ?? "?"));

// Record: the only check that the LIVE graph makes sound. Export renders through a separate
// offline chain, so a live-only fault — a send disconnected from master, a bypass raised
// without its counterpart lowered — passes every other check here. This taps the live master.
await attempt("recordLive", async () => {
  const rec = page.getByRole("button", { name: /● Rec/ }).first();
  await rec.click({ timeout: 10000 });
  await page.waitForTimeout(4000);
  await page.getByRole("button", { name: /■ Stop/ }).first().click({ timeout: 10000 });
  // Stopping does not download: it encodes, then offers the take with a filename box. The
  // file only exists once Save is pressed.
  const save = page.getByRole("button", { name: /^Save$/ }).first();
  await save.waitFor({ timeout: 120000 });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60000 }),
    save.click(),
  ]);
  const out = path.join(SHOTS, "take.wav");
  await download.saveAs(out);
  const buf = fs.readFileSync(out);
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > peak) peak = v;
  }
  step.recBytes = buf.length;
  step.recPeak = peak;
  if (buf.length < 50000) throw new Error(`take too small: ${buf.length} bytes`);
  if (peak < 500) throw new Error(`live output is silent (peak ${peak})`);
});

// Reverb at 0% — the bypass path. In algorithmic mode Tone.Reverb at wet 0 passes the DRY
// signal, so the reverb branch is also the slot's only route to the master. Removing it to
// save convolution silences the slot unless a dry path is raised in the same step. Nothing
// else here covers it: export renders through a separate offline chain that has no bypass.
await attempt("recordDry", async () => {
  // The knob is <div><div><svg/></div><span>Reverb</span><span>value</span></div>, so walk
  // from the label to its sibling svg — filtering divs matches every ancestor as well.
  // locator("span") first: getByText can resolve to an ancestor div, which has no preceding
  // sibling div and so never finds the knob's svg.
  const labels = page.locator("span").filter({ hasText: /^Reverb$/ });
  const n = await labels.count();
  for (let i = 0; i < n; i++) {
    // The knob's wrapper div, not the <svg> inside it: XPath has no default namespace, so
    // `//svg` never matches an SVG element. Double-click resets a knob to its default, and
    // Reverb's default is 0 — which is exactly the bypass path this is here to exercise.
    await labels.nth(i).locator("xpath=preceding-sibling::div").first().dblclick({ timeout: 10000 });
  }
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: /● Rec/ }).first().click({ timeout: 10000 });
  await page.waitForTimeout(3000);
  await page.getByRole("button", { name: /■ Stop/ }).first().click({ timeout: 10000 });
  const save = page.getByRole("button", { name: /^Save$/ }).first();
  await save.waitFor({ timeout: 120000 });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60000 }),
    save.click(),
  ]);
  const out = path.join(SHOTS, "take-dry.wav");
  await download.saveAs(out);
  const buf = fs.readFileSync(out);
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > peak) peak = v;
  }
  step.dryPeak = peak;
  if (peak < 500) throw new Error(`silent with reverb bypassed (peak ${peak})`);
});
// A take left pending blocks Export with "Save the current take first", which would report
// as an export failure rather than as the recording step that actually went wrong.
await attempt("clearPendingTake", async () => {
  const discard = page.getByRole("button", { name: /^Discard$/ }).first();
  if (await discard.count()) await discard.click({ timeout: 5000 });
});

// Export: the offline render. CLAUDE.md called this out as never actually having been run —
// tests and reasoning only, no file ever produced. Rendering one here is the cheapest way to
// catch a graph that only exists in the live context (the convolver bug did exactly that),
// an empty master, or a throw in Tone.Offline. It still says nothing about how it SOUNDS.
/**
 * Generate builds a whole rack by itself, so the only honest check is to press it and look.
 *
 * Deliberately last: it replaces the loaded slots, so everything above it would be testing
 * a different rack. Asserts the three things it claims to do — three slots, a tempo anchor
 * chosen, and the loops actually trimmed rather than left as whole tracks.
 */
await attempt("generate", async () => {
  await page.getByRole("button", { name: /Generate/i }).first().click({ timeout: 10000 });
  // It navigates, decodes three stems, then runs the Suggest ranking over them.
  await page.waitForFunction(() => document.querySelectorAll("canvas").length >= 3, null, { timeout: 180000 });
  await page.waitForTimeout(8000);
  /**
   * Wait for the TONE to stop being uniform, not for the pitch to appear.
   *
   * Waiting on the pitch read the rack mid-setup and reported a bug that was not there:
   * the transpose writes its pitch and THEN runs a full re-match, tens of seconds of
   * tempo detection and stretching, with the final per-slot tone pass after that. The
   * pitch is therefore the first thing to land, not the last. Three identical reverb
   * values are a ranking's signature; three different ones mean the screw has run, which
   * is the actual end of Generate.
   */
  const reverbs = () =>
    page.evaluate(() => [...document.body.innerText.matchAll(/Reverb\s*(\d+)%/gi)].map((m) => m[1]).join(","));
  // The pitch is the FIRST thing the transpose writes, and a full re-match plus the final
  // per-slot tone pass come after it — so waiting on the pitch read the rack mid-setup and
  // reported a bug that was not there. Waiting on the tone merely being non-uniform is no
  // better: the opening screw already made it so, before the ranking had even run.
  // So: wait for the pitch, remember the tone at that moment, then wait for it to CHANGE.
  // That change is the last thing Generate does and nothing else produces it.
  await page.waitForFunction(
    () => /Pitch\s*[+-]?[1-9]\d*st/i.test(document.body.innerText),
    null, { timeout: 180000 },
  ).catch(() => {});
  const toneAtPitch = await reverbs();
  await page.waitForFunction(
    (before) => [...document.body.innerText.matchAll(/Reverb\s*(\d+)%/gi)].map((m) => m[1]).join(",") !== before,
    toneAtPitch, { timeout: 180000 },
  ).catch(() => {});
  await page.waitForTimeout(2000);
  step.generateSlots = await page.locator("canvas").count();
  if (step.generateSlots < 3) throw new Error(`expected 3 slots, got ${step.generateSlots}`);
  const body = await page.locator("body").innerText();
  // Suggest pins a tempo anchor as part of applying a candidate; without one nothing is matched.
  if (!/tempo anchor/i.test(body)) throw new Error("no tempo anchor after generate");
  step.generateAnchored = true;
  // A raw id here would mean the title race is back, on the path that loads three at once.
  const bareIds = (body.match(/\b[A-Za-z0-9_-]{11}\b/g) ?? []).filter((t) => /[A-Z]/.test(t) && /[a-z]/.test(t) && /[0-9_-]/.test(t));
  step.generateSuspectIds = bareIds.length;

  // Generate claims four things beyond loading slots, and every one has been reported broken.
  // Asserted rather than taken on trust.
  step.generateLoopSpans = [...body.matchAll(/(\d+:\d{2})\s*\/\s*(\d+:\d{2})/g)].map((m) => m[2]);
  const speed = body.match(/(\d\.\d{2})×/);
  step.generateMasterSpeed = speed ? speed[1] : "(none)";
  // Off the app's trace, for the reason the pulse step reads its loops that way: the page
  // prints other percentages, and this check reported a uniform tone on a rack whose tone
  // was 51/78/53.
  const toneLine = await waitForLog("[generate] tone:");
  if (!toneLine) throw new Error("no [generate] tone trace — the setup did not finish");
  step.generateReverbs = toneLine.split(":")[1].trim().split(",").map(Number);
  step.generateDelays = [...body.matchAll(/Delay\s*(\d+)%/gi)].map((m) => Number(m[1]));
  // The readout is `playhead / loop length` (SlotStrip), NOT `duration / loop` — comparing
  // the two halves against each other, as this first did, compares a position with a length
  // and means nothing. The track's own duration is never printed, so bound the loop instead:
  // `bestLoop` answers "no tempo" by returning the whole file, and that lands in the tens of
  // minutes on this library. No chosen region is three minutes long.
  const secs = (t) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
  step.generatePitches = [...body.matchAll(/Pitch\s*([+-]?\d+)st/gi)].map((m) => Number(m[1]));
  if (speed && speed[1] === "1.00") throw new Error("master speed left at 1.00x");
  if (step.generateReverbs.length && step.generateReverbs.every((r) => r === 0)) throw new Error("every slot left dry");
  if (step.generateDelays.length && step.generateDelays.every((d) => d === 0)) throw new Error("every slot left without an echo");
  // The final tone pass rolls per slot, so three identical numbers mean a single uniform
  // writer got there last — which is what an overrunning arrange used to do.
  if (step.generateReverbs.length > 1 && new Set(step.generateReverbs).size === 1)
    throw new Error(`every slot got the same tone (${step.generateReverbs[0]}%) — the final screw was overwritten`);
  const whole = step.generateLoopSpans.filter((s) => secs(s) > 180);
  if (whole.length > 0)
    throw new Error(`no loop region chosen — ${whole.join(", ")} is the whole track, not a region`);
  // The key anchor used to come out at Pitch 0, playing exactly as the record does.
  if (step.generatePitches.length && step.generatePitches.every((p) => p === 0))
    throw new Error("nothing transposed — the rack is still in its original key");
  if (!/tempo anchor/i.test(body)) throw new Error("no tempo anchor set");
});
await shot("07-generate");

/**
 * Pulse Rack: its own pipeline, so its own check.
 *
 * Deliberately after Generate and before Export, for two reasons. It replaces the rack like
 * Generate does, so anything above it would be testing different slots. And the export that
 * follows then renders a PULSING rack, which is the half of this feature that cannot be
 * verified by listening live — a pattern that plays fine and exports as a drone is the one
 * failure that makes the whole thing pointless, and only a rendered file proves otherwise.
 *
 * What it asserts is what the feature claims and nothing more: slots arrive, every one of
 * them gets a pattern, the patterns are not identical (they are rotated per voice), and no
 * slot is left looping its whole file.
 */
await attempt("pulse", async () => {
  /**
   * Empty the rack first, or this tests the wrong half of the feature.
   *
   * Pulse Rack has two behaviours: on a loaded rack it only re-patterns what is there, and
   * on an empty one it runs its whole pipeline — its own drumless picker, loops, both
   * anchors, then the voicing. Generate runs above this and leaves three stems loaded, so
   * without clearing, every run was exercising the re-pattern path and the picker was never
   * touched. The screenshot gave it away: a DRUMS slot in a rack that is not allowed to
   * contain one.
   */
  // By its aria-label: the home link is a drawn SVG, not the character, so matching on
  // "\u03C0" finds nothing (every system face renders it flat-topped — see App.tsx).
  await page.getByRole("link", { name: /Studio/i }).first().click({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll("canvas").length === 0, null, { timeout: 30000 });
  // The home link drops the query string with the rest of the URL, and the cap lives there.
  await page.goto(`${WEB}/?maxTrackSec=${MAX_TRACK_SEC}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.getByRole("button", { name: /Pulse Rack/i }).first().click({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll("canvas").length >= 3, null, { timeout: 180000 });
  // The lane only renders for a slot that HAS a pattern, so its own presence is the signal
  // that the second half of the pipeline ran — picking stems is not the same as pulsing them.
  await page.waitForFunction(
    () => (document.body.innerText.match(/\u21AF PULSE/g) ?? []).length >= 3,
    null, { timeout: 180000 },
  );
  await page.waitForTimeout(3000);
  const body = await page.locator("body").innerText();

  step.pulseSlots = await page.locator("canvas").count();
  step.pulseLanes = (body.match(/\u21AF PULSE/g) ?? []).length;
  if (step.pulseLanes < 3) throw new Error(`expected a pulse lane per slot, got ${step.pulseLanes}`);

  // Rotation per voice is what makes three stems an ensemble rather than a flam. Identical
  // offsets across the rack means the generator wrote one pattern and copied it unchanged.
  // innerText puts the two arrow buttons and the number on their own lines, so the naive
  // one-line form matched nothing and the check silently passed on an empty array.
  // Recorded, not asserted. The arrows and the number are three separate buttons and
  // innerText's treatment of them is not something to pin a failure on — the lane's own
  // presence above already proves the pattern was written, and surfaceCoverage pins the
  // rotation being applied at the source. A regex that cannot find its target should not
  // report a feature as broken.
  step.pulseRotations = [...body.matchAll(/\u25C0[\s\S]{0,4}?(\d+)[\s\S]{0,4}?\u25B6/g)].map((m) => Number(m[1]));
  if (step.pulseRotations.length > 1 && new Set(step.pulseRotations).size === 1)
    throw new Error(`every slot got rotation ${step.pulseRotations[0]} — the voices will hit together`);

  // Its own voicing: grit and bass cleared, reverb pulled back. A rack that came through
  // Generate's screw pass instead would show a long decay and a boost on every slot.
  step.pulseGrits = [...body.matchAll(/Grit\s*(\d+)%/gi)].map((m) => Number(m[1]));
  if (step.pulseGrits.length && step.pulseGrits.some((g) => g > 0))
    throw new Error(`grit left on a pulsing slot (${step.pulseGrits.join(",")}) — the attacks will be buried`);

  // Same bound as the generate step: bestLoop answers "no tempo" with the whole file.
  /**
   * The loop lengths come from the app's own trace, not from the page.
   *
   * The DOM prints loop lengths and track durations in the same mm:ss shape, in the same
   * card, and scraping it reported four-minute "loops" on a rack whose loops were eighteen
   * seconds. Three rounds of chasing that went into a bug that lived in the scraper. The
   * app emits one line; this reads it.
   */
  const loopLine = await waitForLog("[pulse] loops:");
  if (!loopLine) throw new Error("no [pulse] loops trace — the pipeline did not finish");
  step.pulseLoopSecs = loopLine.split(":")[1].trim().split(",").map(Number);
  const tooLong = step.pulseLoopSecs.filter((n) => n > 60);
  if (tooLong.length > 0)
    throw new Error(`loop too long for a pattern — ${tooLong.join(", ")}s`);

  // No drums: the rhythm here comes from re-attacking pitched material, so a drum stem
  // replaces the pulse rather than reinforcing it. The picker is not allowed to choose one.
  step.pulseStems = [...body.matchAll(/^(DRUMS|BASS|VOCALS|OTHER|TRACK)$/gim)].map((m) => m[1]);
  if (step.pulseStems.includes("DRUMS"))
    throw new Error("Pulse Rack picked a drum stem — the picker is supposed to be drumless");
  // Playing is the point, and a pattern only schedules while the transport runs.
  await page.getByRole("button", { name: /Play All/i }).first().click({ timeout: 10000 });
  await page.waitForTimeout(4000);
  step.pulsePlaying = /Pause All/i.test(await page.locator("body").innerText());
  if (!step.pulsePlaying) throw new Error("Play All did not start a pulsing rack");
});
await shot("08-pulse");

await attempt("export", async () => {
  await page.getByRole("button", { name: /↓ Export/ }).first().click({ timeout: 10000 });
  const submit = page.getByRole("button", { name: /^Export (WAV|MP3|FLAC)/i }).first();
  await submit.waitFor({ timeout: 10000 });
  // The render is offline but not fast: the master loop is the LONGEST slot loop, so a rack
  // holding a full 11-minute track renders 11 minutes of audio through every effects chain.
  // Timed, and reported, because a slow render and a hung one look identical from here.
  const started = Date.now();
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 600000 }),
    submit.click(),
  ]);
  step.exportSeconds = Math.round((Date.now() - started) / 1000);
  const out = path.join(SHOTS, "export.wav");
  await download.saveAs(out);
  const bytes = fs.statSync(out).size;
  step.exportBytes = bytes;
  step.exportName = download.suggestedFilename();
  // A WAV header alone is 44 bytes and silence compresses to nothing useful — anything this
  // small means the render produced no audio, which is the failure worth catching.
  if (bytes < 100000) throw new Error(`export too small: ${bytes} bytes`);
  // Non-silent: scan the PCM for a sample above the noise floor. A rack that renders an
  // empty master still yields a correctly-sized file of zeroes.
  const buf = fs.readFileSync(out);
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > peak) peak = v;
  }
  step.exportPeak = peak;
  if (peak < 500) throw new Error(`export is silent (peak ${peak})`);
});
await shot("05-exported");

/**
 * A saved stretch survives a reload — the one thing npm test cannot check.
 *
 * This is the only step that asserts on STORAGE rather than on the screen, and it exists
 * because the bug it pins was invisible everywhere else: the slot rendered at the right
 * ratio, played at the right tempo and sounded correct, and the record underneath had
 * already been overwritten with 1. You only found out on the NEXT load, by which point the
 * field had been dropped entirely and could not heal. It survived four attempted fixes that
 * were all reasoned out by reading the code.
 *
 * The cause was React commit ordering — `stretching: true` commits AFTER the synchronous
 * rebuild, so the first commit a persist flush sees still carries stretch 1 — and no
 * source-reading rule can see that. Only running the real app can.
 *
 * Seeds one slot's record with a known ratio, loads it twice, and reads the record back
 * both times. Last step in the run: it writes to localStorage, so nothing after it should
 * depend on what was there before.
 */
await attempt("persist", async () => {
  const KEY = "vandelay:multi:slot-settings:v1";
  const UUID = "11111111-2222-3333-4444-555555555555";
  const RATIO = 0.75;
  const token = slots.split(",")[0];

  // Before the app boots, or the startup import replaces slot-settings wholesale from
  // multi-state.json whenever the sessions key is missing — which silently deletes the seed.
  await page.context().addInitScript(({ key, uuid, ratio }) => {
    if (!localStorage.getItem("vandelay:multi:sessions:v1")) {
      localStorage.setItem("vandelay:multi:sessions:v1", "[]");
    }
    const all = JSON.parse(localStorage.getItem(key) || "{}");
    if (!all[uuid]) {
      all[uuid] = {
        speed: 1, pitch: 0, linkPitch: true, gain: 0, muted: false, soloed: false,
        effects: { speed: 1, pitch: 0, linkPitch: true, reverbType: "algorithmic",
                   reverbDecay: 1.6, reverbWet: 0.1, delayTime: 0.3, delayFeedback: 0.3,
                   delayWet: 0, bassBoost: 0, gain: 1, grit: 0 },
        loopStartFrac: 0.2, loopEndFrac: 0.4,
        isMatched: false, matchedBasePitch: 0, pitchInterval: 12,
        bypassMasterSpeed: false, stretch: ratio, phase: 0,
      };
      localStorage.setItem(key, JSON.stringify(all));
    }
  }, { key: KEY, uuid: UUID, ratio: RATIO });

  const url = `${WEB}/?slots=${UUID}:${token}`;
  const seen = [];
  for (const pass of [1, 2]) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForFunction(() => document.querySelectorAll("canvas").length > 0, { timeout: 120000 });
    // The rebuild is synchronous and lands a beat after the slot is on screen; the write
    // this step is about happens after that.
    await page.waitForTimeout(6000);
    const got = await page.evaluate(([k, uuid]) => {
      const r = JSON.parse(localStorage.getItem(k) || "{}")[uuid];
      return r ? r.stretch : null;
    }, [KEY, UUID]);
    const ui = await page.evaluate(() => (document.body.innerText.match(/STRETCH\s+(\d+)%/) || [])[1] ?? null);
    seen.push({ pass, stored: got, ui });
  }
  step.persistStretch = seen;
  for (const { pass, stored, ui } of seen) {
    if (stored === null || Math.abs(stored - RATIO) > 0.01) {
      throw new Error(`load ${pass}: stored stretch is ${stored}, expected ${RATIO}`);
    }
    if (ui !== String(Math.round(RATIO * 100))) {
      throw new Error(`load ${pass}: UI shows ${ui}%, expected ${Math.round(RATIO * 100)}%`);
    }
  }
});
await shot("06-persist");

console.log(JSON.stringify({
  slots,
  shots: SHOTS,
  seconds: Math.round((Date.now() - STARTED) / 1000),
  budgetSeconds: BUDGET_SEC,
  timedOut,
  step,
  errorCount: errors.length,
  errors: errors.slice(0, 25),
  logs: logs.slice(-40),
}, null, 2));
await browser.close();
process.exit(timedOut || errors.some((e) => e.startsWith("PAGEERROR")) ? 1 : 0);
