import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { attentionCounts, isAsrConfigured, needsAttention } from '../src/attention.js';
import type { Settings } from '../src/config.js';

function settings(patch: Partial<Settings> = {}): Settings {
  return structuredClone({ ...DEFAULT_SETTINGS, ...patch });
}

test('a fresh install has an unconfigured speech-to-text and no style', () => {
  const items = needsAttention(settings());
  assert.equal(items.length, 2);
  assert.equal(items[0]?.section, 's-system');
  assert.equal(items[1]?.section, 's-general');
});

test('a configured local backend and a selected style leave nothing outstanding', () => {
  const s = settings();
  s.asr.localWhisperCpp.binaryPath = 'C:/whisper-server.exe';
  s.asr.localWhisperCpp.modelPath = 'C:/ggml-large-v3-turbo.bin';
  s.formatting.styleId = 'style-1';
  assert.deepEqual(needsAttention(s), []);
});

test('a cloud backend with a key counts as configured', () => {
  const s = settings();
  s.asr.provider = 'openai-compatible';
  s.asr.openai.apiKey = 'sk-test';
  s.asr.openai.model = 'whisper-1';
  assert.equal(isAsrConfigured(s), true);
});

test('a cloud backend without a key is not configured', () => {
  const s = settings();
  s.asr.provider = 'openai-compatible';
  assert.equal(isAsrConfigured(s), false);
});

test('attentionCounts counts the outstanding steps per section', () => {
  const counts = attentionCounts(settings());
  assert.equal(counts['s-system'], 1);
  assert.equal(counts['s-general'], 1);
});

test('a configured speech.cpp backend leaves nothing outstanding', () => {
  const s = settings();
  s.asr.provider = 'local-speech-cpp';
  s.asr.localSpeechCpp.binaryPath = 'C:/speech.exe';
  s.asr.localSpeechCpp.modelPath = 'C:/models/Qwen3-ASR-0.6B-Q8_0.gguf';
  s.formatting.styleId = 'style-1';
  assert.equal(isAsrConfigured(s), true);
  assert.deepEqual(needsAttention(s), []);
});

test('a speech.cpp backend without a model is not configured', () => {
  const s = settings();
  s.asr.provider = 'local-speech-cpp';
  s.asr.localSpeechCpp.binaryPath = 'C:/speech.exe';
  assert.equal(isAsrConfigured(s), false);
  assert.ok(needsAttention(s).some((i) => i.label === 'Speech-to-text is not set up'));
});
