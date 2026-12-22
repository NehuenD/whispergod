import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { callTool, listTools, type ToolResult } from './tools.js';
import { initializeResult } from './server.js';
import type { McpStore } from './store.js';

interface BridgeConfig {
  socket: string;
  token: string;
  /** Optional path to the app database (the bridge does not serve dictations). */
  dbPath?: string;
}

export interface BridgeClientOptions {
  /** The agent's input (defaults to stdin). */
  input?: Readable;
  /** The agent's output (defaults to stdout). */
  output?: Writable;
  /** Called once the proxy is done (defaults to exiting the process). */
  exit?: (code: number) => void;
  /** How long the proxy waits for in-flight replies before it closes anyway. */
  drainTimeoutMs?: number;
}

/** Prefix of the synthetic ids used for requests that arrive without an id. */
const NULL_ID_PREFIX = 'whispergod-null-id-';
/** How long the proxy waits for in-flight replies before it closes anyway. */
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
/** How long the proxy waits for the bridge to accept the auth handshake. */
const AUTH_TIMEOUT_MS = 10_000;

function readConfig(path: string): { config: BridgeConfig } | { error: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BridgeConfig>;
    if (!parsed.socket || !parsed.token) throw new Error('missing socket/token');
    return { config: { socket: parsed.socket, token: parsed.token, dbPath: parsed.dbPath } };
  } catch (err) {
    return { error: `cannot read bridge config ${path}: ${(err as Error).message}` };
  }
}

