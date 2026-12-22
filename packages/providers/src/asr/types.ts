export interface TranscribeOptions {
  /** BCP-47 code or 'auto'. */
  language?: string;
  /** Vocabulary/context hint passed as an initial prompt. */
  prompt?: string;
  /** 0..1, provider-dependent. */
  temperature?: number;
  signal?: AbortSignal;
  /** Wall-clock budget for the request, combined with `signal`. */
  timeoutMs?: number;
}

/** One-shot (buffer) speech-to-text. Streaming can be added as a separate provider. */
export interface AsrProvider {
  readonly id: string;
  readonly model: string;
  /** Returns the current backend URL/base for diagnostics. */
  readonly endpoint: string;
  transcribe(audio: Float32Array, sampleRate: number, opts?: TranscribeOptions): Promise<import('@whispergod/core').Transcript>;
  /**
   * Transcribe contiguous sample blocks (the streamed dictation chunks) without
   * the caller joining them into one utterance-sized array first.
   *
   * Optional: providers that cannot consume blocks fall back to
   * `transcribe(join(chunks), sampleRate, opts)` at the call site. Implemented
   * by the OpenAI-compatible client, which encodes the blocks straight into the
   * WAV body.
   */
  transcribeChunks?(
    chunks: readonly Float32Array[],
    sampleRate: number,
    opts?: TranscribeOptions,
  ): Promise<import('@whispergod/core').Transcript>;
  /**
   * Best-effort warmup: start the backend and fault the model into memory ahead
   * of a real request so the first transcription after an idle pause (or an OS
   * sleep, which can evict the resident model) is not slow. Never throws.
   */
  warm?(): Promise<void>;
  /** Release any child processes or local resources owned by this provider. */
  dispose?(): void;
}

export class AsrError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'AsrError';
  }
}
