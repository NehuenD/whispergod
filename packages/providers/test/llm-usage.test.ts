import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, LlmUsage } from '@whispergod/core';
import { OpenAiCompatibleLlm } from '../src/llm/openai-compatible.js';

/** Capture outgoing chat requests and answer them with a handler. */
function mockFetch(
  handler: (body: Record<string, unknown>, url: string, call: number) => Response | Promise<Response>,
): { requests: Array<{ url: string; body: Record<string, unknown> }>; restore: () => void } {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: unknown, init: { body?: string } = {}) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    requests.push({ url: String(url), body });
    return handler(body, String(url), requests.length - 1);
  }) as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

/** A server-sent-events response from raw `data:` lines. */
function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function localLlm(): OpenAiCompatibleLlm {
  return new OpenAiCompatibleLlm({
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    model: 'qwen3.5:0.8b',
    isLocal: true,
    keepAlive: '30m',
  });
}

function remoteLlm(): OpenAiCompatibleLlm {
  return new OpenAiCompatibleLlm({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-x',
    model: 'anthropic/claude-3.5-haiku',
    isLocal: false,
  });
}

const PARTS: ChatMessage[] = [{ role: 'user', content: 'hi' }];

// --- L6: usage accounting on the non-streaming path ------------------------

test('complete() reports usage to onUsage, including the OpenRouter cost', async () => {
  const cap = mockFetch(() =>
    jsonResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cost: 0.00012 },
    }),
  );
  try {
    const reported: LlmUsage[] = [];
    const answer = await remoteLlm().complete(PARTS, { onUsage: (usage) => reported.push(usage) });
    assert.equal(answer, 'ok');
    assert.deepEqual(reported, [{ promptTokens: 11, completionTokens: 7, totalTokens: 18, cost: 0.00012 }]);
  } finally {
    cap.restore();
  }
});

test('complete() derives a missing total from the two parts', async () => {
  const cap = mockFetch(() =>
    jsonResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 4, completion_tokens: 3 },
    }),
  );
  try {
    const reported: LlmUsage[] = [];
    await remoteLlm().complete(PARTS, { onUsage: (usage) => reported.push(usage) });
    assert.deepEqual(reported, [{ promptTokens: 4, completionTokens: 3, totalTokens: 7 }]);
  } finally {
    cap.restore();
  }
});

test('complete() treats a missing or malformed usage object as "not reported"', async () => {
  const original = globalThis.fetch;
  try {
    for (const usage of [undefined, null, {}, { prompt_tokens: 'eleven' }]) {
      globalThis.fetch = (async () =>
        jsonResponse({ choices: [{ message: { content: 'ok' } }], usage })) as typeof fetch;
      const reported: LlmUsage[] = [];
      const answer = await remoteLlm().complete(PARTS, { onUsage: (parsed) => reported.push(parsed) });
      assert.equal(answer, 'ok');
      assert.deepEqual(reported, [], `usage ${JSON.stringify(usage)} must not be reported`);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test('a throwing onUsage never changes the answer or fails the call', async () => {
  const cap = mockFetch(() =>
    jsonResponse({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  );
  try {
    const answer = await remoteLlm().complete(PARTS, {
      onUsage: () => {
        throw new Error('observer exploded');
      },
    });
    assert.equal(answer, 'ok');
  } finally {
    cap.restore();
  }
});

test('complete() reports the spend even when the answer is rejected as truncated', async () => {
  const cap = mockFetch(() =>
    jsonResponse({
      choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 },
    }),
  );
  try {
    const reported: LlmUsage[] = [];
    await assert.rejects(
      () => remoteLlm().complete(PARTS, { onUsage: (usage) => reported.push(usage) }),
      /truncated/,
    );
    assert.deepEqual(reported, [{ promptTokens: 20, completionTokens: 40, totalTokens: 60 }]);
  } finally {
    cap.restore();
  }
});

test('complete() does not ask for stream usage options', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
  try {
    await localLlm().complete(PARTS);
    assert.equal(cap.requests[0]?.body.stream, false);
    assert.equal('stream_options' in (cap.requests[0]?.body ?? {}), false);
  } finally {
    cap.restore();
  }
});

// --- L6: usage accounting on the streaming path ----------------------------

test('stream() requests usage in the final chunk and reports it', async () => {
  const cap = mockFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}\n\n',
      'data: [DONE]\n\n',
    ]),
  );
  try {
    const reported: LlmUsage[] = [];
    const chunks: string[] = [];
    for await (const chunk of remoteLlm().stream(PARTS, { onUsage: (usage) => reported.push(usage) })) {
      chunks.push(chunk);
    }
    assert.equal(chunks.join(''), 'Hello');
    assert.deepEqual(cap.requests[0]?.body.stream_options, { include_usage: true });
    assert.deepEqual(reported, [{ promptTokens: 9, completionTokens: 2, totalTokens: 11 }]);
  } finally {
    cap.restore();
  }
});

