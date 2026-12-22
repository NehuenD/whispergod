import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectDictionary } from '../src/dictionary.js';
import type { DictionaryEntry } from '../src/types.js';

function entry(partial: Partial<DictionaryEntry> & { phrase: string }): DictionaryEntry {
  return {
    id: partial.id ?? partial.phrase,
    phrase: partial.phrase,
    replacement: partial.replacement === undefined ? null : partial.replacement,
    isSnippet: partial.isSnippet ?? false,
    isStarred: partial.isStarred ?? false,
    manualEntry: true,
    source: partial.source ?? 'manual',
    frequencyUsed: partial.frequencyUsed ?? 0,
    createdAt: '',
    modifiedAt: '',
  };
}

test('selectDictionary keeps every entry: a local product has one user', () => {
  const entries = [
    entry({ id: 'p', phrase: 'personal' }),
    entry({ id: 'q', phrase: 'other' }),
  ];
  assert.deepEqual(
    selectDictionary(entries)
      .map((e) => e.id)
      .sort(),
    ['p', 'q'],
  );
});

test('selectDictionary collapses duplicate phrases, case-insensitively', () => {
  const entries = [
    entry({ id: 'a', phrase: 'k8s' }),
    entry({ id: 'b', phrase: 'K8S' }),
  ];
  const out = selectDictionary(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.id, 'a');
});

test('selectDictionary drops entries with a blank phrase', () => {
  const entries = [entry({ id: 'blank', phrase: '   ' }), entry({ id: 'ok', phrase: 'k8s' })];
  assert.deepEqual(
    selectDictionary(entries).map((e) => e.id),
    ['ok'],
  );
});

test('selectDictionary returns an empty list for no entries', () => {
  assert.deepEqual(selectDictionary([]), []);
});
