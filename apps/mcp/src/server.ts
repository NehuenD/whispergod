import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { McpStore } from './store.js';
import { callTool, listTools } from './tools.js';
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_SERVER_VERSION } from './tool-defs.js';

export const PROTOCOL_VERSION = MCP_PROTOCOL_VERSION;
export const SERVER_NAME = MCP_SERVER_NAME;
export const SERVER_VERSION = MCP_SERVER_VERSION;

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface RpcError {
  code: number;
  message: string;
}

export interface RpcResponse {
  id: string | number | null;
  result?: unknown;
  error?: RpcError;
}

type DispatchResult = { result?: unknown; error?: RpcError };

/** A parsed JSON value is a usable request only when it is a non-null, non-array object. */
function isJsonObject(value: unknown): value is RpcRequest {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The result both launch modes report for an initialize request. */
export function initializeResult(): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

/** Dispatch one validated JSON-RPC request (result/error only, no id, no I/O). */
function dispatch(req: RpcRequest, store: McpStore): DispatchResult {
  switch (req.method) {
    case 'initialize':
      return { result: initializeResult() };
    case 'tools/list':
      return { result: { tools: listTools() } };
    case 'tools/call': {
      const params = req.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      return { result: callTool(name, args, store) };
    }
    case 'ping':
      return { result: {} };
    default:
      return { error: { code: -32601, message: `Method not found: ${String(req.method)}` } };
  }
}

/**
 * Turn one parsed JSON value into a reply (no I/O).
 *
 * - Malformed structures yield JSON-RPC errors with `id: null` (never throw).
 * - A batch array is a valid Input but unsupported, so it gets `-32600`.
 * - A genuine notification (object with `method` and no id) returns `null` (stay silent).
 * - Exceptions from dispatch are caught here and returned as `-32603`.
 */
export function handleRequest(value: unknown, store: McpStore): RpcResponse | null {
  if (Array.isArray(value)) {
    return { id: null, error: { code: -32600, message: 'Batch requests are not supported' } };
  }
  if (!isJsonObject(value)) {
    return { id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const rawId = value.id;
  const id: string | number | null = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;

  if (typeof value.method !== 'string') {
    return { id, error: { code: -32600, message: 'Invalid Request' } };
  }
  // A JSON-RPC notification omits `id` entirely. An explicit `id: null` is an
  // ordinary request that must be answered (with `id: null`).
  if (!Object.prototype.hasOwnProperty.call(value, 'id')) return null;

  try {
    return { id, ...dispatch(value, store) };
  } catch (err) {
    return { id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } };
  }
}

/** Write one JSON line, tolerating a closed output stream (e.g. EPIPE). */
function writeJson(output: Writable, payload: unknown): void {
  try {
    output.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Output is gone; nothing sensible left to do.
  }
}

/** Max characters accepted for one request line (bounds memory on hostile input). */
const MAX_LINE_LENGTH = 1_000_000;

/** Serve newline-delimited JSON-RPC over stdio until the input closes. */
export function runServer(store: McpStore, input: Readable = process.stdin, output: Writable = process.stdout): void {
  output.on('error', () => {
    // Swallow stream errors (typically EPIPE) so they never crash the process.
  });
  const rl = createInterface({ input });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (trimmed.length > MAX_LINE_LENGTH) {
      writeJson(output, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
      return;
    }

    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      writeJson(output, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    let reply: RpcResponse | null;
    try {
      reply = handleRequest(value, store);
    } catch (err) {
      reply = { id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } };
    }
    if (reply === null) return;

    if (reply.error) {
      writeJson(output, { jsonrpc: '2.0', id: reply.id, error: reply.error });
    } else {
      writeJson(output, { jsonrpc: '2.0', id: reply.id, result: reply.result });
    }
  });
}
