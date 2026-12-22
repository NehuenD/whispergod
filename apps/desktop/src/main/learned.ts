import {
  baseLanguage,
  classifyObservedCollision,
  dictionaryKey,
  newId,
  selectDictionary,
  vocabularyOf,
  type DictionaryEntry,
  type LearnedPair,
} from '@whispergod/core';
import type { Db } from './db.js';

/** Records a dictionary audit event (wired to the app's audit logger). */
export type AuditFn = (detail: string, metadata?: Record<string, unknown>) => void;

export interface LearnContext {
  app?: string | null;
  language?: string | null;
}

export interface PersistLearnedResult {
  created: DictionaryEntry[];
  updated: DictionaryEntry[];
}

const WORD_SCAN_RE = /[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*/gu;
const MAX_NGRAM = 4;

/**
 * Persist learned vocabulary entries inside a single IMMEDIATE transaction.
 *
 * - A new term is inserted as a learned vocabulary entry (source `'learned'`,
 *   `replacement: null`, `observedSource` = what was misheard) starting at
 *   `frequencyUsed = 1` and `lastUsed = now`.
 * - Option A collision guard: when `observedSource` is a common everyday word
 *   in English/Spanish, post-ASR deterministic rewriting is scoped to the
 *   originating app and/or dictation language until confirmed a second time.
 * - A term that already exists as a learned entry bumps usage & promotes scope.
 * - Snippets and manual/default entries are never overwritten.
 */
export function persistLearnedPairs(
  db: Db,
  pairs: LearnedPair[],
  audit: AuditFn,
  context?: LearnContext,
): PersistLearnedResult {
  if (pairs.length === 0) return { created: [], updated: [] };

  const now = new Date().toISOString();
  const app = context?.app?.trim() || null;
  const lang = baseLanguage(context?.language ?? '') || null;

  const entries: DictionaryEntry[] = pairs.map((pair) => {
    const collision = classifyObservedCollision(pair.observedSource, lang ?? undefined);
    let rewriteMode: DictionaryEntry['rewriteMode'] = 'global';
    let rewriteApp: string | null = null;
    let rewriteLanguage: string | null = null;

    if (collision === 'other-language' && lang) {
      rewriteMode = 'scoped';
      rewriteLanguage = lang;
    } else if (collision === 'same-language') {
      if (app || lang) {
        rewriteMode = 'scoped';
        rewriteApp = app;
        rewriteLanguage = lang;
      } else {
        rewriteMode = 'off';
      }
    }

    return {
      id: newId(),
      phrase: pair.phrase,
      replacement: null,
      observedSource: pair.observedSource,
      isSnippet: false,
      isStarred: false,
      manualEntry: false,
      source: 'learned',
      frequencyUsed: 1,
      lastUsed: now,
      rewriteMode,
      rewriteApp,
      rewriteLanguage,
      createdAt: now,
      modifiedAt: now,
    };
  });

  const result = db.insertLearnedBatch(entries);
  for (const entry of result.created) {
    audit(entry.phrase, {
      source: 'learned',
      observedSource: entry.observedSource,
      rewriteMode: entry.rewriteMode ?? 'global',
      ...(entry.rewriteApp ? { rewriteApp: entry.rewriteApp } : {}),
      ...(entry.rewriteLanguage ? { rewriteLanguage: entry.rewriteLanguage } : {}),
    });
  }
  return result;
}

/**
 * Bump `frequencyUsed` and `lastUsed` on existing dictionary terms that appear
 * in an anchored final `editedText`. Skips snippets and caps each entry to +1
 * increment per dictation.
 */
export function bumpExistingDictionaryUsage(
  db: Db,
  editedText: string,
  excludeIds?: ReadonlySet<string>,
): number {
  const trimmed = editedText.trim();
  if (!trimmed) return 0;

  const dictionary = selectDictionary(db.listDictionary()).filter((d) => !d.isSnippet);
  if (dictionary.length === 0) return 0;

  const tokens = trimmed.match(WORD_SCAN_RE);
  if (!tokens || tokens.length === 0) return 0;

  // Build normalized 1..MAX_NGRAM phrase keys present in `editedText` once.
  const keysInText = new Set<string>();
  const normTokens = tokens.map((t) => dictionaryKey(t));
  for (let i = 0; i < normTokens.length; i++) {
    let combined = '';
    for (let n = 0; n < MAX_NGRAM && i + n < normTokens.length; n++) {
      const tok = normTokens[i + n];
      if (!tok) break;
      combined += tok;
      keysInText.add(combined);
    }
  }

  const matchedIds: string[] = [];
  for (const entry of dictionary) {
    if (excludeIds?.has(entry.id)) continue;
    const vocabKey = dictionaryKey(vocabularyOf(entry));
    if (vocabKey && keysInText.has(vocabKey)) {
      matchedIds.push(entry.id);
    }
  }
  if (matchedIds.length === 0) return 0;
  return db.bumpDictionaryUsage(matchedIds, new Date().toISOString());
}
