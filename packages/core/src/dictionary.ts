import type { DictionaryEntry } from './types.js';

/**
 * Canonical deduplication key for dictionary entries and auto-learned terms:
 * NFC-normalized, lowercased, and stripped of whitespace and ordinary
 * punctuation (preserving `+` and `#` so e.g. `C++` and `C#` stay distinct).
 */
export function dictionaryKey(text: string): string {
  return text
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]/gu, '');
}

/**
 * The dictionary entries that apply to this user.
 *
 * whispergod is local-first and single-user, so every entry is the user's own
 * and every entry applies. The function is kept (rather than inlining the list)
 * because it is the single place that decides what the recognition prompt and
 * the correction pass see, and it still collapses duplicate phrases.
 */
export function selectDictionary(entries: DictionaryEntry[]): DictionaryEntry[] {
  const best = new Map<string, DictionaryEntry>();
  for (const entry of entries) {
    const phrase = entry.phrase.trim();
    if (!phrase) continue;
    const key = phrase.toLowerCase();
    if (!best.has(key)) best.set(key, entry);
  }
  return [...best.values()];
}

/**
 * The canonical written form an entry contributes to recognition: the
 * replacement when the entry is a correction ("Quen" → "Qwen"), otherwise the
 * phrase itself for a plain vocabulary word ("Qwen"). Snippets contribute
 * nothing — their triggers are not vocabulary.
 */
export function vocabularyOf(entry: DictionaryEntry): string {
  if (entry.isSnippet) return '';
  return ((entry.replacement ?? '').trim() || entry.phrase.trim());
}

export interface DictionaryPromptOptions {
  /** Hard character budget for the whole prompt (whisper context is ~224 tokens). */
  maxChars?: number;
  /** Maximum number of distinct terms. */
  maxTerms?: number;
  /** How many times the term list is repeated to strengthen the bias (default 2). */
  repeat?: number;
  /**
   * Terms that must survive the budget cut, such as the names and aliases of the
   * people the user mentions often. They are placed first, so a large
   * dictionary cannot push them out of the prompt.
   */
  pinnedWords?: readonly string[];
}

/**
 * Build a compact recognition-bias prompt from dictionary vocabulary.
 *
 * Whisper-family models accept an initial prompt that nudges the decoder toward
 * the named words, so teaching "Qwen" makes it far less likely to come out as
 * "Quen". The bias is soft: a single mention barely registers, so the list is
 * repeated (see `repeat`) — measured against whisper.cpp, one mention of "Qwen"
 * left "Quen" unchanged, while two or more reliably pulled it back to "Qwen".
 * Starred and frequently used words are kept first when the budget forces a
 * cut, and duplicate casing variants collapse to one.
 */
export function dictionaryPrompt(
  entries: DictionaryEntry[],
  opts: DictionaryPromptOptions = {},
): string {
  const maxChars = opts.maxChars ?? 700;
  const maxTerms = opts.maxTerms ?? 80;
  const repeat = Math.max(1, opts.repeat ?? 2);

  const ranked = entries
    .map((entry) => ({ entry, word: vocabularyOf(entry) }))
    .filter((x) => x.word.length > 0)
    .sort(
      (a, b) =>
        Number(b.entry.isStarred) - Number(a.entry.isStarred) ||
        b.entry.frequencyUsed - a.entry.frequencyUsed ||
        a.word.localeCompare(b.word),
    );

  const seen = new Set<string>();
  const chosen: string[] = [];
  let chars = 0;
  /** Add a term when it fits the budget; a term that does not fit is skipped. */
  const take = (word: string): void => {
    if (chosen.length >= maxTerms) return;
    const key = word.toLowerCase();
    if (seen.has(key)) return;
    const cost = chosen.length === 0 ? word.length : word.length + 2; // ", " separator
    if (chars + cost > maxChars) return;
    seen.add(key);
    chosen.push(word);
    chars += cost;
  };

  // Pinned terms (contact names and aliases) come first so the budget cut
  // cannot drop the words the user is most likely to say.
  for (const word of opts.pinnedWords ?? []) {
    const trimmed = word.trim();
    if (trimmed) take(trimmed);
  }
  for (const { word } of ranked) {
    take(word);
  }
  if (chosen.length === 0) return '';

  const list = chosen.join(', ');
  let prompt = list;
  for (let i = 1; i < repeat; i++) {
    if (prompt.length + 2 + list.length > maxChars) break;
    prompt = `${prompt}. ${list}`;
  }
  return prompt;
}
