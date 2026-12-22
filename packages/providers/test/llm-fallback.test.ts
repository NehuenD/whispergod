import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, LlmSettings } from '@whispergod/core';
import { createLlmProvider } from '../src/registry.js';

const PRIMARY = 'http://127.0.0.1:11434/v1';
const FALLBACK = 'https://fallback.test/v1';
const PARTS: ChatMessage[] = [{ role: 'user', content: 'hi' }];

/** Capture outgoing chat requests and answer them with a handler. */
function mockFetch(
  handler: (url: string, call: number) => Response | Promise<Response>,
): { requests: Array<{ url: string; body: Record<string, unknown> }>; restore: () => void } {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: unknown, init: { body?: string } = {}) => {
    requests.push({
      url: String(url),
      body: JSON.parse(init.body ?? '{}') as Record<string, unknown>,
    });
    return handler(String(url), requests.length - 1);
  }) as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function answer(text: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function failure(status: number, message = 'failed'): Response {
  return new Response(message, { status });
}

/** LlmSettings with a local primary and an enabled remote fallback. */
function llmSettings(over: Partial<LlmSettings['fallback']> = {}): LlmSettings {
  return {
    provider: 'local',
    baseUrl: PRIMARY,
    apiKey: '',
    model: 'qwen3.5:0.8b',
    temperature: 0.2,
    maxTokens: 1024,
    contextTokens: 0,
    keepWarm: true,
    keepAlive: '30m',
    fallback: { enabled: true, baseUrl: FALLBACK, apiKey: 'k', model: 'anthropic/claude-3.5-haiku', ...over },
  };
}

/** Whether a URL points at the configured fallback endpoint. */
function isFallbackRequest(url: string): boolean {
  return url.includes('fallback.test');
}

// --- L13: failover classification ------------------------------------------

test('a non-retryable 4xx from the primary is not retried on the fallback', async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const cap = mockFetch(() => failure(status, `primary ${status}`));
    try {
      const llm = createLlmProvider(llmSettings());
      await assert.rejects(
        () => llm.complete(PARTS),
        new RegExp(`LLM HTTP ${status}: primary ${status}`),
        `status ${status} must surface the original error`,
      );
      assert.equal(cap.requests.length, 1, `status ${status} must not reach the fallback`);
    } finally {
      cap.restore();
    }
  }
});

test('a retryable server error fails over to the fallback', async () => {
  for (const status of [500, 502, 429, 408]) {
    const cap = mockFetch((url) => (isFallbackRequest(url) ? answer('from fallback') : failure(status)));
    try {
      const llm = createLlmProvider(llmSettings());
      assert.equal(await llm.complete(PARTS), 'from fallback');
      assert.equal(cap.requests.length, 2, `status ${status} must try the fallback`);
      assert.ok(isFallbackRequest(cap.requests[1]?.url ?? ''), 'the retry must go to the fallback');
    } finally {
      cap.restore();
    }
  }
});

test('a network error fails over to the fallback', async () => {
  const cap = mockFetch((url) => {
    if (isFallbackRequest(url)) return answer('from fallback');
    throw new TypeError('fetch failed');
  });
  try {
    const llm = createLlmProvider(llmSettings());
    assert.equal(await llm.complete(PARTS), 'from fallback');
    assert.equal(cap.requests.length, 2);
  } finally {
    cap.restore();
  }
});

test('an aborted request is not retried on the fallback (it was the caller’s choice)', async () => {
  const cap = mockFetch(() => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  try {
    const controller = new AbortController();
    controller.abort();
    const llm = createLlmProvider(llmSettings());
    await assert.rejects(() => llm.complete(PARTS, { signal: controller.signal }), /LLM request failed/);
    assert.equal(cap.requests.length, 1);
  } finally {
    cap.restore();
  }
});

test('the fallback error is reported when the fallback also fails', async () => {
  const cap = mockFetch((url) => {
    if (isFallbackRequest(url)) return failure(500, 'fallback down');
    return failure(503, 'primary down');
  });
  try {
    const llm = createLlmProvider(llmSettings());
    await assert.rejects(() => llm.complete(PARTS), /LLM HTTP 500: fallback down/);
    assert.equal(cap.requests.length, 2);
  } finally {
    cap.restore();
  }
});

// --- L14: FallbackLlm warm/evict forwarding --------------------------------

test('warm(messages) forwards the real prefix to the local primary only', async () => {
  const cap = mockFetch(() => answer(''));
  try {
    const llm = createLlmProvider(llmSettings());
    await llm.warm?.([{ role: 'system', content: 'FORMATTER SYSTEM PROMPT' }]);
    assert.equal(cap.requests.length, 1, 'only the primary is warmed');
    assert.ok(cap.requests[0]?.url.startsWith(PRIMARY));
    assert.deepEqual(cap.requests[0]?.body.messages, [
      { role: 'system', content: 'FORMATTER SYSTEM PROMPT' },
      { role: 'user', content: 'ok' },
    ]);
  } finally {
    cap.restore();
  }
});

test('warm() without messages keeps the plain ping through the wrapper', async () => {
  const cap = mockFetch(() => answer(''));
  try {
    const llm = createLlmProvider(llmSettings());
    await llm.warm?.();
    assert.deepEqual(cap.requests[0]?.body.messages, [{ role: 'user', content: 'ping' }]);
  } finally {
    cap.restore();
  }
});

test('evict() forwards to every local provider and never throws', async () => {
  // Both endpoints are loopback, so both are local servers with a model to unload.
  const cap = mockFetch(() => answer(''));
  try {
    const llm = createLlmProvider(
      llmSettings({ baseUrl: 'http://127.0.0.1:11435/v1', model: 'fallback-local' }),
    );
    await llm.evict?.();
    assert.equal(cap.requests.length, 2, 'both local providers must be asked to unload');
    for (const request of cap.requests) assert.equal(request.body.keep_alive, 0);
  } finally {
    cap.restore();
  }
});

test('evict() does not contact a remote fallback and tolerates a down server', async () => {
  const cap = mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  try {
    const llm = createLlmProvider(llmSettings());
    await llm.evict?.(); // a down local server must not make evict reject
    assert.equal(cap.requests.length, 1, 'the remote fallback is a no-op');
    assert.ok(cap.requests[0]?.url.startsWith(PRIMARY));
  } finally {
    cap.restore();
  }
});
