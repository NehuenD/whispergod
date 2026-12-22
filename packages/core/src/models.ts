/**
 * ASR model catalog + local runtime metadata.
 *
 * whispergod runs speech-to-text locally through one of two servers, both of
 * which speak OpenAI's `/audio/transcriptions` contract:
 *
 *   - whisper.cpp's `whisper-server`, for the GGML/GGUF Whisper models in the
 *     canonical whisper.cpp Hugging Face repo;
 *   - speech.cpp's `speech` binary, for the GGUF conversions of NVIDIA
 *     Parakeet and Qwen3-ASR.
 *
 * This catalog is the curated set of models we offer, downloaded on demand.
 * Nothing here is bundled with the app.
 */

/** Which local runtime loads a catalog model. */
export type AsrEngineId = 'whisper-cpp' | 'speech-cpp';

export interface AsrModel {
  /** Stable id used by settings and the model store. */
  id: string;
  /** Display name. */
  name: string;
  /** Model filename inside its Hugging Face repo. */
  file: string;
  /** Approximate download size in MB. */
  sizeMb: number;
  /** Parameter count label, e.g. '809M'. */
  params: string;
  /** True when the model transcribes languages other than English. */
  multilingual: boolean;
  /** 1 (low) – 5 (best). */
  quality: number;
  /** 1 (slow) – 5 (fastest). */
  speed: number;
  /** The default recommendation for new installs (one per engine). */
  recommended?: boolean;
  /**
   * The local runtime that loads this model.
   *
   * Omitted means whisper.cpp: every whisper row was written before the second
   * engine existed, and treating "unset" as whisper keeps that catalog honest
   * without rewriting every row.
   */
  engine?: AsrEngineId;
  /** Hugging Face repo that serves `file`. Omitted means the whisper.cpp repo. */
  repo?: string;
  /** Quantisation label shown in the UI, e.g. 'Q8_0'. */
  quant?: string;
  /**
   * Whether the model takes an initial prompt (vocabulary/context bias).
   *
   * The whisper models and Qwen3-ASR do; Parakeet refuses an option it does not
   * implement, so its request must not carry one. Defaults to true.
   */
  acceptsPrompt?: boolean;
}

/** Canonical whisper.cpp GGUF distribution. */
export const WHISPER_MODEL_REPO = 'ggerganov/whisper.cpp';
export const WHISPER_MODEL_BASE = `https://huggingface.co/${WHISPER_MODEL_REPO}/resolve/main`;

export const ASR_MODELS: readonly AsrModel[] = [
  { id: 'tiny.en', name: 'Whisper Tiny (English)', file: 'ggml-tiny.en.bin', sizeMb: 75, params: '39M', multilingual: false, quality: 1, speed: 5 },
  { id: 'base.en', name: 'Whisper Base (English)', file: 'ggml-base.en.bin', sizeMb: 142, params: '74M', multilingual: false, quality: 2, speed: 5 },
  {
    id: 'small.en',
    name: 'Whisper Small (English)',
    file: 'ggml-small.en.bin',
    sizeMb: 466,
    params: '244M',
    multilingual: false,
    quality: 3,
    speed: 4,
  },
  { id: 'medium.en', name: 'Whisper Medium (English)', file: 'ggml-medium.en.bin', sizeMb: 1530, params: '769M', multilingual: false, quality: 4, speed: 3 },
  { id: 'tiny', name: 'Whisper Tiny', file: 'ggml-tiny.bin', sizeMb: 75, params: '39M', multilingual: true, quality: 1, speed: 5 },
  { id: 'base', name: 'Whisper Base', file: 'ggml-base.bin', sizeMb: 142, params: '74M', multilingual: true, quality: 2, speed: 5 },
  {
    // The default recommendation: it is the same size as the English-only
    // small model, but it transcribes every language the app supports. The
    // recommendation used to be the English-only model, so a fresh install
    // could not transcribe anything but English.
    id: 'small',
    name: 'Whisper Small',
    file: 'ggml-small.bin',
    sizeMb: 466,
    params: '244M',
    multilingual: true,
    quality: 3,
    speed: 4,
    recommended: true,
  },
  { id: 'large-v3-turbo', name: 'Whisper Large v3 Turbo', file: 'ggml-large-v3-turbo.bin', sizeMb: 1620, params: '809M', multilingual: true, quality: 5, speed: 4 },
  { id: 'large-v3', name: 'Whisper Large v3', file: 'ggml-large-v3.bin', sizeMb: 3090, params: '1.55B', multilingual: true, quality: 5, speed: 3 },
];

/**
 * speech.cpp's model catalog: GGUF conversions of two open ASR models that
 * whisper.cpp cannot load. Files, sizes and quantisation are the ones speech.cpp
 * itself fetches, so the app and the runtime agree on the same artifacts.
 *
 * The upstream weights are NVIDIA's Parakeet TDT 0.6B v3 (CC-BY-4.0, 25
 * European languages) and the Qwen team's Qwen3-ASR 0.6B (Apache-2.0, 30
 * languages); the GGUF conversions are published by sakasegawa, the author of
 * speech.cpp.
 */
