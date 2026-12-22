import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCAL_CONTEXT_TOKENS,
  DEFAULT_REMOTE_CONTEXT_TOKENS,
  estimateTokens,
  flowTokenBudget,
  resolveContextTokens,
  truncateToTokens,
  windowAround,
  type LlmFlow,
  type TokenBudgetSettings,
} from '../src/tokens.js';

function settings(over: {
  provider?: TokenBudgetSettings['llm']['provider'];
  contextTokens?: number;
  maxTokens?: number;
} = {}): TokenBudgetSettings {
  return {
    llm: {
      provider: over.provider ?? 'local',
      contextTokens: over.contextTokens ?? 0,
      maxTokens: over.maxTokens ?? 1024,
    },
  };
}

const FLOWS: LlmFlow[] = ['chat', 'meetingClean', 'meetingSummary', 'dictation', 'lens', 'preread'];

test('estimateTokens is chars/4, with a floor of 1', () => {
  assert.equal(estimateTokens(''), 1);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('a'.repeat(4000)), 1000);
});

test('resolveContextTokens: auto is 4 096 local and 32 768 remote', () => {
  assert.equal(resolveContextTokens(settings({ provider: 'local' })), DEFAULT_LOCAL_CONTEXT_TOKENS);
  assert.equal(resolveContextTokens(settings({ provider: 'openrouter' })), DEFAULT_REMOTE_CONTEXT_TOKENS);
  assert.equal(
    resolveContextTokens(settings({ provider: 'openai-compatible' })),
    DEFAULT_REMOTE_CONTEXT_TOKENS,
  );
});

test('resolveContextTokens: an explicit positive setting wins over the provider', () => {
  assert.equal(resolveContextTokens(settings({ provider: 'local', contextTokens: 8192 })), 8192);
  assert.equal(resolveContextTokens(settings({ provider: 'openrouter', contextTokens: 4096 })), 4096);
  assert.equal(resolveContextTokens(settings({ contextTokens: 9000.9 })), 9000);
});

test('resolveContextTokens: a non-positive or bogus setting means auto', () => {
  assert.equal(resolveContextTokens(settings({ provider: 'local', contextTokens: -5 })), 4096);
  assert.equal(resolveContextTokens(settings({ provider: 'openrouter', contextTokens: Number.NaN })), 32768);
});

test('every flow keeps input + output inside the context window', () => {
  for (const window of [1024, 4096, 8192, 32768]) {
    const budgetSettings = settings({ contextTokens: window, maxTokens: 1024 });
    for (const flow of FLOWS) {
      const budget = flowTokenBudget(budgetSettings, flow);
      assert.ok(budget.inputTokens > 0, `${flow}@${window}: input > 0`);
      assert.ok(budget.outputTokens > 0, `${flow}@${window}: output > 0`);
      assert.ok(
        budget.inputTokens + budget.outputTokens <= window,
        `${flow}@${window}: ${budget.inputTokens} + ${budget.outputTokens} > ${window}`,
      );
    }
  }
});

test('flowTokenBudget never exceeds the requested output cap', () => {
  for (const flow of FLOWS) {
    const budget = flowTokenBudget(settings({ maxTokens: 64 }), flow);
    assert.ok(budget.outputTokens <= 64, `${flow} asked for 64 output tokens`);
  }
});

test('chat leaves room for the answer on a local 4 k window', () => {
  const budget = flowTokenBudget(settings({ provider: 'local', maxTokens: 1024 }), 'chat');
  // 4 096 window: the chat answer budget is 1 024-ish, so the prompt gets the rest.
  assert.ok(budget.outputTokens > 400, `output ${budget.outputTokens}`);
  assert.ok(budget.inputTokens > 2000, `input ${budget.inputTokens}`);
});

test('a remote window gives chat a large prompt budget', () => {
  const budget = flowTokenBudget(settings({ provider: 'openrouter', maxTokens: 1024 }), 'chat');
  assert.equal(budget.outputTokens, 1024);
  assert.ok(budget.inputTokens > 30_000, `input ${budget.inputTokens}`);
});

test('meetingClean splits the window evenly because it echoes the transcript', () => {
  const budget = flowTokenBudget(settings({ contextTokens: 4096, maxTokens: 8192 }), 'meetingClean');
  assert.ok(Math.abs(budget.inputTokens - budget.outputTokens) <= 1, JSON.stringify(budget));
  assert.ok(budget.inputTokens + budget.outputTokens <= 4096);
});

test('meetingClean cannot prompt beyond what its output cap can echo', () => {
  // A 1 024-token output cap bounds how much a cleaned transcript can contain.
  const budget = flowTokenBudget(settings({ contextTokens: 4096, maxTokens: 1024 }), 'meetingClean');
  assert.ok(budget.inputTokens <= budget.outputTokens, JSON.stringify(budget));
});

test('truncateToTokens leaves a short string untouched', () => {
  assert.equal(truncateToTokens('hello there', 100), 'hello there');
  assert.equal(truncateToTokens('', 100), '');
  assert.equal(truncateToTokens('whatever', 0), '');
});

test('truncateToTokens cuts to the budget with an ellipsis', () => {
  const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu';
  const out = truncateToTokens(text, 5);
  assert.ok(out.length <= 5 * 4, `length ${out.length}`);
  assert.ok(estimateTokens(out) <= 5, `estimate ${estimateTokens(out)}`);
  assert.ok(out.endsWith('…'));
  assert.ok(text.startsWith(out.slice(0, -1)));
});

test('truncateToTokens cuts on a word boundary when one is available', () => {
  const text = `${'word '.repeat(200)}end`;
  const out = truncateToTokens(text, 20);
  assert.ok(out.endsWith('…'));
  assert.ok(!out.slice(0, -1).endsWith('wor'), `cut mid-word: ${out.slice(-8)}`);
  assert.ok(estimateTokens(out) <= 20);
});

test('windowAround centres the window on the match', () => {
  const text = `${'a'.repeat(1000)}NEEDLE${'b'.repeat(1000)}`;
  const index = text.indexOf('NEEDLE');
  const window = windowAround(text, index, 400);
  assert.equal(window.start, index - 100);
  assert.equal(window.end, index + 300);
  assert.equal(window.text, text.slice(window.start, window.end));
  assert.ok(window.text.includes('NEEDLE'));
});

test('windowAround clamps at the start of the text', () => {
  const text = `needle${'x'.repeat(500)}`;
  const window = windowAround(text, 0, 200);
  assert.equal(window.start, 0);
  assert.equal(window.end, 200);
  assert.ok(window.text.startsWith('needle'));
});

test('windowAround clamps at the end of the text', () => {
  const text = `${'x'.repeat(500)}needle`;
  const window = windowAround(text, text.length - 2, 200);
  assert.equal(window.end, text.length);
  assert.equal(window.start, text.length - 200);
  assert.ok(window.text.endsWith('needle'));
});

test('windowAround returns the whole text when it is shorter than the window', () => {
  const text = 'short text';
  assert.deepEqual(windowAround(text, 3, 500), { text, start: 0, end: text.length });
});

test('windowAround handles an empty text and a wild match index', () => {
  assert.deepEqual(windowAround('', 10, 100), { text: '', start: 0, end: 0 });
  const text = 'abcdefghij';
  const fromBeyond = windowAround(text, 10_000, 4);
  assert.equal(fromBeyond.end, text.length);
  assert.equal(windowAround(text, -20, 4).start, 0);
});
