export interface SearchDoc {
  id: string;
  kind: 'meeting' | 'note';
  title: string;
  text: string;
}

/** A document, tokenized and compressed once. */
export interface IndexedDoc extends SearchDoc {
  /** Legacy token list when constructed manually; `indexDocuments` uses compact TF arrays. */
  tokens?: string[];
  /** Sorted unique indexed terms (interned per batch). */
  tfTerms?: string[];
  /** Parallel term frequencies for `tfTerms`. */
  tfCounts?: Uint32Array;
}

export interface SearchHit {
  doc: SearchDoc;
  score: number;
  snippet: string;
  /**
   * Character offset in `doc.text` where the query's best match starts (0 when
   * no query token appears literally).
   *
   * "Best" is the rarest literal query token (lowest document frequency), so a
   * common word that also appears in the summary does not drag the window to the
   * head of a long document. Ties fall back to the earliest match.
   *
   * The snippet window starts a little before it; this is the match itself, so a
   * prompt can send a window *around the relevant sentence* instead of the head
   * of the document (see `docs/perf/findings-llm.md` L1).
   */
  snippetStart: number;
}

/**
 * How much of a document the snippet carries.
 *
 * The snippet used to be 240 characters, which was a fifth of a paragraph:
 * the model was asked to answer from a fragment of the document it was
 * supposed to read.
 */
export const SNIPPET_CHARS = 1200;

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'for', 'on', 'with', 'as', 'at', 'by', 'be', 'this',
  'that', 'from', 'are', 'was', 'were', 'i', 'you', 'we', 'they', 'he', 'she', 'my', 'our', 'your', 'me', 'us',
  'do', 'did', 'does', 'what', 'when', 'where', 'who', 'how', 'why', 'about', 'any', 'all', 'so', 'if', 'then',
]);

const TOKEN_RE = /[\p{L}\p{N}']+/gu;

function isKeepableToken(w: string): boolean {
  if (STOP.has(w)) return false;
  if (w.length > 1) return true;
  const code = w.charCodeAt(0);
  // Drop single ASCII letters (noise like "a"/"c") while keeping digits/CJK.
  return code < 97 || code > 122;
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(lower)) !== null) {
    const w = m[0];
    if (isKeepableToken(w)) out.push(w);
  }
  return out;
}

function accumulateTokens(text: string, counts: Map<string, number>, intern: Map<string, string>): void {
  const lower = text.toLowerCase();
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(lower)) !== null) {
    const raw = m[0];
    if (!isKeepableToken(raw)) continue;
    let term = intern.get(raw);
    if (term === undefined) {
      term = raw;
      intern.set(raw, raw);
    }
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A relevance excerpt plus where its match is in the source text. */
export interface SnippetResult {
  /** The excerpt, with the historical leading/trailing `…` markers. */
  snippet: string;
  /** Character offset in the source text where the best match starts. */
  snippetStart: number;
}

/** The first literal (case-insensitive) occurrence of a query token, or -1. */
function firstMatchIndex(text: string, token: string, compiled?: ReadonlyMap<string, RegExp>): number {
  const re = compiled?.get(token) ?? new RegExp(escapeRegExp(token), 'i');
  const match = re.exec(text);
  return match ? match.index : -1;
}

/**
 * Excerpt around the most *informative* occurrence of a query token.
 *
 * The offset returned is the match itself (not the start of the excerpt), which
 * is what the chat prompt windows around. The excerpt keeps its exact historical
 * shape, including the `…` markers.
 *
 * When document frequencies are supplied, the token with the **lowest document
 * frequency** (the rarest, highest-IDF one) wins: a long meeting's summary or
 * attendee list may mention a common query word ("ana", "launch") on page one,
 * while the rare token ("budget", a project code) marks where the answer really
 * is. With no frequencies (or on a tie) the earliest literal match is used, which
 * is the historical behaviour.
 */
export function makeSnippet(
  text: string,
  queryTokens: Set<string>,
  max = SNIPPET_CHARS,
  documentFrequency?: ReadonlyMap<string, number>,
  compiledPatterns?: ReadonlyMap<string, RegExp>,
): SnippetResult {
  let best = -1;
  let bestFrequency = Infinity;
  for (const token of queryTokens) {
    const index = firstMatchIndex(text, token, compiledPatterns);
    if (index < 0) continue;
    const frequency = documentFrequency?.get(token) ?? Infinity;
    const isBetter =
      frequency < bestFrequency ||
      (frequency === bestFrequency && (best < 0 || index < best));
    if (isBetter) {
      best = index;
      bestFrequency = frequency;
    }
  }
  if (best < 0) return { snippet: text.slice(0, max).trim(), snippetStart: 0 };
  const start = Math.max(0, best - 60);
  const end = start + max;
  return {
    snippet: `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`,
    snippetStart: best,
  };
}

function lookupTermFrequency(terms: string[], counts: Uint32Array, target: string): number {
  let lo = 0;
  let hi = terms.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const t = terms[mid]!;
    if (t === target) return counts[mid] ?? 0;
    if (t < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}

/**
 * Tokenize a corpus once.
 *
 * The corpus is every meeting transcript and every note, so tokenizing it per
 * question made each question cost the whole corpus.
 */
export function indexDocuments(docs: SearchDoc[]): IndexedDoc[] {
  const intern = new Map<string, string>();
  const scratch = new Map<string, number>();
  const out: IndexedDoc[] = new Array(docs.length);
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]!;
    scratch.clear();
    accumulateTokens(doc.title, scratch, intern);
    accumulateTokens(doc.text, scratch, intern);
    const tfTerms = Array.from(scratch.keys()).sort();
    const tfCounts = new Uint32Array(tfTerms.length);
    for (let j = 0; j < tfTerms.length; j++) {
      tfCounts[j] = scratch.get(tfTerms[j]!) ?? 0;
    }
    out[i] = { ...doc, tfTerms, tfCounts };
  }
  return out;
}

