import type { ChatMessage, ChatOptions, LlmUsage } from '@whispergod/core';
import { LlmError, type LlmProvider } from './types.js';

export interface OpenAiCompatibleLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Extra headers, e.g. OpenRouter's HTTP-Referer / X-Title. */
  headers?: Record<string, string>;
  /**
   * Reasoning effort sent with every request. Loopback servers
   * (Ollama/LM Studio/llama.cpp) get "none" so thinking-capable models
   * (Qwen3.x) do not burn the output budget on reasoning and return empty
   * content for short tasks. It follows the base URL, not the individual call.
   */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  /**
   * True for loopback servers. Local runtimes unload an idle model, so warming
   * is meaningful; remote APIs are always warm and skip it.
   */
  isLocal?: boolean;
  /**
   * How long a local server should keep the model resident after a request,
   * e.g. "30m" or "1h" (Ollama duration string, seconds, or -1 for forever).
   * Sent as `keep_alive` on loopback requests so an idle pause does not evict
   * the model and force a cold load on the next request. Ignored by servers
   * that lack the field.
   */
  keepAlive?: string | number;
}

interface ChatCompletion {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
  /** Token accounting; absent on servers that do not report it. */
  usage?: unknown;
}

/**
 * Provider-internal request switches that are not part of {@link ChatOptions}.
 *
 * They exist so streaming can ask for usage without changing the public
 * completion contract, and so {@link OpenAiCompatibleLlm.evict} can override
 * the configured `keep_alive` for one request.
 */
interface RequestExtras {
  /** Ask for a server-sent-events stream. */
  stream?: boolean;
  /** Ask the server to include a final `usage` chunk (streaming only). */
  streamOptions?: boolean;
  /** Override the configured `keep_alive` for this request (0 unloads the model). */
  keepAlive?: string | number;
}

