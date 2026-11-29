import * as Tone from "tone";
import type { MultiSlot, MultiMasterSettings } from "../lib/multiSettings";
import {
  PULSE_MIN_STEP_SEC,
  attackFor,
  busGainFor,
  planPulseStep,
  PULSE_CEILING_DB,
  stepFileSeconds,
} from "../lib/pulse";
import { encodeExport } from "./encodeExport";
import { reverbExportTailSec } from "./reverbSlot";
import { createOfflineMultiEqChain } from "./multiChain";
import { MASTER_CEILING_DB } from "./multiEngine";
import type { ExportEncodeOptions } from "./exportOptions";

function slotPlaybackRate(slot: MultiSlot, masterSpeed = 1): number {
  const base = slot.linkPitch ? slot.speed : slot.speed * Math.pow(2, slot.pitch / 12);
  return slot.bypassMasterSpeed ? base : base * masterSpeed;
}

/**
 * Seconds a slot is displaced from its loop start by Phase.
 *
 * Duplicated character-for-character in multiEngine.ts so export and playback cannot drift;
 * surfaceCoverage enforces that they stay identical.
 */
function phaseOffsetSec(phase: number, barSec: number, loopDur: number): number {
  if (phase <= 0 || barSec <= 0 || loopDur <= 0) return 0;
  return (((phase * barSec) % loopDur) + loopDur) % loopDur;
}

export interface RenderMultiOptions {
  slots: MultiSlot[];
  buffers: Map<string, AudioBuffer>;
  masterSettings: MultiMasterSettings;
  masterLoopLength: number;
  loopCount: number;
  /**
   * Anchor bar length per slot, in that slot's buffer seconds — the same value the UI pushes
   * to the engine via setPhaseBarSec. Phase is a playhead offset rather than part of the loop
   * bounds, so without this the export renders every slot on the downbeat while live playback
   * is displaced.
   */
  phaseBarSec?: Map<string, number>;
  /**
   * Detected attack times per slot, in buffer seconds — the same list the UI pushes to the
   * engine via setHits. Only read when a pattern has snapToOnsets on, and a missing entry
   * simply means the slices sit on the grid instead of on the plucks.
   */
  hits?: Map<string, number[]>;
  export: ExportEncodeOptions;
}

function effectiveMute(slot: MultiSlot, anySoloed: boolean): boolean {
  return slot.muted || (anySoloed && !slot.soloed);
}

export function canExportMulti(opts: Pick<RenderMultiOptions, "slots" | "buffers" | "masterLoopLength">): boolean {
  if (opts.masterLoopLength <= 0) return false;
  const anySoloed = opts.slots.some((s) => s.soloed);
  return opts.slots.some(
    (s) => opts.buffers.has(s.id) && !effectiveMute(s, anySoloed),
  );
}

