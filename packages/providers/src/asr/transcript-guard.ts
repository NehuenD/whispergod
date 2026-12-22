/**
 * Keep a decoder's prompt-derived guesswork out of a transcript.
 *
 * Whisper-family models treat the recognition-bias prompt (whisper.cpp's
 * `prompt`, OpenAI's `prompt`, the dictionary vocabulary this app sends with
 * every dictation) as the text they were "already saying". Given audio with no
 * speech in it — a silent hold, room tone, a quiet gap before the speaker
 * starts — the most likely continuation of that text is the text itself, so the
 * model decodes the prompt instead of nothing:
 *
 *   prompt: "Qwen, Whispergod. Qwen, Whispergod"
 *   audio:  2 s of silence        ->  "Qwen, Whispergod"
 *   audio:  2 s of room tone      ->  "Qwen, Whispergod" (appended before the
 *                                      real speech, when the gap comes first)
 *
 * The words are not in the audio at all; they came from the prompt. Pasting
 * them is what makes a dictation "invent" the user's own vocabulary.
 *
 * This guard removes exactly that: the leading (or trailing) run of words that
 * reproduces the prompt is dropped, and a transcript that consists of nothing
 * but the prompt is reported as empty. The rest of the transcript is untouched.
 *
 * Rules, so real speech survives:
 *   - a run must reproduce the prompt's words *in the prompt's order*, cyclically
 *     (the model echoes the list, and may echo it more than once);
 *   - a run must reproduce at least two of the prompt's words (three when the
 *     prompt lists more than three distinct terms) — an isolated mention of one
 *     dictionary word is speech;
 *   - single-character hearing errors are tolerated ("Kwen", "Quen", "Wispergod"),
 *     because the echo is decoded, not copied;
 *   - only the start and the end of the transcript are checked: the observed
 *     failure is the decoder filling silence that precedes or follows speech,
 *     and stripping an echo from mid-sentence would eat a genuine mention.
 *
 * A lone dictionary word ("Qwen") is deliberately left alone: it is
 * indistinguishable from a one-word dictation, and that is the wrong error to
 * make in a dictation app.
 *
 * Known trade-offs, in the order they are likely to be felt:
 *   - a dictation that consists of nothing but the prompt's words, in the
 *     prompt's order ("Qwen, Whispergod" said aloud), is indistinguishable from
 *     the echo and is dropped;
 *   - a sentence that *opens* or *closes* with the whole dictionary in order
 *     loses that run ("Claude Code is a great tool" -> "is a great tool") when
 *     the dictionary is small enough for its list to be reproduced by a
 *     sentence. All real dictations on this machine were checked against the
 *     guard: only the hallucination rows changed.
 * Neither is pasted into the user's document by accident: the first drops
 * everything, the second only the run that is indistinguishable from the echo.
 */

/** A word with its position in the source text, so a run can be cut cleanly. */
interface Word {
  /** Lowercased, accent-folded form used for matching. */
  readonly normal: string;
  readonly start: number;
  readonly end: number;
}

/** Letters, numbers, and the internal apostrophes/hyphens words contain. */
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu;

/** A run shorter than this is too weak a signal to call an echo. */
const MIN_ECHO_WORDS = 2;

/**
 * The trailing scan always considers at least this many words, and more when
 * the prompt itself is longer: a decoder that appends its prompt can append a
 * whole repetition of the term list, so the cap has to grow with the prompt
 * (`dictionaryPrompt` repeats the list, making a full echo twice the terms).
 */
const MIN_TRAILING_WORDS = 16;

/** Punctuation the decoder wrapped around an echo: dropped with it. */
const OPENING_PUNCTUATION = new Set(['"', "'", '\u201c', '\u2018', '\u00ab', '\u2039', '(', '[', '{']);

