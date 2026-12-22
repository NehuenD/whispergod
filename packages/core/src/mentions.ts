/**
 * Speaker mentions.
 *
 * A mention is a person named in a meeting summary: `[[Ana]]`. The model is
 * asked to write them in that form (see the meeting refine prompt), and the
 * meeting window renders them as chips.
 *
 * The format lives here, in `core`, because the prompt package and the
 * renderer both have to agree on it.
 */

/** The mention token: `[[Name]]`. */
export const MENTION_PATTERN = /\[\[([^\]\n]{1,80})\]\]/g;

/** One piece of a text that may carry mentions. */
export type MentionPart = { type: 'text'; value: string } | { type: 'mention'; value: string };

/** Split a text into its plain parts and its mentions. */
export function splitMentions(text: string): MentionPart[] {
  const parts: MentionPart[] = [];
  let last = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ type: 'text', value: text.slice(last, start) });
    parts.push({ type: 'mention', value: match[1]!.trim() });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ type: 'text', value: text.slice(last) });
  return parts;
}

/** The mention token for a name. */
export function formatMention(name: string): string {
  return `[[${name.trim()}]]`;
}
