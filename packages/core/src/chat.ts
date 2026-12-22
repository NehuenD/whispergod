/** Roles supported by OpenAI-compatible chat endpoints. */
export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/** Token accounting for one completion, when the backend reports it. */
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Provider-reported cost in USD, when the provider reports one (OpenRouter). */
  cost?: number;
}

/** Optional knobs understood by every OpenAI-compatible provider. */
export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  /** Abort the request after this many ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Ask the server for JSON-only output when supported. */
  json?: boolean;
  /**
   * Observes the backend's token accounting for this request.
   *
   * Not every server reports `usage`; when it does not, the callback is never
   * invoked. Kept out of the return value so no existing call site changes.
   */
  onUsage?: (usage: LlmUsage) => void;
}
