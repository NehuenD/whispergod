/** The rate the dictation and meeting pipelines consume: every ASR provider resamples to it. */
export const TARGET_SAMPLE_RATE = 16_000;

/**
 * Streaming decimator to {@link TARGET_SAMPLE_RATE}.
 *
 * The ASR providers resample their input with `resampleLinear`
 * (`packages/providers/src/audio/wav.ts`); its down-sampling branch averages
 * every output sample over its input window (a box filter) so aliasing does not
 * fold into the speech band. This is that same filter, run per worklet block
 * with the incomplete tail carried into the next call, so the stream it emits
 * matches what `resampleLinear` would have produced for the whole utterance
 * without buffering more than one worklet block.
 */
export class Downsampler {
  /** Output samples per input sample: `TARGET_SAMPLE_RATE / fromRate`. */
  private readonly ratio: number;
  /** Input samples the next output window still needs (reused across pushes). */
  private carry = new Float32Array(64);
  private carryLength = 0;
  /** Reusable output buffer for `push()`, sliced via subarray. */
  private outScratch = new Float32Array(0);
  /** Index of `carry[0]` in the whole capture. */
  private base = 0;
  /** Index of the next output sample in the whole decimated stream. */
  private next = 0;
  /** The newest completed output, not emitted until the next push or the flush. */
  private heldIndex = -1;
  private heldValue = 0;

  constructor(fromRate: number) {
    // The same expression the provider uses, so both filters land on the same
    // window boundaries for every sample index.
    this.ratio = TARGET_SAMPLE_RATE / fromRate;
  }

  /**
   * Append a captured block and return the output samples it completed, in
   * order (`null` when it completed none).
   *
   * Note: the returned view aliases an internal scratch buffer; copy it if
   * retaining past the next `push()` or `flush()`.
   */
  push(block: Float32Array): Float32Array | null {
    const carry = this.carry;
    const carryLen = this.carryLength;
    const base = this.base;
    const available = base + carryLen + block.length;
    const neededOut = Math.ceil((carryLen + block.length) * this.ratio) + 3;
    if (this.outScratch.length < neededOut) {
      this.outScratch = new Float32Array(neededOut);
    }
    const out = this.outScratch;
    let count = 0;
    // The previously held output is older than everything below: release it too,
    // because a new newest output takes its place.
    if (this.heldIndex >= 0) out[count++] = this.heldValue;
    const firstNew = count;
    for (;;) {
      const start = Math.floor(this.next / this.ratio);
      const end = Math.floor((this.next + 1) / this.ratio);
      // Wait for the whole window: a half-filled one would average the wrong
      // samples and shift every later output.
      if (end > available) break;
      let sum = 0;
      let samples = 0;
      for (let i = start; i < end; i++) {
        const off = i - base;
        sum += off < carryLen ? (carry[off] ?? 0) : (block[off - carryLen] ?? 0);
        samples++;
      }
      if (samples > 0) {
        out[count++] = sum / samples;
      } else if (start < available) {
        const off = start - base;
        out[count++] = off < carryLen ? (carry[off] ?? 0) : (block[off - carryLen] ?? 0);
      } else {
        out[count++] = 0;
      }
      this.next++;
    }
    // Keep what the next window needs: less than one input window, never the
    // block itself.
    const keepFrom = Math.floor(this.next / this.ratio);
    const keep = Math.max(0, available - keepFrom);
    if (keep > this.carry.length) {
      const carryNext = new Float32Array(keep);
      const offset = keepFrom - base;
      if (offset >= carryLen) {
        const blockStart = offset - carryLen;
        carryNext.set(block.subarray(blockStart, blockStart + keep), 0);
      } else {
        const fromCarry = carryLen - offset;
        carryNext.set(carry.subarray(offset, carryLen), 0);
        carryNext.set(block, fromCarry);
      }
      this.carry = carryNext;
    } else if (keep > 0) {
      const offset = keepFrom - base;
      if (offset >= carryLen) {
        const blockStart = offset - carryLen;
        this.carry.set(block.subarray(blockStart, blockStart + keep), 0);
      } else {
        const fromCarry = carryLen - offset;
        if (offset > 0) this.carry.copyWithin(0, offset, carryLen);
        this.carry.set(block, fromCarry);
      }
    }
    this.carryLength = keep;
    this.base = keepFrom;
    if (count === firstNew) return null;
    // Hold the newest completion back; `next - 1` is its index.
    this.heldIndex = this.next - 1;
    this.heldValue = out[count - 1] ?? 0;
    return count - 1 > 0 ? out.subarray(0, count - 1) : null;
  }

  /** The last output samples, once the capture has ended. */
  flush(): Float32Array | null {
    const total = this.base + this.carryLength;
    // The provider sizes its output once for the whole input (`Math.round`);
    // doing the same here saves the final partial window instead of dropping it.
    const length = Math.round(total * this.ratio);
    const first = this.heldIndex >= 0 ? this.heldIndex : this.next;
    const heldValue = this.heldValue;
    this.heldIndex = -1;
    this.heldValue = 0;
    if (length <= first) {
      // The held output was the extra one a mid-stream count allows for.
      this.next = length;
      this.carry = new Float32Array(0);
      this.carryLength = 0;
      this.outScratch = new Float32Array(0);
      this.base = total;
      return null;
    }
    const carry = this.carry;
    const carryLen = this.carryLength;
    const base = this.base;
    const out = new Float32Array(length - first);
    let written = 0;
    let i = first;
    if (i < this.next) {
      // A completed (held) window: its samples are already gone from the carry,
      // so its value is reused rather than recomputed.
      out[written++] = heldValue;
      i++;
    }
    for (; i < length; i++) {
      const start = Math.floor(i / this.ratio);
      const end = Math.min(Math.floor((i + 1) / this.ratio), total);
      let sum = 0;
      let samples = 0;
      for (let j = start; j < end; j++) {
        const off = j - base;
        sum += off >= 0 && off < carryLen ? (carry[off] ?? 0) : 0;
        samples++;
      }
      if (samples > 0) {
        out[written++] = sum / samples;
      } else if (start < total) {
        const off = start - base;
        out[written++] = off >= 0 && off < carryLen ? (carry[off] ?? 0) : 0;
      } else {
        out[written++] = 0;
      }
    }
    this.next = length;
    this.carry = new Float32Array(0);
    this.carryLength = 0;
    this.outScratch = new Float32Array(0);
    this.base = total;
    return out;
  }
}
