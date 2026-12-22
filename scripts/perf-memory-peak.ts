/**
 * Process-level peak RSS for the dictation encoding workload.
 *
 *   node --expose-gc --import tsx scripts/perf-memory-peak.ts joined
 *   node --expose-gc --import tsx scripts/perf-memory-peak.ts chunks
 *
 * `joined` reproduces the old shape: join the 300 streamed blocks into one
 * 4.8 M-sample Float32Array, then encode the WAV. `chunks` is the current path:
 * encode the blocks straight into the WAV. `process.resourceUsage().maxRSS` is
 * the OS peak resident set for this process, so the comparison is at process
 * level rather than a heap estimate.
 */
import { encodeWav, encodeWavChunks } from '@whispergod/providers';

const mode = process.argv[2] === 'joined' ? 'joined' : 'chunks';
const CHUNK = 16_000;
const CHUNKS = 300;

const chunks = Array.from({ length: CHUNKS }, (_, i) => {
  const chunk = new Float32Array(CHUNK);
  for (let j = 0; j < CHUNK; j += 1) chunk[j] = Math.sin((i * CHUNK + j) / 100) * 0.1;
  return chunk;
});
const total = chunks.reduce((n, c) => n + c.length, 0);

if (typeof globalThis.gc === 'function') globalThis.gc();
const before = process.memoryUsage();

let wav: Uint8Array;
if (mode === 'joined') {
  const joined = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  wav = encodeWav(joined, 16_000);
} else {
  wav = encodeWavChunks(chunks, 16_000);
}

const usage = process.resourceUsage();
const after = process.memoryUsage();
console.log(
  JSON.stringify({
    mode,
    maxRssMb: +(usage.maxRSS / 1024).toFixed(1),
    rssBeforeMb: +(before.rss / 1024 / 1024).toFixed(1),
    rssAfterMb: +(after.rss / 1024 / 1024).toFixed(1),
    arrayBuffersMb: +(after.arrayBuffers / 1024 / 1024).toFixed(1),
    wavMb: +(wav.length / 1024 / 1024).toFixed(1),
  }),
);
