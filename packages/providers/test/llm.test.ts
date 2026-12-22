import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiCompatibleLlm } from '../src/llm/openai-compatible.js';

/** Capture the JSON bodies of outgoing chat requests; restore fetch afterwards. */
function captureFetch(): { bodies: Array<Record<string, unknown>>; restore: () => void } {
  const original = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    bodies.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { bodies, restore: () => { globalThis.fetch = original; } };
}

test('sends keep_alive to a local server so the model stays resident', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      model: 'qwen3.5:0.8b',
      isLocal: true,
      keepAlive: '30m',
    });
    await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal(cap.bodies[0].keep_alive, '30m');
  } finally {
    cap.restore();
  }
});

test('warm() on a local server also carries keep_alive', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      model: 'qwen3.5:0.8b',
      isLocal: true,
      keepAlive: '30m',
    });
    await llm.warm();
    assert.equal(cap.bodies[0].keep_alive, '30m');
  } finally {
    cap.restore();
  }
});

test('omits keep_alive for a remote server', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-x',
      model: 'anthropic/claude-3.5-haiku',
      isLocal: false,
      keepAlive: '30m',
    });
    await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal('keep_alive' in cap.bodies[0], false);
  } finally {
    cap.restore();
  }
});

test('omits keep_alive on a local server when not configured', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'lmstudio',
      model: 'local-model',
      isLocal: true,
    });
    await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal('keep_alive' in cap.bodies[0], false);
  } finally {
    cap.restore();
  }
});

test('sends the provider reasoning effort with every request', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      model: 'qwen3.5:0.8b',
      isLocal: true,
      reasoningEffort: 'none',
    });
    await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal(cap.bodies[0].reasoning_effort, 'none');
  } finally {
    cap.restore();
  }
});

test('omits reasoning_effort when the provider has none', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-x',
      model: 'anthropic/claude-3.5-haiku',
      isLocal: false,
    });
    await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal('reasoning_effort' in cap.bodies[0], false);
  } finally {
    cap.restore();
  }
});

test('completes in one round trip: the request is never a stream', async () => {
  const cap = captureFetch();
  try {
    const llm = new OpenAiCompatibleLlm({
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'lmstudio',
      model: 'local-model',
      isLocal: true,
    });
    const answer = await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal(answer, 'ok');
    assert.equal(cap.bodies[0].stream, false);
  } finally {
    cap.restore();
  }
});
