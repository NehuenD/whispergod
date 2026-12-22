import type { DictionaryEntry } from './types.js';
import { baseLanguage } from './language.js';

/**
 * Count words for quota/statistics purposes.
 *
 * Whitespace-separated tokens are the default, but CJK scripts do not use
 * spaces, so a whole sentence would otherwise count as one word (and bypass the
 * weekly word quota). We therefore also count CJK script characters and take
 * the larger of the two counts.
 */
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_WS_RUN_RE = /\S+/g;

export function countWords(text: string): number {
  const len = text.length;
  if (len === 0) return 0;

  let spaced = 0;
  let inWord = false;
  let hasHighChar = false;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c >= 128) {
      hasHighChar = true;
      break;
    }
    const ws = c === 32 || (c >= 9 && c <= 13);
    if (ws) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      spaced++;
    }
  }
  if (!hasHighChar) return spaced;

  let reSpaced = 0;
  NON_WS_RUN_RE.lastIndex = 0;
  while (NON_WS_RUN_RE.test(text)) reSpaced++;

  let cjk = 0;
  CJK_CHAR_RE.lastIndex = 0;
  while (CJK_CHAR_RE.test(text)) cjk++;

  return Math.max(reSpaced, cjk);
}

/**
 * Apply regular dictionary replacements (non-snippet entries only).
 *
 * Every active regular entry has its phrase replaced with the written form,
 * mirroring the original casing. Snippet entries are ignored here and are
 * handled by `applySnippets`.
 *
 * Vocabulary-only entries (no replacement, e.g. a bare word like "Qwen") are
 * skipped: they exist to bias recognition, not to rewrite anything, so they
 * must not inflate the replacement count.
 *
 * All phrases are matched in a single pass over the frozen input, so the
 * output of one replacement is never re-scanned by another entry. Anchoring
 * uses Unicode-aware lookarounds (letters, digits, and combining marks) so
 * phrases such as "c++", ".net", "c#" and "'cause" match at non-word edges
 * while "cat" never rewrites "concatenate" or the combining-mark form
 * "cafe\u0301".
 */
export function applyDictionary(
  text: string,
  entries: DictionaryEntry[],
): { text: string; replacements: number } {
  if (!text || entries.length === 0) return { text, replacements: 0 };
  const active: Array<{ phrase: string; replacement: string; isSnippet: boolean }> = [];
  for (let i = 0; i < entries.length; i++) {
    const target = rewriteTarget(entries[i]!);
    if (target !== null && !target.isSnippet) active.push(target);
  }
  if (active.length === 0) return { text, replacements: 0 };
  active.sort((a, b) => b.phrase.length - a.phrase.length);

  // First entry wins per phrase; active is already longest-phrase-first.
  const byPhrase = new Map<string, { phrase: string; replacement: string }>();
  const patternParts: string[] = [];
  for (let i = 0; i < active.length; i++) {
    const entry = active[i]!;
    const key = phraseKey(entry.phrase);
    if (!byPhrase.has(key)) {
      byPhrase.set(key, entry);
      patternParts.push(phrasePattern(entry.phrase));
    }
  }

  const pattern = new RegExp(WORD_BOUNDARY_SOURCE.replace('$PHRASES', patternParts.join('|')), 'giu');

  let replacements = 0;
  const result = text.replace(pattern, (match) => {
    const entry = byPhrase.get(phraseKey(match));
    if (!entry) return match;
    replacements += 1;
    return matchReplacementCasing(entry.replacement, match);
  });

  return { text: result, replacements };
}

/**
 * Expand snippet phrases verbatim.
 *
 * Like {@link applyDictionary}, all snippets are matched in a single pass over
 * the frozen input, so a snippet whose replacement text matches a later
 * snippet's phrase is not expanded again (no cascading replacements).
 */
export function applySnippets(
  text: string,
  entries: DictionaryEntry[],
): { text: string; replacements: number } {
  if (!text || entries.length === 0) return { text, replacements: 0 };
  const snippets: DictionaryEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.isSnippet && e.replacement != null && e.phrase.trim().length > 0) snippets.push(e);
  }
  if (snippets.length === 0) return { text, replacements: 0 };
  snippets.sort((a, b) => b.phrase.length - a.phrase.length);

  const byPhrase = new Map<string, DictionaryEntry>();
  const patternParts: string[] = [];
  for (let i = 0; i < snippets.length; i++) {
    const entry = snippets[i]!;
    const key = phraseKey(entry.phrase);
    if (!byPhrase.has(key)) {
      byPhrase.set(key, entry);
      patternParts.push(phrasePattern(entry.phrase));
    }
  }

  const pattern = new RegExp(WORD_BOUNDARY_SOURCE.replace('$PHRASES', patternParts.join('|')), 'giu');

  let replacements = 0;
  const result = text.replace(pattern, (match) => {
    const entry = byPhrase.get(phraseKey(match));
    if (!entry) return match;
    replacements += 1;
    return entry.replacement ?? '';
  });

  return { text: result, replacements };
}

