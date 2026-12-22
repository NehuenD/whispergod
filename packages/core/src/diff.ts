// ---------------------------------------------------------------------------
// Alignment primitives shared by the edit vector + candidate extraction
// ---------------------------------------------------------------------------

/**
 * Edit-vector label for one aligned token.
 * `M` match · `S` substitution · `I` insert · `D` delete · `C` casing.
 */
export type EditLabel = 'M' | 'S' | 'I' | 'D' | 'C';

export interface EditVector {
  word_edits: EditLabel[];
  punctuation_edits: EditLabel[];
}

const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*/gu;
const PUNCT_RE = /[^\p{L}\p{M}\p{N}\s]+/gu;

/** Canonicalize to NFC so precomposed and decomposed forms compare equal. */
function nfc(text: string): string {
  return text.normalize('NFC');
}

/** Max words in a single replaced run that can be paired into a candidate. */
const MAX_RUN = 4;
const POSSESSIVE_FRAGMENT_RE = /^['\u2019](?:s|t|ll|ve|re|d|m)$/i;
const POSSESSIVE_SUFFIX_RE = /['\u2019]s$/i;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function stripPossessive(s: string): string {
  return s.replace(POSSESSIVE_SUFFIX_RE, '');
}

function compactLower(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/[\s'’\-_]+/g, '');
}

function isAcceptableCandidate(phrase: string, observedSource: string): boolean {
  if (!phrase || !observedSource) return false;
  if (phrase.toLowerCase() === observedSource.toLowerCase()) return false;
  if (POSSESSIVE_FRAGMENT_RE.test(phrase) || POSSESSIVE_FRAGMENT_RE.test(observedSource)) return false;
  if (stripPossessive(phrase).toLowerCase() === stripPossessive(observedSource).toLowerCase()) return false;
  if (CJK_RE.test(phrase) && !/[A-Za-z0-9]/.test(phrase) && Array.from(phrase).length <= 2) return false;
  return true;
}

function looksLikeCompoundSplit(singleHeard: string, inserted: string[]): boolean {
  const joined = compactLower(inserted.join(''));
  const heard = compactLower(singleHeard);
  if (!joined || !heard) return false;
  // Same compacted skeleton (e.g. "whispergod" -> "Whisper God").
  if (joined === heard) return true;
  // All inserted tokens capitalized / alphanumeric (e.g. "Kubernetes Operator", "Claude Code").
  if (inserted.every((t) => /^[\p{Lu}\d]/u.test(t))) return true;
  // If second token appends clearly after heard's length and is lowercase continuation, it's not a split.
  const tail = inserted[inserted.length - 1] ?? '';
  if (/^[\p{Ll}]+$/u.test(tail) && !heard.includes(tail.toLowerCase().slice(0, 2))) {
    return false;
  }
  return true;
}

/** Word tokens (letters/digits with internal apostrophes or hyphens). */
function tokenizeWords(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

/** Punctuation/symbol tokens (runs of non-word, non-space characters). */
function tokenizePunct(text: string): string[] {
  return text.match(PUNCT_RE) ?? [];
}

/** True when two token lists have the same words (case-insensitively), any order. */
function isPermutation(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const word of a) {
    const key = word.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const word of b) {
    const key = word.toLowerCase();
    const remaining = counts.get(key);
    if (!remaining) return false;
    counts.set(key, remaining - 1);
  }
  return true;
}

interface Op {
  op: 'equal' | 'delete' | 'insert';
  a?: string;
  b?: string;
}

/**
 * LCS alignment of two token arrays. `key` normalizes a token for comparison
 * (e.g. lowercasing for case-insensitive word alignment). Falls back to a
 * whole-run replace for very long inputs to bound cost.
 */
function alignTokens(a: string[], b: string[], key: (s: string) => string): Op[] {
  const n = a.length;
  const m = b.length;
  if (n > 500 || m > 500) {
    const ops: Op[] = [];
    for (const x of a) ops.push({ op: 'delete', a: x });
    for (const x of b) ops.push({ op: 'insert', b: x });
    return ops;
  }

  const ak = a.map(key);
  const bk = b.map(key);

  let prefix = 0;
  while (prefix < n && prefix < m && ak[prefix] === bk[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(n, m) - prefix;
  while (suffix < maxSuffix && ak[n - 1 - suffix] === bk[m - 1 - suffix]) suffix++;

  const rn = n - prefix - suffix;
  const rm = m - prefix - suffix;

  const ops: Op[] = [];
  for (let k = 0; k < prefix; k++) ops.push({ op: 'equal', a: a[k], b: b[k] });

  if (rn > 0 || rm > 0) {
    const stride = rm + 1;
    const dp = new Int32Array((rn + 1) * stride);
    for (let i = rn - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      const aki = ak[prefix + i];
      for (let j = rm - 1; j >= 0; j--) {
        dp[row + j] =
          aki === bk[prefix + j]
            ? dp[nextRow + j + 1]! + 1
            : Math.max(dp[nextRow + j]!, dp[row + j + 1]!);
      }
    }

    let i = 0;
    let j = 0;
    while (i < rn && j < rm) {
      if (ak[prefix + i] === bk[prefix + j]) {
        ops.push({ op: 'equal', a: a[prefix + i], b: b[prefix + j] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ op: 'delete', a: a[prefix + i] });
        i++;
      } else {
        ops.push({ op: 'insert', b: b[prefix + j] });
        j++;
      }
    }
    while (i < rn) ops.push({ op: 'delete', a: a[prefix + i++] });
    while (j < rm) ops.push({ op: 'insert', b: b[prefix + j++] });
  }

  for (let k = 0; k < suffix; k++) {
    const ia = n - suffix + k;
    const ib = m - suffix + k;
    ops.push({ op: 'equal', a: a[ia], b: b[ib] });
  }
  return ops;
}

/** Turn an alignment into per-token labels; replace runs pair positionally. */
function labelsFromOps(ops: Op[]): EditLabel[] {
  const labels: EditLabel[] = [];
  let i = 0;
  while (i < ops.length) {
    const op = ops[i]!;
    if (op.op === 'equal') {
      labels.push(op.a === op.b ? 'M' : 'C');
      i++;
      continue;
    }
    const deleted: string[] = [];
    const inserted: string[] = [];
    while (i < ops.length && ops[i]!.op !== 'equal') {
      const run = ops[i]!;
      if (run.op === 'delete') deleted.push(run.a!);
      else inserted.push(run.b!);
      i++;
    }
    const paired = Math.min(deleted.length, inserted.length);
    for (let k = 0; k < paired; k++) labels.push('S');
    for (let k = paired; k < deleted.length; k++) labels.push('D');
    for (let k = paired; k < inserted.length; k++) labels.push('I');
  }
  return labels;
}

/**
 * Per-token edit vector between the dictated and edited text. Words are aligned
 * case-insensitively (so a pure case change reads as `C`); punctuation is
 * aligned exactly and has its own parallel vector.
 */
export function editVector(dictated: string, edited: string): EditVector {
  const d = nfc(dictated);
  const e = nfc(edited);
  return {
    word_edits: labelsFromOps(alignTokens(tokenizeWords(d), tokenizeWords(e), (s) => s.toLowerCase())),
    punctuation_edits: labelsFromOps(alignTokens(tokenizePunct(d), tokenizePunct(e), (s) => s)),
  };
}

export interface WordCandidate {
  /** The corrected (final) word — the vocabulary term to learn. */
  phrase: string;
  /** What the ASR produced before the user fixed it. */
  observedSource: string;
}

/**
 * Extract correction candidates from a user edit across contiguous edit runs
 * up to {@link MAX_RUN} tokens.
 *
 * - Equal-length runs pair positionally (`k -> k`).
 * - Asymmetric non-empty runs (`2->1` merges like `"Make Day"` -> `"MayDay"`,
 *   `1->2` splits like `"whispergod"` -> `"Whisper God"`, or multi-word phrases)
 *   pair as phrase candidates; trailing continuation words after a single-word
 *   fix at end-of-text isolate just the corrected word.
 * - Pure insertions, pure deletions, reorders, casing-only changes, possessive
 *   fragments, and single/two-char CJK tokens are skipped.
 */
export function learnCandidates(dictated: string, edited: string): WordCandidate[] {
  const a = tokenizeWords(nfc(dictated));
  const b = tokenizeWords(nfc(edited));
  if (a.length === 0 || b.length === 0) return [];
  if (a.length > 500 || b.length > 500) return [];
  // A pure reorder (same words, different order) is a move, not a correction.
  // Pairing it positionally would emit contradictory pairs (e.g. cat→mat *and*
  // mat→cat), so skip it entirely.
  if (isPermutation(a, b)) return [];

  const ops = alignTokens(a, b, (s) => s.toLowerCase());
  const out: WordCandidate[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.op === 'equal') {
      i++;
      continue;
    }
    const deleted: string[] = [];
    const inserted: string[] = [];
    while (i < ops.length && ops[i]!.op !== 'equal') {
      const run = ops[i]!;
      if (run.op === 'delete') deleted.push(run.a!);
      else inserted.push(run.b!);
      i++;
    }
    if (deleted.length === 0 || inserted.length === 0) continue;
    if (deleted.length > MAX_RUN || inserted.length > MAX_RUN) continue;

    if (deleted.length === inserted.length) {
      for (let k = 0; k < deleted.length; k++) {
        const observedSource = deleted[k]!;
        const phrase = inserted[k]!;
        if (!isAcceptableCandidate(phrase, observedSource)) continue;
        out.push({ phrase, observedSource });
      }
    } else if (deleted.length === 1 && inserted.length >= 2) {
      const observedSource = deleted[0]!;
      const atTail = i >= ops.length;
      const phrase =
        atTail && !looksLikeCompoundSplit(observedSource, inserted)
          ? inserted[0]!
          : inserted.join(' ');
      if (isAcceptableCandidate(phrase, observedSource)) {
        out.push({ phrase, observedSource });
      }
    } else {
      const phrase = inserted.join(' ');
      const observedSource = deleted.join(' ');
      if (isAcceptableCandidate(phrase, observedSource)) {
        out.push({ phrase, observedSource });
      }
    }
  }
  return out;
}
