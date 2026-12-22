import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsrProvider, FallbackAsr } from '../src/registry.js';
import type { AsrSettings, Transcript } from '@whispergod/core';
import type { AsrProvider } from '../src/asr/index.js';

const EMPTY = new Float32Array([0, 0, 0]);

function settings(over: Partial<AsrSettings['fallback']> = {}): AsrSettings {
  return {
    provider: 'openai-compatible',
    language: 'auto',
    localWhisperCpp: { binaryPath: '', modelPath: '', port: 8178, threads: 0, extraArgs: [] },
    localSpeechCpp: { binaryPath: '', modelPath: '', port: 8179, threads: 0, extraArgs: [] },
    openai: { baseUrl: 'https://primary.test/v1', apiKey: 'k', model: 'whisper-1' },
    fallback: { enabled: false, baseUrl: '', apiKey: '', model: '', ...over },
  };
}

/** A provider that always fails, or always answers. */
function stub(id: string, behaviour: 'ok' | 'fail'): AsrProvider {
  return {
    id,
    model: `${id}-model`,
    endpoint: `https://${id}.test`,
    async transcribe(): Promise<Transcript> {
      if (behaviour === 'fail') throw new Error(`${id} is down`);
      return { text: `text from ${id}`, provider: id, model: `${id}-model` };
    },
  };
}

test('createAsrProvider returns the primary provider when no fallback is configured', () => {
  assert.equal(createAsrProvider(settings()).id, 'openai-compatible');
});

test('createAsrProvider returns the primary provider when the fallback is incomplete', () => {
  // Enabled but missing a base URL or a model: there is nothing to fall back to.
  assert.equal(
    createAsrProvider(settings({ enabled: true, baseUrl: '', model: 'whisper-1' })).id,
    'openai-compatible',
  );
  assert.equal(
    createAsrProvider(settings({ enabled: true, baseUrl: 'https://backup.test/v1', model: '' })).id,
    'openai-compatible',
  );
});

test('createAsrProvider composes a fallback when one is configured', () => {
  const provider = createAsrProvider(
    settings({ enabled: true, baseUrl: 'https://backup.test/v1', model: 'whisper-1' }),
  );
  assert.ok(provider.id.includes('+'), `expected a composed id, got ${provider.id}`);
});

test('a failing primary is retried on the fallback, and the winner is reported', async () => {
  const composed = new FallbackAsr(stub('primary', 'fail'), stub('backup', 'ok'));
  const result = await composed.transcribe(EMPTY, 16000);
  assert.equal(result.text, 'text from backup');
  assert.equal(result.provider, 'backup', 'the provider that answered must be reported');
});

test('a healthy primary is used and the fallback is not called', async () => {
  const composed = new FallbackAsr(stub('primary', 'ok'), stub('backup', 'fail'));
  const result = await composed.transcribe(EMPTY, 16000);
  assert.equal(result.provider, 'primary');
});

test('the primary failure is reported when the fallback also fails', async () => {
  const composed = new FallbackAsr(stub('primary', 'fail'), stub('backup', 'fail'));
  await assert.rejects(() => composed.transcribe(EMPTY, 16000), /primary is down/);
});

test('FallbackAsr does not fall back when the caller aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const composed = new FallbackAsr(stub('primary', 'fail'), stub('backup', 'ok'));
  await assert.rejects(
    () => composed.transcribe(EMPTY, 16000, { signal: controller.signal }),
    /primary is down/,
  );
});