/** Rank an indexed corpus against a query with a small TF-IDF lexical score. */
export function rankIndexedDocuments(query: string, docs: IndexedDoc[], k = 4): SearchHit[] {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0 || docs.length === 0) return [];
  const querySet = new Set(queryTokens);
  const uniqueQuery = Array.from(querySet);
  const qLen = uniqueQuery.length;

  const df = new Map<string, number>();
  const dfCounts = new Int32Array(qLen);

  const docCount = docs.length;
  // Store matching TFs flat per doc to avoid per-document Set/Map allocations.
  const matchedTfs = new Uint32Array(docCount * qLen);
  const hasMatch = new Uint8Array(docCount);

  for (let i = 0; i < docCount; i++) {
    const doc = docs[i]!;
    const rowBase = i * qLen;
    if (doc.tfTerms && doc.tfCounts) {
      const terms = doc.tfTerms;
      const counts = doc.tfCounts;
      for (let q = 0; q < qLen; q++) {
        const tf = lookupTermFrequency(terms, counts, uniqueQuery[q]!);
        if (tf > 0) {
          matchedTfs[rowBase + q] = tf;
          dfCounts[q]!++;
          hasMatch[i] = 1;
        }
      }
    } else if (doc.tokens) {
      for (const tok of doc.tokens) {
        const q = uniqueQuery.indexOf(tok);
        if (q >= 0) {
          if (matchedTfs[rowBase + q] === 0) dfCounts[q]!++;
          matchedTfs[rowBase + q]!++;
          hasMatch[i] = 1;
        }
      }
    }
  }

  const idfs = new Float64Array(qLen);
  const compiledPatterns = new Map<string, RegExp>();
  for (let q = 0; q < qLen; q++) {
    const term = uniqueQuery[q]!;
    const dFreq = dfCounts[q]!;
    df.set(term, dFreq);
    idfs[q] = Math.log(1 + docCount / (1 + dFreq));
    compiledPatterns.set(term, new RegExp(escapeRegExp(term), 'i'));
  }

  // Score first, pick the winners, and only then build snippets. A snippet is a
  // 1 200-character string plus a regex scan over up to 20 000 characters, and
  // a common query matches 100–200 documents; the old loop built one for every
  // match and then threw all but `k` (4) away — 120–240 kB of transient strings
  // and ~6 M scanned characters per question. The score does not depend on the
  // snippet, so the ranking is identical.
  const scored: Array<{ doc: IndexedDoc; score: number }> = [];
  for (let i = 0; i < docCount; i++) {
    if (!hasMatch[i]) continue;
    const rowBase = i * qLen;
    let score = 0;
    for (let q = 0; q < qLen; q++) {
      const tf = matchedTfs[rowBase + q]!;
      if (tf > 0) score += (1 + Math.log(tf)) * idfs[q]!;
    }
    if (score > 0) scored.push({ doc: docs[i]!, score });
  }
  // `Array#sort` is stable, so equal scores keep their corpus order exactly as
  // they did when the whole hit objects were sorted.
  scored.sort((a, b) => b.score - a.score);
  const hits: SearchHit[] = [];
  for (let i = 0; i < scored.length && i < k; i++) {
    const { doc, score } = scored[i]!;
    const { snippet, snippetStart } = makeSnippet(doc.text, querySet, SNIPPET_CHARS, df, compiledPatterns);
    hits.push({ doc, score, snippet, snippetStart });
  }
  return hits;
}

/** Rank documents against a query with a small TF-IDF lexical score. */
export function rankDocuments(query: string, docs: SearchDoc[], k = 4): SearchHit[] {
  return rankIndexedDocuments(query, indexDocuments(docs), k);
}