/** One JSON-RPC request from the agent, or null when the line is not one. */
function parseRequest(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The tool a tools/call request names, if any. */
function toolName(request: Record<string, unknown>): string | null {
  const params = request.params;
  if (typeof params !== 'object' || params === null) return null;
  const name = (params as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

/** The arguments of a tools/call request. */
function toolArgs(request: Record<string, unknown>): Record<string, unknown> {
  const params = request.params;
  if (typeof params !== 'object' || params === null) return {};
  const args = (params as { arguments?: unknown }).arguments;
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
}

/**
 * Proxy stdio JSON-RPC to the running app's local agent bridge.
 *
 * The proxy is the bridge mode of the MCP server: it advertises the same tool
 * set as the database mode (see tools.ts) and answers what the app's bridge
 * cannot. A request that arrives without an id is forwarded under a synthetic
 * id, because the app's bridge reads an id-less message as a notification and
 * never answers it. Every forwarded request is tracked, so the proxy always
 * drains its in-flight replies and exits instead of hanging.
 */
export function runBridgeClient(configPath: string, options: BridgeClientOptions = {}): void {
  const { input = process.stdin, output = process.stdout } = options;
  const exit = options.exit ?? ((code: number): void => process.exit(code));
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

  const read = readConfig(configPath);
  if ('error' in read) {
    process.stderr.write(`whispergod-mcp: ${read.error}\n`);
    exit(1);
    return;
  }
  const cfg = read.config;

  const socket = createConnection(cfg.socket);
  const queued: string[] = [];
  let ready = false;
  let closing = false;
  let buffer = '';
  let nullIds = 0;
  let localInFlight = 0;
  /** In-flight requests: the id sent to the bridge -> the id the agent used. */
  const pending = new Map<string | number, string | number | null>();
  /** The app's bridge does not serve dictations, so they come from the database. */
  let dictationStore: McpStore | null | undefined;

  let finished = false;
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    // Release the SQLite handle (and WAL/-shm access) on shutdown.
    if (dictationStore) {
      try {
        dictationStore.close();
      } catch {
        /* ignore */
      }
      dictationStore = null;
    }
    // Leave nothing behind: an open socket would keep the process alive.
    try {
      socket.destroy();
    } catch {
      /* already gone */
    }
    exit(code);
  };

  const writeLine = (line: string): void => {
    try {
      output.write(`${line}\n`);
    } catch {
      /* the agent is gone */
    }
  };

  const write = (payload: unknown): void => {
    writeLine(JSON.stringify(payload));
  };

  /**
   * The app database, opened once, for the dictation text the app's bridge
   * does not serve. The bridge config and the app database live in the same
   * user-data folder, so the database sits next to the config unless the
   * config names it.
   */
  const dictations = async (): Promise<McpStore | null> => {
    if (dictationStore === undefined) {
      const { openStore } = await import('./store.js');
      const path = cfg.dbPath ?? process.env.WHISPERGOD_DB ?? join(dirname(configPath), 'whispergod.sqlite');
      try {
        dictationStore = openStore(path);
      } catch {
        dictationStore = null;
      }
    }
    return dictationStore;
  };

  const maybeClose = (): void => {
    if (closing && pending.size === 0 && localInFlight === 0) socket.end();
  };

  /** The dictation text for a tools/call request, read from the app database. */
  const dictationResult = async (request: Record<string, unknown>): Promise<ToolResult> => {
    const store = await dictations();
    if (!store) {
      return {
        content: [
          {
            type: 'text',
            text: 'recent_dictations is unavailable in bridge mode: the app database could not be opened.',
          },
        ],
        isError: true,
      };
    }
    return callTool('recent_dictations', toolArgs(request), store);
  };

  /**
   * Handle one request line from the agent: answer it locally when the app's
   * bridge cannot, otherwise forward it and remember what it is waiting for.
   */
  const forward = (line: string): void => {
    const request = parseRequest(line);
    if (!request) {
      // Not a JSON-RPC request: the bridge answers with its own parse error,
      // exactly like the database server does.
      socket.write(`${line}\n`);
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(request, 'id');
    const method = typeof request.method === 'string' ? request.method : '';
    const id = hasId ? request.id : undefined;

    // A notification (no id) is answered with silence, in either mode.
    if (!hasId) return;

    if (method === 'initialize') {
      write({ jsonrpc: '2.0', id: id ?? null, result: initializeResult() });
      return;
    }
    if (method === 'tools/list') {
      // The tool set belongs to this server, not to the running app, so both
      // launch modes advertise the same tools.
      write({ jsonrpc: '2.0', id: id ?? null, result: { tools: listTools() } });
      return;
    }
    if (method === 'tools/call' && toolName(request) === 'recent_dictations') {
      // The app's bridge does not serve raw dictation text, so the proxy
      // answers it from the app database.
      localInFlight += 1;
      void dictationResult(request)
        .then((result) => {
          localInFlight -= 1;
          write({ jsonrpc: '2.0', id: id ?? null, result });
          maybeClose();
        })
        .catch((err: unknown) => {
          localInFlight -= 1;
          write({
            jsonrpc: '2.0',
            id: id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
          maybeClose();
        });
      return;
    }

    const originalId = typeof id === 'string' || typeof id === 'number' ? id : null;
    if (originalId === null) {
      // The app's bridge drops a request without an id (it reads one as a
      // notification and never answers it), so a null-id request travels
      // under a synthetic id and comes back with the agent's null id.
      const synthetic = `${NULL_ID_PREFIX}${++nullIds}`;
      pending.set(synthetic, null);
      socket.write(`${JSON.stringify({ ...request, id: synthetic })}\n`);
      return;
    }
    pending.set(originalId, originalId);
    socket.write(`${JSON.stringify(request)}\n`);
  };

  // If the bridge never answers the auth handshake (hung listener or a
  // non-JSON reply), fail loudly instead of hanging forever.
  const authTimer = setTimeout(() => {
    if (ready) return;
    process.stderr.write('whispergod-mcp: bridge authentication timed out\n');
    finish(1);
  }, AUTH_TIMEOUT_MS);
  authTimer.unref?.();

  socket.on('connect', () => {
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'auth', method: 'auth', params: { token: cfg.token } })}\n`);
  });

  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let cursor = 0;
    let index: number;
    while ((index = buffer.indexOf('\n', cursor)) !== -1) {
      const line = buffer.slice(cursor, index).trim();
      cursor = index + 1;
      if (!line) continue;
      let parsed: Record<string, unknown> | null = null;
      try {
        const value = JSON.parse(line) as unknown;
        parsed =
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
      } catch {
        parsed = null;
      }
      if (parsed && parsed.id === 'auth') {
        clearTimeout(authTimer);
        const error = parsed.error as { message?: string } | undefined;
        if (error) {
          process.stderr.write(
            `whispergod-mcp: bridge authentication failed: ${error.message ?? 'unauthorized'}\n`,
          );
          finish(1);
          return;
        }
        ready = true;
        for (const queuedLine of queued.splice(0)) forward(queuedLine);
        continue;
      }
      if (parsed && typeof parsed.id === 'string' && parsed.id.startsWith(NULL_ID_PREFIX)) {
        // The reply to a null-id request: hand the agent its own null id back.
        pending.delete(parsed.id);
        writeLine(JSON.stringify({ ...parsed, id: null }));
      } else {
        if (parsed && (typeof parsed.id === 'string' || typeof parsed.id === 'number')) pending.delete(parsed.id);
        writeLine(line);
      }
      maybeClose();
    }
    if (cursor > 0) buffer = buffer.slice(cursor);
  });

  socket.on('error', (err) => {
    buffer = '';
    process.stderr.write(`whispergod-mcp: bridge error: ${err.message}\n`);
    finish(1);
  });

  // A stdio MCP proxy stops when its input ends or the connection closes.
  socket.on('close', () => {
    buffer = '';
    finish(0);
  });

  // A closed stdout/stdin (host disconnect) must not surface as an unhandled
  // 'error' event and crash the proxy with a stack trace.
  output.on('error', () => finish(0));
  input.on('error', () => finish(0));

  const rl = createInterface({ input });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (ready) forward(trimmed);
    else queued.push(trimmed);
  });
  rl.on('close', () => {
    closing = true;
    maybeClose();
    // A reply that never arrives must not keep the proxy alive: the agent's
    // socket is closed and the process exits.
    const timer = setTimeout(() => socket.end(), drainTimeoutMs);
    timer.unref?.();
  });
}
