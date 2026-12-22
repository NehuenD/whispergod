/**
 * Text-distance primitives used to measure how far a user's edit drifted from
 * what was dictated.
 *
 * The native helper computes the same normalized distance (C#) so the
 * observation loop can measure without a round trip; this module mirrors that
 * logic for tests and for the app-side fallback path.
 */

/** Levenshtein edit distance between two strings. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  let prev = new Array<number>(m + 1);
  let curr = new Array<number>(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;

  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[m] ?? 0;
}

/** Length of the shared leading run of two strings. */
export function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Length of the shared trailing run of two strings, capped at `max`. */
export function commonSuffixLength(a: string, b: string, max = Infinity): number {
  const n = Math.min(a.length, b.length, max);
  let i = 0;
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * Normalized edit distance in [0, 1] between the dictated text and the field's
 * current contents, with a shared prefix/suffix stripped so only the edited
 * region is measured. The denominator is the longer of the two full texts, so
 * appending to the field cannot push the value above 1.
 *
 * If the field simply grew around the intact dictated text (e.g. it was pasted
 * into a populated field), the distance is 0.
 */
export function editDistanceToDictated(dictated: string, current: string): number {
  const a = dictated.normalize('NFC');
  const b = current.normalize('NFC');
  if (!a && !b) return 0;
  if (b.includes(a)) return 0;
  const pre = commonPrefixLength(a, b);
  const suffixCap = Math.max(0, Math.min(a.length, b.length) - pre);
  const suf = commonSuffixLength(a, b, suffixCap);
  const mid = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  return levenshtein(mid, midB) / Math.max(1, a.length, b.length);
}
