/**
 * Typed decision-layer contract.
 *
 * A decision model is not a chat model: it takes application state plus one or
 * more typed questions and returns a typed answer (with probabilities) for
 * each. This mirror's OpenRouter's Decisions API
 * (`POST https://openrouter.ai/api/alpha/decisions`).
 *
 * These types live in core so that domain logic (the learn gate, and later the
 * dictionary-apply path) can depend on the contract without core depending on
 * the provider implementations. `@whispergod/providers` re-exports them.
 */

/** Yes/no decision; optional `criteria` describes what true/false mean. */
export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}

/**
 * Pick one of a fixed set of options, keyed by option id → description.
 *
 * Reserved: no production path builds a choice question yet (the decision
 * layer only asks yes/no questions today).
 */
export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

/**
 * Rate on an ordered scale; `criteria` are the levels, lowest first.
 *
 * Reserved: no production path builds a score question yet (the decision
 * layer only asks yes/no questions today).
 */
export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

/** Answer to a `noul` question; `probability` is confidence in "true" (0..1). */
export interface NoulAnswer {
  type: 'noul';
  probability: number;
  confidence?: number;
}

export interface ChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface ScoreAnswer {
  type: 'score';
  score: number;
  /** Maps "0","1",… back to the criteria levels that were sent. */
  legend?: Record<string, string>;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface DecisionInput {
  state: string | Record<string, unknown> | unknown[];
  questions: Record<string, DecisionQuestion>;
  /** Optional observability grouping, forwarded verbatim. */
  sessionId?: string;
  /** Optional per-end-user attribution, forwarded verbatim. */
  user?: string;
  signal?: AbortSignal;
  /** Per-request timeout in ms; aborts the fetch when exceeded. */
  timeoutMs?: number;
}

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>;
  /** Cost in USD reported by the provider, when present. */
  cost?: number;
  /** Exact model build that answered (may carry a dated suffix). */
  model?: string;
}

export interface DecisionProvider {
  readonly id: string;
  readonly model: string;
  readonly endpoint: string;
  decide(input: DecisionInput): Promise<DecisionResult>;
}

/** Thrown for transport, HTTP, and protocol failures. */
export class DecisionError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'DecisionError';
  }
}
