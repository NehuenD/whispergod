import type { FlowBarSound } from '@whispergod/core';

/**
 * Tiny synthesized sound set for the status bar.
 *
 * Every cue here is generated at runtime with the Web Audio API (original
 * tones, no external audio assets). The status window is created with
 * `autoplayPolicy: 'no-user-gesture-required'` so these can play without a
 * prior gesture.
 */

interface Tone {
  freq: number;
  /** Start offset in seconds. */
  at: number;
  /** Duration in seconds. */
  dur: number;
  type?: OscillatorType;
  gain?: number;
}

const RECIPES: Record<FlowBarSound, Tone[]> = {
  'dictation-start': [
    { freq: 520, at: 0, dur: 0.07, gain: 0.05 },
    { freq: 700, at: 0.06, dur: 0.09, gain: 0.05 },
  ],
  'dictation-stop': [
    { freq: 660, at: 0, dur: 0.07, gain: 0.05 },
    { freq: 420, at: 0.06, dur: 0.1, gain: 0.05 },
  ],
  paste: [
    { freq: 880, at: 0, dur: 0.05, gain: 0.05 },
    { freq: 1180, at: 0.05, dur: 0.07, gain: 0.045 },
  ],
  'popo-lock': [
    { freq: 440, at: 0, dur: 0.12, type: 'triangle', gain: 0.045 },
    { freq: 660, at: 0.02, dur: 0.12, type: 'triangle', gain: 0.03 },
  ],
  success: [
    { freq: 660, at: 0, dur: 0.08, gain: 0.05 },
    { freq: 880, at: 0.07, dur: 0.08, gain: 0.05 },
    { freq: 1320, at: 0.14, dur: 0.12, gain: 0.045 },
  ],
  error: [
    { freq: 240, at: 0, dur: 0.16, type: 'square', gain: 0.035 },
    { freq: 170, at: 0.14, dur: 0.2, type: 'square', gain: 0.03 },
  ],
  alert: [
    { freq: 880, at: 0, dur: 0.08, gain: 0.05 },
    { freq: 880, at: 0.14, dur: 0.08, gain: 0.05 },
  ],
};

export interface SoundPlayer {
  play(sound: FlowBarSound): void;
  dispose(): void;
}

/** Build a lazily-initialized Web Audio sound player. */
export function createSoundPlayer(): SoundPlayer {
  let ctx: AudioContext | null = null;
  /**
   * The pending "the cue is over" suspend, if one is armed.
   *
   * A running AudioContext keeps a Chromium audio render thread and the output
   * stream allocated for the app's lifetime; the status bar window never unmounts,
   * so it would hold one forever after the first cue. The context stays alive
   * (and is resumed on the next `play`) but goes idle between cues.
   */
  let suspendTimer: number | null = null;

  const clearSuspend = (): void => {
    if (suspendTimer === null) return;
    window.clearTimeout(suspendTimer);
    suspendTimer = null;
  };

  /** Suspend the context once the last scheduled tone has finished. */
  const suspendWhenDone = (ac: AudioContext, endsAt: number): void => {
    clearSuspend();
    // The audio clock stops while suspended, so the delay is measured from the
    // current time; the margin absorbs timer jitter and the oscillator tail.
    const delay = Math.max(0, (endsAt - ac.currentTime) * 1000) + 120;
    suspendTimer = window.setTimeout(() => {
      suspendTimer = null;
      if (ac.state === 'running') void ac.suspend().catch(() => undefined);
    }, delay);
  };

  const audio = (): AudioContext | null => {
    if (ctx) return ctx;
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      ctx = new Ctor();
    } catch {
      ctx = null;
    }
    return ctx;
  };

  return {
    play(sound: FlowBarSound): void {
      const ac = audio();
      if (!ac) return;
      // A cue after an idle period resumes the suspended context.
      if (ac.state === 'suspended') void ac.resume().catch(() => undefined);
      // A new cue re-arms the idle timer, so a quickly repeated cue never has its
      // context suspended underneath the second one.
      clearSuspend();
      const now = ac.currentTime;
      let endsAt = now;
      for (const tone of RECIPES[sound]) {
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = tone.type ?? 'sine';
        osc.frequency.setValueAtTime(tone.freq, now + tone.at);
        const peak = tone.gain ?? 0.05;
        gain.gain.setValueAtTime(0.0001, now + tone.at);
        gain.gain.exponentialRampToValueAtTime(peak, now + tone.at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + tone.at + tone.dur);
        osc.connect(gain).connect(ac.destination);
        osc.start(now + tone.at);
        osc.stop(now + tone.at + tone.dur + 0.02);
        endsAt = Math.max(endsAt, now + tone.at + tone.dur + 0.02);
      }
      suspendWhenDone(ac, endsAt);
    },
    dispose(): void {
      clearSuspend();
      if (!ctx) return;
      void ctx.close().catch(() => undefined);
      ctx = null;
    },
  };
}
