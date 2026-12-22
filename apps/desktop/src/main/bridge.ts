import { createServer, type Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { rankIndexedDocuments, type IndexedDoc, type Logger } from '@whispergod/core';
import type { FocusInfo } from '@whispergod/helper-protocol';
import type { Db } from './db.js';
// The MCP tool registry is shared with the MCP server, so both launch modes
// advertise the same tools and the same server identity.
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  mcpToolDefs,
  type McpToolDef,
} from '../../../mcp/src/tool-defs.js';

export const BRIDGE_PROTOCOL_VERSION = MCP_PROTOCOL_VERSION;

/** Max characters accepted for a single pre-auth or RPC line. */
const MAX_LINE_LENGTH = 1_000_000;
/** Unauthenticated messages tolerated per connection before it is dropped. */
const MAX_UNAUTHORIZED_ATTEMPTS = 3;
/** Cap on concurrent bridge connections. */
const MAX_CONNECTIONS = 16;

/** Remove a file if it exists, ignoring any error (missing, in use, etc.). */
function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* missing or unremovable; listen()/stop() surface real errors */
  }
}

/** Constant-time string comparison for the shared bridge secret. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export interface BridgeDeps {
  db: Db;
  log: Logger;
  socketPath: string;
  configPath: string;
  /** Live foreground context from the native helper (or a fallback). */
  getContext: () => Promise<FocusInfo>;
  /**
   * The chat corpus, tokenized once.
   *
   * The host already keeps a tokenized index for its own chat (invalidated by a
   * fingerprint). Sharing it keeps an MCP `search` from re-reading and
   * re-tokenizing every transcript and note on each call (finding M3c).
   */
  getCorpus: () => IndexedDoc[];
}

export interface BridgeInfo {
  socket: string;
  configPath: string;
}

export interface BridgeHandle {
  stop(): void;
  info: BridgeInfo;
}

interface ToolDef extends McpToolDef {}

/** The tool list both launch modes advertise. */
function toolDefs(): ToolDef[] {
  return mcpToolDefs();
}

