import workletSource from './recorder-worklet.js?raw';
import { Downsampler, TARGET_SAMPLE_RATE } from '../audio/downsampler.js';

const api = window.whispergodRecorder;

/**
 * How much audio one `chunk` message carries before it is flushed (~1 s).
 *
 * The capture streams instead of being assembled at stop: a 5-minute utterance
 * used to become one 57.6 MB `Float32Array` plus the structured-clone copy in
 * main, while a 1 s batch is 64 kB at 16 kHz.
 */
const CHUNK_SAMPLES = TARGET_SAMPLE_RATE;

let ctx: AudioContext | null = null;
let stream: MediaStream | null = null;
let node: AudioWorkletNode | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let workletReady = false;
let sampleRate = 48000;
let currentSession = 0;
let doneResolver: (() => void) | null = null;
let teardown: Promise<void> | null = null;

const DONE_TIMEOUT_MS = 500;

/** The shortest interval between two level events, in ms (~30 a second). */
const LEVEL_INTERVAL_MS = 33;

/** When the last level was published, so the feed stays cheap. */
let lastLevelAt = 0;

/** The contiguous batch buffer accumulated before flushing to main (~1 s). */
let pendingBuffer = new Float32Array(CHUNK_SAMPLES * 2);
/** How many samples `pendingBuffer` holds. */
let pendingSamples = 0;
/** Every sample the worklet delivered this session, for the true duration. */
let capturedSamples = 0;
/** Decimates the capture to {@link TARGET_SAMPLE_RATE}; null when the device is already there. */
let downsampler: Downsampler | null = null;
/** The rate the `chunk`/`result` messages declare (16 kHz, or the device rate when it is lower). */
let outputRate = TARGET_SAMPLE_RATE;

/**
 * The root-mean-square of a chunk: the live level of what is being recorded.
 *
 * It is the same measure the providers use to judge whether there was any
 * speech at all, so the bar shows what the pipeline actually hears.
 */
function rmsOf(chunk: Float32Array): number {
  if (chunk.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) {
    const sample = chunk[i] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / chunk.length);
}

/** Publish the live level, throttled so the bar is not flooded. */
function publishLevel(chunk: Float32Array): void {
  const now = Date.now();
  if (now - lastLevelAt < LEVEL_INTERVAL_MS) return;
  lastLevelAt = now;
  api.send({ type: 'level', rms: rmsOf(chunk) });
}

/** Drop every buffer of the session: a cancel, an error or a new capture. */
function clearCapture(): void {
  pendingSamples = 0;
  capturedSamples = 0;
  downsampler = null;
  if (pendingBuffer.length > CHUNK_SAMPLES * 2) {
    pendingBuffer = new Float32Array(CHUNK_SAMPLES * 2);
  }
}

/**
 * Send the pending batch to main as one `chunk`.
 *
 * Called roughly once a second while capturing and once on stop, so the tail is
 * never left behind.
 *
 * The batch is copied into an exact-sized payload on purpose: a `subarray`
 * view would be cheaper in the renderer, but structured clone (which
 * `ipcRenderer.send` uses) serialises the view's whole backing store — the
 * pending batch is 2× the chunk, so a subarray doubles the bytes crossing IPC
 * and the memory main retains per chunk. `slice` sends `pendingSamples * 4`
 * bytes and drops the oversized backing store.
 */
function flushChunk(): void {
  if (pendingSamples === 0) return;
  const samples = pendingBuffer.slice(0, pendingSamples);
  pendingSamples = 0;
  api.send({ type: 'chunk', samples, sampleRate: outputRate, session: currentSession });
}

/** Append captured audio to the pending batch, flushing it once it is ~1 s. */
function appendSamples(samples: Float32Array): void {
  if (samples.length === 0) return;
  const needed = pendingSamples + samples.length;
  if (needed > pendingBuffer.length) {
    const grown = new Float32Array(Math.max(needed, pendingBuffer.length * 2));
    grown.set(pendingBuffer.subarray(0, pendingSamples), 0);
    pendingBuffer = grown;
  }
  pendingBuffer.set(samples, pendingSamples);
  pendingSamples = needed;
  if (pendingSamples >= CHUNK_SAMPLES) flushChunk();
}

/** One block from the worklet: level from the raw capture, audio into the batch. */
function handleBlock(block: Float32Array): void {
  capturedSamples += block.length;
  // The Status bar's waveform is driven by the real level of the capture, not by
  // a fixed animation (measured on the raw block, as before).
  publishLevel(block);
  const downsampled = downsampler ? downsampler.push(block) : block;
  if (downsampled) appendSamples(downsampled);
}

function resolveDone(): void {
  const resolve = doneResolver;
  doneResolver = null;
  if (resolve) resolve();
}

function waitForDone(timeoutMs = DONE_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (doneResolver === finish) doneResolver = null;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    doneResolver = finish;
  });
}

/**
 * Tear down one capture session. The AudioContext deliberately outlives the
 * session: closing and recreating it per dictation is what made the worklet
 * execution context go missing ("No execution context available") in this
 * long-lived hidden window. A suspended context keeps that execution context
 * while releasing the audio render thread and the device stream between
 * dictations.
 */
async function teardownAudio(): Promise<void> {
  if (teardown) return teardown;
  const localNode = node;
  const localSource = source;
  const localStream = stream;
  const localCtx = ctx;
  node = null;
  source = null;
  stream = null;
  const run = (async () => {
    // Detach the message handler first: a block queued before the disconnect
    // must not land in the next session's batch.
    if (localNode) localNode.port.onmessage = null;
    try {
      localNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      localSource?.disconnect();
    } catch {
      /* ignore */
    }
    if (localStream) for (const track of localStream.getTracks()) track.stop();
    if (localCtx) {
      try {
        await localCtx.suspend();
      } catch {
        /* a closed context refuses to suspend; nothing to release then */
      }
    }
  })();
  teardown = run.finally(() => {
    teardown = null;
  });
  return teardown;
}

