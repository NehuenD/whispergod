import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTool, listTools } from '../src/tools.js';
import { handleRequest } from '../src/server.js';
import { startFakeBridge, startProxy, waitFor, createFakeStore } from './helpers.js';

/**
 * The MCP server has two launch modes: `--db` (direct database) and
 * `--bridge-config` (the running app's local bridge). Both must expose the
 * same tools, so an agent written against one mode keeps working in the other.
 */
const CANONICAL_TOOLS = [
  'search',
  'list_meetings',
  'get_meeting',
  'list_notes',
  'get_note',
  'list_todos',
  'list_folders',
  'recent_dictations',
  'stats',
  'get_context',
];

test('the database mode advertises the canonical tool set', () => {
  assert.deepEqual(
    listTools().map((t) => t.name),
    CANONICAL_TOOLS,
  );
});

test('both launch modes advertise the same tools', async () => {
  const store = createFakeStore();
  const database = handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, store);
  const databaseTools = (database?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

  const bridge = await startFakeBridge();
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await waitFor(() => proxy.replies().length >= 1);
    const bridgeTools = (proxy.replies()[0]?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.deepEqual(bridgeTools, databaseTools);
    proxy.hangup();
  } finally {
    await bridge.close();
  }
});

test('every advertised tool is known to the server', () => {
  const store = createFakeStore();
  for (const name of listTools().map((t) => t.name)) {
    const result = callTool(name, {}, store);
    assert.doesNotMatch(result.content[0]?.text ?? '', /Unknown tool/, `${name} is advertised but not implemented`);
  }
});

test('the advertised limits are the numbers the handlers clamp to', () => {
  // The bridge used to advertise a limit of 200 for search and clamp to 25,
  // so the schema lied. Both modes now share one registry and one clamp.
  const maxOf = (name: string): number | null => {
    const tool = listTools().find((t) => t.name === name);
    const properties = tool?.inputSchema.properties as { limit?: { maximum?: number } } | undefined;
    return properties?.limit?.maximum ?? null;
  };
  assert.equal(maxOf('search'), 50);
  assert.equal(maxOf('list_meetings'), 200);
  assert.equal(maxOf('list_notes'), 500);
  assert.equal(maxOf('recent_dictations'), 200);
});
