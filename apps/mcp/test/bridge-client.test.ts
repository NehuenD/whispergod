import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBridgeClient } from '../src/bridge-client.js';
import { listTools } from '../src/tools.js';
import { startFakeBridge, startProxy, waitFor, createTempDatabase } from './helpers.js';

test('the bridge proxy authenticates with the token from the bridge config', async () => {
  const bridge = await startFakeBridge({ token: 'secret-token' });
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    await waitFor(() => bridge.received.length >= 2);
    const auth = JSON.parse(bridge.received[0] as string) as { method: string; params: { token: string } };
    assert.equal(auth.method, 'auth');
    assert.equal(auth.params.token, 'secret-token');
    proxy.hangup();
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy answers a null-id request with a null id', async () => {
  const bridge = await startFakeBridge();
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }));
    await waitFor(() => proxy.replies().length >= 1);
    const reply = proxy.replies()[0];
    assert.equal(reply?.id, null);
    assert.ok(reply?.result, 'the agent must get an answer');

    // The app's bridge reads a request without an id as a notification and
    // never answers it, so the proxy must not send one.
    for (const line of bridge.received) {
      const msg = JSON.parse(line) as { method: string; id?: unknown };
      if (msg.method === 'auth') continue;
      assert.notEqual(msg.id, null);
    }
    proxy.hangup();
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy advertises the same tools as the database mode', async () => {
  const bridge = await startFakeBridge();
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await waitFor(() => proxy.replies().length >= 1);
    const reply = proxy.replies()[0];
    const tools = (reply?.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      listTools().map((t) => t.name),
    );
    // The tool set is the server's own, not the running app's.
    assert.ok(!bridge.received.some((line) => (JSON.parse(line) as { method: string }).method === 'tools/list'));
    proxy.hangup();
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy answers initialize with the server identity', async () => {
  const bridge = await startFakeBridge();
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize' }));
    await waitFor(() => proxy.replies().length >= 1);
    const result = proxy.replies()[0]?.result as { serverInfo: { name: string } };
    assert.equal(result.serverInfo.name, 'whispergod-mcp');
    proxy.hangup();
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy serves dictations from the app database', async () => {
  const db = createTempDatabase();
  const bridge = await startFakeBridge({ dbPath: db.path });
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'recent_dictations', arguments: { limit: 1 } },
      }),
    );
    await waitFor(() => proxy.replies().length >= 1);
    const reply = proxy.replies()[0];
    const result = reply?.result as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]?.text ?? '', /edited one/);
    // The app's bridge does not serve dictations, so it never saw the call.
    assert.ok(!bridge.received.some((line) => line.includes('recent_dictations')));
    proxy.hangup();
    await waitFor(() => proxy.exitCode() !== null);
  } finally {
    await bridge.close();
    db.cleanup();
  }
});

test('the bridge proxy exits once the agent hangs up and every reply arrived', async () => {
  const bridge = await startFakeBridge();
  try {
    const proxy = startProxy(bridge.configPath);
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }));
    await waitFor(() => proxy.replies().length >= 1);
    proxy.hangup();
    // The default drain timeout is far longer than this: the proxy must exit
    // on its own, not wait for the timeout.
    await waitFor(() => proxy.exitCode() !== null, 1_000);
    assert.equal(proxy.exitCode(), 0);
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy exits even when a reply never arrives', async () => {
  const bridge = await startFakeBridge({ silent: ['ping'] });
  try {
    const proxy = startProxy(bridge.configPath, { drainTimeoutMs: 50 });
    proxy.send(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }));
    await waitFor(() => bridge.received.length >= 2);
    proxy.hangup();
    await waitFor(() => proxy.exitCode() !== null);
    assert.equal(proxy.exitCode(), 0);
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy fails when the bridge rejects the token', async () => {
  const bridge = await startFakeBridge({ token: 'right', configToken: 'wrong' });
  try {
    const proxy = startProxy(bridge.configPath);
    await waitFor(() => proxy.exitCode() !== null);
    assert.equal(proxy.exitCode(), 1);
  } finally {
    await bridge.close();
  }
});

test('the bridge proxy fails when the bridge config cannot be read', () => {
  const codes: number[] = [];
  // The config file does not exist: the proxy must say so and stop.
  runBridgeClient('does-not-exist.json', {
    exit: (code) => codes.push(code),
  });
  assert.deepEqual(codes, [1]);
});
