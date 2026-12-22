import type {
  ChoiceAnswer,
  DecisionAnswer,
  DecisionInput,
  DecisionProvider,
  DecisionQuestion,
  DecisionResult,
  NoulAnswer,
  ScoreAnswer,
} from './types.js';
import { DecisionError } from './types.js';

export interface OpenRouterDecisionConfig {
  /** API root without `/v1`, e.g. "https://openrouter.ai". */
  baseUrl: string;
  apiKey: string;
  /** Decision model slug, e.g. "typesafe/jev-1.13". */
  model: string;
  /** Transient-failure retries (429/5xx/network). Default 2. */
  maxRetries?: number;
  /** Extra headers merged over the defaults. */
  headers?: Record<string, string>;
}

const APP_TITLE = 'whispergod';
const MAX_BACKOFF_MS = 2000;

/**
 * OpenRouter Decisions API client.
 *
 * The Decisions path lives outside OpenRouter's `/api/v1` prefix, so the
 * endpoint is built from the bare base URL:
 *   POST {baseUrl}/api/alpha/decisions  — { model, state, questions }
 *
 * Streaming is not supported by the endpoint. Answers are validated against
 * the requested question IDs/types; a missing key or an unexpected `type` is
 * an error rather than a silent default, so the client can never act on an
 * answer it did not ask for.
 */
export class OpenRouterDecisionProvider implements DecisionProvider {
  readonly id = 'openrouter';
  readonly model: string;
  readonly endpoint: string;
  private readonly apiKey: string;
  private readonly maxRetries: number;
  private readonly headers: Record<string, string>;

  constructor(cfg: OpenRouterDecisionConfig) {
    const base = normalizeBaseUrl(cfg.baseUrl);
    this.model = cfg.model;
    this.endpoint = `${base}/api/alpha/decisions`;
    this.apiKey = cfg.apiKey;
    this.maxRetries = Math.max(0, cfg.maxRetries ?? 2);
    this.headers = {
      'HTTP-Referer': 'https://github.com/NehuenD/whispergod',
      'X-Title': APP_TITLE,
      ...(cfg.headers ?? {}),
    };
  }

  async decide(input: DecisionInput): Promise<DecisionResult> {
    if (!this.apiKey) {
      throw new DecisionError('no API key configured for the decisions provider', undefined, false);
    }
    const body: Record<string, unknown> = {
      model: this.model,
      state: input.state,
      questions: input.questions,
    };
    if (input.sessionId) body.session_id = input.sessionId;
    if (input.user) body.user = input.user;

    const json = await this.post(body, input.signal, input.timeoutMs);
    return {
      answers: parseAnswers(json, input.questions),
      cost: readCost(json),
      model: readString(json, 'model'),
    };
  }

  private async post(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): Promise<Record<string, unknown>> {
    const attempts = this.maxRetries + 1;
    let last: DecisionError | null = null;
    // Treat `timeoutMs` as a total budget across attempts, not per attempt, so a
    // slow endpoint plus retries cannot exceed the caller's stated deadline.
    const deadline = timeoutMs != null && timeoutMs > 0 ? Date.now() + timeoutMs : null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        if (signal?.aborted) throw new DecisionError('decisions request aborted', undefined, false);
        const base = Math.min(MAX_BACKOFF_MS, 250 * 2 ** (attempt - 1));
        // Jitter so many clients retrying a 429/5xx do not synchronize (thundering herd).
        await sleep(base * (0.5 + Math.random() * 0.5));
      }

      const remaining = deadline != null ? deadline - Date.now() : null;
      if (remaining != null && remaining <= 0) {
        throw last ?? new DecisionError('decisions request timed out', undefined, true);
      }

      let ac: AbortController | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onParentAbort: (() => void) | undefined;
      if (remaining != null) {
        ac = new AbortController();
        if (signal) {
          onParentAbort = () => ac!.abort(signal.reason);
          if (signal.aborted) ac.abort(signal.reason);
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        const ms = Math.max(1, remaining);
        timer = setTimeout(() => ac!.abort(new Error(`decisions request timed out after ${ms}ms`)), ms);
      }
      const attemptSignal = ac ? ac.signal : signal;

      try {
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
            signal: attemptSignal,
          });
        } catch (err) {
          const aborted = (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
          last = new DecisionError(`decisions request failed: ${(err as Error).message}`, undefined, !aborted);
          if (aborted) throw last;
          continue;
        }

        if (!res.ok) {
          const detail = await readErrorBody(res);
          const retryable = res.status >= 500 || res.status === 429;
          last = new DecisionError(`decisions HTTP ${res.status}: ${detail}`, res.status, retryable);
          if (retryable) continue;
          throw last;
        }

        try {
          const parsed = (await res.json()) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new DecisionError('decisions response was not a JSON object');
          }
          return parsed as Record<string, unknown>;
        } catch (err) {
          if (err instanceof DecisionError) throw err;
          throw new DecisionError(`decisions response was not valid JSON: ${(err as Error).message}`);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (signal && onParentAbort) signal.removeEventListener('abort', onParentAbort);
      }
    }

    throw last ?? new DecisionError('decisions request failed');
  }
}

