export type TodoStatus = 'open' | 'done';

/** How urgent a task is. Higher sorts first; 'none' is the lowest. */
export type TodoPriority = 'none' | 'low' | 'normal' | 'high';

/** Every priority, lowest first. */
export const TODO_PRIORITIES: TodoPriority[] = ['none', 'low', 'normal', 'high'];

/** A task, usually extracted from a meeting's action items. */
export interface Todo {
  id: string;
  /** Originating meeting, or null for a manually-added task. */
  meetingId: string | null;
  title: string;
  status: TodoStatus;
  /** Lower sorts first. */
  sortOrder: number;
  /** The day the task is due (YYYY-MM-DD), or null when it has no due date. */
  dueDate?: string | null;
  /** How urgent the task is. Unset means 'normal'. */
  priority?: TodoPriority;
  createdAt: string;
  modifiedAt: string;
}

/** True when the value is one of the known priorities. */
export function isTodoPriority(value: unknown): value is TodoPriority {
  return typeof value === 'string' && (TODO_PRIORITIES as string[]).includes(value);
}

/** Coerce an untrusted priority into a known one, falling back to 'normal'. */
export function normalizeTodoPriority(value: unknown): TodoPriority {
  return isTodoPriority(value) ? value : 'normal';
}

/** The rank of a priority: higher sorts first. Unset counts as 'normal'. */
export function todoPriorityRank(priority: TodoPriority | null | undefined): number {
  const index = TODO_PRIORITIES.indexOf(priority ?? 'normal');
  return index < 0 ? TODO_PRIORITIES.indexOf('normal') : index;
}

/** True when the value is a calendar date (YYYY-MM-DD). */
export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** A named group that meetings can be filed into. */
export interface Folder {
  id: string;
  name: string;
  createdAt: string;
  modifiedAt: string;
}

/** Tolerates `none`, `no action items`, `n/a`, `nothing` plus short filler. */
const NONE_LIKE =
  /^(?:none|no action items?|n\/a|na|nothing)(?:\s+(?:were\s+|was\s+)?(?:identified|found|noted|detected|present|required|reported|specified|needed|assigned|added|created|recorded|taken|actioned))?$/;

/** Remove inline markdown emphasis/code and stray empty checkboxes. */
function stripInlineMarkdown(input: string): string {
  return input
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[^A-Za-z0-9_])_([^_]+)_(?=[^A-Za-z0-9_]|$)/g, '$1$2')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoneLike(title: string): boolean {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9/\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return NONE_LIKE.test(normalized);
}

/**
 * Extract task titles from a markdown bullet list (as produced by the meeting
 * refine prompt). Handles `-`, `*`, `+`, numbered lists, and `[ ]` checkboxes.
 * Completed (`[x]`/`[X]`) items are skipped, inline markdown is stripped, and
 * none-like placeholder lines are dropped.
 */
export function parseActionItems(markdown: string): string[] {
  const out: string[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s*)?(.+)$/);
    if (!match) continue;
    const checkbox = match[1];
    if (checkbox === 'x' || checkbox === 'X') continue;
    const title = stripInlineMarkdown(match[2] ?? '');
    if (!title || isNoneLike(title)) continue;
    out.push(title);
  }
  return out;
}
