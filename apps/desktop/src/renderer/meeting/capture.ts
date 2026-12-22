import workletSource from '../recorder/recorder-worklet.js?raw';
import { Downsampler, TARGET_SAMPLE_RATE } from '../audio/downsampler.js';
import type { MeetingCommand } from '../../shared/ipc.js';

/**
 * Meeting capture: the microphone and system-audio loopback are captured as two
 * SEPARATE streams (one AudioWorklet each) and streamed to the main process in
 * ~1s batches, tagged by source. The main process transcribes each stream
 * independently to attribute speakers ("You" vs "Others").
 */
type Source = 'mic' | 'system';

const api = window.whispergodMeeting;

const FLUSH_INTERVAL_MS = 1000;
const DONE_TIMEOUT_MS = 500;

/**
 * The live capture state the Notetaker window renders.
 *
 * The level is computed from the samples the worklet already posts, so the
 * meter shows whether the microphone is live before the first transcript
 * segment lands.
 */
export interface CaptureState {
  /** The microphone input level, 0..1. */
  level: number;
  /** The device the microphone is really recording from. */
  deviceId: string | null;
  /**
   * Whether the system-audio channel is available.
   *
   * Loopback capture is a Windows feature: on the other platforms the
   * request resolves without an audio track, and the other people in the
   * meeting are simply not recorded. The window says so instead of
   * pretending the transcript is complete.
   */
  /** Whether the system-audio loopback is being captured as well. */
  systemAudio: boolean;
}

type CaptureListener = (state: CaptureState) => void;

const captureListeners = new Set<CaptureListener>();
let captureState: CaptureState = { level: 0, deviceId: null, systemAudio: false };

/** Subscribe to the live capture state; the current state arrives at once. */
export function onCaptureState(cb: CaptureListener): () => void {
  captureListeners.add(cb);
  cb(captureState);
  return () => {
    captureListeners.delete(cb);
  };
}

function publishCaptureState(patch: Partial<CaptureState>): void {
  captureState = { ...captureState, ...patch };
  for (const cb of captureListeners) cb(captureState);
}

/** How often the level meter moves (the worklet posts far more often). */
const LEVEL_INTERVAL_MS = 100;

/** The quietest level the meter shows; below this it reads as silence. */
const LEVEL_FLOOR_DB = -60;

let lastLevelAt = 0;

