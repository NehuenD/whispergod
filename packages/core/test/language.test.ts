import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  baseLanguage,
  defaultLocaleFor,
  isMultilingualModel,
  normalizeLanguage,
  resolveEffectiveLanguage,
} from '../src/language.js';

test('baseLanguage reduces a BCP-47 code to its base subtag', () => {
  assert.equal(baseLanguage('es-419'), 'es');
  assert.equal(baseLanguage('en-US'), 'en');
  assert.equal(baseLanguage('ES'), 'es');
  assert.equal(baseLanguage('  es-MX  '), 'es');
  assert.equal(baseLanguage(''), '');
  assert.equal(baseLanguage(null), '');
  assert.equal(baseLanguage(undefined), '');
});

test('normalizeLanguage maps full names and codes to ISO 639-1', () => {
  assert.equal(normalizeLanguage('english'), 'en');
  assert.equal(normalizeLanguage('Spanish'), 'es');
  assert.equal(normalizeLanguage('es-MX'), 'es');
  assert.equal(normalizeLanguage('PORTUGUESE'), 'pt');
  assert.equal(normalizeLanguage('norwegian'), 'no');
  assert.equal(normalizeLanguage('ukrainian'), 'uk');
  assert.equal(normalizeLanguage('cantonese'), 'yue');
  assert.equal(normalizeLanguage(''), '');
  assert.equal(normalizeLanguage(null), '');
});

test('normalizeLanguage rejects non-languages and unrecognized names', () => {
  assert.equal(normalizeLanguage('auto'), '');
  assert.equal(normalizeLanguage('none'), '');
  assert.equal(normalizeLanguage('unknown'), '');
  assert.equal(normalizeLanguage('klingon'), '');
  assert.equal(normalizeLanguage('not a language'), '');
});

test('defaultLocaleFor returns a locale for known languages, else empty', () => {
  assert.equal(defaultLocaleFor('en'), 'en-US');
  assert.equal(defaultLocaleFor('es'), 'es-419');
  assert.equal(defaultLocaleFor('es-ES'), 'es-419');
  assert.equal(defaultLocaleFor('pt-BR'), 'pt-BR');
  assert.equal(defaultLocaleFor('xx'), '');
  assert.equal(defaultLocaleFor('auto'), '');
  assert.equal(defaultLocaleFor(''), '');
});

test('isMultilingualModel flags English-only models (incl. quantized + distil)', () => {
  assert.equal(isMultilingualModel('C:\\models\\ggml-base.en.bin'), false);
  assert.equal(isMultilingualModel('/models/ggml-tiny.en.gguf'), false);
  assert.equal(isMultilingualModel('/models/ggml-base.en-q5_1.bin'), false);
  assert.equal(isMultilingualModel('C:\\models\\ggml-base.EN.BIN'), false);
  assert.equal(isMultilingualModel('/models/ggml-distil-large-v3.bin'), false);
  assert.equal(isMultilingualModel('/models/distil-whisper-large-v3-en.bin'), false);
  assert.equal(isMultilingualModel('C:\\models\\ggml-large-v3-turbo.bin'), true);
  assert.equal(isMultilingualModel('ggml-small.bin'), true);
  assert.equal(isMultilingualModel(''), true);
  assert.equal(isMultilingualModel(null), true);
});

test('resolveEffectiveLanguage prefers detected, then configured, then en', () => {
  assert.equal(resolveEffectiveLanguage('auto', 'es'), 'es');
  assert.equal(resolveEffectiveLanguage('auto', 'spanish'), 'es');
  assert.equal(resolveEffectiveLanguage('es', 'en'), 'en');
  assert.equal(resolveEffectiveLanguage('es', null), 'es');
  assert.equal(resolveEffectiveLanguage('auto', null), 'en');
  assert.equal(resolveEffectiveLanguage('', ''), 'en');
  assert.equal(resolveEffectiveLanguage(undefined, undefined), 'en');
});

test('resolveEffectiveLanguage never returns "auto" or a bogus token', () => {
  assert.equal(resolveEffectiveLanguage('auto', 'auto'), 'en');
  assert.equal(resolveEffectiveLanguage('auto', 'unknown'), 'en');
  assert.equal(resolveEffectiveLanguage('auto', 'klingon'), 'en');
  assert.equal(resolveEffectiveLanguage('auto', ''), 'en');
});