export async function renderMulti(opts: RenderMultiOptions): Promise<Blob> {
  const { slots, buffers, masterSettings, masterLoopLength, loopCount, phaseBarSec, hits, export: exportOpts } = opts;

  const anySoloed = slots.some((s) => s.soloed);
  const activeSlots = slots.filter(
    (s) => buffers.has(s.id) && !effectiveMute(s, anySoloed),
  );

  if (activeSlots.length === 0) throw new Error("No active slots to render");
  if (masterLoopLength <= 0) throw new Error("Master loop length must be greater than zero");

  const totalDuration = masterLoopLength * loopCount;

  // Include Big Knob spring decay (~3s) if any slot uses it
  const hasBigKnob = activeSlots.some((s) => (s.effects.bigKnobWet ?? 0) > 0);
  const tail = Math.min(
    Math.max(
      hasBigKnob ? 3 : 0,
      // A pattern's last notes ring past the final loop pass by their own release. Without
      // this the export cuts them mid-decay, which is audible as the file ending early.
      ...activeSlots.map((s) => (s.pulse?.on ? s.pulse.release : 0)),
      ...activeSlots.map((s) => reverbExportTailSec(s.effects)),
    ),
    8,
  );

  const sampleRate = Math.max(
    ...activeSlots.map((s) => buffers.get(s.id)!.sampleRate),
    44100,
  );

  const rendered = await Tone.Offline(async ({ transport }) => {
    // Same brick wall as the live master, at the same ceiling — an export that clips where
    // playback does not is not the mix you approved (invariant 2).
    const masterLimiter = new Tone.Limiter(MASTER_CEILING_DB).toDestination();
    const master = new Tone.Volume(masterSettings.gain).connect(masterLimiter);

    for (const slot of activeSlots) {
      const src = buffers.get(slot.id)!;
      const rate = slotPlaybackRate(slot, masterSettings.masterSpeed ?? 1);

      const volume = new Tone.Volume(slot.gain).connect(master);
      const eq = await createOfflineMultiEqChain(slot.effects, volume);

      const channels: Float32Array[] = [];
      for (let c = 0; c < src.numberOfChannels; c++) channels.push(src.getChannelData(c));
      const toneBuffer = new Tone.ToneAudioBuffer().fromArray(channels);

      const player = new Tone.Player(toneBuffer).connect(eq);
      player.loop = false;
      player.playbackRate = rate;

      const span = slot.loopEnd - slot.loopStart;
      const segDur = span / rate; // real-time duration of one play of this slot's loop region
      if (!(segDur > 0)) continue;

      // Where in the loop this slot begins reading. Live playback starts here too — see
      // multiEngine.startPositionFor — but the live player has loop = true and wraps at
      // loopEnd on its own. An offline player does not: a single read from loopStart + off
      // for a full segDur runs straight past loopEnd into whatever audio follows.
      //
      // So each repeat is scheduled as two reads, off -> loopEnd then loopStart -> off,
      // which tiles to exactly the audio the live loop produces. At phase 0 the second read
      // is zero-length and this reduces to the original single-read-per-repeat schedule.
      const off = phaseOffsetSec(slot.phase ?? 0, phaseBarSec?.get(slot.id) ?? 0, span);
      const headDur = (span - off) / rate;
      const tailDur = off / rate;


      /**
       * A pulsing slot is scheduled note by note, not tiled.
       *
       * This is the half of the feature that makes it worth having: Chop and Throw are
       * gestures the render knows nothing about, but a pattern is stored data, so an export
       * can and must reproduce it. Every number comes from planPulseStep, the same helper
       * the live scheduler calls, so a note cannot land in a different place here.
       *
       * The main player still runs underneath at the pattern's bed level, which is also
       * what a gate step closes to — one floor, exactly as live.
       */
      if (slot.pulse?.on && slot.pulse.steps.length > 0) {
        const pulse = slot.pulse;
        const barFile = phaseBarSec?.get(slot.id) || span;
        const stepFile = stepFileSeconds(barFile, pulse);
        const stepHeard = stepFile / rate;
        if (stepHeard > PULSE_MIN_STEP_SEC) {
          // The bed, written once: with a pattern of nothing but hits nothing else ever
          // touches this gain, so this is the only thing making the stem audible under them.
          const bed = new Tone.Gain(pulse.bedLevel).connect(eq);
          player.disconnect();
          player.connect(bed);

          // Same density-scaled trim as live, from the same helper — a dense pattern that
          // playback tames must not come out of the render louder.
          // Mirrors the live graph exactly: trim, then the same ceiling. An export that
          // limits at a different point from playback is not the same recording.
          const voiceLimiter = new Tone.Limiter(PULSE_CEILING_DB).connect(eq);
          const voiceBus = new Tone.Gain(busGainFor(pulse, stepHeard, src)).connect(voiceLimiter);

          const steps = Math.ceil(totalDuration / stepHeard) + 1;
          for (let i = 0; i < steps; i++) {
            const plan = planPulseStep({
              pulse,
              index: i,
              stepHeardSec: stepHeard,
              stepFileSec: stepFile,
              loopStart: slot.loopStart,
              loopEnd: slot.loopEnd,
              phaseOffset: off,
              hits: hits?.get(slot.id),
              buffer: src,
            });
            if (!plan || plan.at >= totalDuration) continue;
            const atk = Math.min(attackFor(pulse, stepHeard), plan.heardLen * 0.5);
            if (plan.mode === "gate") {
              const g = bed.gain;
              g.setValueAtTime(pulse.bedLevel, plan.at);
              g.linearRampToValueAtTime(plan.level, plan.at + atk);
              g.setValueAtTime(plan.level, plan.at + plan.heardLen);
              g.linearRampToValueAtTime(pulse.bedLevel, plan.at + plan.heardLen + pulse.release);
              continue;
            }
            // One source per note, exactly as live. A reused player carries a state
            // timeline between notes, and getting that wrong is what made a pulsing slot
            // accumulate voices until it was a wall of noise.
            const voiceRate = rate * plan.rateMul;
            const g = new Tone.Gain(0).connect(voiceBus);
            const src2 = new Tone.ToneBufferSource({
              url: toneBuffer,
              playbackRate: voiceRate,
              fadeOut: 0.003,
            }).connect(g);
            g.gain.setValueAtTime(0, plan.at);
            g.gain.linearRampToValueAtTime(plan.level, plan.at + atk);
            g.gain.setValueAtTime(plan.level, plan.at + plan.heardLen);
            g.gain.linearRampToValueAtTime(0, plan.at + plan.heardLen + pulse.release);
            // Buffer seconds, not heard seconds — the duration Tone wants is tape, and at
            // x4 a note of the same length reads four times as much of it.
            src2.start(plan.at, plan.pos, (plan.heardLen + pulse.release) * voiceRate);
            src2.stop(plan.at + plan.heardLen + pulse.release + 0.003);
          }
        }
      }

      // Schedule enough repeats within each master loop pass so shorter slots loop
      // continuously (matching live engine behavior where player.loop = true).
      for (let pass = 0; pass < loopCount; pass++) {
        const passEnd = (pass + 1) * masterLoopLength;
        let when = pass * masterLoopLength;
        while (when < passEnd) {
          if (headDur > 0) {
            player.start(when, slot.loopStart + off, Math.min(headDur, passEnd - when));
            when += headDur;
            if (when >= passEnd) break;
          }
          if (tailDur > 0) {
            player.start(when, slot.loopStart, Math.min(tailDur, passEnd - when));
            when += tailDur;
          }
        }
      }
    }

    transport.start();
  }, totalDuration + tail, 2, sampleRate);

  return encodeExport(rendered.get() as AudioBuffer, exportOpts);
}