/** Punctuation that can sit between an echo and the real words after it. */
const LEADING_SEAM = /^[\s.,;:!?…¡¿()[\]{}<>"'”’»›\-–—]+/u;

function fold(word: string): string {
  return word.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function words(text: string): Word[] {
  const out: Word[] = [];
  WORD_PATTERN.lastIndex = 0;
  for (let match = WORD_PATTERN.exec(text); match !== null; match = WORD_PATTERN.exec(text)) {
    out.push({ normal: fold(match[0]), start: match.index, end: match.index + match[0].length });
  }
  return out;
}

/**
 * Whether a decoded word is a plausible rendering of a prompt word.
 *
 * Decoding a word from silence is not the same as copying it: whisper drops or
 * shifts a character ("Whispergod" -> "Wispergod"). One edit is allowed for long
 * words, two for very long ones — enough for "Quen"/"Kwen"/"Wispergod", not
 * enough for "when" to pass as "Qwen". A word shorter than four characters has
 * to match exactly: one edit changes its identity ("AI" vs "An", "Go" vs "So").
 */
function near(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  if (Math.min(actual.length, expected.length) < 4) return false;
  const longest = Math.max(actual.length, expected.length);
  const allowed = longest >= 8 ? 2 : 1;
  return editDistance(actual, expected, allowed) <= allowed;
}

/** Levenshtein distance, abandoned once it exceeds `limit`. */
function editDistance(a: string, b: string, limit: number): number {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > limit) return limit + 1;
  let prev = new Uint16Array(bl + 1);
  let curr = new Uint16Array(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;
  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= bl; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      const value = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return limit + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bl]!;
}

/** The minimum number of echoed prompt terms that counts as an echo. */
function requiredRun(sequence: readonly string[]): number {
  return Math.max(MIN_ECHO_WORDS, Math.min(new Set(sequence).size, 3));
}

/** How far a greedy prompt match got: the next unconsumed word, and terms met. */
interface PromptRun {
  readonly index: number;
  readonly terms: number;
}

/**
 * Consume decoded words as prompt words, cyclically, starting at `start`.
 *
 * A compound the decoder split into two words ("Whisper" + "god") reproduces one
 * prompt word, so it counts as one term, and the split has to be exact: an edit
 * on top of the split would let "Whispergod oh" pass as "Whispergod".
 */
function consumePromptRun(
  list: readonly Word[],
  start: number,
  end: number,
  sequence: readonly string[],
): PromptRun {
  let index = start;
  let promptIndex = 0;
  let terms = 0;
  while (index < end) {
    const single = list[index]!;
    const expected = sequence[promptIndex % sequence.length]!;
    if (near(single.normal, expected)) {
      index += 1;
      promptIndex += 1;
      terms += 1;
      continue;
    }
    const next = index + 1 < end ? list[index + 1] : undefined;
    if (next && single.normal + next.normal === expected) {
      index += 2;
      promptIndex += 1;
      terms += 1;
      continue;
    }
    break;
  }
  return { index, terms };
}

/**
 * The end offset of a prompt echo at the start of `text`, or null.
 *
 * Greedy from the left: each decoded word must reproduce the next prompt word
 * (cyclically), possibly as two decoded words (a split compound). The run ends
 * at the first word that is not part of the prompt.
 */
function leadingEchoEnd(text: string, sequence: readonly string[]): number | null {
  const list = words(text);
  const required = requiredRun(sequence);
  if (list.length < required) return null;
  const run = consumePromptRun(list, 0, list.length, sequence);
  if (run.terms < required) return null;
  return list[run.index - 1]!.end;
}

/**
 * The start offset of a prompt echo at the end of `text`, or null.
 *
 * The appended echo begins at the prompt's first word, so the last k words are
 * compared with prompt words 0..k, for the longest k that matches. k is bounded
 * by the prompt's own length: a full-prompt echo repeats the term list, so the
 * scan has to be able to cover the whole repetition.
 */
function trailingEchoStart(text: string, sequence: readonly string[]): number | null {
  const list = words(text);
  if (list.length < MIN_ECHO_WORDS) return null;
  const required = requiredRun(sequence);
  const longest = Math.min(list.length - 1, Math.max(MIN_TRAILING_WORDS, sequence.length * 2));
  for (let length = longest; length >= required; length--) {
    const start = list.length - length;
    const run = consumePromptRun(list, start, list.length, sequence);
    if (run.index === list.length && run.terms >= required) return list[start]!.start;
  }
  return null;
}

/** True when the text has at least one letter or digit. */
export function hasWords(text: string): boolean {
  WORD_PATTERN.lastIndex = 0;
  return WORD_PATTERN.test(text);
}

/**
 * Return `text` with any prompt echo removed, or '' when there is no transcript
 * left to paste.
 *
 * Also drops text that carries no words at all (" .", "…", "♪"): a decoder that
 * had nothing to transcribe sometimes emits punctuation, and that is not a
 * dictation either.
 */
export function guardTranscript(text: string | null | undefined, prompt?: string | null): string {
  const raw = (text ?? '').trim();
  if (!raw || !hasWords(raw)) return '';
  if (!prompt || !prompt.trim()) return raw;

  const sequence = words(prompt).map((word) => word.normal);
  if (sequence.length === 0) return raw;

  let cleaned = raw;
  const lead = leadingEchoEnd(cleaned, sequence);
  if (lead !== null) cleaned = cleaned.slice(lead).replace(LEADING_SEAM, '');
  if (!cleaned || !hasWords(cleaned)) return '';

  const trail = trailingEchoStart(cleaned, sequence);
  if (trail !== null) {
    // The period/comma that glued the echo to the sentence was the decoder's, but
    // the sentence before it keeps its own final punctuation: only a separator
    // glued to the echo is dropped here. A quote or bracket that wraps the echo
    // opened just before its first word, so it is part of the echo.
    let cut = trail;
    while (cut > 0 && /\s/u.test(cleaned[cut - 1]!)) cut -= 1;
    if (cut > 0 && OPENING_PUNCTUATION.has(cleaned[cut - 1]!)) cut -= 1;
    cleaned = cleaned.slice(0, cut).replace(/[\s,;:]+$/, '');
  }
  if (!cleaned || !hasWords(cleaned)) return '';

  return cleaned;
}
