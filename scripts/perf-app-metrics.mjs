/**
 * Sample the real app's per-process memory through the main-process inspector.
 *
 * Usage:
 *   node scripts/perf-app-metrics.mjs            # prints one snapshot
 *   node scripts/perf-app-metrics.mjs --watch    # samples every 200 ms
 *
 * The app must have been started with `--inspect=9229`.
 */
const port = Number(process.env.WG_INSPECT_PORT ?? 9229);

async function evaluate(expression) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.webSocketDebuggerUrl);
  if (!target) throw new Error('no inspector target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = (method, params) =>
    new Promise((resolve) => {
      const requestId = ++id;
      pending.set(requestId, resolve);
      ws.send(JSON.stringify({ id: requestId, method, params }));
    });
  await send('Runtime.enable', {});
  const reply = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    includeCommandLineAPI: true,
  });
  ws.close();
  if (reply.result?.exceptionDetails) {
    throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluate failed');
  }
  return reply.result?.result?.value;
}

const expression = `(() => {
  const req = typeof require === 'function'
    ? require
    : (process.mainModule && process.mainModule.require ? process.mainModule.require.bind(process.mainModule) : null);
  if (!req) return { error: 'no require in main context' };
  const electron = req('electron');
  if (!electron || !electron.app) return { error: 'no electron.app' };
  return { pid: process.pid, metrics: electron.app.getAppMetrics() };
})()`;

const show = (snapshot) => {
  if (!snapshot || snapshot.error) {
    console.log('metric error:', snapshot?.error);
    return;
  }
  let total = 0;
  const rows = snapshot.metrics.map((m) => {
    const ws = m.memory?.workingSetSize ?? 0; // KiB
    total += ws;
    return `${(m.type ?? '?').padEnd(10)} pid=${String(m.pid).padEnd(7)} ${(ws / 1024).toFixed(1)} MB`;
  });
  console.log(`main pid=${snapshot.pid} total working set=${(total / 1024).toFixed(1)} MB`);
  for (const row of rows) console.log('  ' + row);
};

if (process.argv.includes('--watch')) {
  setInterval(async () => {
    try {
      show(await evaluate(expression));
    } catch (error) {
      console.log('sample failed:', error.message);
    }
  }, 200);
} else {
  show(await evaluate(expression));
}
