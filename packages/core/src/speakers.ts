/**
 * Local speaker identity.
 *
 * whispergod is local-first (see `docs/DECISIONS.md`): there is no
 * per-platform participant scraping and no server to ask who spoke. What the
 * captured audio does carry is the *voice* — so the recording is segmented into
 * speaker turns, the turns are labelled `Speaker 1`, `Speaker 2`, …, and the
 * user can rename them.
 *
 * The signature is deliberately cheap: a few band energies, a pitch estimate
 * and a zero-crossing rate. It is not a research-grade diarizer, but it does
 * separate voices that differ in pitch or timbre, which is the difference
 * between "You / Others" and knowing who said what.
 */

/** A compact voice signature: the shape of a voice, not its words. */
export type VoiceSignature = number[];

/** The band centres the signature measures, in Hz. */
const BAND_HZ = [150, 300, 600, 1200, 2000, 3000, 4000, 5200] as const;

/** The analysis frame length. */
const FRAME_MS = 25;

/** How much audio a signature is computed from. */
const MAX_ANALYSIS_SECONDS = 1.5;

/** The rate the pitch autocorrelation runs at. */
const PITCH_RATE = 8000;

/** The lowest and highest pitch the estimator looks for, in Hz. */
const PITCH_MIN_HZ = 60;
const PITCH_MAX_HZ = 400;

/**
 * The voice signature of a stretch of audio.
 *
 * Silence carries no information about who spoke, so the quieter half of the
 * frames is dropped before the spectrum is measured.
 */
export function voiceSignature(samples: Float32Array, sampleRate: number): VoiceSignature {
  const voiced = voicedFrames(samples, sampleRate);
  if (voiced.length === 0) return new Array(BAND_HZ.length + 2).fill(0);

  const bands = BAND_HZ.map((hz) => Math.sqrt(goertzel(voiced, sampleRate, hz)));
  const bandTotal = bands.reduce((sum, value) => sum + value, 0);
  const normalizedBands = bandTotal > 0 ? bands.map((value) => value / bandTotal) : bands;

  const pitch = estimatePitch(voiced, sampleRate);
  const pitchValue = pitch > 0 ? Math.min(1, Math.max(0, Math.log2(pitch / PITCH_MIN_HZ) / Math.log2(PITCH_MAX_HZ / PITCH_MIN_HZ))) : 0;
  const zcr = zeroCrossingRate(voiced);

  const signature = [...normalizedBands, pitchValue, zcr];
  return signature;
}

/** The label a speaker index is shown under. */
export function speakerLabel(index: number): string {
  return `Speaker ${index + 1}`;
}

/**
 * Groups voice signatures into speakers, as the recording goes.
 *
 * The tracker is online: a turn is assigned to the closest speaker seen so
 * far, or it starts a new one. Turns already labelled are not revisited, so
 * the labels a user saw while the meeting was running stay valid.
 */
export class SpeakerTracker {
  private readonly centroids: VoiceSignature[] = [];
  private readonly counts: number[] = [];

  /** The number of distinct speakers seen. */
  get size(): number {
    return this.centroids.length;
  }

  /**
   * Assign a signature to a speaker and return that speaker's index.
   *
   * `threshold` is the cosine distance under which two signatures are taken
   * to be the same voice.
   */
  assign(signature: VoiceSignature, threshold = 0.16): number {
    if (signature.length === 0) return 0;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.centroids.length; i++) {
      const distance = signatureDistance(signature, this.centroids[i]!);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    if (this.centroids.length === 0 || bestDistance > threshold) {
      this.centroids.push([...signature]);
      this.counts.push(1);
      return this.centroids.length - 1;
    }
    // Fold the new signature into the speaker's centroid.
    const centroid = this.centroids[best]!;
    const count = this.counts[best]!;
    for (let i = 0; i < centroid.length; i++) {
      centroid[i] = (centroid[i]! * count + signature[i]!) / (count + 1);
    }
    this.counts[best] = count + 1;
    return best;
  }
}

