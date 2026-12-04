/**
 * Zero-asset WebAudio tactical micro-synth (MUTED BY DEFAULT).
 * Produces crisp, ultra-subtle retro-80s terminal clicks and confirmation chirps
 * when explicitly enabled by the operator in the HUD bar.
 */

export type SoundCue = "click" | "confirm" | "alert" | "lock";

class TacticalAudio {
  #ctx: AudioContext | null = null;
  #enabled = false;

  get enabled(): boolean {
    return this.#enabled;
  }

  setEnabled(on: boolean): void {
    this.#enabled = on;
    if (on) {
      this.play("confirm");
    }
  }

  play(cue: SoundCue): void {
    if (!this.#enabled) return;
    if (typeof globalThis.AudioContext === "undefined") return;
    try {
      if (!this.#ctx) {
        this.#ctx = new globalThis.AudioContext();
      }
      const ctx = this.#ctx;
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      if (cue === "click") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(1180, now);
        osc.frequency.exponentialRampToValueAtTime(620, now + 0.025);
        gain.gain.setValueAtTime(0.025, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
        osc.start(now);
        osc.stop(now + 0.035);
      } else if (cue === "lock") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(1320, now + 0.02);
        gain.gain.setValueAtTime(0.018, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.055);
        osc.start(now);
        osc.stop(now + 0.06);
      } else if (cue === "confirm") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(783.99, now + 0.045);
        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
        osc.start(now);
        osc.stop(now + 0.12);
      } else {
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(320, now);
        osc.frequency.linearRampToValueAtTime(210, now + 0.12);
        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
        osc.start(now);
        osc.stop(now + 0.15);
      }
    } catch {
      // Ignore audio hardware restrictions silently.
    }
  }
}

export const tacticalAudio = new TacticalAudio();
