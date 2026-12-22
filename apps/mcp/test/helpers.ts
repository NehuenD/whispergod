import { createServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import { runBridgeClient } from '../src/bridge-client.js';
import type { McpStore, StoreCounts } from '../src/store.js';

export interface FakeBridge {
  /** The bridge config file the client is pointed at. */
  configPath: string;
  /** Every request line the bridge received, auth included. */
  received: string[];
  close(): Promise<void>;
}

export interface FakeBridgeOptions {
  /** The token the bridge accepts (defaults to 'test-token'). */
  token?: string;
  /** The token written into the config file (defaults to the accepted one). */
  configToken?: string;
  /** Path of the app database written into the config file. */
  dbPath?: string;
  /** Methods the bridge never answers. */
  silent?: string[];
}

/**
 * A stand-in for the running app's agent bridge: it authenticates the client,
 * answers every request with its id, and - like the app's bridge - reads a
 * request without an id as a notification and never answers it.
 */
export async function startFakeBridge(options: FakeBridgeOptions = {}): Promise<FakeBridge> {
  const token = options.token ?? 'test-token';
  const silent = new Set(options.silent ?? []);
  const received: string[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {
      /* the client went away */
    });
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        received.push(line);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const method = typeof msg.method === 'string' ? msg.method : '';
        const id = msg.id;
        if (method === 'auth') {
          const params = msg.params as { token?: string } | undefined;
          const reply =
            params?.token === token
              ? { jsonrpc: '2.0', id, result: { ok: true } }
              : { jsonrpc: '2.0', id, error: { code: -32001, message: 'Unauthorized' } };
          socket.write(`${JSON.stringify(reply)}\n`);
          continue;
        }
        if (id === undefined || id === null) continue;
        if (silent.has(method)) continue;
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { method } })}\n`);
      }
    });
  });

  // The app's bridge listens on a named pipe (Windows) or a socket file, and
  // the client connects to it by path.
  const dir = mkdtempSync(join(tmpdir(), 'whispergod-mcp-bridge-'));
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\whispergod-mcp-test-${process.pid}-${Date.now()}`
      : join(dir, 'bridge.sock');
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const configPath = join(dir, 'agent-bridge.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      socket: socketPath,
      token: options.configToken ?? token,
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    }),
  );
  return {
    configPath,
    received,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface Proxy {
  /** Send one line to the proxy, as the agent would. */
  send(line: string): void;
  /** The replies the agent received so far. */
  replies(): Array<Record<string, unknown>>;
  /** Close the agent's input: the agent hangs up. */
  hangup(): void;
  /** The code the proxy exited with, or null while it is still running. */
  exitCode(): number | null;
}

/** Run the bridge proxy against a fake bridge and drive it like an agent. */
export function startProxy(configPath: string, options: { drainTimeoutMs?: number } = {}): Proxy {
  const input = new PassThrough();
  const written: string[] = [];
  const output = new Writable({
    write(chunk, _enc, cb) {
      written.push(String(chunk));
      cb();
    },
  });
  let code: number | null = null;
  runBridgeClient(configPath, {
    input,
    output,
    exit: (value) => {
      code = value;
    },
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
  });
  return {
    send: (line) => input.write(`${line}\n`),
    replies: () =>
      written
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.length > 0)
        .map((chunk) => JSON.parse(chunk) as Record<string, unknown>),
    hangup: () => input.end(),
    exitCode: () => code,
  };
}

/** Wait until a condition holds, or fail the test. */
export async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the MCP proxy');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface TempDatabase {
  /** The path of the SQLite file. */
  path: string;
  cleanup(): void;
}

