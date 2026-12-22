import type { McpStore, MeetingDetail } from './store.js';
import { mcpToolDefs, type McpToolDef } from './tool-defs.js';

export type { McpToolDef };

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** Search clamps to the number the schema advertises. */
const SEARCH_MAX = 50;
/** The list tools cap at the number their schema advertises. */
const LIST_MAX = 200;
/** Bulk list tools cap at 500 rows to bound output handed to an external agent. */
const BULK_MAX = 500;
const DEFAULT_LIST_LIMIT = 500;
/** Long free-text fields returned by get_meeting are truncated to bound output. */
const MAX_FIELD_CHARS = 20_000;

/** Truncate long meeting text fields so one object cannot stall the protocol. */
function capMeetingFields(meeting: MeetingDetail): MeetingDetail {
  const out: Record<string, unknown> = { ...meeting };
  for (const field of ['transcript', 'summary', 'actionItems', 'notes'] as const) {
    const value = out[field];
    if (typeof value === 'string' && value.length > MAX_FIELD_CHARS) {
      out[field] = `${value.slice(0, MAX_FIELD_CHARS)}\n…[truncated]`;
    }
  }
  return out as unknown as MeetingDetail;
}

/**
 * The canonical MCP tool set.
 *
 * Both launch modes expose exactly this list (see `tool-defs.ts`), so an
 * agent written against one mode keeps working in the other:
 *
 * - `--db` answers every tool from the SQLite database.
 * - `--bridge-config` answers them through the running app, except
 *   `recent_dictations` (the app's bridge does not serve raw dictation text)
 *   and `get_context` (only the running app can see the foreground window).
 */
export function listTools(): McpToolDef[] {
  return mcpToolDefs();
}

function text(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function str(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function intArg(args: Record<string, unknown>, key: string, dflt: number, max: number): number {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

export function callTool(name: string, args: Record<string, unknown>, store: McpStore): ToolResult {
  switch (name) {
    case 'search': {
      const query = str(args, 'query');
      if (!query) return fail('search requires a non-empty "query" string');
      return text(store.search(query, intArg(args, 'limit', 10, SEARCH_MAX)));
    }
    case 'list_meetings':
      return text(store.listMeetings(intArg(args, 'limit', 20, LIST_MAX)));
    case 'get_meeting': {
      const id = str(args, 'id');
      if (!id) return fail('get_meeting requires a non-empty "id" string');
      const meeting = store.getMeeting(id);
      return meeting ? text(capMeetingFields(meeting)) : fail(`No meeting with id ${id}`);
    }
    case 'list_notes':
      return text(store.listNotes(intArg(args, 'limit', DEFAULT_LIST_LIMIT, BULK_MAX)));
    case 'get_note': {
      const id = str(args, 'id');
      if (!id) return fail('get_note requires a non-empty "id" string');
      const note = store.getNote(id);
      return note ? text(note) : fail(`No note with id ${id}`);
    }
    case 'list_todos':
      return text(store.listTodos(intArg(args, 'limit', DEFAULT_LIST_LIMIT, BULK_MAX)));
    case 'list_folders':
      return text(store.listFolders(intArg(args, 'limit', DEFAULT_LIST_LIMIT, BULK_MAX)));
    case 'recent_dictations':
      return text(store.listDictations(intArg(args, 'limit', 20, LIST_MAX)));
    case 'stats':
      return text(store.counts());
    case 'get_context':
      // Only the running app can see the foreground window. The bridge mode
      // answers this from the app; the database server has no such view.
      return fail('get_context needs the running app: start the server in bridge mode (--bridge-config <path>).');
    default:
      return fail(`Unknown tool: ${name}`);
  }
}