function text(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): { content: { type: 'text'; text: string }[]; isError: true } {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function str(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function intArg(args: Record<string, unknown>, key: string, dflt: number, max: number): number {
  const n = Number(args[key]);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

async function callTool(name: string, args: Record<string, unknown>, deps: BridgeDeps): Promise<unknown> {
  switch (name) {
    case 'search': {
      const query = str(args, 'query');
      if (!query) return fail('search requires a non-empty "query"');
      // The clamp matches the advertised schema, so the two modes agree. The
      // index comes from the host's cache, so a search does not rebuild the
      // corpus (findings M1/M3c).
      const hits = rankIndexedDocuments(query, deps.getCorpus(), intArg(args, 'limit', 10, 50));
      return text(hits.map((h) => ({ kind: h.doc.kind, id: h.doc.id, title: h.doc.title, snippet: h.snippet })));
    }
    case 'list_meetings':
      // `listMeetings` is SELECT *: it reads every transcript + summary just to
      // keep five scalar fields. The summary projection has exactly these
      // fields and never touches the transcript (up to ~100 kB per long
      // meeting, 20 MB for the maximum page).
      return text(
        deps.db.listMeetingSummaries(intArg(args, 'limit', 20, 200)).map((m) => ({
          id: m.id,
          title: m.title,
          createdAt: m.createdAt,
          status: m.status,
          hasSummary: m.hasSummary,
        })),
      );
    case 'get_meeting': {
      const id = str(args, 'id');
      if (!id) return fail('get_meeting requires an "id"');
      const meeting = deps.db.getMeeting(id);
      if (!meeting) return fail(`No meeting with id ${id}`);
      // The transcript is bounded: a long meeting would otherwise fill the
      // agent's whole context window.
      const transcript = meeting.transcript.length > 20_000 ? `${meeting.transcript.slice(0, 20_000)}…` : meeting.transcript;
      return text({
        ...meeting,
        transcript,
        segments: deps.db.listSegments(id, 500),
      });
    }
    case 'list_notes':
      // `listNotes` defaults to 500 *full bodies*; slicing after the read meant
      // a `limit: 10` call still materialised the whole vault (~1.5 MB of markdown
      // for 500 notes). The limit belongs in the query.
      return text(deps.db.listNotes(intArg(args, 'limit', 100, 500)));
    case 'get_note': {
      const id = str(args, 'id');
      if (!id) return fail('get_note requires an "id"');
      const note = deps.db.getNote(id);
      return note ? text(note) : fail(`No note with id ${id}`);
    }
    case 'list_todos':
      return text(deps.db.listTodos().slice(0, intArg(args, 'limit', 100, 500)));
    case 'list_folders':
      return text(deps.db.listFolders().slice(0, intArg(args, 'limit', 100, 500)));
    case 'recent_dictations':
      // The bridge serves the dictation text too, so both modes answer the
      // same tool the same way.
      return text(
        deps.db.listHistory(intArg(args, 'limit', 20, 200)).map((h) => ({
          id: h.id,
          createdAt: h.createdAt,
          app: h.app,
          text: h.formattedText || h.asrText,
        })),
      );
    case 'stats': {
      const o = deps.db.localStats();
      return text({ meetings: o.meetings, notes: o.notes, todos: o.todos, dictations: o.dictations });
    }
    case 'get_context': {
      const f = await deps.getContext();
      return text({ app: f.appName, windowTitle: f.windowTitle, url: f.url, hasSelection: Boolean(f.selection) });
    }
    default:
      return fail(`Unknown tool: ${name}`);
  }
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  token?: string;
}

async function dispatch(msg: RpcMessage, deps: BridgeDeps): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  switch (msg.method) {
    case 'initialize':
      return {
        result: {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          // The same identity the database server reports, so an agent cannot
          // tell the modes apart by name.
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        },
      };
    case 'tools/list':
      return { result: { tools: toolDefs() } };
    case 'tools/call': {
      const params = msg.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
      return { result: await callTool(name, args, deps) };
    }
    case 'ping':
      return { result: {} };
    default:
      return { error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
  }
}

function handleConnection(socket: Socket, deps: BridgeDeps, token: string): void {
  let authed = false;
  let unauthorizedAttempts = 0;
  // Persistent line buffer: TCP may split or coalesce lines across chunks.
  let buffer = '';
  const write = (payload: unknown): void => {
    if (socket.destroyed) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {
      /* client gone */
    }
  };
  const reject = (id: string | number | null, code: number, message: string): void => {
    write({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const onLine = (line: string): void => {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      reject(null, -32700, 'Parse error');
      return;
    }
    if (!msg || typeof msg !== 'object') {
      reject(null, -32600, 'Invalid Request');
      return;
    }
    if (!authed) {
      if (msg.method === 'auth' && typeof msg.params?.token === 'string' && safeEqual(msg.params.token, token)) {
        authed = true;
        write({ jsonrpc: '2.0', id: msg.id ?? null, result: { ok: true } });
        return;
      }
      unauthorizedAttempts += 1;
      if (unauthorizedAttempts >= MAX_UNAUTHORIZED_ATTEMPTS) {
        reject(msg.id ?? null, -32001, 'Too many unauthorized attempts');
        socket.destroy();
        return;
      }
      reject(msg.id ?? null, -32001, 'Unauthorized');
      return;
    }
    // A JSON-RPC notification omits `id` entirely. An explicit `id: null` is
    // an ordinary request that must be answered - the database server answers
    // it, and dropping it here left the client waiting for a reply that never
    // came.
    if (msg.id === undefined) return; // notification
    void dispatch(msg, deps)
      .then(({ result, error }) => {
        write(error ? { jsonrpc: '2.0', id: msg.id ?? null, error } : { jsonrpc: '2.0', id: msg.id ?? null, result });
      })
      .catch((err) => write({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: (err as Error).message } }));
  };

  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let cursor = 0;
    let index: number;
    while ((index = buffer.indexOf('\n', cursor)) !== -1) {
      const line = buffer.slice(cursor, index).trim();
      cursor = index + 1;
      if (line) onLine(line);
    }
    if (cursor > 0) buffer = buffer.slice(cursor);
    // Bound the unterminated tail so a pre-auth client cannot exhaust memory.
    if (buffer.length > MAX_LINE_LENGTH) {
      buffer = '';
      reject(null, -32600, 'Line too long');
      socket.destroy();
    }
  });

  socket.on('close', () => {
    buffer = '';
  });

  socket.on('error', () => {
    buffer = '';
  });
}

export function startAgentBridge(deps: BridgeDeps): BridgeHandle {
  const token = randomBytes(24).toString('hex');
  const isWindows = process.platform === 'win32';
  const activeSockets = new Set<Socket>();

  // A stale socket file from a crashed instance makes listen() fail with
  // EADDRINUSE; remove it first. Windows named pipes are reaped by the OS.
  if (!isWindows) removeIfExists(deps.socketPath);

  const server = createServer((socket) => {
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
    handleConnection(socket, deps, token);
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('error', (err) => deps.log.error('agent bridge error', { message: (err as Error).message }));
  server.listen(deps.socketPath, () => {
    deps.log.info('agent bridge listening', { socket: deps.socketPath });
    // Restrict the socket file itself to the owner on POSIX (default umask 022
    // would otherwise leave it world-accessible).
    if (!isWindows) {
      try {
        chmodSync(deps.socketPath, 0o600);
      } catch {
        /* best effort */
      }
    }
    // Advertise the bridge only once it is actually listening, so the config
    // file never points at a dead socket.
    try {
      mkdirSync(dirname(deps.configPath), { recursive: true });
      writeFileSync(deps.configPath, JSON.stringify({ socket: deps.socketPath, token }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      // mode is not honored on every platform/umask; enforce it explicitly.
      try {
        chmodSync(deps.configPath, 0o600);
      } catch {
        /* best effort (no-op on Windows) */
      }
    } catch (err) {
      deps.log.warn('failed to write bridge config', { message: (err as Error).message });
    }
  });

  return {
    stop: () => {
      for (const socket of activeSockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      activeSockets.clear();
      try {
        server.close();
      } catch {
        /* already closed */
      }
      if (!isWindows) removeIfExists(deps.socketPath);
      removeIfExists(deps.configPath);
    },
    info: { socket: deps.socketPath, configPath: deps.configPath },
  };
}
