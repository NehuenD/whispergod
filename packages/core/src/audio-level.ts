/**
 * Audio level helpers.
 *
 * The level is what a microphone meter shows: the RMS of the samples on a
 * decibel scale, so a quiet room is near zero and a loud voice is near one.
 */

/** The quietest level a meter shows; below this it reads as silence. */
export const LEVEL_FLOOR_DB = -60;

/** Map an RMS to a 0..1 level on a decibel scale. */
export function levelFromRms(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  return Math.max(0, Math.min(1, (db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB));
}

/** The RMS of a block of samples. */
export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}
