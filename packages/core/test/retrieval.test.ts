import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retrieveShortlist, similarity, soundex } from '../src/retrieval.js';
import type { DictionaryEntry } from '../src/types.js';

test('soundex folds accents so Munoz and Muñoz share a code', () => {
  assert.equal(soundex('Muñoz'), soundex('Munoz'));
  assert.ok(similarity('Muñoz', 'Munoz') >= 0.97);
});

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

const DICT: DictionaryEntry[] = [entry('PR'), entry('MCP'), entry('hello'), entry('Qwen', { isStarred: true })];

test('soundex encodes the acceptance pairs identically', () => {
  assert.equal(soundex('perro'), 'P600');
  assert.equal(soundex('PR'), 'P600');
  assert.equal(soundex('MSP'), 'M210');
  assert.equal(soundex('MCP'), 'M210');
  assert.equal(soundex(''), '');
  assert.equal(soundex('!!!'), '');
});

test('retrieveShortlist finds PR from the misheard "perro"', () => {
  const list = retrieveShortlist('perro', DICT);
  assert.ok(list.some((e) => e.phrase === 'PR'), 'expected PR in the shortlist');
});

test('retrieveShortlist finds MCP from the misheard "MSP"', () => {
  const list = retrieveShortlist('MSP', DICT);
  assert.ok(list.some((e) => e.phrase === 'MCP'), 'expected MCP in the shortlist');
});

test('retrieveShortlist ranks an exact/normalized match above a phonetic one', () => {
  const dict = [entry('PR'), entry('perro')];
  const list = retrieveShortlist('perro', dict);
  assert.equal(list[0]?.phrase, 'perro'); // normalized hit (0.97) beats Soundex (0.85)
  assert.equal(list[1]?.phrase, 'PR');
});

test('retrieveShortlist breaks ties by starred then frequency', () => {
  const dict = [entry('TEST'), entry('Test', { isStarred: true })];
  const list = retrieveShortlist('test', dict);
  assert.equal(list[0]?.phrase, 'Test');
});

test('retrieveShortlist returns nothing for an empty span', () => {
  assert.deepEqual(retrieveShortlist('   ', DICT), []);
});

test('similarity tiers exact > normalized > phonetic > fuzzy', () => {
  assert.equal(similarity('PR', 'PR'), 1);
  assert.equal(similarity('pr', 'PR'), 0.97);
  assert.equal(similarity('read', 'red'), 0.85); // soundex-equal
  const fuzzy = similarity('kitten', 'sitting'); // not soundex-equal
  assert.ok(fuzzy > 0.5 && fuzzy < 0.85, `expected fuzzy score in (0.5, 0.85), got ${fuzzy}`);
});
