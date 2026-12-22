/**
 * The canonical MCP tool registry.
 *
 * The MCP server has two launch modes: `--db` answers from the SQLite
 * database, and `--bridge-config` answers through the running app. They used
 * to advertise different tool sets and different server names, so an agent
 * could not tell which surface it had been given and had to probe for the
 * tools. Both modes now serve exactly the list below and report the same
 * identity.
 *
 * This file holds the *definitions* only (name, description, schema): the
 * handlers live in each mode, because one answers from a store and the other
 * from the running app.
 */

/** The JSON-RPC protocol version both modes speak. */
export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** The server name both modes report. */
export const MCP_SERVER_NAME = 'whispergod-mcp';

/** The server version both modes report. */
export const MCP_SERVER_VERSION = '0.1.0';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A page of search results. The handler clamps to this number. */
export const SEARCH_LIMIT = { type: 'integer', minimum: 1, maximum: 50 };

/** A page of meetings or dictations. The handler clamps to this number. */
export const LIST_LIMIT = { type: 'integer', minimum: 1, maximum: 200 };

/** A page of notes, tasks or folders. The handler clamps to this number. */
export const BULK_LIMIT = { type: 'integer', minimum: 1, maximum: 500 };

/**
 * The tools every mode serves.
 *
 * A tool a mode cannot answer still appears here: the mode answers it with
 * an explanation instead of a different list, so an agent never has to
 * discover that a capability is missing by calling it.
 */
export function mcpToolDefs(): McpToolDef[] {
  return [
    {
      name: 'search',
      description: 'Search across meetings and notes by keyword.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: SEARCH_LIMIT }, required: ['query'] },
    },
    {
      name: 'list_meetings',
      description: 'List recent meetings (metadata only).',
      inputSchema: { type: 'object', properties: { limit: LIST_LIMIT } },
    },
    {
      name: 'get_meeting',
      description: 'Get one meeting with transcript, summary, action items and notes.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'list_notes',
      description: 'List notes.',
      inputSchema: { type: 'object', properties: { limit: BULK_LIMIT } },
    },
    {
      name: 'get_note',
      description: 'Get one note by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'list_todos',
      description: 'List tasks and action items.',
      inputSchema: { type: 'object', properties: { limit: BULK_LIMIT } },
    },
    {
      name: 'list_folders',
      description: 'List meeting folders.',
      inputSchema: { type: 'object', properties: { limit: BULK_LIMIT } },
    },
    {
      name: 'recent_dictations',
      description: 'List recent dictations (raw dictation text).',
      inputSchema: { type: 'object', properties: { limit: LIST_LIMIT } },
    },
    {
      name: 'stats',
      description: 'Counts of meetings, notes, tasks and dictations.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_context',
      description: 'Current foreground app, window title and URL. Needs the running app (bridge mode).',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}
