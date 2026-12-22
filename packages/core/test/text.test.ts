import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDictionary, applySnippets, applyVocabulary } from '../src/text.js';
import { countWords } from '../src/text.js';
import { formatMention, splitMentions } from '../src/mentions.js';
import type { DictionaryEntry } from '../src/types.js';

function entry(partial: Partial<DictionaryEntry> & { phrase: string }): DictionaryEntry {
  return {
    id: partial.phrase,
    phrase: partial.phrase,
    replacement: partial.replacement ?? null,
    isSnippet: partial.isSnippet ?? false,
    isStarred: false,
    manualEntry: true,
    source: 'manual',
    frequencyUsed: 0,
    createdAt: '2026-01-01T00:00:00Z',
    modifiedAt: '2026-01-01T00:00:00Z',
  };
}

test('applyDictionary replaces whole words only', () => {
  const dict = [entry({ phrase: 'cat', replacement: 'dog' })];
  const { text } = applyDictionary('the cat sat; concatenate', dict);
  assert.equal(text, 'the dog sat; concatenate');
});

test('applyDictionary mirrors capitalization', () => {
  const dict = [entry({ phrase: 'alex', replacement: 'Alex' })];
  assert.equal(applyDictionary('Alex spoke', [entry({ phrase: 'alex', replacement: 'alex' })]).text, 'Alex spoke');
  assert.equal(applyDictionary('alex spoke', dict).text, 'Alex spoke');
});

test('applySnippets expands verbatim', () => {
  const dict = [entry({ phrase: 'my sig', replacement: 'Best,\nAlex', isSnippet: true })];
  const { text, replacements } = applySnippets('regards my sig', dict);
  assert.equal(text, 'regards Best,\nAlex');
  assert.equal(replacements, 1);
});

test('applyDictionary ignores vocabulary-only entries (no replacement)', () => {
  const dict = [entry({ phrase: 'Qwen' })];
  const { text, replacements } = applyDictionary('I use Qwen and qwen daily', dict);
  assert.equal(text, 'I use Qwen and qwen daily');
  assert.equal(replacements, 0);
});

test('a learned entry rewrites the misheard form it was learned from', () => {
  // A learned entry stores the correct form as its phrase and the misheard
  // form as `observedSource`: it was learned from a correction, so it has to
  // rewrite the mishearing.
  const learned = entry({ phrase: 'Qwen', replacement: null });
  learned.source = 'learned';
  learned.observedSource = 'Quen';
  const { text, replacements } = applyDictionary('I asked Quen about it', [learned]);
  assert.equal(text, 'I asked Qwen about it');
  assert.equal(replacements, 1);
});

test('applyVocabulary applies a learned correction too', () => {
  const learned = entry({ phrase: 'Qwen', replacement: null });
  learned.source = 'learned';
  learned.observedSource = 'Quen';
  const { text, replacements } = applyVocabulary('I asked Quen about it', [learned]);
  assert.equal(text, 'I asked Qwen about it');
  assert.equal(replacements, 1);
});

test('applyDictionary corrects a mishearing to the vocabulary word', () => {
  const dict = [entry({ phrase: 'Quen', replacement: 'Qwen' })];
  const { text, replacements } = applyDictionary('I asked Quen about it', dict);
  assert.equal(text, 'I asked Qwen about it');
  assert.equal(replacements, 1);
});

test('countWords ignores whitespace', () => {
  assert.equal(countWords('  '), 0);
  assert.equal(countWords('hello world'), 2);
});

test('countWords counts CJK characters as words (no spaces)', () => {
  assert.equal(countWords('你好世界'), 4);
  assert.equal(countWords('こんにちは'), 5);
  // A spaced sentence in a CJK script still counts its characters.
  assert.equal(countWords('你好 世界'), 4);
});

test('applySnippets does not re-scan its own output', () => {
  const dict = [
    entry({ phrase: 'hello world', replacement: 'hi', isSnippet: true }),
    entry({ phrase: 'hi', replacement: 'HELLO', isSnippet: true }),
  ];
  const { text, replacements } = applySnippets('hello world', dict);
  assert.equal(text, 'hi');
  assert.equal(replacements, 1);
});

test('applyDictionary treats a combining mark as part of the word', () => {
  // "cafe\u0301" is "café" in decomposed form; the accent must not create a word boundary.
  const dict = [entry({ phrase: 'cafe', replacement: 'CAFE' })];
  assert.equal(applyDictionary('cafe\u0301 and cafe', dict).replacements, 1);
});

test('applyDictionary matches straight and typographic apostrophes', () => {
  const dict = [entry({ phrase: "don't", replacement: 'do not' })];
  assert.equal(applyDictionary('I don\u2019t know', dict).text, 'I do not know');
  assert.equal(applyDictionary("I don't know", dict).text, 'I do not know');
});

test('applyVocabulary applies corrections and expansions in one pass', () => {
  const dict = [
    entry({ phrase: 'Quen', replacement: 'Qwen' }),
    entry({ phrase: 'my sig', replacement: 'Best,\nAlex', isSnippet: true }),
  ];
  const { text, replacements } = applyVocabulary('ask Quen, then my sig', dict);
  assert.equal(text, 'ask Qwen, then Best,\nAlex');
  assert.equal(replacements, 2);
});

test('applyVocabulary never rewrites a snippet expansion', () => {
  // The expansion is the user's own text: a dictionary entry that matches
  // inside it must not mutate it.
  const dict = [
    entry({ phrase: 'my intro', replacement: 'Hi, my team', isSnippet: true }),
    entry({ phrase: 'my team', replacement: 'our team' }),
  ];
  assert.equal(applyVocabulary('my intro', dict).text, 'Hi, my team');
  // The same entry outside the expansion is still corrected.
  assert.equal(applyVocabulary('my team', dict).text, 'our team');
});

