/** Audio helpers shared by every ASR provider. */

/** Linear resampler. Good enough for speech; swap for a windowed-sinc if needed. */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  // Guard against a zero/NaN rate: `toRate / fromRate` would be Infinity and the
  // output length would throw a RangeError instead of degrading gracefully.
  if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(toRate) || toRate <= 0) {
    return input;
  }
  // Same rate (the common dictation path: the recorder already emits 16 kHz) and
  // empty input need no work. Returning the caller's array rather than a copy
  // avoids a full-length allocation per transcription; every consumer only reads
  // it (the WAV encoder and the peak meter), so aliasing is safe.
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = toRate / fromRate;
  const outLength = Math.round(input.length * ratio);
  const out = new Float32Array(outLength);
  if (ratio < 1) {
    // Down-sampling: average each output over its input window (box filter) to
    // avoid aliasing from point-sampling.
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i / ratio);
      const end = Math.min(Math.floor((i + 1) / ratio), input.length);
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += input[j] ?? 0;
        count++;
      }
      out[i] = count > 0 ? sum / count : (input[start] ?? 0);
    }
    return out;
  }
  for (let i = 0; i < outLength; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = src - i0;
    out[i] = (input[i0] ?? 0) * (1 - frac) + (input[i1] ?? 0) * frac;
  }
  return out;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Encode mono float samples as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  return encodeWavChunks([samples], sampleRate);
}

/**
 * Encode several contiguous sample blocks as one 16-bit PCM WAV file.
 *
 * The dictation pipeline holds audio as ~1 s chunks (it streams them over IPC
 * instead of keeping one utterance-sized array). Encoding the chunks directly
 * writes each block into the single output buffer, so the intermediate joined
 * `Float32Array` a caller would otherwise allocate — 4 bytes per sample, i.e.
 * 19 MB for a five-minute dictation — is never created. The output is
 * byte-identical to `encodeWav(join(chunks), sampleRate)`.
 */
export function encodeWavChunks(
  chunks: readonly Float32Array[],
  sampleRate: number,
): Uint8Array<ArrayBuffer> {
  const bytesPerSample = 2;
  let sampleCount = 0;
  for (const chunk of chunks) sampleCount += chunk.length;
  const dataSize = sampleCount * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  if (IS_LITTLE_ENDIAN) {
    const pcm = new Int16Array(buffer, 44, sampleCount);
    let out = 0;
    for (const samples of chunks) {
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i] ?? 0;
        const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
        pcm[out++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      }
    }
  } else {
    let offset = 44;
    for (const samples of chunks) {
      for (let i = 0; i < samples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += bytesPerSample;
      }
    }
  }
  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/** Peak amplitude, used for silence/no-audio detection. */
export function peakAmplitude(samples: Float32Array): number {
  return peakAmplitudeChunks([samples]);
}

/** Peak amplitude across contiguous sample blocks, without joining them. */
export function peakAmplitudeChunks(chunks: readonly Float32Array[]): number {
  let peak = 0;
  for (const samples of chunks) {
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i] ?? 0);
      if (v > peak) peak = v;
    }
  }
  return peak;
}
