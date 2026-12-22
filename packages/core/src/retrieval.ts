import { vocabularyOf } from './dictionary.js';
import type { DictionaryEntry } from './types.js';

export interface RetrieveOptions {
  /** Maximum shortlist size. Default 20. */
  limit?: number;
  /** Minimum similarity (0..1) for an entry to be included. Default 0.55. */
  minScore?: number;
}

/**
 * Rank the dictionary against a single (mis)recognized span and return the best
 * candidates. Tiers, strongest first: exact → normalized → case-insensitive →
 * phonetic (Soundex) → fuzzy (Jaro-Winkler). Ties break on starred → frequency
 * → phrase, so a curated term outranks a frequently-used one.
 *
 * Each entry is scored by whichever of its written vocabulary
 * (`replacement || phrase`) or its spoken phrase is the closest match — so a
 * vocabulary entry `PR` is found from the misheard "perro", and a correction
 * `perro → PR` is found from either side.
 */
export function retrieveShortlist(
  span: string,
  entries: DictionaryEntry[],
  opts: RetrieveOptions = {},
): DictionaryEntry[] {
  const query = span.trim();
  if (!query) return [];
  const limit = opts.limit ?? 20;
  const minScore = opts.minScore ?? 0.55;
  const queryNorm = normalize(query);
  const querySdx = queryNorm ? soundex(queryNorm) : '';

  const scored: Array<{ entry: DictionaryEntry; score: number }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const score = entryScorePrecomputed(query, queryNorm, querySdx, entry);
    if (score >= minScore) scored.push({ entry, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.entry.isStarred) - Number(a.entry.isStarred) ||
      b.entry.frequencyUsed - a.entry.frequencyUsed ||
      a.entry.phrase.localeCompare(b.entry.phrase),
  );
  const outLen = Math.min(limit, scored.length);
  const out = new Array<DictionaryEntry>(outLen);
  for (let i = 0; i < outLen; i++) out[i] = scored[i]!.entry;
  return out;
}

function similarityWithPre(query: string, qNorm: string, qSdx: string, term: string): number {
  if (!query || !term) return 0;
  if (query === term) return 1;
  if (!qNorm) return 0;
  const t = normalize(term);
  if (!t) return 0;
  if (qNorm === t) return 0.97;
  if (qSdx && qSdx === soundex(t)) return 0.85;
  return jaroWinkler(qNorm, t) * 0.8;
}

function entryScorePrecomputed(span: string, qNorm: string, qSdx: string, entry: DictionaryEntry): number {
  const vocab = vocabularyOf(entry);
  let best = 0;
  if (vocab && vocab.trim()) {
    best = similarityWithPre(span, qNorm, qSdx, vocab);
  }
  const phrase = entry.phrase;
  if (phrase && phrase !== vocab && phrase.trim()) {
    const s = similarityWithPre(span, qNorm, qSdx, phrase);
    if (s > best) best = s;
  }
  return best;
}

/** Similarity of a query span to one term, tiered strongest-first. */
export function similarity(query: string, term: string): number {
  if (!query || !term) return 0;
  if (query === term) return 1;
  const q = normalize(query);
  const t = normalize(term);
  if (!q || !t) return 0;
  if (q === t) return 0.97;
  const qs = soundex(q);
  if (qs && qs === soundex(t)) return 0.85;
  return jaroWinkler(q, t) * 0.8;
}

/** Fold accents so "Muñoz" and "Munoz" compare equal; combine marks first. */
function stripMarks(s: string): string {
  return s.normalize('NFD').replace(/\p{M}+/gu, '');
}

/** Lowercase, fold diacritics, drop everything that is not a letter or digit. */
function normalize(s: string): string {
  return stripMarks(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const SOUNDEX_CODES: Record<string, string> = {
  B: '1', F: '1', P: '1', V: '1',
  C: '2', G: '2', J: '2', K: '2', Q: '2', S: '2', X: '2', Z: '2',
  D: '3', T: '3',
  L: '4',
  M: '5', N: '5',
  R: '6',
};

/**
 * Classic Soundex code (letter + three digits), or '' when the input has no
 * letters. Vowels (and Y) reset the previous code; H/W are transparent.
 */
export function soundex(word: string): string {
  const letters = stripMarks(word).toUpperCase().replace(/[^A-Z]/g, '');
  if (!letters) return '';
  const first = letters[0]!;
  let out = first;
  let last = SOUNDEX_CODES[first] ?? '';
  for (let i = 1; i < letters.length; i++) {
    const c = letters[i]!;
    if (c === 'H' || c === 'W') continue;
    const code = SOUNDEX_CODES[c] ?? '';
    if (code) {
      if (code !== last) {
        out += code;
        last = code;
      }
    } else {
      last = '';
    }
    if (out.length === 4) break;
  }
  return (out + '000').slice(0, 4);
}

/** Jaro similarity. */
function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;

  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const aMatch = new Uint8Array(la);
  const bMatch = new Uint8Array(lb);

  let matches = 0;
  for (let i = 0; i < la; i++) {
    const start = Math.max(0, i - window);
    const end = Math.min(i + window + 1, lb);
    for (let j = start; j < end; j++) {
      if (bMatch[j] || a[i] !== b[j]) continue;
      aMatch[i] = 1;
      bMatch[j] = 1;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  let k = 0;
  let transpositions = 0;
  for (let i = 0; i < la; i++) {
    if (!aMatch[i]) continue;
    while (!bMatch[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  const t = transpositions / 2;
  return (matches / la + matches / lb + (matches - t) / matches) / 3;
}

/** Jaro-Winkler similarity (boosts a shared up-to-4-char prefix). */
export function jaroWinkler(a: string, b: string): number {
  const j = jaro(a, b);
  if (j < 0.7) return j;
  const max = Math.min(4, a.length, b.length);
  let prefix = 0;
  while (prefix < max && a[prefix] === b[prefix]) prefix++;
  return j + prefix * 0.1 * (1 - j);
}
