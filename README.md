# Vandelay

A "slowed + reverb" web app with four modes: a multi-track stem layering page at `/`, a single-track editor at `/single`, a multi-track mixer at `/mix`, and a stem separator at `/stems`. Paste a YouTube URL or upload a local audio file, set loop regions, dial in effects, and export.

Open http://localhost:5173 after starting the dev server (see below).

## Prerequisites

- Node 20+ (`nvm use` reads `.nvmrc`)
- `yt-dlp` on PATH (`brew install yt-dlp`)

`ffmpeg` is bundled via `ffmpeg-static` for YouTube extraction — no separate install needed for core features.

### Stems + Multi (`/stems`, `/`) — optional

Stem separation requires additional Python tooling. Run the setup script once:

```bash
bash scripts/setup-demucs.sh
```

This installs (via pipx, isolated from system Python):

| Package | Version | Why pinned |
| --- | --- | --- |
| demucs | 4.0.1 | stem separation model |
| torchaudio | 2.9.0 | newer versions require incompatible torchcodec |
| torchcodec | 0.9.0 | must match torch ABI in demucs venv |
| ffmpeg (Homebrew) | 8.x | torchcodec needs system FFmpeg shared libs |

First separation on a new track downloads the htdemucs model (~300 MB, cached to `~/.cache/torch/hub`).

## Setup & run

From the **repo root** (npm workspaces install `web` + `server` together):

```bash
nvm use
npm install    # first time
npm run dev    # web + server
```

Fresh terminal? Run `nvm use` again before `npm run dev`.

| Command | What it does |
| --- | --- |
| `npm run dev` | Run web + server concurrently |
| `npm run build` | Type-check and build both packages |
| `npm run start` | Production server (after build) |
| `npm run dev -w web` | Frontend only |
| `npm run dev -w server` | Backend only |

Default ports: web **5173**, server **5174** (see `web/vite.config.ts` and `server/src/index.ts` to change).

## Single-track mode (`/single`)

Three columns: **Recent** | waveform + effects | export + presets.

1. **Load** a YouTube URL or **Upload file**. Server handles YouTube extraction; local files stay in the browser.
2. **Recent** — click to load from cache; ✕ to remove (removing the active track stops playback and clears the page).
3. **Loop region** — drag on the waveform, edit **Start** / **End** (format shown beside the fields), or click the waveform to seek.
4. **Play loop** — preview with a live cursor.
5. **Effects** — speed, pitch (optionally linked), reverb, delay, bass, gain. Toggle **Effects** off to bypass for preview and export; slider values are kept.
6. **Presets** — save/load named combinations of loop region, loop count, and effects.
7. **Export** — set loop count, pick format and quality in the export panel, download.

Settings restore automatically per track on reload.

## Stems mode (`/stems`)

