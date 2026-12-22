import type { AsrSettings, ChatMessage, ChatOptions, DecisionsSettings, LlmSettings, Transcript } from '@whispergod/core';
import { LocalSpeechCppAsr, LocalWhisperCppAsr, OpenAiCompatibleAsr, type AsrProvider, type TranscribeOptions } from './asr/index.js';
import { OpenRouterDecisionProvider, type DecisionProvider } from './decisions/index.js';
import { OpenAiCompatibleLlm, LlmError, type LlmProvider } from './llm/index.js';

const APP_TITLE = 'whispergod';

/**
 * The local runtime paths to use, when the settings do not name them.
 *
 * The runtime the app installed itself (or a server found on PATH) is a
 * valid source: the runtime card said "Installed" while the provider refused
 * to start because the settings were empty.
 */
export interface LocalAsrOverrides {
  /** whisper.cpp. */
  binaryPath?: string;
  modelPath?: string;
  /** speech.cpp (Parakeet / Qwen3-ASR). */
  speechBinaryPath?: string;
  speechModelPath?: string;
}

/** Build the ASR provider described by settings. */
export function createAsrProvider(asr: AsrSettings, local?: LocalAsrOverrides): AsrProvider {
  const primary = makeAsr(asr, local);
  // A local-first product runs the local server as the primary, but it can be
  // down, busy, or missing a model. When a fallback is configured the
  // dictation is retried there, so one broken local server does not lose the
  // recording.
  const fb = asr.fallback;
  if (fb?.enabled && fb.baseUrl.trim() && fb.model.trim()) {
    const fallback = new OpenAiCompatibleAsr({
      baseUrl: fb.baseUrl.trim(),
      apiKey: fb.apiKey,
      model: fb.model.trim(),
    });
    return new FallbackAsr(primary, fallback);
  }
  return primary;
}

function makeAsr(asr: AsrSettings, local?: LocalAsrOverrides): AsrProvider {
  switch (asr.provider) {
    case 'local-whisper-cpp':
      return new LocalWhisperCppAsr({
        // The settings are the explicit override; the overrides are what the
        // app found on the machine.
        binaryPath: asr.localWhisperCpp.binaryPath.trim() || local?.binaryPath?.trim() || '',
        modelPath: asr.localWhisperCpp.modelPath.trim() || local?.modelPath?.trim() || '',
        port: asr.localWhisperCpp.port,
        threads: asr.localWhisperCpp.threads,
        extraArgs: asr.localWhisperCpp.extraArgs,
      });
    case 'local-speech-cpp':
      return new LocalSpeechCppAsr({
        binaryPath: asr.localSpeechCpp.binaryPath.trim() || local?.speechBinaryPath?.trim() || '',
        modelPath: asr.localSpeechCpp.modelPath.trim() || local?.speechModelPath?.trim() || '',
        port: asr.localSpeechCpp.port,
        threads: asr.localSpeechCpp.threads,
        extraArgs: asr.localSpeechCpp.extraArgs,
      });
    case 'openai-compatible':
      return new OpenAiCompatibleAsr({
        baseUrl: asr.openai.baseUrl,
        apiKey: asr.openai.apiKey,
        model: asr.openai.model,
      });
    default:
      throw new Error(`Unknown ASR provider: ${String(asr.provider)}`);
  }
}

/**
 * Tries the primary ASR provider, then the fallback when it fails.
 *
 * Mirrors the LLM's failover: a local server that is not running, a model
 * that is missing, or an endpoint that errors must not lose the recording.
 * The provider that actually answered is reported in the transcript, so the
 * History row records which one it was.
 */
export class FallbackAsr implements AsrProvider {
  readonly id: string;
  readonly model: string;
  readonly endpoint: string;

  constructor(
    private readonly primary: AsrProvider,
    private readonly fallback: AsrProvider,
  ) {
    this.id = `${primary.id}+${fallback.id}`;
    this.model = primary.model;
    this.endpoint = primary.endpoint;
  }

  async transcribe(
    audio: Float32Array,
    sampleRate: number,
    opts?: TranscribeOptions,
  ): Promise<Transcript> {
    try {
      return await this.primary.transcribe(audio, sampleRate, opts);
    } catch (err) {
      // An abort is the user's own doing: never spend a second request on it.
      if (opts?.signal?.aborted) throw err;
      try {
        const result = await this.fallback.transcribe(audio, sampleRate, opts);
        // eslint-disable-next-line no-console
        console.warn(`[asr] primary failed, using fallback: ${(err as Error).message}`);
        return result;
      } catch {
        // The fallback failed too: report the primary failure, which is the one
        // the user can act on.
        throw err;
      }
    }
  }

  /** Chunked variant: each side gets the blocks, joining only if it must. */
  async transcribeChunks(
    chunks: readonly Float32Array[],
    sampleRate: number,
    opts?: TranscribeOptions,
  ): Promise<Transcript> {
    try {
      return await transcribeWithChunks(this.primary, chunks, sampleRate, opts);
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      try {
        const result = await transcribeWithChunks(this.fallback, chunks, sampleRate, opts);
        // eslint-disable-next-line no-console
        console.warn(`[asr] primary failed, using fallback: ${(err as Error).message}`);
        return result;
      } catch {
        throw err;
      }
    }
  }

  async warm(): Promise<void> {
    await this.primary.warm?.();
  }

  dispose(): void {
    try {
      this.primary.dispose?.();
    } finally {
      this.fallback.dispose?.();
    }
  }
}