/**
 * The distance between two signatures.
 *
 * The band energies are a *profile* (they sum to one), so a plain Euclidean
 * distance compares their shape, which is what tells two timbres apart. Cosine
 * distance is not used: every component is positive, so the angle between two
 * voices barely moves even when the profile is clearly different.
 */
export function signatureDistance(a: VoiceSignature, b: VoiceSignature): number {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const delta = a[i]! - b[i]!;
    sum += delta * delta;
  }
  return Math.sqrt(sum);
}

/** The frames of the signal that carry voice, loudest first. */
function voicedFrames(samples: Float32Array, sampleRate: number): Float32Array {
  const frameLength = Math.max(1, Math.round((FRAME_MS / 1000) * sampleRate));
  const frameCount = Math.floor(samples.length / frameLength);
  if (frameCount === 0) return new Float32Array(0);

  const energies = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLength;
    let sum = 0;
    for (let i = 0; i < frameLength; i++) {
      const s = samples[start + i]!;
      sum += s * s;
    }
    energies[f] = Math.sqrt(sum / frameLength);
  }

  // Keep the louder half: silence says nothing about who spoke.
  const sorted = new Float64Array(energies).sort();
  const threshold = sorted[Math.floor(frameCount / 2)] ?? 0;
  const maxFrames = Math.max(1, Math.round((MAX_ANALYSIS_SECONDS * 1000) / FRAME_MS));

  let keptCount = 0;
  for (let f = 0; f < frameCount; f++) {
    const e = energies[f]!;
    if (e >= threshold && e > 0) keptCount++;
  }

  const useAll = keptCount === 0;
  const chosenCount = Math.min(useAll ? frameCount : keptCount, maxFrames);
  const out = new Float32Array(chosenCount * frameLength);
  let outOffset = 0;
  let written = 0;
  for (let f = 0; f < frameCount && written < chosenCount; f++) {
    const e = energies[f]!;
    if (!useAll && (e < threshold || e <= 0)) continue;
    const start = f * frameLength;
    out.set(samples.subarray(start, start + frameLength), outOffset);
    outOffset += frameLength;
    written++;
  }
  return out;
}

/** The magnitude of one frequency in the signal (Goertzel). */
function goertzel(samples: Float32Array, sampleRate: number, frequency: number): number {
  const k = Math.round((samples.length * frequency) / sampleRate);
  if (k < 1 || k >= samples.length) return 0;
  const omega = (2 * Math.PI * k) / samples.length;
  const coefficient = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const s0 = samples[i]! + coefficient * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coefficient * s1 * s2)) / samples.length;
}

/** The fundamental frequency of the signal, in Hz, or 0 when there is none. */
function estimatePitch(samples: Float32Array, sampleRate: number): number {
  const step = Math.max(1, Math.round(sampleRate / PITCH_RATE));
  const length = Math.floor(samples.length / step);
  if (length < 64) return 0;

  const minLag = Math.floor(PITCH_RATE / PITCH_MAX_HZ);
  const maxLag = Math.floor(PITCH_RATE / PITCH_MIN_HZ);
  let bestLag = 0;
  let bestCorrelation = 0;
  for (let lag = minLag; lag <= maxLag && lag < length; lag++) {
    let sum = 0;
    let energyA = 0;
    let energyB = 0;
    const limit = length - lag;
    for (let i = 0; i < limit; i++) {
      const a = samples[i * step]!;
      const b = samples[(i + lag) * step]!;
      sum += a * b;
      energyA += a * a;
      energyB += b * b;
    }
    // Proper normalised cross-correlation: dividing by the leading energy
    // alone favours short lags and picks the wrong peak.
    const denominator = Math.sqrt(energyA * energyB);
    const correlation = denominator > 0 ? sum / denominator : 0;
    if (correlation > bestCorrelation) {
      bestCorrelation = correlation;
      bestLag = lag;
    }
  }
  return bestLag > 0 ? PITCH_RATE / bestLag : 0;
}

/** How often the signal crosses zero, per sample. */
function zeroCrossingRate(samples: Float32Array): number {
  if (samples.length < 2) return 0;
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i - 1]! < 0) !== (samples[i]! < 0)) crossings += 1;
  }
  return crossings / (samples.length - 1);
}