/** A throwaway database with the app's schema and a few rows. */
export function createTempDatabase(): TempDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'whispergod-mcp-db-'));
  const path = join(dir, 'whispergod.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE Meetings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      endedAt TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      durationMs INTEGER DEFAULT 0,
      transcript TEXT NOT NULL DEFAULT '',
      summary TEXT,
      actionItems TEXT,
      notes TEXT,
      folderId TEXT
    );
    CREATE TABLE TranscriptSegments (
      id TEXT PRIMARY KEY,
      meetingId TEXT NOT NULL,
      startMs INTEGER NOT NULL DEFAULT 0,
      endMs INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL DEFAULT '',
      speaker TEXT
    );
    CREATE TABLE Notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      modifiedAt TEXT NOT NULL
    );
    CREATE TABLE Todos (
      id TEXT PRIMARY KEY,
      meetingId TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      sortOrder REAL NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      modifiedAt TEXT NOT NULL
    );
    CREATE TABLE Folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      modifiedAt TEXT NOT NULL
    );
    CREATE TABLE History (
      id TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL,
      asrText TEXT NOT NULL,
      formattedText TEXT NOT NULL,
      editedText TEXT,
      app TEXT,
      numWords INTEGER DEFAULT 0
    );
  `);
  db.exec(`
    INSERT INTO Meetings VALUES
      ('m1', 'Budget review', '2026-10-12T00:00:00Z', NULL, 'done', 60000, 'we agreed 50k', 'a summary', 'an action', 'a note', 'f1'),
      ('m2', 'Standup', '2026-10-11T00:00:00Z', NULL, 'idle', 0, 'morning all', NULL, NULL, NULL, NULL);
    INSERT INTO TranscriptSegments VALUES
      ('s1', 'm1', 1000, 2000, 'we agreed 50k', 'Sam'),
      ('s2', 'm1', 2000, 3000, 'and 20k for ads', 'Ana');
    INSERT INTO Notes VALUES ('n1', 'Ideas', 'ship the mcp server', 1, '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z');
    INSERT INTO Todos VALUES
      ('t1', 'm1', 'Email Sam', 'open', 0, '2026-10-12T00:00:00Z', '2026-10-12T00:00:00Z'),
      ('t2', NULL, 'Ship it', 'done', 0, '2026-10-11T00:00:00Z', '2026-10-11T00:00:00Z');
    INSERT INTO Folders VALUES ('f1', 'Work', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
    INSERT INTO History VALUES
      ('h1', '2026-10-12T00:00:00Z', 'asr one', 'formatted one', 'edited one', 'Slack', 3),
      ('h2', '2026-10-11T00:00:00Z', 'asr two', '', NULL, NULL, 2);
  `);
  db.close();
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** An in-memory store, for the tests that do not need a database. */
export function createFakeStore(): McpStore {
  const meeting = {
    id: 'm1',
    title: 'Budget',
    createdAt: '2026-10-12T00:00:00Z',
    endedAt: null,
    status: 'done',
    durationMs: 60_000,
    hasSummary: true,
    folderId: null,
  };
  return {
    listMeetings: (limit) => [meeting].slice(0, limit),
    getMeeting: (id) =>
      id === 'm1'
        ? { ...meeting, transcript: 'we agreed 50k', summary: 's', actionItems: 'a', notes: null, segments: [] }
        : null,
    listNotes: (limit) =>
      [{ id: 'n1', title: 'Ideas', content: 'ship it', pinned: false, createdAt: '', modifiedAt: '' }].slice(0, limit),
    getNote: (id) =>
      id === 'n1' ? { id: 'n1', title: 'Ideas', content: 'ship it', pinned: false, createdAt: '', modifiedAt: '' } : null,
    listTodos: (limit) =>
      [{ id: 't1', title: 'Email Sam', status: 'open', meetingId: 'm1', createdAt: '' }].slice(0, limit),
    listFolders: (limit) => [{ id: 'f1', name: 'Work' }].slice(0, limit),
    listDictations: (limit) => [{ id: 'h1', createdAt: '', app: 'Slack', text: 'hi', numWords: 1 }].slice(0, limit),
    search: (query, limit) =>
      [{ kind: 'meeting' as const, id: 'm1', title: 'Budget', snippet: `…${query}…` }].slice(0, limit),
    counts: (): StoreCounts => ({ meetings: 1, notes: 1, todos: 1, dictations: 1 }),
    close: () => {},
  };
}