/** Default request deadline when the caller supplies neither a signal nor a timeout. */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Chat completions over the OpenAI contract.
 *
 * Covers every backend that implements `/chat/completions`:
 *   - local:    Ollama (http://127.0.0.1:11434/v1), LM Studio (:1234/v1),
 *               llama.cpp server, vLLM, text-generation-webui
 *   - cloud:    OpenRouter, OpenAI, Groq, Together, Fireworks, Anthropic-compat
 */
export class OpenAiCompatibleLlm implements LlmProvider {
  readonly id = 'openai-compatible';
  readonly model: string;
  readonly endpoint: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly headers: Record<string, string>;
  private readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  private readonly isLocal: boolean;
  private readonly keepAlive?: string | number;

  constructor(cfg: OpenAiCompatibleLlmConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
    this.endpoint = `${this.baseUrl}/chat/completions`;
    this.headers = cfg.headers ?? {};
    this.reasoningEffort = cfg.reasoningEffort;
    this.isLocal = cfg.isLocal ?? false;
    this.keepAlive = cfg.keepAlive;
  }

  /**
   * Load the model into memory with a trivial 1-token completion. Local servers
   * (Ollama etc.) evict an idle model after a few minutes; without this, the
   * first completion after a pause pays the whole cold-load time. Best-effort.
   *
   * `messages` is the real prompt prefix to prime (the formatter's system
   * prompt). A bare `ping` shares no prefix with any real prompt, so on a
   * server that reuses the longest common prefix it *evicts* the prompt cache
   * instead of warming it (finding L9). When omitted, the historical ping is
   * sent so every existing caller keeps its behaviour.
   */
  async warm(messages?: ChatMessage[]): Promise<void> {
    if (!this.isLocal) return;
    try {
      const prefix: ChatMessage[] =
        messages && messages.length > 0 ? messages : [{ role: 'user', content: 'ping' }];
      // A chat request must end in a user turn on some servers; appending a
      // 1-token "ok" keeps the primed prefix identical to the real request while
      // leaving a valid request behind (the finding's suggested shape).
      const last = prefix[prefix.length - 1];
      const warmMessages: ChatMessage[] =
        last?.role === 'user' ? prefix : [...prefix, { role: 'user', content: 'ok' }];
      const { res, cleanup } = await this.request(warmMessages, { maxTokens: 1, temperature: 0, timeoutMs: 120000 });
      try {
        // Drain the body so the connection is released back to the pool.
        await res.text().catch(() => '');
      } finally {
        cleanup();
      }
    } catch {
      // Warmup must never surface as a user-visible error.
    }
  }

  /**
   * Ask a local server to unload the model now, for the "unload models" action
   * (finding L14): one request with `keep_alive: 0`, which Ollama honours after
   * answering it. Remote APIs hold no local memory, so this is a no-op there.
   * Best-effort: never throws, and a down server has nothing loaded anyway.
   */
  async evict(): Promise<void> {
    if (!this.isLocal) return;
    try {
      const { res, cleanup } = await this.request(
        [{ role: 'user', content: 'ping' }],
        { maxTokens: 1, temperature: 0, timeoutMs: 10_000 },
        { keepAlive: 0 },
      );
      try {
        await res.text().catch(() => '');
      } finally {
        cleanup();
      }
    } catch {
      // Eviction is advisory; a failed request must not surface to the user.
    }
  }

  async complete(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
    const { res, cleanup } = await this.request(messages, opts);
    let json: ChatCompletion;
    try {
      json = (await res.json()) as ChatCompletion;
    } catch (err) {
      throw new LlmError(`LLM response was not valid JSON: ${(err as Error).message}`, res.status, false);
    } finally {
      cleanup();
    }
    // Report the token accounting before the truncation check: the tokens were
    // spent even when the answer is rejected as truncated (finding L6).
    reportUsage(json.usage, opts);
    const choice = json.choices?.[0];
    const content = choice?.message?.content ?? '';
    // A `length` stop means the model was cut off mid-answer; silently returning
    // the partial text loses data. Surface it as retryable so callers can react.
    if (choice?.finish_reason === 'length') {
      throw new LlmError('LLM output was truncated (finish_reason=length)', res.status, true);
    }
    return stripFences(content.trim());
  }

  private async request(
    messages: ChatMessage[],
    opts: ChatOptions,
    extras: RequestExtras = {},
  ): Promise<{ res: Response; cleanup: () => void }> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      temperature: opts.temperature ?? 0.2,
      stream: extras.stream ?? false,
    };
    // `usage` on a streamed response is opt-in in the OpenAI contract: without
    // this the final chunk carries no token accounting (finding L6). Only the
    // streaming path asks for it, and a server that rejects the field is
    // retried without it (see requestStream).
    if (extras.stream && extras.streamOptions) body.stream_options = { include_usage: true };
    if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
    if (opts.json) body.response_format = { type: 'json_object' };
    // The reasoning effort is a property of the provider (it follows the base
    // URL: local servers never think, remote ones may), not a per-call knob.
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    // Hold the model resident on local servers (Ollama honors this; other
    // backends ignore the unknown field) so the next request after an idle
    // pause does not pay a full cold load. evict() overrides it with 0.
    const keepAlive = extras.keepAlive ?? this.keepAlive;
    if (this.isLocal && keepAlive != null) body.keep_alive = keepAlive;

    // Combine a caller signal with a clearable deadline so completed requests do
    // not leave multi-minute timers pinned on the event loop.
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const ac = new AbortController();
    const onParentAbort = () => ac.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        ac.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const timer = setTimeout(() => ac.abort(new Error(`LLM request timed out after ${timeoutMs}ms`)), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onParentAbort);
    };

    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
          ...this.headers,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (err) {
      cleanup();
      const aborted = (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
      throw new LlmError(`LLM request failed: ${(err as Error).message}`, undefined, !aborted);
    }

    if (!res.ok) {
      try {
        const text = await res.text().catch(() => '');
        throw new LlmError(`LLM HTTP ${res.status}: ${text.slice(0, 300)}`, res.status, res.status >= 500 || res.status === 429);
      } finally {
        cleanup();
      }
    }
    return { res, cleanup };
  }

  /**
   * Stream the answer, chunk by chunk.
   *
   * The server is asked for a server-sent-events stream and each `data:` line
   * carries a delta. A long answer on a local model used to look hung for up
   * to two minutes; with the stream the caller can show it as it arrives and
   * can cancel it.
   */
  async *stream(messages: ChatMessage[], opts: ChatOptions = {}): AsyncGenerator<string, void, unknown> {
    const { res, cleanup } = await this.requestStream(messages, opts);
    const body = res.body;
    if (!body) {
      // A server that answers without a body cannot stream: fall back to the
      // single-shot answer.
      try {
        const json = (await res.json().catch(() => ({}))) as ChatCompletion;
        reportUsage(json.usage, opts);
        const content = json.choices?.[0]?.message?.content ?? '';
        if (content) yield stripFences(content.trim());
      } finally {
        cleanup();
      }
      return;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cursor = 0;
        let index: number;
        while ((index = buffer.indexOf('\n', cursor)) !== -1) {
          const line = buffer.slice(cursor, index).trim();
          cursor = index + 1;
          if (!line.startsWith('data:')) continue;
          const data = line.slice('data:'.length).trim();
          if (!data) continue;
          if (data === '[DONE]') return;
          const chunk = parseStreamChunk(data);
          if (!chunk) continue;
          // With `stream_options.include_usage` the final chunk carries `usage`
          // and no choices; servers that ignore the option simply never send it.
          reportUsage(chunk.usage, opts);
          const delta = streamDelta(chunk);
          if (delta) yield delta;
        }
        if (cursor > 0) buffer = buffer.slice(cursor);
      }
    } catch (err) {
      const aborted = (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
      throw new LlmError(`LLM stream failed: ${(err as Error).message}`, undefined, !aborted);
    } finally {
      cleanup();
      reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Open the stream, asking for token accounting in the final chunk.
   *
   * `stream_options` is part of the OpenAI contract but not every compatible
   * server accepts unknown request fields. Usage is observability only, so a
   * 400/422 is retried once without it rather than failing a real stream.
   */
  private async requestStream(messages: ChatMessage[], opts: ChatOptions): Promise<{ res: Response; cleanup: () => void }> {
    try {
      return await this.request(messages, opts, { stream: true, streamOptions: true });
    } catch (err) {
      if (err instanceof LlmError && (err.status === 400 || err.status === 422)) {
        return this.request(messages, opts, { stream: true });
      }
      throw err;
    }
  }
}

interface StreamChunk {
  choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
  usage?: unknown;
}

/** Parse one `data:` payload; a partial or non-JSON line carries nothing. */
function parseStreamChunk(data: string): StreamChunk | null {
  try {
    return JSON.parse(data) as StreamChunk;
  } catch {
    // A partial or non-JSON line is not an error: the stream carries on.
    return null;
  }
}

/** The text of one streamed chunk, or '' when the chunk carries none. */
function streamDelta(chunk: StreamChunk): string {
  const choice = chunk.choices?.[0];
  return choice?.delta?.content ?? choice?.message?.content ?? '';
}

/**
 * Normalise a backend's `usage` object (finding L6). Returns `undefined` when
 * the server reported no token accounting at all — a perfectly normal case.
 */
function parseUsage(raw: unknown): LlmUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const usage = raw as Record<string, unknown>;
  const promptTokens = finiteNumber(usage.prompt_tokens);
  const completionTokens = finiteNumber(usage.completion_tokens);
  const reportedTotal = finiteNumber(usage.total_tokens);
  if (promptTokens == null && completionTokens == null && reportedTotal == null) return undefined;
  const parsed: LlmUsage = {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    totalTokens: reportedTotal ?? (promptTokens ?? 0) + (completionTokens ?? 0),
  };
  // OpenRouter reports the request's dollar cost alongside the token counts.
  const cost = finiteNumber(usage.cost);
  if (cost != null) parsed.cost = cost;
  return parsed;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Hand the backend's token accounting to the caller. Best effort by design: a
 * malformed `usage` object or a throwing observer must never change the text
 * the caller receives, and must never fail the request.
 */
function reportUsage(raw: unknown, opts: ChatOptions): void {
  let usage: LlmUsage | undefined;
  try {
    usage = parseUsage(raw);
  } catch {
    return;
  }
  if (!usage) return;
  try {
    opts.onUsage?.(usage);
  } catch {
    // Observability must not break the call it observes.
  }
}

/** Some models wrap output in ``` fences despite instructions; strip a single outer fence. */
function stripFences(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/;
  const match = normalized.match(fence);
  return match?.[1]?.trim() ?? text;
}
