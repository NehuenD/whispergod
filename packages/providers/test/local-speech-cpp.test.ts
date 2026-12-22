import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalSpeechCppAsr } from '../src/asr/local-speech-cpp.js';

const SAMPLES = new Float32Array(16000).fill(0.5);

test('the speech.cpp provider refuses to run unconfigured instead of spawning', async () => {
  const asr = new LocalSpeechCppAsr({ binaryPath: '', modelPath: '', port: 8179, threads: 0 });
  await assert.rejects(() => asr.transcribe(SAMPLES, 16000), /speech\.cpp is not configured/);
});

test('the provider names the catalog model from the file it was given', () => {
  const asr = new LocalSpeechCppAsr({
    binaryPath: 'C:/speech.exe',
    modelPath: 'C:/models/Qwen3-ASR-0.6B-Q8_0.gguf',
    port: 8179,
    threads: 0,
  });
  assert.equal(asr.id, 'local-speech-cpp');
  assert.equal(asr.model, 'Qwen3-ASR 0.6B');
  assert.equal(asr.endpoint, 'http://127.0.0.1:8179/v1');
});

test('the provider names the Parakeet model from its file', () => {
  const asr = new LocalSpeechCppAsr({
    binaryPath: 'C:/speech.exe',
    modelPath: 'C:/models/parakeet-tdt-0.6B-v3-Q8_0.gguf',
    port: 8179,
    threads: 0,
  });
  assert.equal(asr.model, 'Parakeet TDT 0.6B v3');
});

test('an unknown model file is reported by its file name', () => {
  const asr = new LocalSpeechCppAsr({
    binaryPath: 'C:/speech.exe',
    modelPath: 'C:/models/my-finetune.gguf',
    port: 8179,
    threads: 0,
  });
  assert.equal(asr.model, 'my-finetune.gguf');
});

test('dispose is a no-op before the server ever starts', () => {
  const asr = new LocalSpeechCppAsr({
    binaryPath: 'C:/speech.exe',
    modelPath: 'C:/models/Qwen3-ASR-0.6B-Q8_0.gguf',
    port: 8179,
    threads: 0,
  });
  assert.doesNotThrow(() => asr.dispose());
});
