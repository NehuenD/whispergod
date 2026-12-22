export type ChatTurnRole = 'user' | 'assistant';

/** A source cited in an assistant answer. */
export interface Citation {
  meetingId: string | null;
  noteId: string | null;
  title: string;
  snippet: string;
  /**
   * The document the snippet came from, in full (bounded).
   *
   * The model answers from the document, not from a fragment of it: a 240
   * character excerpt was a fifth of a paragraph.
   */
  text: string;
  /**
   * Character offset in `text` where the best query match starts.
   *
   * Optional: a citation stored before this field existed (or rebuilt from the
   * database, which keeps only the snippet) has no offset. The chat prompt then
   * falls back to `snippet`. When present, the prompt sends a window *around*
   * this offset instead of the head of the document (see
   * `docs/perf/findings-llm.md` L1).
   */
  snippetStart?: number;
  /**
   * Whether the answer actually cited this source.
   *
   * The retrieval hits are candidates: the model may have used only some of
   * them, or none at all. A source that was retrieved but not cited is shown
   * as such, so a negative answer is never attributed to it.
   */
  referenced?: boolean;
}

export interface ChatThread {
  id: string;
  title: string;
  createdAt: string;
  modifiedAt: string;
}

export interface ChatTurn {
  id: string;
  threadId: string;
  role: ChatTurnRole;
  content: string;
  citations: Citation[];
  createdAt: string;
}

/**
 * Keep the sources the answer really used, and renumber them.
 *
 * The answer's own `[n]` markers say which retrieved sources it used. The
 * markers are rewritten to a dense numbering over the used sources, and the
 * sources come back in that order: used ones first, each marked as referenced,
 * then the ones that were retrieved but not used.
 */
export function selectCitedSources(
  answer: string,
  citations: Citation[],
): { answer: string; citations: Citation[] } {
  const order: number[] = [];
  const renumbered = new Map<number, number>();
  const text = answer.replace(/\[(\d+)\]/g, (whole, digits: string) => {
    const index = Number(digits) - 1;
    // A marker that points at nothing is left alone: it is not a source.
    if (!Number.isInteger(index) || index < 0 || index >= citations.length) return whole;
    if (!renumbered.has(index)) {
      renumbered.set(index, order.length + 1);
      order.push(index);
    }
    return `[${renumbered.get(index)}]`;
  });
  const used = order.map((index) => ({ ...citations[index]!, referenced: true }));
  const unused = citations
    .filter((_, index) => !renumbered.has(index))
    .map((citation) => ({ ...citation, referenced: false }));
  return { answer: text, citations: [...used, ...unused] };
}