test('applyVocabulary ignores vocabulary-only entries (no replacement)', () => {
  const dict = [entry({ phrase: 'Qwen' })];
  const { text, replacements } = applyVocabulary('I use Qwen daily', dict);
  assert.equal(text, 'I use Qwen daily');
  assert.equal(replacements, 0);
});

test('applyVocabulary mirrors capitalization for corrections', () => {
  const dict = [entry({ phrase: 'alex', replacement: 'alex' })];
  assert.equal(applyVocabulary('Alex spoke', dict).text, 'Alex spoke');
});

test('applyVocabulary prefers a snippet over a dictionary entry with the same phrase', () => {
  const dict = [
    entry({ phrase: 'btw', replacement: 'BTW' }),
    entry({ phrase: 'btw', replacement: 'by the way', isSnippet: true }),
  ];
  assert.equal(applyVocabulary('btw', dict).text, 'by the way');
});

test('applyVocabulary returns the text unchanged when there is nothing to apply', () => {
  assert.deepEqual(applyVocabulary('hello', []), { text: 'hello', replacements: 0, appliedSnippets: [] });
});

test('applyVocabulary can apply the snippets and the dictionary separately', () => {
  const dict = [
    entry({ phrase: 'teh', replacement: 'the' }),
    entry({ phrase: 'sig', replacement: 'Best regards,', isSnippet: true }),
  ];
  const snippetsOnly = applyVocabulary('teh sig', dict, { dictionary: false, snippets: true });
  assert.equal(snippetsOnly.text, 'teh Best regards,');
  assert.deepEqual(snippetsOnly.appliedSnippets, ['Best regards,']);
  const dictionaryOnly = applyVocabulary('teh sig', dict, { dictionary: true, snippets: false });
  assert.equal(dictionaryOnly.text, 'the sig');
});

test('a dictionary entry never rewrites the inside of a snippet expansion', () => {
  const dict = [
    entry({ phrase: 'regards', replacement: 'greetings' }),
    entry({ phrase: 'sig', replacement: 'Best regards,', isSnippet: true }),
  ];
  const applied = applyVocabulary('sig', dict, { protected: ['Best regards,'] });
  assert.equal(applied.text, 'Best regards,');
});

test('splitMentions separates the plain text from the mentions', () => {
  const parts = splitMentions('Ana will ship it and [[Ana]] will review, with [[Grace]] too.');
  assert.deepEqual(parts.map((p) => p.type), ['text', 'mention', 'text', 'mention', 'text']);
  assert.equal(parts[1]?.value, 'Ana');
  assert.equal(parts[3]?.value, 'Grace');
});

test('splitMentions returns the whole text when there is no mention', () => {
  assert.deepEqual(splitMentions('no mentions here'), [{ type: 'text', value: 'no mentions here' }]);
});

test('splitMentions ignores an unterminated mention', () => {
  assert.deepEqual(splitMentions('open [[Ana'), [{ type: 'text', value: 'open [[Ana' }]);
});

test('formatMention writes the token the model is asked for', () => {
  assert.equal(formatMention('Ana'), '[[Ana]]');
  assert.equal(splitMentions(`hi ${formatMention('Ana')}`)[1]?.value, 'Ana');
});

test('countWords handles ASCII runs, Unicode whitespace, and mixed CJK accurately', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('   \n\t\r  '), 0);
  assert.equal(countWords('  one\t\ttwo\nthree  '), 3);
  assert.equal(countWords('alpha\u00a0beta\u3000gamma'), 3);
  assert.equal(countWords('hi 你好世界 test'), 4);
});

test('applyVocabulary respects Option A rewriteMode scoping (app, language, off, and multi-word)', () => {
  const crossLang = entry({ phrase: 'PR', replacement: null });
  crossLang.source = 'learned';
  crossLang.observedSource = 'perro';
  crossLang.rewriteMode = 'scoped';
  crossLang.rewriteLanguage = 'en';

  // English dictation rewrites "perro" -> "PR"; Spanish keeps "perro" untouched.
  assert.equal(applyVocabulary('open the perro', [crossLang], { language: 'en' }).text, 'open the PR');
  assert.equal(applyVocabulary('saca al perro', [crossLang], { language: 'es' }).text, 'saca al perro');

  const appScoped = entry({ phrase: 'Odysseus', replacement: null });
  appScoped.source = 'learned';
  appScoped.observedSource = 'Audios';
  appScoped.rewriteMode = 'scoped';
  appScoped.rewriteApp = 'Cursor';
  appScoped.rewriteLanguage = 'en';

  assert.equal(
    applyVocabulary('read Audios now', [appScoped], { app: 'Cursor', language: 'en' }).text,
    'read Odysseus now',
  );
  assert.equal(
    applyVocabulary('read Audios now', [appScoped], { app: 'WhatsApp', language: 'en' }).text,
    'read Audios now',
  );

  const paused = { ...appScoped, rewriteMode: 'off' as const };
  assert.equal(
    applyVocabulary('read Audios now', [paused], { app: 'Cursor', language: 'en' }).text,
    'read Audios now',
  );

  const multiWord = entry({ phrase: 'MayDay', replacement: null });
  multiWord.source = 'learned';
  multiWord.observedSource = 'make day';
  multiWord.rewriteMode = 'global';
  assert.equal(applyVocabulary('trigger make day alert', [multiWord]).text, 'trigger MayDay alert');
});