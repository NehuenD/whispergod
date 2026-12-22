import { test } from 'node:test';
import assert from 'node:assert/strict';
import { learn } from '../src/learn.js';
import { DecisionError, type DecisionInput, type DecisionProvider, type DecisionResult } from '../src/decisions.js';
import type { DictionaryEntry } from '../src/types.js';

function entry(phrase: string, over: Partial<DictionaryEntry> = {}): DictionaryEntry {
  return {
    id: phrase,
    phrase,
    replacement: null,
    isSnippet: false,
    isStarred: false,
    manualEntry: false,
    source: 'manual',
    scope: 'personal',
    scopeId: null,
    frequencyUsed: 0,
    createdAt: '',
    modifiedAt: '',
    ...over,
  };
}

function provider(decide: (input: DecisionInput) => Promise<DecisionResult>): DecisionProvider {
  return { id: 'fake', model: 'fake', endpoint: 'fake', decide };
}

test('learn uses the heuristic when no provider is given', async () => {
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR' });
  assert.equal(result.source, 'heuristic');
  assert.deepEqual(result.pairs, [{ phrase: 'PR', observedSource: 'perro' }]);
});

test('learn accepts a gated candidate above the threshold', async () => {
  const seen: DecisionInput[] = [];
  const p = provider(async (input) => {
    seen.push(input);
    return { answers: { c0: { type: 'noul', probability: 0.95 } } };
  });
  const result = await learn({
    dictated: 'send it to perro',
    edited: 'send it to PR',
    provider: p,
    threshold: 0.8,
    app: 'T3 Code',
  });
  assert.equal(result.source, 'gate');
  assert.deepEqual(result.pairs, [{ phrase: 'PR', observedSource: 'perro' }]);
  // The gate received the candidate + context in one request.
  const state = seen[0]?.state as { app: string; candidates: Array<Record<string, unknown>> };
  assert.equal(state.app, 'T3 Code');
  assert.equal(state.candidates.length, 1);
  assert.equal(state.candidates[0]?.phrase, 'PR');
  assert.equal(state.candidates[0]?.observedSource, 'perro');
  assert.equal(seen[0]?.questions.c0?.type, 'noul');
});

test('learn rejects a gated candidate below the threshold', async () => {
  const p = provider(async () => ({ answers: { c0: { type: 'noul', probability: 0.5 } } }));
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR', provider: p });
  assert.equal(result.source, 'gate');
  assert.deepEqual(result.pairs, []);
});

test('learn falls back to the heuristic when the gate fails', async () => {
  const p = provider(async () => {
    throw new Error('provider overloaded');
  });
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR', provider: p });
  assert.equal(result.source, 'gate-fallback');
  assert.deepEqual(result.pairs, [{ phrase: 'PR', observedSource: 'perro' }]);
});

test('learn fails closed on a non-retryable gate error (e.g. bad key)', async () => {
  const p = provider(async () => {
    throw new DecisionError('no API key configured for the decisions provider');
  });
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR', provider: p });
  assert.equal(result.source, 'gate');
  assert.deepEqual(result.pairs, []);
});

test('learn falls back on a retryable transport error', async () => {
  const p = provider(async () => {
    throw new DecisionError('decisions HTTP 503: overloaded', 503, true);
  });
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR', provider: p });
  assert.equal(result.source, 'gate-fallback');
  assert.deepEqual(result.pairs, [{ phrase: 'PR', observedSource: 'perro' }]);
});

test('learn sends at most four candidates to the gate', async () => {
  let captured: Array<Record<string, unknown>> = [];
  const p = provider(async (input) => {
    captured = (input.state as { candidates: Array<Record<string, unknown>> }).candidates;
    return { answers: Object.fromEntries(captured.map((c) => [String(c.id), { type: 'noul', probability: 1 }])) };
  });
  const result = await learn({
    dictated: 'x alpha y beta z gamma p delta q epsilon',
    edited: 'x omega y sigma z tau p rho q phi',
    provider: p,
  });
  assert.equal(captured.length, 4);
  assert.equal(result.pairs.length, 4);
});

test('learn skips a candidate already present in the dictionary (provider not called)', async () => {
  let called = false;
  const p = provider(async () => {
    called = true;
    return { answers: {} };
  });
  const result = await learn({
    dictated: 'send it to perro',
    edited: 'send it to PR',
    dictionary: [entry('PR')],
    provider: p,
  });
  assert.deepEqual(result.pairs, []);
  assert.equal(called, false);
});

test('learn skips stopwords and casing-only changes', async () => {
  assert.deepEqual((await learn({ dictated: 'send it to the', edited: 'send it to there' })).pairs, []);
  assert.deepEqual((await learn({ dictated: 'hello mark', edited: 'hello Mark' })).pairs, []);
});

test('learn filters Spanish function words when the language is Spanish', async () => {
  // "de" → "del" and "la" → "las" are function-word edits that must not be learned.
  const result = await learn({
    dictated: 'el plan de la reunion',
    edited: 'el plan del las reunion',
    language: 'es',
  });
  assert.deepEqual(result.pairs, []);
});

test('learn does not filter a Spanish content word as a stopword', async () => {
  const result = await learn({ dictated: 'envialo a perro', edited: 'envialo a Ferro', language: 'es' });
  assert.deepEqual(result.pairs, [{ phrase: 'Ferro', observedSource: 'perro' }]);
});