/** Load the worklet module once per context and build the capture graph. */
async function createGraph(
  localCtx: AudioContext,
  localStream: MediaStream,
): Promise<{ node: AudioWorkletNode; source: MediaStreamAudioSourceNode }> {
  if (!workletReady) {
    // Load the worklet from a Blob URL so it works from file:// in packaged
    // builds instead of relying on Vite inlining a small data: URL.
    const workletUrl = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' }));
    try {
      await localCtx.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
    workletReady = true;
  }
  const localSource = localCtx.createMediaStreamSource(localStream);
  const localNode = new AudioWorkletNode(localCtx, 'recorder-processor');
  return { node: localNode, source: localSource };
}

/**
 * Open the microphone, falling back to the default device.
 *
 * A device id that is no longer there - the headset was unplugged, the
 * device was renamed - makes the exact constraint fail with
 * `OverconstrainedError`. The dictation used to abort there, so a stale
 * setting in the config file broke dictation outright. The fallback keeps the
 * user talking, on whatever device the system offers.
 */
async function openMicrophone(constraint: MediaTrackConstraints | boolean): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: constraint });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    const missing = name === 'OverconstrainedError' || name === 'NotFoundError';
    if (constraint === true || !missing) throw err;
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

async function ensureAudio(deviceId: string): Promise<void> {
  if (ctx?.state === 'closed') {
    ctx = null;
    workletReady = false;
  }
  const audioConstraint: MediaTrackConstraints | boolean =
    deviceId && deviceId !== 'auto' ? { deviceId: { exact: deviceId } } : true;
  stream = await openMicrophone(audioConstraint);

  try {
    // One retry: a page that has been hidden for a long time can lose its
    // worklet execution context, and only a brand-new AudioContext recovers it.
    for (let attempt = 0; ; attempt++) {
      let localCtx = ctx;
      if (!localCtx || localCtx.state === 'closed') {
        localCtx = new AudioContext();
        ctx = localCtx;
        workletReady = false;
      }
      sampleRate = localCtx.sampleRate;
      if (localCtx.state === 'suspended') await localCtx.resume();

      try {
        const graph = await createGraph(localCtx, stream);
        node = graph.node;
        source = graph.source;
        graph.node.port.onmessage = (event: MessageEvent) => {
          if (event.data === 'done') {
            resolveDone();
            return;
          }
          if (event.data instanceof Float32Array) {
            handleBlock(event.data);
          }
        };
        graph.source.connect(graph.node);
        // Intentionally not connected to destination — we must not play audio back.
        return;
      } catch (err) {
        if (attempt >= 1) throw err;
        try {
          await localCtx.close();
        } catch {
          /* ignore */
        }
        ctx = null;
        workletReady = false;
      }
    }
  } catch (err) {
    await teardownAudio();
    throw err;
  }
}

async function handleCommand(command: Parameters<Parameters<typeof api.onCommand>[0]>[0]): Promise<void> {
  try {
    if (command.type === 'start') {
      if (teardown) await teardown;
      // A `start` that arrives without the previous `stop` (a lost command) must
      // not leave the old graph connected: its blocks would land in this
      // session's batch.
      if (node || source || stream) await teardownAudio();
      currentSession = command.session;
      clearCapture();
      await ensureAudio(command.deviceId);
      await ctx?.resume();
      // Decimate only when the device runs above the pipeline rate; at 16 kHz
      // or below the blocks are sent unchanged and the device rate is declared.
      outputRate = sampleRate > TARGET_SAMPLE_RATE ? TARGET_SAMPLE_RATE : sampleRate;
      downsampler = sampleRate > TARGET_SAMPLE_RATE ? new Downsampler(sampleRate) : null;
      node?.port.postMessage('start');
    } else if (command.type === 'stop') {
      if (node) {
        node.port.postMessage('stop');
        await waitForDone();
      }
      // Every captured sample is in the batch by now (the worklet posts its
      // final partial block before 'done'): flush the last ~1 s of audio.
      const tail = downsampler?.flush() ?? null;
      downsampler = null;
      if (tail) appendSamples(tail);
      flushChunk();
      const durationMs = Math.round((capturedSamples / sampleRate) * 1000);
      // Deliver the final result before suspending the AudioContext and stopping
      // media tracks so audio-device teardown never sits on the end-of-speech
      // critical path; the next `start` already awaits `teardown` before opening
      // the mic again.
      api.send({
        type: 'result',
        samples: new Float32Array(0),
        sampleRate: outputRate,
        durationMs,
        session: currentSession,
      });
      void teardownAudio();
    } else if (command.type === 'cancel') {
      if (node) node.port.postMessage('stop');
      // A cancelled dictation is discarded: drop the batch (already-sent chunks
      // are dropped by main with the session) and send neither chunks nor result.
      clearCapture();
      await teardownAudio();
    }
  } catch (err) {
    clearCapture();
    await teardownAudio();
    api.send({
      type: 'error',
      // A non-Error throw has no `.message`; without the coercion the event
      // would carry `undefined` and be dropped by the host validator.
      message: String(err instanceof Error ? err.message : err),
      session: currentSession,
    });
  }
}

// Serialize commands so start/stop/cancel can never interleave and leak a live
// mic stream or flush a newer session's audio under an older stop.
let commandQueue: Promise<void> = Promise.resolve();
api.onCommand((command) => {
  commandQueue = commandQueue.then(() => handleCommand(command)).catch(() => {});
});

api.send({ type: 'ready' });
