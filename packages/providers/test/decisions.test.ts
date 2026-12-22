import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenRouterDecisionProvider } from '../src/decisions/openrouter.js';
import { DecisionError, type ChoiceAnswer, type ScoreAnswer } from '../src/decisions/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Run `fn` with a stubbed global fetch, restoring the original afterwards. */
async function withFetch<T>(stub: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const provider = (): OpenRouterDecisionProvider =>
  new OpenRouterDecisionProvider({ baseUrl: 'https://openrouter.ai/', apiKey: 'sk-test', model: 'typesafe/jev-1.13' });

test('decide posts to the Decisions path with model/state/questions and parses typed answers', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  let capturedUrl = '';
  const stub = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse({
      id: 'gen-dec-1',
      model: 'typesafe/jev-1.13-20260917',
      provider: 'TypeSafe',
      answers: {
        c0: { type: 'noul', noul: 0.92 },
        route: { type: 'choice', choice: 'payments', probabilities: { payments: 0.8, account: 0.2 }, confidence: 0.7 },
        urgency: { type: 'score', score: 1.99, legend: { '0': 'low', '1': 'high' }, confidence: 0.9 },
      },
      usage: { input_tokens: 10, output_tokens: 5, cost: 0.00002 },
    });
  }) as unknown as typeof fetch;

  const result = await withFetch(stub, () =>
    provider().decide({
      state: { ticket: 'blank checkout' },
      questions: {
        c0: { type: 'noul', instructions: 'learn it?' },
        route: { type: 'choice', instructions: 'where?', criteria: { payments: 'pay', account: 'login' } },
        urgency: { type: 'score', instructions: 'how urgent?', criteria: ['low', 'high'] },
      },
    }),
  );

  assert.equal(capturedUrl, 'https://openrouter.ai/api/alpha/decisions');
  assert.equal(capturedBody?.model, 'typesafe/jev-1.13');
  assert.deepEqual(capturedBody?.state, { ticket: 'blank checkout' });
  assert.deepEqual(Object.keys(capturedBody?.questions as object).sort(), ['c0', 'route', 'urgency']);
  // Streaming is not supported by the endpoint; we must never send it.
  assert.equal('stream' in (capturedBody as object), false);

  assert.deepEqual(result.answers.c0, { type: 'noul', probability: 0.92 });
  assert.equal(result.answers.route?.type, 'choice');
  assert.equal((result.answers.route as ChoiceAnswer).choice, 'payments');
  assert.equal(result.answers.urgency?.type, 'score');
  assert.equal((result.answers.urgency as ScoreAnswer).score, 1.99);
  assert.equal((result.answers.urgency as ScoreAnswer).legend?.['1'], 'high');
  assert.equal(result.cost, 0.00002);
  assert.equal(result.model, 'typesafe/jev-1.13-20260917');
});

test('decide normalizes a base URL that carries a trailing /api/v1', () => {
  const p = new OpenRouterDecisionProvider({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k', model: 'm' });
  assert.equal(p.endpoint, 'https://openrouter.ai/api/alpha/decisions');
});

test('decide accepts `probability` as an alias for the noul wire field', async () => {
  const stub = (async () =>
    jsonResponse({ answers: { q: { type: 'noul', probability: 0.5 } } })) as unknown as typeof fetch;
  const result = await withFetch(stub, () =>
    provider().decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
  );
  assert.deepEqual(result.answers.q, { type: 'noul', probability: 0.5 });
});

test('decide rejects a response missing a requested answer', async () => {
  const stub = (async () =>
    jsonResponse({ answers: { c0: { type: 'noul', noul: 0.9 } } })) as unknown as typeof fetch;
  await withFetch(stub, async () => {
    await assert.rejects(
      provider().decide({
        state: 'x',
        questions: { c0: { type: 'noul', instructions: 'a' }, c1: { type: 'noul', instructions: 'b' } },
      }),
      /missing an answer for "c1"/,
    );
  });
});

test('decide rejects an answer whose type does not match the question', async () => {
  const stub = (async () =>
    jsonResponse({ answers: { q: { type: 'choice', choice: 'a' } } })) as unknown as typeof fetch;
  await withFetch(stub, async () => {
    await assert.rejects(
      provider().decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
      /expected "noul"/,
    );
  });
});

test('decide rejects a choice outside the question criteria', async () => {
  const stub = (async () =>
    jsonResponse({ answers: { q: { type: 'choice', choice: 'bogus' } } })) as unknown as typeof fetch;
  await withFetch(stub, async () => {
    await assert.rejects(
      provider().decide({
        state: 'x',
        questions: { q: { type: 'choice', instructions: 'y', criteria: { a: 'A', b: 'B' } } },
      }),
      /not one of \[a, b\]/,
    );
  });
});

test('decide rejects an out-of-range noul probability', async () => {
  const stub = (async () =>
    jsonResponse({ answers: { q: { type: 'noul', noul: 42 } } })) as unknown as typeof fetch;
  await withFetch(stub, async () => {
    await assert.rejects(
      provider().decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
      /out of range/,
    );
  });
});

test('decide does not retry a non-retryable HTTP error', async () => {
  let calls = 0;
  const stub = (async () => {
    calls += 1;
    return jsonResponse({ error: { message: 'bad request', type: 'invalid_request_error' } }, 400);
  }) as unknown as typeof fetch;
  await withFetch(stub, async () => {
    await assert.rejects(
      provider().decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
      (err: unknown) => err instanceof DecisionError && err.status === 400 && /bad request/.test(err.message),
    );
  });
  assert.equal(calls, 1);
});

test('decide retries a transient 5xx error then succeeds', async () => {
  let calls = 0;
  const stub = (async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: { message: 'overloaded' } }, 503);
    return jsonResponse({ answers: { q: { type: 'noul', noul: 1 } } });
  }) as unknown as typeof fetch;
  const p = new OpenRouterDecisionProvider({
    baseUrl: 'https://openrouter.ai',
    apiKey: 'sk-test',
    model: 'typesafe/jev-1.13',
    maxRetries: 1,
  });
  const result = await withFetch(stub, () =>
    p.decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
  );
  assert.equal(calls, 2);
  assert.deepEqual(result.answers.q, { type: 'noul', probability: 1 });
});

test('decide fails fast when no API key is configured', async () => {
  const stub = (async () => {
    throw new Error('fetch should not be called without a key');
  }) as unknown as typeof fetch;
  const p = new OpenRouterDecisionProvider({ baseUrl: 'https://openrouter.ai', apiKey: '', model: 'typesafe/jev-1.13' });
  await withFetch(stub, async () => {
    await assert.rejects(
      p.decide({ state: 'x', questions: { q: { type: 'noul', instructions: 'y' } } }),
      /no API key/,
    );
  });
});
