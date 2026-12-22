/**
 * Screen Lens: a question about what is on the screen right now.
 *
 * whispergod is local-first (see `docs/DECISIONS.md`): there is no screenshot
 * of the screen and no accessibility-tree dump to send anywhere. What the
 * helper already captures is enough to be useful — which app is focused, what
 * its window is called, what is in the focused text box, and what is selected —
 * and that is the context the Lens reasons about.
 */

/** What the Lens knows about the screen when it was opened. */
export interface LensContext {
  /** The focused application. */
  app: string | null;
  /** The focused window's title. */
  windowTitle: string | null;
  /** The contents of the focused text box, when the helper could read it. */
  textBoxContents: string | null;
  /** The current selection, when there is one. */
  selection: string | null;
  /** The page URL, when it is known. */
  url: string | null;
}

/** One question the user asked the Lens, and the answer. */
export interface LensEntry {
  id: string;
  /** The question. */
  question: string;
  /** The answer. */
  answer: string;
  /** When the exchange happened. */
  createdAt: string;
  /** The context the question was asked about. */
  context: LensContext;
}

/** The focus fields the Lens reads. */
export interface LensFocus {
  appName?: string | null;
  windowTitle?: string | null;
  textBoxContents?: string | null;
  selection?: string | null;
  url?: string | null;
}

/** Build the context bundle from the focused app. */
export function buildLensContext(focus: LensFocus | null | undefined): LensContext {
  return {
    app: clean(focus?.appName),
    windowTitle: clean(focus?.windowTitle),
    textBoxContents: clean(focus?.textBoxContents),
    selection: clean(focus?.selection),
    url: clean(focus?.url),
  };
}

/** True when the context says nothing at all. */
export function isEmptyContext(context: LensContext): boolean {
  return !context.app && !context.windowTitle && !context.textBoxContents && !context.selection && !context.url;
}

/**
 * The context as plain text, for a prompt or for the window.
 *
 * The contents are truncated: the point is to describe what the user is
 * looking at, not to paste a whole document into a prompt.
 */
export function describeContext(context: LensContext, maxChars = 1200): string {
  const lines: string[] = [];
  if (context.app) lines.push(`App: ${context.app}`);
  if (context.windowTitle) lines.push(`Window: ${context.windowTitle}`);
  if (context.url) lines.push(`URL: ${context.url}`);
  if (context.selection) lines.push(`Selected text:\n${truncate(context.selection, 600)}`);
  if (context.textBoxContents) lines.push(`Focused text box:\n${truncate(context.textBoxContents, maxChars)}`);
  return lines.join('\n');
}

function clean(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}…`;
}
