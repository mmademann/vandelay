import * as Tone from "tone";

/**
 * Feedback delay for the multi chain.
 *
 * Topology:
 *   input ──► dryGain ──► output
 *         └──► Delay ──► wetGain ──► output
 *                  ↑
 *             feedbackGain ──► Delay input
 *
 * It began as an RE-201 emulation with a feedback lowpass, saturation and a wow LFO, all
 * driven by one `spaceEchoWow` knob. That knob was removed from the rack, which left those
 * three nodes permanently transparent — an extra filter and distortion per slot that could
 * never do anything — so they went with it.
 */
export class TapeDelay {
  private _inputNode: Tone.Gain;
  private _delay: Tone.Delay;
  private _dryGain: Tone.Gain;
  private _wetGain: Tone.Gain;
  private _feedbackGain: Tone.Gain;
  private _delayTimeSec: number;

  readonly delayTime: { value: number };
  readonly feedback: { value: number };
  readonly wet: { value: number };

  constructor(output: Tone.ToneAudioNode, options?: { delayTime?: number; feedback?: number; wet?: number }) {
    const dt = options?.delayTime ?? 0.25;
    const fb = options?.feedback ?? 0.3;
    const w = options?.wet ?? 0;
    this._delayTimeSec = dt;

    this._delay = new Tone.Delay({ delayTime: dt, maxDelay: 4 });
    this._dryGain = new Tone.Gain(1 - w).connect(output);
    this._wetGain = new Tone.Gain(w).connect(output);

    // Input fan-out: dry bypass + into delay
    this._inputNode = new Tone.Gain(1);
    this._inputNode.connect(this._dryGain);
    this._inputNode.connect(this._delay);

    // Feedback path: delay out → gain → back into delay
    this._feedbackGain = new Tone.Gain(fb);
    this._delay.connect(this._feedbackGain);
    this._feedbackGain.connect(this._delay);

    // Delay wet output
    this._delay.connect(this._wetGain);

    const self = this;
    this.delayTime = {
      get value() { return self._delayTimeSec; },
      set value(v: number) {
        self._delayTimeSec = v;
        self._delay.delayTime.value = v;
      },
    };
    this.feedback = {
      get value() { return self._feedbackGain.gain.value; },
      set value(v: number) { self._feedbackGain.gain.value = v; },
    };
    this.wet = {
      get value() { return self._wetGain.gain.value; },
      set value(v: number) {
        self._wetGain.gain.value = v;
        self._dryGain.gain.value = 1 - v;
      },
    };
  }

  get input(): Tone.ToneAudioNode {
    return this._inputNode;
  }

  connect(destination: Tone.ToneAudioNode): void {
    this._dryGain.connect(destination);
    this._wetGain.connect(destination);
  }

  dispose(): void {
    this._inputNode.disconnect();
    this._inputNode.dispose();
    this._delay.disconnect();
    this._delay.dispose();
    this._dryGain.disconnect();
    this._dryGain.dispose();
    this._wetGain.disconnect();
    this._wetGain.dispose();
    this._feedbackGain.disconnect();
    this._feedbackGain.dispose();
  }
}