export const SPEECH_CPP_MODELS: readonly AsrModel[] = [
  {
    id: 'parakeet-tdt-0.6b-v3',
    name: 'Parakeet TDT 0.6B v3',
    file: 'parakeet-tdt-0.6B-v3-Q8_0.gguf',
    repo: 'sakasegawa/parakeet-tdt-0.6b-v3-GGUF',
    // 668,107,680 bytes.
    sizeMb: 637,
    params: '0.6B',
    multilingual: true,
    quality: 4,
    speed: 5,
    quant: 'Q8_0',
    engine: 'speech-cpp',
    // FastConformer TDT has no prompt/vocabulary bias: sending one makes
    // speech.cpp refuse the request.
    acceptsPrompt: false,
    recommended: true,
  },
  {
    id: 'qwen3-asr-0.6b',
    name: 'Qwen3-ASR 0.6B',
    file: 'Qwen3-ASR-0.6B-Q8_0.gguf',
    repo: 'sakasegawa/Qwen3-ASR-0.6B-GGUF',
    // 841,502,336 bytes.
    sizeMb: 803,
    params: '0.6B',
    multilingual: true,
    quality: 5,
    speed: 4,
    quant: 'Q8_0',
    engine: 'speech-cpp',
    acceptsPrompt: true,
  },
];

/** Every model the app can download, both engines. */
export const ALL_ASR_MODELS: readonly AsrModel[] = [...ASR_MODELS, ...SPEECH_CPP_MODELS];

export function findAsrModel(id: string): AsrModel | undefined {
  return ALL_ASR_MODELS.find((m) => m.id === id);
}

/** Resolve a catalog model by the file name it is stored under. */
export function findAsrModelByFile(file: string): AsrModel | undefined {
  return ALL_ASR_MODELS.find((m) => m.file === file);
}

/** The runtime a model runs on; whisper.cpp is the catalog's historical default. */
export function modelEngine(model: AsrModel): AsrEngineId {
  return model.engine ?? 'whisper-cpp';
}

/** The catalog rows one runtime serves. */
export function modelsForEngine(engine: AsrEngineId): readonly AsrModel[] {
  return ALL_ASR_MODELS.filter((m) => modelEngine(m) === engine);
}

/** Hugging Face download URL for a catalog model. */
export function asrModelUrl(model: AsrModel): string {
  if (!model.repo) return `${WHISPER_MODEL_BASE}/${model.file}`;
  return `https://huggingface.co/${model.repo}/resolve/main/${model.file}`;
}

/** The default model id suggested to new installs for one engine. */
export function recommendedModelIdFor(engine: AsrEngineId = 'whisper-cpp'): string {
  const models = modelsForEngine(engine);
  return models.find((m) => m.recommended)?.id ?? models[0]?.id ?? '';
}

/** The default whisper model id suggested to new installs. */
export function recommendedModelId(): string {
  return recommendedModelIdFor('whisper-cpp') || 'small';
}

/** True when the model accepts an initial prompt (vocabulary/context bias). */
export function modelAcceptsPrompt(model: AsrModel): boolean {
  return model.acceptsPrompt !== false;
}

// ---------------------------------------------------------------------------
// whisper.cpp runtime (prebuilt server binary)
// ---------------------------------------------------------------------------

export const WHISPER_CPP_REPO = 'ggml-org/whisper.cpp';
export const WHISPER_CPP_RELEASES_LIST_API = `https://api.github.com/repos/${WHISPER_CPP_REPO}/releases?per_page=20`;

/** whisper.cpp runtime flavour: CPU-only, or the CUDA build for NVIDIA GPUs. */
export type WhisperRuntimeVariant = 'cpu' | 'cuda';

/**
 * Release assets that carry the server for a platform + variant, most preferred
 * first. Upstream asset names have drifted, so callers try each in order.
 */
export function whisperRuntimeAssetNames(
  platform: string,
  variant: WhisperRuntimeVariant = 'cpu',
): readonly string[] {
  if (platform !== 'win32') return [];
  // The current upstream names come first: the CUDA build was renamed from
  // whisper-cublas-<cuda>-bin-x64.zip to whisper-bin-win-cuda-<cuda>-x64.zip.
  // The old names are kept as fallbacks for the older releases that still
  // carry them.
  if (variant === 'cuda') {
    return [
      'whisper-bin-win-cuda-12.4.0-x64.zip',
      'whisper-bin-win-cuda-11.8.0-x64.zip',
      'whisper-cublas-12.4.0-bin-x64.zip',
      'whisper-cublas-11.8.0-bin-x64.zip',
    ];
  }
  return ['whisper-bin-x64.zip', 'whisper-bin-win-cpu-x64.zip'];
}

/** The server executable name inside the runtime asset. */
export function whisperServerBinaryName(platform: string): string {
  return platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
}