/**
 * Validate and normalize the `answers` object against the requested questions.
 * Every requested id must be present with a matching answer `type`.
 */
export function parseAnswers(
  raw: Record<string, unknown>,
  questions: Record<string, DecisionQuestion>,
): Record<string, DecisionAnswer> {
  const answers = raw.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new DecisionError('decisions response is missing a valid `answers` object');
  }
  const byId = answers as Record<string, unknown>;
  const out: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = byId[id];
    if (answer === undefined || answer === null) {
      throw new DecisionError(`decisions response is missing an answer for "${id}"`);
    }
    if (typeof answer !== 'object' || Array.isArray(answer)) {
      throw new DecisionError(`answer for "${id}" is not an object`);
    }
    const a = answer as Record<string, unknown>;
    if (a.type !== question.type) {
      throw new DecisionError(`answer for "${id}" has type "${String(a.type)}", expected "${question.type}"`);
    }
    out[id] = parseAnswer(id, question, a);
  }
  return out;
}

function parseAnswer(id: string, question: DecisionQuestion, a: Record<string, unknown>): DecisionAnswer {
  const confidence = optionalNumber(a.confidence);
  if (question.type === 'noul') {
    // Wire field is `noul` (0..1); accept `probability` as an alias.
    const probability = firstNumber(a.noul, a.probability);
    if (probability === undefined) throw new DecisionError(`noul answer for "${id}" has no probability`);
    if (probability < 0 || probability > 1) {
      throw new DecisionError(`noul answer for "${id}" is out of range: ${probability}`);
    }
    const answer: NoulAnswer = { type: 'noul', probability };
    if (confidence !== undefined) answer.confidence = confidence;
    return answer;
  }
  if (question.type === 'choice') {
    const choice = readString(a, 'choice');
    if (!choice) throw new DecisionError(`choice answer for "${id}" has no choice`);
    const keys = Object.keys(question.criteria ?? {});
    if (keys.length > 0 && !keys.includes(choice)) {
      throw new DecisionError(`choice answer for "${id}" is "${choice}", not one of [${keys.join(', ')}]`);
    }
    const answer: ChoiceAnswer = { type: 'choice', choice };
    const probabilities = optionalNumberRecord(a.probabilities);
    if (probabilities) answer.probabilities = probabilities;
    if (confidence !== undefined) answer.confidence = confidence;
    return answer;
  }
  // score
  const score = optionalNumber(a.score);
  if (score === undefined) throw new DecisionError(`score answer for "${id}" has no score`);
  const answer: ScoreAnswer = { type: 'score', score };
  const legend = optionalStringRecord(a.legend);
  if (legend) answer.legend = legend;
  const probabilities = optionalNumberRecord(a.probabilities);
  if (probabilities) answer.probabilities = probabilities;
  if (confidence !== undefined) answer.confidence = confidence;
  return answer;
}

function readErrorBody(res: Response): Promise<string> {
  return res
    .text()
    .then((text) => {
      if (!text) return `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; type?: string; code?: string } };
        return parsed.error?.message ?? text.slice(0, 300);
      } catch {
        return text.slice(0, 300);
      }
    })
    .catch(() => `HTTP ${res.status}`);
}

function readCost(raw: Record<string, unknown>): number | undefined {
  const usage = raw.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  return optionalNumber((usage as Record<string, unknown>).cost);
}

function readString(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  return typeof v === 'string' && v ? v : undefined;
}

function optionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = optionalNumber(v);
    if (n !== undefined) return n;
  }
  return undefined;
}

function optionalNumberRecord(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'number' && Number.isFinite(val)) out[k] = val;
  }
  return out;
}

function optionalStringRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalize the API root: trim trailing slashes and a trailing `/api/v1` or
 * `/v1`, so a base URL copied from the adjacent chat setting still targets
 * `{root}/api/alpha/decisions` (the Decisions path lives outside `/v1`).
 */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v1$/i, '')
    .replace(/\/v1$/i, '');
}
