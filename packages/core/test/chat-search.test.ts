import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexDocuments, makeSnippet, rankDocuments, rankIndexedDocuments, tokenize } from '../src/chat-search.js';

const docs = [
  { id: 'm1', kind: 'meeting' as const, title: 'Budget sync', text: 'We agreed the marketing budget is 50k for Q4.' },
  { id: 'm2', kind: 'meeting' as const, title: 'Hiring', text: 'We will hire two engineers in November.' },
  { id: 'n1', kind: 'note' as const, title: 'Ideas', text: 'Ship the onboarding revamp before the launch.' },
];

test('tokenize drops stopwords and single characters', () => {
  assert.deepEqual(tokenize('The a of onboarding'), ['onboarding']);
});

test('rankDocuments returns the most relevant doc first', () => {
  const hits = rankDocuments('what is the marketing budget', docs);
  assert.ok(hits.length > 0);
  assert.equal(hits[0].doc.id, 'm1');
});

test('rankDocuments returns nothing for an unrelated query', () => {
  assert.deepEqual(rankDocuments('quantum chromodynamics', docs), []);
});

test('rankDocuments respects the k limit', () => {
  const hits = rankDocuments('we will hire engineers and ship onboarding', docs, 1);
  assert.equal(hits.length, 1);
});

test('tokenize keeps non-Latin letters and digits', () => {
  assert.deepEqual(tokenize('Привет мир 42'), ['привет', 'мир', '42']);
});

test('tokenize keeps single-character CJK tokens but drops single ASCII letters', () => {
  assert.deepEqual(tokenize('C'), []);
  assert.deepEqual(tokenize('日'), ['日']);
  assert.deepEqual(tokenize('中文'), ['中文']);
});

test('rankDocuments matches non-Latin queries', () => {
  const cyrillic = [
    { id: 'c1', kind: 'note' as const, title: 'Планы', text: 'Мы обсудили бюджет на маркетинг.' },
    { id: 'c2', kind: 'note' as const, title: 'Идеи', text: 'Нужно нанять двух инженеров.' },
  ];
  const hits = rankDocuments('бюджет маркетинг', cyrillic);
  assert.ok(hits.length > 0);
  assert.equal(hits[0].doc.id, 'c1');
});

test('rankDocuments snippet contains the matched term despite case-folding', () => {
  const text = `${'İ'.repeat(70)} the targetword appears here`;
  const hits = rankDocuments('targetword', [{ id: 'x', kind: 'note', title: 't', text }]);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].snippet.includes('targetword'));
});

test('a hit exposes the match offset so a prompt can window around it', () => {
  const before = 'filler '.repeat(1600); // 11 200 chars, far beyond the snippet window
  const match = 'the launch date is March 3';
  const after = ' trailing '.repeat(2000);
  const text = `${before}${match}${after}`;
  const hits = rankDocuments('launch date', [{ id: 'm1', kind: 'meeting', title: 'Launch', text }]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].snippetStart, text.indexOf('launch'));
  // The snippet keeps its historical shape: it starts before the match, not at it.
  assert.ok(hits[0].snippet.includes(match));
});

test('a hit with no literal token occurrence reports offset 0', () => {
  // A CJK title matches a CJK text through tokenization, but the individual
  // query token is the whole run, so it is found literally and offset is real.
  const text = '中文 计划';
  const hits = rankDocuments('中文', [{ id: 'n1', kind: 'note', title: 't', text }]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].snippetStart, text.indexOf('中文'));
});

test('makeSnippet keeps its excerpt and reports the match offset', () => {
  const text = `${'x'.repeat(300)}targetword${'y'.repeat(2000)}`;
  const result = makeSnippet(text, new Set(['targetword']));
  assert.equal(result.snippetStart, 300);
  assert.ok(result.snippet.includes('targetword'));
  assert.ok(result.snippet.startsWith('…'));
  assert.ok(result.snippet.endsWith('…'));
});

test('makeSnippet falls back to the head of the text with offset 0', () => {
  const text = 'nothing matches here';
  const result = makeSnippet(text, new Set(['absent']), 10);
  assert.equal(result.snippetStart, 0);
  assert.equal(result.snippet, text.slice(0, 10).trim());
});

test('makeSnippet prefers the rarest query token when frequencies are known', () => {
  const text = `common ${'x'.repeat(100)} rare`;
  const frequencies = new Map([
    ['common', 12],
    ['rare', 1],
  ]);
  const result = makeSnippet(text, new Set(['common', 'rare']), 1200, frequencies);
  assert.equal(result.snippetStart, text.indexOf('rare'));
  // The excerpt follows the same match, so a stored snippet is consistent too.
  assert.ok(result.snippet.includes('rare'));
});

test('makeSnippet falls back to the earliest match on equal or unknown frequencies', () => {
  const text = `common ${'x'.repeat(100)} rare`;
  const frequencies = new Map([
    ['common', 3],
    ['rare', 3],
  ]);
  assert.equal(
    makeSnippet(text, new Set(['common', 'rare']), 1200, frequencies).snippetStart,
    text.indexOf('common'),
  );
  // No frequency map at all keeps the historical earliest-match behaviour.
  assert.equal(
    makeSnippet(text, new Set(['common', 'rare'])).snippetStart,
    text.indexOf('common'),
  );
});

test('a hit windows around the rare token, not a common word on page one', () => {
  // "ana" is every document's opening and appears at offset 0; "budget" is the
  // word that actually marks the answer, late in this one document.
  const text = `${'ana '.repeat(500)}${'filler '.repeat(500)}the budget decision is final`;
  const corpus = [
    { id: 'm1', kind: 'meeting' as const, title: 'Sync', text },
    { id: 'm2', kind: 'meeting' as const, title: 'Other', text: 'ana was here' },
    { id: 'm3', kind: 'note' as const, title: 'Third', text: 'ana again' },
  ];
  const hits = rankDocuments('ana budget', corpus);
  const hit = hits.find((h) => h.doc.id === 'm1');
  assert.ok(hit, 'expected the matching meeting among the hits');
  assert.equal(hit.snippetStart, text.indexOf('budget'));
  assert.ok(hit.snippet.includes('budget decision'));
  assert.ok(!hit.snippet.includes('ana ana'));
});

test('rankIndexedDocuments supports both compact tfTerms and manual tokens arrays', () => {
  const indexed = indexDocuments(docs);
  const compactHits = rankIndexedDocuments('marketing budget', indexed, 2);
  assert.equal(compactHits[0]?.doc.id, 'm1');

  const manual = [
    { ...docs[0]!, tokens: ['marketing', 'budget', 'q4'] },
    { ...docs[1]!, tokens: ['hire', 'engineers'] },
  ];
  const manualHits = rankIndexedDocuments('marketing budget', manual, 2);
  assert.equal(manualHits.length, 1);
  assert.equal(manualHits[0]?.doc.id, 'm1');
});
