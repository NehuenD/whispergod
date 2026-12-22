import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_ASR_MODELS,
  ASR_MODELS,
  SPEECH_CPP_MODELS,
  asrModelUrl,
  findAsrModel,
  findAsrModelByFile,
  formatModelSize,
  isGgufModelMagic,
  isModelMagicForEngine,
  isWhisperModelMagic,
  modelAcceptsPrompt,
  modelEngine,
  modelsForEngine,
  recommendedModelId,
  recommendedModelIdFor,
  speechRuntimeAssetPattern,
  speechRuntimeSupported,
  speechServerBinaryName,
  whisperRuntimeAssetNames,
  whisperServerBinaryName,
} from '../src/models.js';

test('the catalog has unique ids and files', () => {
  const ids = ASR_MODELS.map((m) => m.id);
  const files = ASR_MODELS.map((m) => m.file);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(files).size, files.length);
});

test('exactly one model is recommended, and it can transcribe more than English', () => {
  const recommended = ASR_MODELS.filter((m) => m.recommended);
  assert.equal(recommended.length, 1);
  // The recommendation used to be the English-only small model, so a fresh
  // install could not transcribe anything but English.
  assert.equal(recommended[0]?.multilingual, true);
  assert.equal(recommendedModelId(), 'small');
});

test('every catalog file is a GGML model the whisper.cpp repo serves', () => {
  // The file names are the download URLs: a name the repo does not carry is a
  // row that always fails with "Download failed (HTTP 404)".
  for (const model of ASR_MODELS) {
    assert.match(model.file, /^ggml-[a-z0-9.-]+\.bin$/, `${model.id} has an unexpected file name`);
    assert.equal(model.multilingual, !/(^|[.-])en([.-]|$)/.test(model.file), `${model.id} is mislabelled`);
  }
});

test('findAsrModel resolves by id', () => {
  assert.equal(findAsrModel('large-v3-turbo')?.file, 'ggml-large-v3-turbo.bin');
  assert.equal(findAsrModel('nope'), undefined);
});

test('model URLs point at the whisper.cpp Hugging Face repo', () => {
  const m = findAsrModel('large-v3-turbo')!;
  assert.equal(asrModelUrl(m), 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin');
});

test('the server binary name is windows-only for now', () => {
  assert.equal(whisperServerBinaryName('win32'), 'whisper-server.exe');
  assert.equal(whisperServerBinaryName('linux'), 'whisper-server');
});

test('runtime asset names offer fallbacks for drift', () => {
  const names = whisperRuntimeAssetNames('win32');
  assert.ok(names.includes('whisper-bin-x64.zip'));
  assert.ok(names.length > 1);
  assert.deepEqual(whisperRuntimeAssetNames('darwin'), []);
});

test('cuda runtime asset names resolve to a cublas build', () => {
  const names = whisperRuntimeAssetNames('win32', 'cuda');
  assert.ok(names.some((n) => n.startsWith('whisper-cublas-')));
  assert.deepEqual(whisperRuntimeAssetNames('darwin', 'cuda'), []);
});

test('the cuda runtime prefers the current upstream asset names', () => {
  // The asset names of a captured upstream release (whisper.cpp b5454).
  const releaseAssets = [
    'whisper-bin-win-cuda-11.8.0-x64.zip',
    'whisper-bin-win-cuda-12.4.0-x64.zip',
    'whisper-bin-win-cuda-13.4-arm64.zip',
    'whisper-bin-x64.zip',
    'whisper-bin-Win32.zip',
  ];
  const names = whisperRuntimeAssetNames('win32', 'cuda');
  // The first name offered is one the current release actually carries.
  assert.ok(
    releaseAssets.includes(names[0]!),
    `${names[0]} is not an asset of the captured release`,
  );
  // The win-cuda names come before the legacy cublas ones.
  const firstLegacy = names.findIndex((n) => n.startsWith('whisper-cublas-'));
  const lastCurrent = names.map((n) => n.startsWith('whisper-bin-win-cuda-')).lastIndexOf(true);
  assert.ok(lastCurrent >= 0, 'no current cuda asset name');
  assert.ok(firstLegacy > lastCurrent, 'the legacy names are not the fallbacks');
  // The legacy names are still offered, for the older releases.
  assert.ok(names.some((n) => n.startsWith('whisper-cublas-')));
});

test('formatModelSize switches to GB at 1024 MB', () => {
  assert.equal(formatModelSize(142), '142 MB');
  assert.equal(formatModelSize(1620), '1.6 GB');
});

test('isWhisperModelMagic accepts the whisper.cpp GGML container', () => {
  // The catalog files on Hugging Face start with these exact bytes ("lmgg").
  assert.equal(isWhisperModelMagic(new Uint8Array([0x6c, 0x6d, 0x67, 0x67])), true);
});

test('isWhisperModelMagic accepts a GGUF container', () => {
  assert.equal(isWhisperModelMagic(new Uint8Array([0x47, 0x47, 0x55, 0x46])), true);
});

test('isWhisperModelMagic rejects other files and short buffers', () => {
  assert.equal(isWhisperModelMagic(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), false); // zip
  assert.equal(isWhisperModelMagic(new Uint8Array([0x6c, 0x6d, 0x67])), false); // truncated
  assert.equal(isWhisperModelMagic(new Uint8Array(0)), false);
});

// ---------------------------------------------------------------------------
// speech.cpp: the second local engine (Parakeet / Qwen3-ASR)
// ---------------------------------------------------------------------------

test('the combined catalog has unique ids and files across both engines', () => {
  const ids = ALL_ASR_MODELS.map((m) => m.id);
  const files = ALL_ASR_MODELS.map((m) => m.file);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(files).size, files.length);
  assert.equal(ALL_ASR_MODELS.length, ASR_MODELS.length + SPEECH_CPP_MODELS.length);
});

