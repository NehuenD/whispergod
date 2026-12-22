import { levenshtein } from './distance.js';

/** Remove combining diacritics after NFD decomposition, returning NFC text. */
export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/\p{M}+/gu, '').normalize('NFC');
}

/**
 * Compact bilingual (English + Spanish) phonetic key.
 *
 * Designed for catching ASR mishearings like:
 * - "Pydpy" -> "PewDiePie" (`PTP` == `PTP`)
 * - "Audios" -> "Odysseus" (`ATS` == `ATS`)
 * - "Quen" -> "Qwen" (`KN` == `KN`)
 */
export function phoneticKey(word: string): string {
  const clean = stripAccents(word)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!clean) return '';

  let s = clean
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'k')
    .replace(/ch/g, 'X')
    .replace(/sh/g, 'X')
    .replace(/th/g, 'T')
    .replace(/ll/g, 'y')
    .replace(/g([ei])/g, 'h$1')
    .replace(/c([ei])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/j/g, 'h')
    .replace(/w/g, 'u')
    .replace(/x/g, 'ks');

  // Keep an initial vowel class ('A') so vowel-initial words align cleanly.
  const first = s[0]!;
  const isInitVowel = 'aeiouy'.includes(first);

  let out = isInitVowel ? 'A' : '';
  let i = isInitVowel ? 1 : 0;

  while (i < s.length) {
    const ch = s[i]!;
    if ('aeiouy'.includes(ch) || ch === 'h') {
      i++;
      continue;
    }
    const mapped =
      ch === 'd'
        ? 't'
        : ch === 'g'
          ? 'k'
          : ch === 'q'
            ? 'k'
            : ch === 'X' || ch === 'T'
              ? ch.toLowerCase()
              : ch.toUpperCase();
    if (out.length === 0 || out[out.length - 1] !== mapped.toUpperCase()) {
      out += mapped.toUpperCase();
    }
    i++;
  }

  return out;
}

/** Consonant skeleton (letters minus vowels and semi-vowels, collapsed). */
export function consonantSkeleton(word: string): string {
  const clean = stripAccents(word)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/[aeiouyhwy]/g, '')
    .replace(/v/g, 'b')
    .replace(/z/g, 's')
    .replace(/c([ei])/g, 's$1')
    .replace(/c/g, 'k');

  let out = '';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (out.length === 0 || out[out.length - 1] !== ch) out += ch;
  }
  return out;
}

/**
 * True when two terms sound alike enough to represent a transcription garble
 * of a proper noun or domain word rather than an unrelated rewrite.
 */
export function isPhoneticallyClose(a: string, b: string): boolean {
  const pkA = phoneticKey(a);
  const pkB = phoneticKey(b);
  if (pkA.length >= 2 && pkA === pkB) return true;

  if (pkA.length >= 3 && pkB.length >= 3 && pkA[0] === pkB[0] && levenshtein(pkA, pkB) <= 1) {
    return true;
  }

  const skA = consonantSkeleton(a);
  const skB = consonantSkeleton(b);
  return skA.length >= 3 && skA === skB;
}