/** What a vocabulary pass should apply. */
export interface VocabularyOptions {
  /** Apply the dictionary corrections. Default true. */
  dictionary?: boolean;
  /** Apply the snippet expansions. Default true. */
  snippets?: boolean;
  /**
   * Texts a dictionary entry must not rewrite: the text of a snippet
   * expansion the user wrote themselves.
   */
  protected?: string[];
  /** Active foreground app name, used to scope common-word learned rewrites. */
  app?: string | null;
  /** Resolved dictation base language (e.g. 'en' or 'es'), used to scope learned rewrites. */
  language?: string | null;
}

/**
 * The phrase an entry rewrites, and the text it rewrites it to.
 *
 * A manual entry stores the phrase to look for and the written form to put
 * there. A **learned** entry is the other way round: it stores the correct
 * form as its phrase and the misheard form as `observedSource`, because it
 * was learned from a correction - "when I hear this, write that". Applying
 * it means rewriting the misheard form, which is why a learned entry with no
 * `replacement` still rewrites text.
 *
 * A vocabulary-only entry (a bare word like "Qwen" with nothing to learn
 * from) rewrites nothing: it exists to bias recognition.
 */
function rewriteTarget(
  entry: DictionaryEntry,
  options?: VocabularyOptions,
): { phrase: string; replacement: string; isSnippet: boolean } | null {
  const phrase = entry.phrase.trim();
  if (!phrase) return null;
  if (entry.isSnippet) {
    const replacement = (entry.replacement ?? '').trim();
    return replacement ? { phrase, replacement, isSnippet: true } : null;
  }
  const replacement = (entry.replacement ?? '').trim();
  if (replacement) return { phrase, replacement, isSnippet: false };
  if (entry.source === 'learned') {
    if (entry.rewriteMode === 'off') return null;
    if (entry.rewriteMode === 'scoped') {
      if (entry.rewriteApp) {
        const currentApp = (options?.app ?? '').trim().toLowerCase();
        if (!currentApp || currentApp !== entry.rewriteApp.trim().toLowerCase()) return null;
      }
      if (entry.rewriteLanguage) {
        const currentLang = baseLanguage(options?.language ?? '');
        const scopedLang = baseLanguage(entry.rewriteLanguage);
        if (!currentLang || currentLang !== scopedLang) return null;
      }
    }
    const heard = (entry.observedSource ?? '').trim();
    if (heard) return { phrase: heard, replacement: phrase, isSnippet: false };
  }
  return null;
}

/**
 * Apply dictionary corrections and snippet expansions in a single pass.
 *
 * Applying them one after the other let the dictionary pass rewrite text that
 * a snippet had just expanded, silently mutating content the user authored
 * (a signature, a boilerplate paragraph). One pass over the frozen input means
 * an expansion is inserted verbatim and is never re-scanned, and the output of
 * one replacement is never rescanned by another entry.
 *
 * A learned entry rewrites the misheard form it was learned from, so a
 * correction the user made once keeps applying. A dictionary entry with no
 * written form (a bare vocabulary word like "Qwen") is skipped: it exists to
 * bias recognition, not to rewrite anything, so it must not inflate the
 * replacement count. When a phrase is both a snippet and a dictionary entry
 * the snippet wins — the expansion is the user's own text.
 */
