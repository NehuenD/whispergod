/**
 * Dependency-free token budgeting.
 *
 * The app has no tokenizer and must not grow one: every size limit in the old
 * code was a hardcoded *character* constant chosen for a large cloud model, so a
 * local 4 k-window model was silently truncated by its server (see
 * `docs/perf/findings-llm.md` L2). This module replaces those constants with a
 * small, deterministic estimate plus a per-flow share of the configured context
 * window. It is a heuristic, not a tokenizer:
 *
 * - `estimateTokens` is `ceil(chars / 4)`, which is close for English prose and a
 *   *floor* for non-English text (real BPE gives ~3.3–3.8 chars/token there).
 * - Budgets err on the side of leaving room, so an over-estimate costs a little
 *   prompt space while an under-estimate would truncate silently.
 *
 * Every builder that consumes this stays pure: no I/O, no clock.
 */

import type { LlmProviderId } from './config.js';

/** Conservative context window assumed for a loopback / local model. */
export const DEFAULT_LOCAL_CONTEXT_TOKENS = 4096;

/** Context window assumed for a remote provider that does not report one. */
export const DEFAULT_REMOTE_CONTEXT_TOKENS = 32768;

/** The LLM flows that have a prompt budget. */
export type LlmFlow = 'chat' | 'meetingClean' | 'meetingSummary' | 'dictation' | 'lens' | 'preread';

/**
 * The settings a budget needs.
 *
 * A structural subset of `Settings`, so the real settings object can be passed
 * directly by app code and a small literal by a prompt builder or a test.
 */
export interface TokenBudgetSettings {
  llm: {
    provider: LlmProviderId;
    /** Configured context window in tokens; `0` means auto. */
    contextTokens: number;
    /** Output cap the caller will request for this call. */
    maxTokens: number;
  };
}

/** The input/output split for one call. */
export interface TokenBudget {
  /** Tokens available for the prompt (system + user message). */
  inputTokens: number;
  /** Tokens to leave for the generated output. */
  outputTokens: number;
}

/**
 * Estimate the token count of a string.
 *
 * Heuristic: `ceil(chars / 4)`, at least 1. English prose is close;
 * non-English and code are under-counted, so treat the result as a floor.
 */
export function estimateTokens(text: string): number {
  if (!text) return 1;
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * The context window to budget against.
 *
 * `settings.llm.contextTokens` when it is a positive number, else 4 096 for a
 * local provider and 32 768 for anything remote (`0` = auto; see
 * `LlmSettings.contextTokens`).
 */
export function resolveContextTokens(settings: TokenBudgetSettings): number {
  const configured = Math.floor(settings.llm.contextTokens);
  if (Number.isFinite(configured) && configured > 0) return configured;
  return settings.llm.provider === 'local'
    ? DEFAULT_LOCAL_CONTEXT_TOKENS
    : DEFAULT_REMOTE_CONTEXT_TOKENS;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** The most output a flow may request, before the window share caps it. */
const MAX_OUTPUT_BY_FLOW: Record<LlmFlow, number> = {
  chat: 1024,
  // Cleaning echoes the transcript back, so its cap is set by the even split below.
  meetingClean: 8192,
  meetingSummary: 2048,
  dictation: 1024,
  lens: 1024,
  preread: 512,
};

/** How much of the usable window a flow may reserve for output. */
const OUTPUT_DIVISOR_BY_FLOW: Record<LlmFlow, number> = {
  chat: 4,
  meetingClean: 2,
  meetingSummary: 4,
  dictation: 4,
  lens: 4,
  preread: 4,
};

/**
 * Split the context window into prompt and output tokens for one flow.
 *
 * Rules of thumb, all clamped so `inputTokens + outputTokens <= window`:
 * - a safety margin of 5 % of the window (64–256 tokens) covers the chat
 *   template, a rounding error in the estimate and an incidental token or two;
 * - `chat` / `meetingSummary` / `dictation` / `lens` / `preread` reserve at most
 *   a quarter of the usable window for output, so a long document still fits;
 * - `meetingClean` echoes the cleaned transcript, so its generated output is
 *   about as long as its input: the usable window is split evenly and the
 *   caller's `llm.maxTokens` bounds both.
 *
 * The returned `outputTokens` is what the call site should pass as
 * `maxTokens`; `inputTokens` is what a prompt builder may spend on its prompt.
 */
export function flowTokenBudget(settings: TokenBudgetSettings, flow: LlmFlow): TokenBudget {
  const window = resolveContextTokens(settings);
  const safety = Math.max(64, Math.min(256, Math.floor(window / 20)));
  const usable = Math.max(64, window - safety);
  const requested = Math.max(
    1,
    Math.floor(Number.isFinite(settings.llm.maxTokens) ? settings.llm.maxTokens : 1024),
  );
  const cap = Math.max(
    32,
    Math.min(MAX_OUTPUT_BY_FLOW[flow], Math.floor(usable / OUTPUT_DIVISOR_BY_FLOW[flow])),
  );
  const outputTokens = clampInt(requested, Math.min(64, cap), cap);

  if (flow === 'meetingClean') {
    // The clean call echoes the whole chunk back: its prompt cannot be longer
    // than what the output cap can physically reproduce (L3).
    return { inputTokens: Math.min(outputTokens, Math.floor(usable / 2)), outputTokens };
  }
  return { inputTokens: usable - outputTokens, outputTokens };
}

/**
 * Cut a string down to a token budget.
 *
 * The result never estimates above `maxTokens`: when it is cut, the window is
 * shortened by one character to leave room for the `…` marker, and cut on a
 * word boundary when there is one past 60 % of the window. An empty or
 * non-positive budget yields `''`.
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (!text) return '';
  const cap = Math.floor(Number.isFinite(maxTokens) ? maxTokens : 0);
  if (cap <= 0) return '';
  const maxChars = cap * 4;
  if (text.length <= maxChars) return text;
  const room = Math.max(1, maxChars - 1);
  let cut = text.slice(0, room);
  const lastBreak = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  if (lastBreak >= Math.floor(room * 0.6)) cut = cut.slice(0, lastBreak);
  return `${cut.trimEnd()}…`;
}

/** A slice of a larger text, with its offsets in that text. */
export interface TextWindow {
  /** The raw slice (never trimmed, never decorated with ellipses). */
  text: string;
  /** Inclusive character offset of the slice in the source text. */
  start: number;
  /** Exclusive character offset of the slice in the source text. */
  end: number;
}

/**
 * Take a window of `chars` characters around a match in `text`.
 *
 * A quarter of the window is placed before the match and the rest after it: the
 * answer to a question usually follows the sentence that matched, and the old
 * chat prompt sent the head of the document instead (L1). The window is shifted
 * back near the end of the text so it stays as full as possible; the result is
 * a raw slice, so `start`/`end` always index the source text exactly.
 */
export function windowAround(text: string, matchIndex: number, chars: number): TextWindow {
  if (!text) return { text: '', start: 0, end: 0 };
  const length = text.length;
  const size = Math.max(1, Math.floor(Number.isFinite(chars) ? chars : 1));
  const safeIndex = Number.isFinite(matchIndex) ? Math.floor(matchIndex) : 0;
  const index = Math.max(0, Math.min(length - 1, safeIndex));
  let start = Math.max(0, index - Math.floor(size / 4));
  const end = Math.min(length, start + size);
  start = Math.max(0, end - size);
  return { text: text.slice(start, end), start, end };
}
