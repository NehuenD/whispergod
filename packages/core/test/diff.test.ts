import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editVector, learnCandidates } from '../src/diff.js';

// ---------------------------------------------------------------------------
// editVector
// ---------------------------------------------------------------------------

test('editVector labels a substitution between matched words', () => {
  assert.deepEqual(editVector('hello world', 'hello there'), {
    word_edits: ['M', 'S'],
    punctuation_edits: [],
  });
});

test('editVector reports a pure case change as C', () => {
  assert.deepEqual(editVector('Hello world', 'hello world').word_edits, ['C', 'M']);
});

test('editVector flags inserted and deleted words', () => {
  assert.deepEqual(editVector('hello', 'hello world').word_edits, ['M', 'I']);
  assert.deepEqual(editVector('hello world', 'hello').word_edits, ['M', 'D']);
});

test('editVector tracks punctuation in a parallel vector', () => {
  assert.deepEqual(editVector('hello', 'hello!'), {
    word_edits: ['M'],
    punctuation_edits: ['I'],
  });
});

test('editVector treats NFC and NFD forms as identical', () => {
  assert.deepEqual(editVector('r\u00e9sum\u00e9', 're\u0301sume\u0301').word_edits, ['M']);
});

// ---------------------------------------------------------------------------
// learnCandidates (vocabulary semantics: phrase = corrected, observedSource = heard)
// ---------------------------------------------------------------------------

test('learnCandidates pairs a misheard word with its correction', () => {
  assert.deepEqual(learnCandidates('send it to perro', 'send it to PR'), [
    { phrase: 'PR', observedSource: 'perro' },
  ]);
});

test('learnCandidates pairs a second correction', () => {
  assert.deepEqual(learnCandidates('open the MSP server', 'open the MCP server'), [
    { phrase: 'MCP', observedSource: 'MSP' },
  ]);
});

test('learnCandidates ignores a casing-only change', () => {
  assert.deepEqual(learnCandidates('send it to mark', 'send it to Mark'), []);
});

test('learnCandidates pairs a letters-only substitution', () => {
  assert.deepEqual(learnCandidates('send it to mark', 'send it to Marc'), [
    { phrase: 'Marc', observedSource: 'mark' },
  ]);
});

test('learnCandidates ignores a normalization-only difference', () => {
  assert.deepEqual(learnCandidates('caf\u00e9', 'cafe\u0301'), []);
});

test('learnCandidates ignores replace runs with unequal word counts', () => {
  assert.deepEqual(learnCandidates('go to the store', 'go to the big store'), []);
});

test('learnCandidates allows a four-word run but not five', () => {
  assert.equal(learnCandidates('aa bb cc dd', '11 22 33 44').length, 4);
  assert.deepEqual(learnCandidates('aa bb cc dd ee', '11 22 33 44 55'), []);
});

test('learnCandidates ignores a two-word equal-count reorder', () => {
  assert.deepEqual(learnCandidates('alpha bravo', 'bravo alpha'), []);
});

test('learnCandidates ignores a reorder anchored by a middle word', () => {
  // LCS anchors on "sat on", which would otherwise yield contradictory pairs.
  assert.deepEqual(learnCandidates('cat sat on mat', 'mat sat on cat'), []);
});

test('learnCandidates learns nothing from the long-input fallback', () => {
  const words = Array.from({ length: 600 }, (_, i) => `w${i}`);
  const corrected = words.slice();
  corrected[300] = 'changed';
  assert.deepEqual(learnCandidates(words.join(' '), corrected.join(' ')), []);
});

test('alignTokens prefix/suffix trimming preserves middle substitution and equal edges', () => {
  const pre = 'the quick brown fox';
  const suf = 'over the lazy dog';
  const v = editVector(`${pre} jumps ${suf}`, `${pre} leaps ${suf}`);
  assert.equal(v.word_edits.filter((x) => x === 'M').length, 8);
  assert.deepEqual(learnCandidates(`${pre} jumps ${suf}`, `${pre} leaps ${suf}`), [
    { phrase: 'leaps', observedSource: 'jumps' },
  ]);
});

test('learnCandidates pairs asymmetric splits/merges like compound words', () => {
  assert.deepEqual(learnCandidates('launch make day today', 'launch MayDay today'), [
    { phrase: 'MayDay', observedSource: 'make day' },
  ]);
  assert.deepEqual(learnCandidates('open whispergod now', 'open Whisper God now'), [
    { phrase: 'Whisper God', observedSource: 'whispergod' },
  ]);
});

test('learnCandidates isolates trailing correction followed by continuation words', () => {
  assert.deepEqual(learnCandidates('send it to perro', 'send it to PR now'), [
    { phrase: 'PR', observedSource: 'perro' },
  ]);
});

test('learnCandidates filters possessives and single-token CJK', () => {
  assert.deepEqual(learnCandidates("tell Mark", "tell Mark's"), []);
  assert.deepEqual(learnCandidates('say 猫', 'say 犬'), []);
});
