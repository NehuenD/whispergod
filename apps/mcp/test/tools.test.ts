import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { callTool, listTools } from '../src/tools.js';
import { handleRequest, runServer } from '../src/server.js';
import { escapeLike } from '../src/store.js';
import type { McpStore, StoreCounts } from '../src/store.js';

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

const store: McpStore = {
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
  search: (query, limit) => [{ kind: 'meeting', id: 'm1', title: 'Budget', snippet: `…${query}…` }].slice(0, limit),
  counts: (): StoreCounts => ({ meetings: 1, notes: 1, todos: 1, dictations: 1 }),
  close: () => {},
};

/** A store whose getMeeting throws, to exercise the -32603 dispatch guard. */
const throwingStore: McpStore = {
  ...store,
  getMeeting: () => {
    throw new Error('boom');
  },
};

/** Drive runServer with newline-delimited input over in-memory streams and collect parsed replies. */
async function runLines(lines: string[]): Promise<unknown[]> {
  const input = new PassThrough();
  const written: string[] = [];
  const output = new Writable({
    write(chunk, _enc, cb) {
      written.push(String(chunk));
      cb();
    },
  });
  runServer(store, input, output);
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return written.map((chunk) => JSON.parse(chunk.trim()) as unknown);
}

test('listTools advertises the core tools', () => {
  const names = listTools().map((t) => t.name);
  for (const expected of ['search', 'list_meetings', 'get_meeting', 'list_notes', 'get_note', 'list_todos', 'stats']) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
});

test('search schema limit matches the 50-row implementation clamp', () => {
  const search = listTools().find((t) => t.name === 'search');
  const limit = (search?.inputSchema as { properties: { limit: { maximum: number } } }).properties.limit;
  assert.equal(limit.maximum, 50);
});

test('callTool search returns matching hits', () => {
  const res = callTool('search', { query: 'budget' }, store);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /m1/);
});

test('callTool search requires a query', () => {
  const res = callTool('search', {}, store);
  assert.equal(res.isError, true);
});

test('callTool get_meeting returns detail and errors on a miss', () => {
  assert.match(callTool('get_meeting', { id: 'm1' }, store).content[0].text, /50k/);
  assert.equal(callTool('get_meeting', { id: 'nope' }, store).isError, true);
});

test('callTool rejects unknown tools', () => {
  assert.equal(callTool('frobnicate', {}, store).isError, true);
});

test('callTool stats counts every collection via store.counts()', () => {
  const stats = JSON.parse(callTool('stats', {}, store).content[0].text) as Record<string, number>;
  assert.deepEqual(stats, { meetings: 1, notes: 1, todos: 1, dictations: 1 });
});

test('recent_dictations works without any opt-in', () => {
  // The app is permanently local-first: there is no plan to gate a local
  // feature on, so the dictation tool must not refuse on its own.
  const previous = process.env.WHISPERGOD_MCP_ALLOW_DICTATIONS;
  try {
    delete process.env.WHISPERGOD_MCP_ALLOW_DICTATIONS;
    const res = callTool('recent_dictations', {}, store);
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /h1/);
  } finally {
    if (previous === undefined) delete process.env.WHISPERGOD_MCP_ALLOW_DICTATIONS;
    else process.env.WHISPERGOD_MCP_ALLOW_DICTATIONS = previous;
  }
});

test('get_context reports that it needs the running app', () => {
  const res = callTool('get_context', {}, store);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /bridge mode/);
});

test('escapeLike escapes LIKE metacharacters', () => {
  assert.equal(escapeLike('50%_\\'), '50\\%\\_\\\\');
  assert.equal(escapeLike('plain'), 'plain');
});

test('handleRequest initialize returns the protocol version', () => {
  const res = handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, store);
  assert.ok(res);
  assert.equal((res.result as { protocolVersion: string }).protocolVersion, '2024-11-05');
});

test('handleRequest tools/list returns the tool definitions', () => {
  const res = handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, store);
  assert.ok(res);
  assert.ok(Array.isArray((res.result as { tools: unknown[] }).tools));
});

test('handleRequest tools/call routes to the tool', () => {
  const res = handleRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_notes', arguments: {} } },
    store,
  );
  assert.ok(res);
  assert.match(JSON.stringify(res.result), /Ideas/);
});

test('handleRequest rejects unknown methods', () => {
  const res = handleRequest({ jsonrpc: '2.0', id: 4, method: 'bogus' }, store);
  assert.ok(res);
  assert.equal(res.error?.code, -32601);
});

test('handleRequest treats non-object JSON as -32600 and never throws', () => {
  for (const value of [null, 42, 'hello', true]) {
    const res = handleRequest(value, store);
    assert.ok(res, `expected a reply for ${JSON.stringify(value)}`);
    assert.equal(res.id, null);
    assert.equal(res.error?.code, -32600);
  }
});

test('handleRequest rejects batch arrays with -32600', () => {
  const res = handleRequest([{ jsonrpc: '2.0', id: 1, method: 'ping' }], store);
  assert.ok(res);
  assert.equal(res.id, null);
  assert.equal(res.error?.code, -32600);
});

test('handleRequest keeps genuine notifications silent', () => {
  assert.equal(handleRequest({ jsonrpc: '2.0', method: 'ping' }, store), null);
});

test('handleRequest answers an explicit id:null request', () => {
  const res = handleRequest({ jsonrpc: '2.0', id: null, method: 'ping' }, store);
  assert.ok(res);
  assert.equal(res.id, null);
  assert.deepEqual(res.result, {});
});

test('handleRequest converts a throwing store into -32603', () => {
  const res = handleRequest(
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_meeting', arguments: { id: 'm1' } } },
    throwingStore,
  );
  assert.ok(res);
  assert.equal(res.id, 9);
  assert.equal(res.error?.code, -32603);
  assert.match(res.error?.message ?? '', /boom/);
});

test('runServer replies to null, bad JSON, batch and a valid request without crashing', async () => {
  const replies = (await runLines(['null', 'not json', '[1]', '{"jsonrpc":"2.0","id":1,"method":"initialize"}'])) as Array<{
    id: string | number | null;
    error?: { code: number };
    result?: { protocolVersion?: string };
  }>;
  assert.equal(replies.length, 4);

  assert.equal(replies[0]?.id, null);
  assert.equal(replies[0]?.error?.code, -32600);

  assert.equal(replies[1]?.id, null);
  assert.equal(replies[1]?.error?.code, -32700);

  assert.equal(replies[2]?.id, null);
  assert.equal(replies[2]?.error?.code, -32600);

  assert.equal(replies[3]?.id, 1);
  assert.equal(replies[3]?.result?.protocolVersion, '2024-11-05');
});