test('learn includes a shortlist of nearby dictionary terms in the gate state', async () => {
  let near: string[] = [];
  const p = provider(async (input) => {
    const candidates = (input.state as { candidates: Array<{ near: string[] }> }).candidates;
    near = candidates[0]?.near ?? [];
    return { answers: { c0: { type: 'noul', probability: 1 } } };
  });
  const result = await learn({
    dictated: 'open the MSP server',
    edited: 'open the MCPx server',
    dictionary: [entry('MCP')],
    provider: p,
  });
  assert.equal(result.source, 'gate');
  assert.ok(near.includes('MCP'), `expected MCP in the shortlist, got ${JSON.stringify(near)}`);
});

test('learn accepts a near neighbour without a provider', async () => {
  const result = await learn({ dictated: 'deploy with kubernets', edited: 'deploy with kubernetes' });
  assert.deepEqual(result.pairs, [{ phrase: 'kubernetes', observedSource: 'kubernets' }]);
});

test('learn rejects a rewrite without a provider', async () => {
  // A word swapped for an unrelated word is a rewrite, not a misrecognition:
  // it must not enter the dictionary.
  const result = await learn({ dictated: 'the cat sat', edited: 'the dog sat' });
  assert.deepEqual(result.pairs, []);
});

test('learn rejects a phrase-level rewrite without a provider', async () => {
  const result = await learn({ dictated: 'send the report today', edited: 'cancel the report today' });
  assert.deepEqual(result.pairs, []);
});

test('learn accepts a deliberate abbreviation without a provider', async () => {
  // "perro" -> "PR" is a product code the user chose, not a rewrite.
  const result = await learn({ dictated: 'send it to perro', edited: 'send it to PR' });
  assert.deepEqual(result.pairs, [{ phrase: 'PR', observedSource: 'perro' }]);
});

test('learn rejects an all-caps word that is not shorter than what was heard', async () => {
  const result = await learn({ dictated: 'the cats', edited: 'the DOGS' });
  assert.deepEqual(result.pairs, []);
});

test('learn applies the local gate when the provider fails transiently', async () => {
  const p = provider(async () => {
    throw new Error('provider overloaded');
  });
  const rewrite = await learn({ dictated: 'the cat sat', edited: 'the dog sat', provider: p });
  assert.equal(rewrite.source, 'gate-fallback');
  assert.deepEqual(rewrite.pairs, []);
});

test('local gate catches real-world acronyms, phonetics, and compound merges offline', async () => {
  assert.deepEqual((await learn({ dictated: 'check the perros', edited: 'check the PRs' })).pairs, [
    { phrase: 'PRs', observedSource: 'perros' },
  ]);
  assert.deepEqual((await learn({ dictated: 'ask GPT about this', edited: 'ask JEV about this' })).pairs, [
    { phrase: 'JEV', observedSource: 'GPT' },
  ]);
  assert.deepEqual((await learn({ dictated: 'read Audios tonight', edited: 'read Odysseus tonight' })).pairs, [
    { phrase: 'Odysseus', observedSource: 'Audios' },
  ]);
  assert.deepEqual((await learn({ dictated: 'watch Pydpy videos', edited: 'watch PewDiePie videos' })).pairs, [
    { phrase: 'PewDiePie', observedSource: 'Pydpy' },
  ]);
  assert.deepEqual((await learn({ dictated: 'trigger Make Day alert', edited: 'trigger MayDay alert' })).pairs, [
    { phrase: 'MayDay', observedSource: 'Make Day' },
  ]);
  assert.deepEqual(
    (await learn({ dictated: 'esta rama pulida hoy', edited: 'esta rama pullea hoy', language: 'es' })).pairs,
    [{ phrase: 'pullea', observedSource: 'pulida' }],
  );
  assert.deepEqual((await learn({ dictated: 'using bounte tool', edited: 'using bountec tool' })).pairs, [
    { phrase: 'bountec', observedSource: 'bounte' },
  ]);
});

test('local gate rejects common lowercase homophone swaps and accented Spanish stopwords', async () => {
  assert.deepEqual((await learn({ dictated: 'eat the meat', edited: 'eat the meet' })).pairs, []);
  assert.deepEqual(
    (await learn({ dictated: 'el mas si vino', edited: 'él más sí vino', language: 'es' })).pairs,
    [],
  );
});

test('learn deduplicates punctuation variants and prioritizes proper nouns under the 4-item cap', async () => {
  const deduped = await learn({
    dictated: 'check perro now',
    edited: 'check P.R. now',
    dictionary: [entry('PR')],
  });
  assert.deepEqual(deduped.pairs, []);

  // 4 lowercase edits + 1 CamelCase/proper noun: proper noun survives the 4-item cap.
  const prioritized = await learn({
    dictated: 'a foooo b barrr c bazzz d quxxx e Kubernets',
    edited: 'a fooo1 b barr1 c bazz1 d quxx1 e Kubernetes',
  });
  assert.ok(prioritized.pairs.some((p) => p.phrase === 'Kubernetes'));
});

test('learn promotes an exact repeated correction via repeatPairs', async () => {
  const repeated = await learn({
    dictated: 'message for silo',
    edited: 'message for Xylos',
    repeatPairs: new Set(['xylos=>silo']),
  });
  assert.deepEqual(repeated.pairs, [{ phrase: 'Xylos', observedSource: 'silo' }]);
});
