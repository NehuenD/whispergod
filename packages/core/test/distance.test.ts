import { test } from 'node:test';
import assert from 'node:assert/strict';
import { levenshtein, editDistanceToDictated } from '../src/distance.js';

test('levenshtein basic cases', () => {
  assert.equal(levenshtein('', ''), 0);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('cat', 'dog'), 3);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('abc', ''), 3);
});

test('editDistanceToDictated is 0 when the dictated text is intact', () => {
  assert.equal(editDistanceToDictated('hello', 'hello'), 0);
  assert.equal(editDistanceToDictated('hello', 'say hello now'), 0); // grew around it
});

test('editDistanceToDictated measures only the edited region', () => {
  const d = editDistanceToDictated('the cat sat', 'the dog sat');
  assert.ok(Math.abs(d - 3 / 11) < 1e-9, `got ${d}`);
});

test('editDistanceToDictated handles a deletion', () => {
  const d = editDistanceToDictated('hello world', 'hello');
  assert.ok(Math.abs(d - 6 / 11) < 1e-9, `got ${d}`); // removes " world"
});

test('editDistanceToDictated is empty-safe', () => {
  assert.equal(editDistanceToDictated('', ''), 0);
  assert.equal(editDistanceToDictated('', 'abc'), 0);
});

test('editDistanceToDictated treats NFC and NFD forms as identical', () => {
  assert.equal(editDistanceToDictated('caf\u00e9', 'cafe\u0301'), 0);
});

test('editDistanceToDictated stays within [0,1] even for appends', () => {
  const d = editDistanceToDictated('hello world', 'hello there this is a much longer replacement entirely');
  assert.ok(d >= 0 && d <= 1, `expected [0,1], got ${d}`);
});