// ---------------------------------------------------------------------------
// speech.cpp runtime (prebuilt server binary, Vulkan on Windows x64)
// ---------------------------------------------------------------------------

export const SPEECH_CPP_REPO = 'nyosegawa/speech.cpp';
export const SPEECH_CPP_RELEASES_LIST_API = `https://api.github.com/repos/${SPEECH_CPP_REPO}/releases?per_page=20`;

/**
 * Release-asset pattern for the speech.cpp archive the app installs.
 *
 * Upstream names each archive `speech-<version>-<platform>-<arch>-<backend>.zip`
 * (e.g. `speech-0.10.0-windows-x64-vulkan.zip`), so the version is matched as a
 * pattern instead of pinned: a new release needs no code change. Only the
 * Windows x64 build ships today, and it renders through Vulkan, which current
 * GPU drivers install.
 */
export function speechRuntimeAssetPattern(platform: string): RegExp | null {
  if (platform !== 'win32') return null;
  return /^speech-\d+\.\d+\.\d+-windows-x64-vulkan\.zip$/;
}

/** The speech.cpp executable name inside the runtime archive. */
export function speechServerBinaryName(platform: string): string {
  return platform === 'win32' ? 'speech.exe' : 'speech';
}

/** True when the app can install the speech.cpp runtime on this platform. */
export function speechRuntimeSupported(platform: string): boolean {
  return speechRuntimeAssetPattern(platform) !== null;
}

/** Local neural cleanup tagger catalog (downloaded on demand alongside ASR models). */
export interface CleanupModel {
  id: string;
  name: string;
  repo: string;
  /** Approximate combined download size in MiB. */
  sizeMb: number;
  params: string;
  languages: readonly string[];
  files: ReadonlyArray<{ name: string; size?: number; sha256?: string }>;
}

export const DEFAULT_CLEANUP_MODEL_ID = 'yapp-tidy';

export const CLEANUP_MODELS: readonly CleanupModel[] = [
  {
    id: 'yapp-tidy',
    name: 'Yapp Tidy (ModernBERT Cleanup)',
    repo: 'struan-assembly/yapp-tidy',
    sizeMb: 160,
    params: '149M INT8',
    languages: ['en'],
    files: [
      {
        name: 'tagger.onnx',
        size: 164_422_987,
        sha256: 'b10adedd1a25e59272575ab5c8a5a60a5df2f1ef09b2f6418b0191255580c423',
      },
      {
        name: 'tokenizer.json',
        size: 3_583_228,
        sha256: '6c8aaa9a542084f2457eab775d4eeb51f92a70c0fd9de28d5edb0ddec3c08d30',
      },
      {
        name: 'config.json',
        size: 2_671,
        sha256: 'c8e42e8f6304e514b06301655acde6328c84dc2ffb02c45589841a4f39165119',
      },
    ],
  },
];

export function findCleanupModel(id: string): CleanupModel | undefined {
  return CLEANUP_MODELS.find((m) => m.id === id);
}

export function cleanupModelFileUrl(model: CleanupModel, fileName: string): string {
  return `https://huggingface.co/${model.repo}/resolve/main/${fileName}`;
}

export function formatModelSize(sizeMb: number): string {
  return sizeMb >= 1024 ? `${(sizeMb / 1024).toFixed(1)} GB` : `${sizeMb} MB`;
}

// ---------------------------------------------------------------------------
// Model file validation
// ---------------------------------------------------------------------------

/** Little-endian uint32 of the legacy whisper.cpp container magic ("ggml"). */
export const GGML_MODEL_MAGIC = 0x67676d6c;
/** Little-endian uint32 of the GGUF container magic. */
export const GGUF_MODEL_MAGIC = 0x46554747;

/** True when the first four bytes are the GGUF container magic ("GGUF"). */
export function isGgufModelMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 4);
  return view.getUint32(0, true) === GGUF_MODEL_MAGIC;
}

/**
 * True when the first four bytes are a whisper.cpp model container header.
 *
 * The canonical whisper.cpp Hugging Face repo serves legacy GGML files (the
 * on-disk bytes read `lmgg`, i.e. little-endian 0x67676d6c), so a "GGUF"-only
 * check rejects every catalog model. Newer artifacts may be GGUF, so accept
 * both.
 */
export function isWhisperModelMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 4);
  const magic = view.getUint32(0, true);
  return magic === GGML_MODEL_MAGIC || magic === GGUF_MODEL_MAGIC;
}

/**
 * True when the bytes are a model file the given runtime can load.
 *
 * whisper.cpp also loads GGUF, but speech.cpp reads GGUF alone: a GGML file
 * handed to it would fail inside the server, where the message is far less
 * useful than a rejected download.
 */
export function isModelMagicForEngine(engine: AsrEngineId, bytes: Uint8Array): boolean {
  return engine === 'speech-cpp' ? isGgufModelMagic(bytes) : isWhisperModelMagic(bytes);
}

