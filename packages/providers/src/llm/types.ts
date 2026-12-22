import type { ChatMessage, ChatOptions } from '@whispergod/core';

export interface LlmProvider {
  readonly id: string;
  readonly model: string;
  readonly endpoint: string;
  /** Single-shot completion; returns the assistant text. */
  complete(messages: ChatMessage[], opts?: ChatOptions): Promise<string>;
  /**
   * Stream the answer, chunk by chunk.
   *
   * Optional: a provider that cannot stream leaves it out, and the caller
   * falls back to {@link complete}.
   */
  stream?(messages: ChatMessage[], opts?: ChatOptions): AsyncGenerator<string, void, unknown>;
  /**
   * Best-effort warmup: load the model into memory ahead of a real request so
   * the first completion after an idle pause does not pay the cold-load cost.
   * No-op for providers that are always warm (remote APIs). Never throws.
   *
   * `messages` is the real prompt prefix to prime (the formatter's system
   * prompt): warming with the actual prefix keeps a server's prefix cache hot
   * instead of evicting it with a throwaway ping (finding L9). Omitted falls
   * back to the local server's 1-token ping.
   */
  warm?(messages?: ChatMessage[]): Promise<void>;
  /**
   * Best-effort request that a local server drop the model from memory now
   * (Ollama: one request with `keep_alive: 0`). Used by the "unload models"
   * action; remote providers and servers without the concept are no-ops.
   * Never throws.
   */
  evict?(): Promise<void>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}