test('the speech.cpp catalog carries Parakeet TDT 0.6B v3 and Qwen3-ASR 0.6B', () => {
  assert.deepEqual(
    SPEECH_CPP_MODELS.map((m) => m.id).sort(),
    ['parakeet-tdt-0.6b-v3', 'qwen3-asr-0.6b'],
  );
  for (const model of SPEECH_CPP_MODELS) {
    assert.equal(modelEngine(model), 'speech-cpp', `${model.id} must belong to speech.cpp`);
    assert.match(model.file, /\.gguf$/, `${model.id} must be a GGUF file`);
    assert.ok(model.repo && !model.repo.startsWith('ggerganov/'), `${model.id} must name its own repo`);
    assert.equal(model.multilingual, true, `${model.id} is multilingual`);
    assert.ok(model.quant, `${model.id} must name its quantisation`);
    assert.ok(model.sizeMb > 0);
  }
});

test('speech.cpp model URLs point at the pinned GGUF repos', () => {
  assert.equal(
    asrModelUrl(findAsrModel('qwen3-asr-0.6b')!),
    'https://huggingface.co/sakasegawa/Qwen3-ASR-0.6B-GGUF/resolve/main/Qwen3-ASR-0.6B-Q8_0.gguf',
  );
  assert.equal(
    asrModelUrl(findAsrModel('parakeet-tdt-0.6b-v3')!),
    'https://huggingface.co/sakasegawa/parakeet-tdt-0.6b-v3-GGUF/resolve/main/parakeet-tdt-0.6B-v3-Q8_0.gguf',
  );
});

test('the whisper.cpp model URLs are unchanged by the second engine', () => {
  assert.equal(
    asrModelUrl(findAsrModel('small')!),
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
  );
});

test('findAsrModelByFile resolves the file a model is stored under', () => {
  assert.equal(findAsrModelByFile('Qwen3-ASR-0.6B-Q8_0.gguf')?.id, 'qwen3-asr-0.6b');
  assert.equal(findAsrModelByFile('ggml-small.bin')?.id, 'small');
  assert.equal(findAsrModelByFile('nope.gguf'), undefined);
});

test('only Qwen3-ASR and the whisper models take an initial prompt', () => {
  assert.equal(modelAcceptsPrompt(findAsrModel('qwen3-asr-0.6b')!), true);
  // Parakeet refuses a request that carries one.
  assert.equal(modelAcceptsPrompt(findAsrModel('parakeet-tdt-0.6b-v3')!), false);
  assert.equal(modelAcceptsPrompt(findAsrModel('small')!), true);
});

test('each engine has one recommendation', () => {
  assert.equal(recommendedModelIdFor('whisper-cpp'), 'small');
  assert.equal(recommendedModelIdFor('speech-cpp'), 'parakeet-tdt-0.6b-v3');
  assert.deepEqual(
    modelsForEngine('speech-cpp').map((m) => m.id),
    SPEECH_CPP_MODELS.map((m) => m.id),
  );
});

test('a whisper model with no engine field belongs to whisper.cpp', () => {
  assert.equal(modelEngine({ ...ASR_MODELS[0]!, engine: undefined }), 'whisper-cpp');
});

test('speech.cpp reads GGUF alone; whisper.cpp reads both containers', () => {
  const gguf = new Uint8Array([0x47, 0x47, 0x55, 0x46]);
  const ggml = new Uint8Array([0x6c, 0x6d, 0x67, 0x67]);
  assert.equal(isGgufModelMagic(gguf), true);
  assert.equal(isGgufModelMagic(ggml), false);
  assert.equal(isModelMagicForEngine('speech-cpp', gguf), true);
  assert.equal(isModelMagicForEngine('speech-cpp', ggml), false);
  assert.equal(isModelMagicForEngine('whisper-cpp', gguf), true);
  assert.equal(isModelMagicForEngine('whisper-cpp', ggml), true);
});

test('the speech.cpp runtime asset is the Windows x64 Vulkan archive', () => {
  const pattern = speechRuntimeAssetPattern('win32');
  assert.ok(pattern);
  assert.equal(pattern!.test('speech-0.10.0-windows-x64-vulkan.zip'), true);
  assert.equal(pattern!.test('speech-0.10.0-linux-x64-cpu.zip'), false);
  assert.equal(pattern!.test('speech-0.10.0-macos-arm64-metal.zip'), false);
  assert.equal(speechRuntimeAssetPattern('darwin'), null);
  assert.equal(speechRuntimeSupported('win32'), true);
  assert.equal(speechRuntimeSupported('linux'), false);
  assert.equal(speechServerBinaryName('win32'), 'speech.exe');
});
