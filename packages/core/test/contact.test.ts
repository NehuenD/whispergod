import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactVocabulary, normalizeAliases, type Contact } from '../src/contact.js';

test('normalizeAliases splits, trims and dedupes', () => {
  assert.deepEqual(normalizeAliases('Marc, mark\n  MARc , '), ['Marc', 'mark', 'MARc']);
});

test('normalizeAliases returns an empty list for blank input', () => {
  assert.deepEqual(normalizeAliases('  , \n '), []);
});

function contact(over: Partial<Contact>): Contact {
  return {
    id: over.id ?? 'c1',
    name: over.name ?? 'Marc',
    aliases: over.aliases ?? [],
    notes: over.notes ?? '',
    createdAt: '',
    modifiedAt: '',
  };
}

test('contactVocabulary contributes the name and every alias', () => {
  const out = contactVocabulary([contact({ name: 'Alex', aliases: ['Al', 'Lex'] })]);
  assert.deepEqual(out, ['Alex', 'Al', 'Lex']);
});

test('contactVocabulary drops blank terms and casing duplicates', () => {
  const out = contactVocabulary([
    contact({ id: 'a', name: 'Marc', aliases: ['mark', '  '] }),
    contact({ id: 'b', name: 'marc', aliases: [] }),
  ]);
  assert.deepEqual(out, ['Marc', 'mark']);
});

test('contactVocabulary returns an empty list when there are no contacts', () => {
  assert.deepEqual(contactVocabulary([]), []);
});
