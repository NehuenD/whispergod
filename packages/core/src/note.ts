/** A standalone note (markdown content). */
export interface Note {
  id: string;
  title: string;
  /** Markdown body. */
  content: string;
  pinned: boolean;
  /** The folder the note is filed in, or null when it is unfiled. */
  folderId: string | null;
  createdAt: string;
  modifiedAt: string;
}

/**
 * The folder a notes query is looking at.
 *
 * 'all' is every note, 'none' the unfiled ones, and anything else a folder id.
 */
export type NoteFolderQuery = 'all' | 'none' | string;

/**
 * The folder id a query filters on.
 *
 * undefined means every note, null the unfiled ones, and a folder id the notes
 * filed in that folder. The store needs the three states apart, so they are
 * resolved once, here, instead of in every caller.
 */
export function noteFolderQueryId(query: NoteFolderQuery): string | null | undefined {
  if (query === 'all') return undefined;
  if (query === 'none') return null;
  return query;
}

/** First non-empty line of the body, for list previews. */
export function notePreview(content: string, max = 140): string {
  const line = content
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find((l) => l.length > 0);
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