Paste a YouTube URL and click **Separate** — the server downloads the track and runs [demucs](https://github.com/facebookresearch/demucs) to split it into **drums, bass, vocals, other**. Requires the one-time setup above.

- Separation takes ~2–5 min per track on CPU; stems are cached in `server/stems/` for instant reload

## Multi mode (`/`)

Multi-slot stem layering with full per-slot dub effects. Load stems from the library (tracks
you've already separated), arrange them into slots, and layer loops with independent effects
per slot.

### Getting slots playing together

- **Key anchor / tempo anchor** — pin one slot as the reference for pitch and one for tempo. Everything else is matched to those two.
- **⚓ Match All** — matches keys, then tempos, in that order (the only order that holds). `↻ Match Keys` and `↻ Match Tempos` are the single-dimension fallbacks.
- **Stretch** — changes a slot's length without changing its pitch, so tempo matching and key matching never fight each other.
- **Tempo dropdown** — play a slot at a multiple of the anchor's tempo (half time, double, 4×, or the polymetric ¾ and 1⅓). Beat detection routinely lands on the wrong multiple; this is the fix.
- **⇥ Snap** — round the loop to whole bars of the anchor's grid.
- **Phase** — slide *when* a slot lands against the anchor by a fraction of a bar. **Move** slides *what* is looped, length unchanged.
- **↻ Re-match** appears when a slot's stretch no longer agrees with the anchor; `auto-match` does it for you.

### Effects per slot

- **Gain, Speed, Pitch, Reverb** (decay + wet), **Delay** (time + feedback + wet), **Bass, Grit, Phaser, Chorus, EQ Lo/Mid/Hi**
- **Delay time snaps to the grid** — rounded to musical divisions of the anchor's bar, labelled as a plain beat count, and re-derived when the tempo moves.
- **EQ Lo / Mid / Hi** — 3-band EQ (low shelf 100Hz, peaking 1kHz, high shelf 6kHz), ±12dB each, applied pre-delay/reverb so echoes inherit the EQ tone.
- **S.ECHO** (Space Echo) — tape wow/flutter character on the delay: wobbles pitch of each echo, darkens and saturates the feedback. Requires Delay wet > 0 to have any effect.
- **B.KNOB** (Big Knob) — parallel spring reverb send, independent of all other effects.
- S.ECHO and B.KNOB still run, but **their knobs are currently hidden** in the slot strip.
- **THROW** — momentary per-slot button that blasts the slot through a Space Echo + spring reverb burst. Throw character is set globally in the Throw panel.

### Playing it

- **Chop** — hold to repeat the slice that just played, like a hand on a record. Momentary, and it ends the instant you release. Live only: `● Rec` captures it, Export cannot.
- **↯ Pulse** — a per-slot step sequencer that re-plays short slices on the anchor's grid, turning a sustained stem into a rhythmic part. Unlike Chop it is saved data, so it persists and renders in exports. One press on a slot picks a loop, matches it, and writes a pattern.
- **● Rec** — records the live master, so takes keep whatever you played by hand.
- **Mute / Solo** per slot; **Play All / Pause All** (with a Fade half), **Rewind All**, and a master speed dial.

### Building a rack

- **✨ Suggest** — ranked whole-rack proposals: loops, both anchors, tempo relations, delays and tone, with undo and saved versions.
- **✦ Generate** — picks three stems that fit from your whole library (scored on cached key and tempo), then sets them up through Suggest.
- **↯ Pulse Rack** — the same idea aimed at pulse patterns: picks stems with enough attacks to re-trigger, loops and matches them, then writes one figure rotated per voice.
- **Named sessions** — save/load the full arrangement (slot lineup, all per-slot settings, master settings, throw character).
- **Export** — renders all slots in sync as WAV/MP3/OGG/FLAC, respecting mute/solo and all effects.

### Outboard

- **♪ Outboard** — MIDI clock out follows the *heard* tempo, so slowing the rack slows your hardware with it. Front panels for the Roland Boutiques write patches over CC, plus a bassline sequencer written in scale degrees that follows the key anchor. Chrome only (Safari has no Web MIDI).

## Mix mode (`/mix`)

Layer multiple loops with independent settings per strip.

1. Add tracks via URL, file upload, or **Recent**.
2. Each **track strip**: mini waveform, loop region, pause/resume (stays in phase), effects on/off, volume, mute, and the same effect sliders as single mode.
3. **Drum machine** — 16-step kick/hat sequencer, pattern presets, BPM, synth tweaks, separate hat effects, saveable drum presets.
4. **Play all / Stop all** — tracks and drums start together; loops drift naturally over time.
5. **Master gain** — combined output level.
6. **Export mix** — unpaused, unmuted strips plus drums (if enabled). Paused strips are skipped.

Per-id settings persist; re-adding a track brings back its saved loop and effects. The active mix lineup comes from the URL, not localStorage.

## URL params

- `/?v=<id>` — single track
- `/mix?v=id1,id2` — mix lineup (order preserved)

The URL is the source of truth: load, add, and remove actions update `?v=`; each page reconciles against it.

YouTube ids are shareable. Local upload ids only work in the same browser while cached audio/metadata exist.

Browsers block audio until you interact — click **Play** once after a cold load.

## Troubleshooting

| Issue | Fix |
| --- | --- |
| `yt-dlp not found` | `brew install yt-dlp` |
| Rosetta brew error on Apple Silicon | `arch -arm64 brew install yt-dlp` |
| Video too long | Cap is in `server/src/lib/extract.ts` (`MAX_DURATION_SECONDS`) |
| No sound after refresh | Click Play once (autoplay policy) |
| Port in use | Change ports in vite config / server entry |
| `demucs not found` on `/stems` | Run `bash scripts/setup-demucs.sh`; ensure `~/.local/bin` is on PATH |
| demucs torchcodec error | Re-run setup script — version pins may have drifted |

YouTube extraction is unreliable from cloud/datacenter IPs — intended for local use.

## Repo layout

```
server/     Express API — yt-dlp + ffmpeg, WAV cache, server history
web/        React SPA — audio engines, UI, offline export, browser caches
```

Inside `web/src/`: `pages/` (routes), `components/` (UI), `audio/` (engines + render), `lib/` (loaders, persistence, format helpers). See `CLAUDE.md` for architecture notes aimed at contributors/agents.