/** Build the formatting/polish LLM, wrapped with an optional fallback. */
export function createLlmProvider(llm: LlmSettings): LlmProvider {
  const primary = makeLlm(llm.provider, llm.baseUrl, llm.apiKey, llm.model, llm.keepAlive);
  if (llm.fallback.enabled && llm.fallback.baseUrl && llm.fallback.model) {
    const fallback = makeLlm(mapProviderFromUrl(llm.fallback.baseUrl), llm.fallback.baseUrl, llm.fallback.apiKey, llm.fallback.model, llm.keepAlive);
    return new FallbackLlm(primary, fallback);
  }
  return primary;
}

function makeLlm(provider: string, baseUrl: string, apiKey: string, model: string, keepAlive?: string): LlmProvider {
  const isOpenRouter = provider === 'openrouter' || baseUrl.includes('openrouter.ai');
  // Loopback servers are Ollama / LM Studio / llama.cpp. Thinking-capable local
  // models (e.g. Qwen3.5) otherwise return empty content for short tasks and
  // spend the whole output budget on reasoning.
  const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(baseUrl);
  const isLocal = provider === 'local' || isLoopback;
  return new OpenAiCompatibleLlm({
    baseUrl,
    apiKey,
    model,
    headers: isOpenRouter ? { 'HTTP-Referer': 'https://github.com/NehuenD/whispergod', 'X-Title': APP_TITLE } : undefined,
    reasoningEffort: isLocal ? 'none' : undefined,
    isLocal,
    keepAlive: isLocal ? keepAlive : undefined,
  });
}

/**
 * Infer a provider id from a base URL for the fallback. Non-OpenRouter URLs are
 * "openai-compatible" (NOT "local"): many remote providers are loopback-less,
 * and misclassifying them as local would send `reasoning_effort`/`keep_alive`
 * that strict APIs reject.
 */
function mapProviderFromUrl(baseUrl: string): string {
  return baseUrl.includes('openrouter.ai') ? 'openrouter' : 'openai-compatible';
}

/**
 * Build the decision provider described by settings.
 *
 * The API key falls back to OPENROUTER_API_KEY (e.g. from a local `.env`) when
 * the configured key is blank, so the secret can stay out of persisted
 * settings. Construction never fails on a missing key; the first `decide()`
 * call reports it instead.
 */
export function createDecisionProvider(decisions: DecisionsSettings): DecisionProvider {
  switch (decisions.provider) {
    case 'openrouter':
      return new OpenRouterDecisionProvider({
        baseUrl: decisions.baseUrl,
        apiKey: decisions.apiKey.trim() || resolveEnvApiKey(),
        model: decisions.model,
      });
    default:
      throw new Error(`Unknown decisions provider: ${String(decisions.provider)}`);
  }
}

function resolveEnvApiKey(): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  return env?.OPENROUTER_API_KEY?.trim() ?? '';
}

/**
 * Tries the primary provider, then the fallback when the failure is retryable.
 *
 * A server-side failure from the primary (a server that is down, rate limiting,
 * a 5xx) is what the fallback is for; a deterministic 4xx and a user abort are
 * not, because the fallback would fail the same way and the prompt would be
 * paid for twice (finding L13).
 */
class FallbackLlm implements LlmProvider {
  readonly id: string;
  readonly model: string;
  readonly endpoint: string;
  constructor(
    private readonly primary: LlmProvider,
    private readonly fallback?: LlmProvider,
  ) {
    this.id = fallback
      ? `${primary.id}:${primary.model}+${fallback.id}:${fallback.model}`
      : primary.id;
    this.model = primary.model;
    this.endpoint = primary.endpoint;
  }

  async complete(messages: ChatMessage[], opts?: ChatOptions): Promise<string> {
    try {
      return await this.primary.complete(messages, opts);
    } catch (err) {
      // Fail over only when retrying can plausibly succeed: a network error, a
      // server-side outage, rate limiting or a timeout. A non-retryable 4xx
      // (revoked key, bad model id, rejected payload) fails identically on the
      // fallback, so retrying it would pay for the whole prompt twice on a
      // certain failure (finding L13). The primary error is preserved then.
      if (!this.fallback || !isFailoverWorthy(err)) throw err;
      // eslint-disable-next-line no-console
      console.warn(`[llm] primary failed, using fallback: ${(err as Error).message}`);
      return this.fallback.complete(messages, opts);
    }
  }

  async warm(messages?: ChatMessage[]): Promise<void> {
    await this.primary.warm?.(messages);
  }

  /**
   * Unload the local model(s) behind both providers; the remote one is a
   * no-op. Never throws: the "unload models" action must not report a failure
   * for a server that is already down.
   */
  async evict(): Promise<void> {
    await Promise.allSettled(
      [this.primary, this.fallback].map(async (provider) => {
        await provider?.evict?.();
      }),
    );
  }
}

/**
 * Whether a primary failure is worth retrying on the fallback.
 *
 * `LlmError` already classifies network failures (retryable) and HTTP failures
 * (status); the fallback policy is the same set the provider itself retries:
 * network error, 5xx, 429, 408 — plus anything explicitly marked retryable.
 * Everything else (400/401/403/404/422, an aborted call) is deterministic.
 */
/**
 * Hand sample blocks to a provider, joining only for one that cannot take
 * blocks. The local clients consume blocks directly, so the common fallback
 * path never allocates the joined utterance array either.
 */
function transcribeWithChunks(
  provider: AsrProvider,
  chunks: readonly Float32Array[],
  sampleRate: number,
  opts?: TranscribeOptions,
): Promise<Transcript> {
  if (provider.transcribeChunks) return provider.transcribeChunks(chunks, sampleRate, opts);
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const joined = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return provider.transcribe(joined, sampleRate, opts);
}

function isFailoverWorthy(err: unknown): boolean {
  if (!(err instanceof LlmError)) return false;
  if (err.retryable) return true;
  if (err.status == null) return false;
  return err.status >= 500 || err.status === 429 || err.status === 408;
}