/** Map a block of samples to a 0..1 level (the RMS on a decibel scale). */
function levelFromSamples(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  return Math.max(0, Math.min(1, (db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB));
}

/** Publish the input level, at most every LEVEL_INTERVAL_MS. */
function publishLevel(level: number, force = false): void {
  const now = performance.now();
  if (!force && now - lastLevelAt < LEVEL_INTERVAL_MS) return;
  lastLevelAt = now;
  publishCaptureState({ level });
}

let ctx: AudioContext | null = null;
let micStream: MediaStream | null = null;
let displayStream: MediaStream | null = null;
const nodes: Array<{ node: AudioWorkletNode; source: Source }> = [];
const sources: MediaStreamAudioSourceNode[] = [];
const pending: Record<Source, Float32Array[]> = { mic: [], system: [] };
const pendingSampleCounts: Record<Source, number> = { mic: 0, system: 0 };
const downsamplers: Record<Source, Downsampler | null> = { mic: null, system: null };
let sampleRate = 48_000;
let outputRate = TARGET_SAMPLE_RATE;
let startedAt = 0;
let flushTimer: number | null = null;
let recording = false;
let micMuted = false;
let doneResolver: (() => void) | null = null;
let expectedDone = 0;
let doneCount = 0;
/**
 * The silent block pushed while the microphone is muted.
 *
 * It is reused between worklet messages (the flush copies it into the batch it
 * sends), so muting does not allocate a new array ~12 times a second.
 */
const CAPTURE_SOURCES: readonly Source[] = ['mic', 'system'];
/** Cap queued renderer audio at ~10 s per stream if timers throttle or sleep. */
const MAX_PENDING_SECONDS = 10;
let silentBlock: Float32Array | null = null;
let flushScratch = new Float32Array(0);

function enqueueSamples(source: Source, block: Float32Array): void {
  const ds = downsamplers[source];
  const samples = ds ? ds.push(block) : block;
  if (!samples || samples.length === 0) return;
  // Downsampler returns a view over its reusable scratch buffer; copy before queueing.
  const owned = ds ? samples.slice() : samples;
  const buf = pending[source];
  buf.push(owned);
  pendingSampleCounts[source] += owned.length;

  const maxPending = Math.max(1, outputRate * MAX_PENDING_SECONDS);
  while (pendingSampleCounts[source] > maxPending && buf.length > 0) {
    const dropped = buf.shift()!;
    pendingSampleCounts[source] -= dropped.length;
  }
}

function flush(): void {
  const maxBatch = Math.max(1, outputRate);
  for (const source of CAPTURE_SOURCES) {
    const buf = pending[source];
    while (buf.length > 0) {
      // A single block is already contiguous: send it as is instead of copying.
      if (buf.length === 1) {
        const only = buf[0]!;
        buf.length = 0;
        pendingSampleCounts[source] = 0;
        api.send({ type: 'chunk', source, samples: only, sampleRate: outputRate, atMs: Math.round(performance.now() - startedAt) });
        break;
      }
      // Flush in bounded ~1 s batches so a throttled timer/sleep never triggers a
      // giant single allocation or permanent flushScratch high-water mark.
      let take = 0;
      let total = 0;
      while (take < buf.length) {
        const len = buf[take]!.length;
        if (take > 0 && total + len > maxBatch) break;
        total += len;
        take++;
      }
      if (flushScratch.length < total) flushScratch = new Float32Array(total);
      let offset = 0;
      for (let i = 0; i < take; i++) {
        const chunk = buf[i]!;
        flushScratch.set(chunk, offset);
        offset += chunk.length;
      }
      buf.splice(0, take);
      pendingSampleCounts[source] = Math.max(0, pendingSampleCounts[source] - total);
      api.send({
        type: 'chunk',
        source,
        samples: flushScratch.slice(0, total),
        sampleRate: outputRate,
        atMs: Math.round(performance.now() - startedAt),
      });
    }
  }
}

function resolveDone(): void {
  const resolve = doneResolver;
  doneResolver = null;
  if (resolve) resolve();
}

function onWorkletDone(): void {
  doneCount += 1;
  if (expectedDone > 0 && doneCount >= expectedDone) resolveDone();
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

async function teardown(): Promise<void> {
  resolveDone();
  if (flushTimer !== null) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  for (const { node } of nodes.splice(0)) {
    // Detach the message handler first so no queued worklet message can
    // repopulate the next session's buffers after the context is closed.
    node.port.onmessage = null;
    try {
      node.disconnect();
    } catch {
      /* ignore */
    }
  }
  for (const source of sources.splice(0)) {
    try {
      source.disconnect();
    } catch {
      /* ignore */
    }
  }
  for (const stream of [micStream, displayStream]) {
    if (stream) for (const track of stream.getTracks()) track.stop();
  }
  micStream = null;
  displayStream = null;
  expectedDone = 0;
  doneCount = 0;
  micMuted = false;
  if (ctx) {
    try {
      await ctx.close();
    } catch {
      /* ignore */
    }
    ctx = null;
  }
  // Clear buffers only after close so late messages cannot leak forward.
  pending.mic = [];
  pending.system = [];
  pendingSampleCounts.mic = 0;
  pendingSampleCounts.system = 0;
  downsamplers.mic = null;
  downsamplers.system = null;
  flushScratch = new Float32Array(0);
  silentBlock = null;
  // The capture is over: the meter has nothing left to show.
  publishCaptureState({ level: 0, deviceId: null, systemAudio: false });
}

async function begin(micDeviceId?: string, systemAudioAvailable = false): Promise<void> {
  if (recording) return;
    // Mark recording immediately so a queued `end` is never a no-op while this
    // startup is still in flight.
    recording = true;
    micMuted = false;
  try {
    ctx = new AudioContext();
    sampleRate = ctx.sampleRate;
    outputRate = sampleRate > TARGET_SAMPLE_RATE ? TARGET_SAMPLE_RATE : sampleRate;
    downsamplers.mic = sampleRate > TARGET_SAMPLE_RATE ? new Downsampler(sampleRate) : null;
    downsamplers.system = sampleRate > TARGET_SAMPLE_RATE ? new Downsampler(sampleRate) : null;

    micStream = await navigator.mediaDevices.getUserMedia({
      audio:
        micDeviceId && micDeviceId !== 'auto'
          ? { deviceId: { exact: micDeviceId } }
          : true,
    });

    // Report the device the microphone is really recording from, so the window
    // can name it instead of guessing from the selection.
    const track = micStream.getAudioTracks()[0];
    publishCaptureState({ deviceId: track?.getSettings().deviceId ?? null });

    // System audio via Electron's loopback display-media handler. The
    // loopback is a Windows feature: where it does not exist, asking for a
    // screen source would show a share prompt for an audio track that never
    // comes, so the capture is microphone only and says so.
    let systemAudio = false;
    if (systemAudioAvailable) {
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        // Only the audio is wanted. The video track exists because the display
        // request insists on one, so it is stopped right away: a live screen
        // capture would keep the OS's recording indicator on for the whole
        // meeting.
        for (const track of displayStream.getVideoTracks()) track.stop();
        systemAudio = displayStream.getAudioTracks().length > 0;
      } catch {
        displayStream = null;
      }
    }
    // The main process needs to know: without the system channel it cannot
    // tell the local user apart from the rest of the room.
    publishCaptureState({ systemAudio });
    api.send({ type: 'capture-sources', system: systemAudio });
    // The system-audio state is published so the window can say whether the
    // other side of the conversation is being recorded: the mute button only
    // silences the microphone.
    publishCaptureState({ systemAudio: (displayStream?.getAudioTracks().length ?? 0) > 0 });

    const workletUrl = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' }));
    try {
      await ctx.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }

    const makeNode = (source: Source): AudioWorkletNode => {
      const node = new AudioWorkletNode(ctx as AudioContext, 'recorder-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      node.port.onmessage = (event: MessageEvent) => {
        if (event.data === 'done') {
          onWorkletDone();
          return;
        }
        if (event.data instanceof Float32Array) {
          // The worklet transfers its block, so this thread owns the array: it is
          // queued as is (no copy) and only copied once, when the 1 s batch is
          // assembled for IPC.
          if (source === 'mic') {
            // The meter follows the microphone the user is speaking into.
            publishLevel(micMuted ? 0 : levelFromSamples(event.data));
          }
          // While the mic is muted, forward silence instead of dropping samples so
          // the timeline keeps advancing: main derives segment timestamps from
          // per-source sample counts, and dropped samples would shift every later
          // "You" segment earlier in the transcript.
          if (source === 'mic' && micMuted) {
            // The muted block itself is dropped and replaced by one shared zero
            // block, so a muted meeting does not allocate one per message.
            if (!silentBlock || silentBlock.length !== event.data.length) {
              silentBlock = new Float32Array(event.data.length);
            }
            enqueueSamples(source, silentBlock);
            return;
          }
          enqueueSamples(source, event.data);
        }
      };
      nodes.push({ node, source });
      return node;
    };

    const micNode = makeNode('mic');
    const micSource = ctx.createMediaStreamSource(micStream);
    micSource.connect(micNode);
    sources.push(micSource);

    if (displayStream && displayStream.getAudioTracks().length > 0) {
      const systemNode = makeNode('system');
      const systemSource = ctx.createMediaStreamSource(displayStream);
      systemSource.connect(systemNode);
      sources.push(systemSource);
    }

    expectedDone = nodes.length;
    doneCount = 0;
    await ctx.resume();
    for (const { node } of nodes) node.port.postMessage('start');
    startedAt = performance.now();
    flushTimer = window.setInterval(flush, FLUSH_INTERVAL_MS);
  } catch (err) {
    // Clear the flag so a queued `end` reports `stopped` instead of hanging.
    recording = false;
    throw err;
  }
}

async function end(): Promise<void> {
  if (!recording) {
    api.send({ type: 'stopped' });
    return;
  }
  recording = false;
  for (const { node } of nodes) node.port.postMessage('stop');
  if (nodes.length > 0) await waitForDone();
  for (const source of CAPTURE_SOURCES) {
    const tail = downsamplers[source]?.flush() ?? null;
    downsamplers[source] = null;
    if (tail && tail.length > 0) {
      pending[source].push(tail);
      pendingSampleCounts[source] += tail.length;
    }
  }
  flush();
  await teardown();
  api.send({ type: 'stopped' });
}

async function handleCommand(command: MeetingCommand): Promise<void> {
  try {
    if (command.type === 'begin') {
      await begin(command.micDeviceId, command.systemAudio === true);
    } else if (command.type === 'end') {
      await end();
    } else if (command.type === 'mute') {
      micMuted = command.muted;
    } else if (command.type === 'cancel') {
      recording = false;
      micMuted = false;
      pending.mic.length = 0;
      pending.system.length = 0;
      flushScratch = new Float32Array(0);
      await teardown();
    }
    // 'load' is handled by the UI layer.
  } catch (err) {
    recording = false;
    pending.mic.length = 0;
    pending.system.length = 0;
    flushScratch = new Float32Array(0);
    // Stop the flush timer and release devices before surfacing the error.
    await teardown();
    api.send({ type: 'error', message: (err as Error).message });
  }
}

// Serialize commands so a `begin` and an `end` can never interleave: each
// command waits for the previous one to settle before running.
let queue: Promise<void> = Promise.resolve();
api.onCommand((command) => {
  queue = queue.then(() => handleCommand(command)).catch(() => {});
});

api.send({ type: 'ready' });