test('stream() tolerates a server that never reports usage', async () => {
  const cap = mockFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
  );
  try {
    const reported: LlmUsage[] = [];
    const chunks: string[] = [];
    for await (const chunk of localLlm().stream(PARTS, { onUsage: (usage) => reported.push(usage) })) {
      chunks.push(chunk);
    }
    assert.equal(chunks.join(''), 'Hi');
    assert.deepEqual(reported, []);
  } finally {
    cap.restore();
  }
});

test('stream() retries once without stream_options when the server rejects the field', async () => {
  const cap = mockFetch((body) => {
    if ('stream_options' in body) {
      // A strict OpenAI-compatible server: unknown request fields are a 400.
      return jsonResponse({ error: 'unknown field stream_options' }, 400);
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ]);
  });
  try {
    const reported: LlmUsage[] = [];
    const chunks: string[] = [];
    for await (const chunk of localLlm().stream(PARTS, { onUsage: (usage) => reported.push(usage) })) {
      chunks.push(chunk);
    }
    assert.equal(chunks.join(''), 'ok');
    assert.equal(cap.requests.length, 2);
    assert.equal('stream_options' in (cap.requests[1]?.body ?? {}), false);
    assert.deepEqual(reported, [{ promptTokens: 3, completionTokens: 1, totalTokens: 4 }]);
  } finally {
    cap.restore();
  }
});

test('stream() does not retry a non-stream-related HTTP failure', async () => {
  const cap = mockFetch(() => jsonResponse({ error: 'bad key' }, 401));
  try {
    await assert.rejects(async () => {
      for await (const _chunk of localLlm().stream(PARTS)) {
        // no chunks expected
      }
    }, /LLM HTTP 401/);
    assert.equal(cap.requests.length, 1);
  } finally {
    cap.restore();
  }
});

// --- L14: warm(messages) primes the real prefix, evict() unloads -----------

test('warm(messages) primes the supplied prefix and appends a user turn', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await localLlm().warm([{ role: 'system', content: 'FORMATTER SYSTEM PROMPT' }]);
    assert.deepEqual(cap.requests[0]?.body.messages, [
      { role: 'system', content: 'FORMATTER SYSTEM PROMPT' },
      { role: 'user', content: 'ok' },
    ]);
    assert.equal(cap.requests[0]?.body.max_tokens, 1);
    assert.equal(cap.requests[0]?.body.keep_alive, '30m');
  } finally {
    cap.restore();
  }
});

test('warm(messages) leaves a prefix that already ends in a user turn untouched', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await localLlm().warm([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'transcript text' },
    ]);
    assert.deepEqual(cap.requests[0]?.body.messages, [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'transcript text' },
    ]);
  } finally {
    cap.restore();
  }
});

test('warm() without messages keeps the historical 1-token ping', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await localLlm().warm();
    assert.deepEqual(cap.requests[0]?.body.messages, [{ role: 'user', content: 'ping' }]);
  } finally {
    cap.restore();
  }
});

test('warm(messages) on a remote provider still sends nothing', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await remoteLlm().warm([{ role: 'system', content: 'SYS' }]);
    assert.equal(cap.requests.length, 0);
  } finally {
    cap.restore();
  }
});

test('evict() sends one keep_alive:0 request to a local server', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await localLlm().evict();
    assert.equal(cap.requests.length, 1);
    assert.equal(cap.requests[0]?.body.keep_alive, 0);
    assert.equal(cap.requests[0]?.body.max_tokens, 1);
    assert.equal(cap.requests[0]?.body.stream, false);
  } finally {
    cap.restore();
  }
});

test('evict() is a no-op for a remote provider', async () => {
  const cap = mockFetch(() => jsonResponse({ choices: [{ message: { content: '' } }] }));
  try {
    await remoteLlm().evict();
    assert.equal(cap.requests.length, 0);
  } finally {
    cap.restore();
  }
});

test('evict() never throws when the local server is down', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  try {
    await localLlm().evict();
  } finally {
    globalThis.fetch = original;
  }
});
