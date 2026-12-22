import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Transcript } from '@whispergod/core';
import { LocalSpeechCppAsr } from '../src/asr/local-speech-cpp.js';
import { LocalWhisperCppAsr, WARM_TONE_MAX_IDLE_MS } from '../src/asr/local-whisper-cpp.js';

/**
 * The private surface the warm gate exercises. The real server is never
 * spawned: the test replaces the process lifecycle and the transcription client
 * so the gate can be tested without a binary or a socket.
 */
interface WarmState {
  child: { killed: boolean } | null;
  lastModelUseAt: number | null;
  ensureRunning: () => Promise<void>;
  client: {
    transcribe: (samples: Float32Array, sampleRate: number, opts?: { language?: string }) => Promise<Transcript>;
  };
}

function makeAsr(configured = true) {
  const asr = new LocalWhisperCppAsr({
    binaryPath: configured ? 'C:/fake/whisper-server.exe' : '',
    modelPath: configured ? 'C:/fake/ggml-model.bin' : '',
    port: 8178,
    threads: 1,
  });
  const state = asr as unknown as WarmState;
  state.child = null;
  const counts = { ensure: 0, clientCalls: 0 };
  let failure: Error | null = null;
  state.ensureRunning = async () => {
    counts.ensure += 1;
    if (!state.child) state.child = { killed: false };
  };
  state.client = {
    async transcribe(): Promise<Transcript> {
      counts.clientCalls += 1;
      if (failure) throw failure;
      return { text: '', provider: 'stub', model: 'stub' };
    },
  };
  return {
    asr,
    state,
    counts,
    failWith(err: Error | null) {
      failure = err;
    },
  };
}

test('warm() runs the tone pass when it starts the server', async () => {
  const { asr, state, counts } = makeAsr();
  await asr.warm();
  assert.equal(counts.ensure, 1, 'warm must ensure the process is running');
  assert.equal(counts.clientCalls, 1, 'a just-started server gets one tone pass');
  assert.equal(typeof state.lastModelUseAt, 'number');
});

test('warm() skips the tone pass when the server is running and was used recently', async () => {
  const { asr, state, counts } = makeAsr();
  state.child = { killed: false };
  state.lastModelUseAt = Date.now();
  await asr.warm();
  assert.equal(counts.ensure, 1, 'the process is still ensured');
  assert.equal(counts.clientCalls, 0, 'a recent request means the weights are resident');
});

test('warm() runs the tone pass again after the idle window', async () => {
  const { asr, state, counts } = makeAsr();
  state.child = { killed: false };
  state.lastModelUseAt = Date.now() - WARM_TONE_MAX_IDLE_MS - 1;
  await asr.warm();
  assert.equal(counts.clientCalls, 1, 'the OS may have evicted the mmap pages');
});

test('warm() runs the tone pass when the server runs but this process never used it', async () => {
  const { asr, state, counts } = makeAsr();
  state.child = { killed: false };
  assert.equal(state.lastModelUseAt, null);
  await asr.warm();
  assert.equal(counts.clientCalls, 1, 'an unknown last-use time is treated as cold');
});

test('a real transcription counts as recent use and suppresses the next tone pass', async () => {
  const { asr, state, counts } = makeAsr();
  state.child = { killed: false };
  const samples = new Float32Array(1600).fill(0.5);
  await asr.transcribe(samples, 16000);
  assert.equal(counts.clientCalls, 1);
  assert.equal(typeof state.lastModelUseAt, 'number');
  await asr.warm();
  assert.equal(counts.clientCalls, 1, 'no tone pass right after a real dictation');
  assert.equal(counts.ensure, 2, 'the process is still ensured');
});

test('warm() never throws when the tone pass fails, and retries it next time', async () => {
  const { asr, state, counts, failWith } = makeAsr();
  failWith(new Error('server exploded'));
  await asr.warm(); // must not reject
  assert.equal(counts.clientCalls, 1);
  assert.equal(state.lastModelUseAt, null, 'a failed pass does not count as model use');
  failWith(null);
  state.child = { killed: false };
  await asr.warm();
  assert.equal(counts.clientCalls, 2, 'a failed warm stays due for the next call');
});

test('warm() does nothing when the local server is not configured', async () => {
  const { asr, counts } = makeAsr(false);
  await asr.warm();
  assert.equal(counts.ensure, 0);
  assert.equal(counts.clientCalls, 0);
});

for (const Asr of [LocalWhisperCppAsr, LocalSpeechCppAsr]) {
  test(`${Asr.name} holds transcription until a concurrently started server is ready`, async () => {
    const asr = new Asr({ binaryPath: 'server.exe', modelPath: 'model.bin', port: 8178, threads: 1 });
    const state = asr as unknown as Pick<WarmState, 'child' | 'client'> & { start: () => Promise<void> };
    let transcriptions = 0;
    const ready = Promise.withResolvers<void>();
    state.start = () => {
      state.child = { killed: false };
      return ready.promise;
    };
    state.client = {
      async transcribe() {
        transcriptions += 1;
        return { text: 'text', provider: 'stub' };
      },
    };

    const starting = asr.ensureRunning();
    const transcription = asr.transcribe(new Float32Array(1600).fill(0.5), 16000);
    await Promise.resolve();
    assert.equal(transcriptions, 0, 'a spawned child is not necessarily listening');
    ready.resolve();
    await starting;
    assert.equal((await transcription).text, 'text');
    assert.equal(transcriptions, 1);
  });
}