export function applyVocabulary(
  text: string,
  entries: DictionaryEntry[],
  options: VocabularyOptions = {},
): { text: string; replacements: number; appliedSnippets: string[] } {
  if (!text || entries.length === 0) return { text, replacements: 0, appliedSnippets: [] };
  const dictionaryAllowed = options.dictionary !== false;
  const snippetsAllowed = options.snippets !== false;
  if (!dictionaryAllowed && !snippetsAllowed) return { text, replacements: 0, appliedSnippets: [] };

  const protectedTexts: string[] = [];
  if (options.protected) {
    for (let i = 0; i < options.protected.length; i++) {
      const lower = options.protected[i]!.toLowerCase();
      if (lower.length > 0) protectedTexts.push(lower);
    }
  }

  const active: Array<{ phrase: string; replacement: string; isSnippet: boolean }> = [];
  for (let i = 0; i < entries.length; i++) {
    const raw = rewriteTarget(entries[i]!, options);
    if (raw === null) continue;
    if (raw.isSnippet ? !snippetsAllowed : !dictionaryAllowed) continue;
    const phrase = raw.phrase.trim();
    if (phrase.length === 0) continue;
    // A snippet expands to its replacement verbatim; a dictionary entry needs
    // a written form to rewrite the phrase with.
    const replacement = raw.isSnippet ? raw.replacement : raw.replacement.trim();
    if (!raw.isSnippet && replacement.length === 0) continue;
    if (!raw.isSnippet && protectedTexts.length > 0) {
      const lowerPhrase = phrase.toLowerCase();
      let isProtected = false;
      for (let p = 0; p < protectedTexts.length; p++) {
        if (protectedTexts[p]!.includes(lowerPhrase)) {
          isProtected = true;
          break;
        }
      }
      if (isProtected) continue;
    }
    active.push({ phrase, replacement, isSnippet: raw.isSnippet });
  }

  if (active.length === 0) return { text, replacements: 0, appliedSnippets: [] };
  active.sort((a, b) => b.phrase.length - a.phrase.length);

  // First entry wins per phrase; a snippet wins over a dictionary entry.
  const byPhrase = new Map<string, { phrase: string; replacement: string; isSnippet: boolean }>();
  for (let i = 0; i < active.length; i++) {
    const item = active[i]!;
    const key = phraseKey(item.phrase);
    const current = byPhrase.get(key);
    if (!current || (item.isSnippet && !current.isSnippet)) byPhrase.set(key, item);
  }

  const patternParts: string[] = [];
  for (const item of byPhrase.values()) patternParts.push(phrasePattern(item.phrase));
  const pattern = new RegExp(WORD_BOUNDARY_SOURCE.replace('$PHRASES', patternParts.join('|')), 'giu');

  let replacements = 0;
  const appliedSnippets: string[] = [];
  const result = text.replace(pattern, (match) => {
    const item = byPhrase.get(phraseKey(match));
    if (!item) return match;
    replacements += 1;
    const target = item.replacement ?? '';
    // A snippet expansion is user-authored text: insert it verbatim.
    if (item.isSnippet) {
      appliedSnippets.push(target);
      return target;
    }
    return matchReplacementCasing(target, match);
  });

  return { text: result, replacements, appliedSnippets };
}

/**
 * Word-boundary anchored alternation. The lookarounds treat letters, digits,
 * and combining marks as word characters so a bare stem never matches inside a
 * longer word (or inside a decomposed accented word). `$PHRASES` is replaced
 * with the joined, escaped alternatives.
 */
const WORD_BOUNDARY_SOURCE = '(?<![\\p{L}\\p{N}\\p{M}])(?:$PHRASES)(?![\\p{L}\\p{N}\\p{M}])';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a case/quote-insensitive pattern for one phrase. Straight and
 * typographic apostrophes are treated as equivalent so an entry written
 * `don't` still matches ASR output `don’t` (and vice versa).
 */
function phrasePattern(phrase: string): string {
  return escapeRegExp(phrase)
    .replace(/['\u2019]/g, "['\u2019]")
    .replace(/\s+/g, '\\s+');
}

/** Canonical lookup key: lowercase, normalize apostrophes and collapse spaces. */
function phraseKey(phrase: string): string {
  return phrase.toLowerCase().replace(/\u2019/g, "'").replace(/\s+/g, ' ');
}

function matchReplacementCasing(replacement: string, matched: string): string {
  const letters = matched.replace(/[^\p{L}]/gu, '');
  if (!letters) return replacement;

  const chars = Array.from(letters);
  const first = chars[0];
  const rest = chars.slice(1).join('');

  // ALL UPPER (more than one letter, and genuinely cased) → shout the replacement.
  if (
    chars.length > 1 &&
    letters === letters.toUpperCase() &&
    letters !== letters.toLowerCase()
  ) {
    return replacement.toUpperCase();
  }

  // Capitalized (first upper, rest lower) + all-lowercase replacement → capitalize.
  const isCapitalized =
    first !== undefined &&
    first === first.toUpperCase() &&
    first !== first.toLowerCase() &&
    rest === rest.toLowerCase();
  if (isCapitalized && replacement === replacement.toLowerCase()) {
    const target = Array.from(replacement);
    return (target[0]?.toUpperCase() ?? '') + target.slice(1).join('');
  }

  // Otherwise leave the replacement exactly as authored (e.g. "iPhone").
  return replacement;
}
