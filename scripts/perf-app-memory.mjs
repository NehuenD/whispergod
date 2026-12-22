/**
 * App-level peak memory for one dictation shape, on a fresh app instance.
 *
 *   node scripts/perf-app-memory.mjs chunks   # current: 300 streamed blocks
 *   node scripts/perf-app-memory.mjs joined   # legacy: one 4.8 M-sample array
 *
 * Each invocation launches its own app with a throwaway userData dir
 * (`WHISPERGOD_USER_DATA`), warms the
 * surfaces a dictation creates, settles for 4 s, records a per-process baseline,
 * then runs a five-minute dictation while sampling `app.getAppMetrics()` every
 * 100 ms. The ASR request is intercepted in main and held for 1.8 s, so the
 * audio is resident at the peak instead of being freed immediately.
 *
 * Fresh instances per run matter: process working sets do not shrink promptly,
 * so measuring both shapes in one app made the second run's baseline carry the
 * first run's retained pages.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const MODE = process.argv[2] === 'joined' ? 'joined' : 'chunks';
const APP = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'whispergod', 'whispergod.exe');
const INSPECT = 9229;
const RENDERER = 9342;
const ASR_HOLD_MS = 1800;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect(webSocketDebuggerUrl) {
  const ws = new WebSocket(webSocketDebuggerUrl);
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
  return {
    async evaluate(expression) {
      const reply = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        includeCommandLineAPI: true,
      });
      if (reply.result?.exceptionDetails) {
        throw new Error(reply.result.exceptionDetails.exception?.description ?? 'evaluate failed');
      }
      return reply.result?.result?.value;
    },
    close: () => ws.close(),
  };
}

async function waitForTarget(fragment, port, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const found = list.find((t) => t.url.includes(fragment) && t.webSocketDebuggerUrl);
      if (found) return found;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`no target for ${fragment}`);
}

const appData = mkdtempSync(join(tmpdir(), 'wg-perf-appdata-'));
const app = spawn(APP, [`--inspect=${INSPECT}`, `--remote-debugging-port=${RENDERER}`], {
  env: { ...process.env, APPDATA: appData, WHISPERGOD_USER_DATA: appData, WHISPERGOD_OPEN_HUB: '1' },
  stdio: 'ignore',
});

let hub;
let recorder;
let main;
try {
  main = await connect((await waitForTarget('', INSPECT)).webSocketDebuggerUrl);
  hub = await connect((await waitForTarget('/hub/index.html', RENDERER)).webSocketDebuggerUrl);
  recorder = await connect((await waitForTarget('/recorder/index.html', RENDERER)).webSocketDebuggerUrl);

  const metricsExpression = `(() => {
    const req = typeof require === 'function' ? require : process.mainModule.require.bind(process.mainModule);
    return req('electron').app.getAppMetrics().map((m) => ({
      pid: m.pid,
      type: m.type,
      ws: m.memory && m.memory.workingSetSize ? m.memory.workingSetSize : 0,
    }));
  })()`;
  const sample = async () => main.evaluate(metricsExpression);

  await main.evaluate(`(() => {
    if (!globalThis.__perfOrigFetch) globalThis.__perfOrigFetch = globalThis.fetch;
    globalThis.__perfAudioRequests = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/audio/transcriptions')) {
        globalThis.__perfAudioRequests += 1;
        await new Promise((r) => setTimeout(r, ${ASR_HOLD_MS}));
        return new Response(JSON.stringify({ text: 'scripted dictation for the memory measurement', duration: 300 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return globalThis.__perfOrigFetch(url, init);
    };
    return true;
  })()`);

  await recorder.evaluate(`(() => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    osc.frequency.value = 220;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(dest);
    osc.start();
    window.__perfStream = dest.stream;
    navigator.mediaDevices = navigator.mediaDevices || {};
    navigator.mediaDevices.getUserMedia = async () => window.__perfStream;
    navigator.mediaDevices.enumerateDevices = async () => [
      { deviceId: 'perf-mic', kind: 'audioinput', label: 'perf mic', groupId: 'perf' },
    ];
    window.__wgSession = null;
    window.whispergodRecorder.onCommand((command) => {
      if (command && command.type === 'start') window.__wgSession = command.session;
    });
    return true;
  })()`);

  await hub.evaluate(`window.whispergod.setSettings({
    asr: {
      provider: 'openai-compatible',
      language: 'en',
      openai: { baseUrl: 'http://127.0.0.1:8199/v1', apiKey: 'perf', model: 'whisper-1' },
      fallback: { enabled: false, baseUrl: '', apiKey: '', model: '' },
    },
    formatting: { mode: 'fast-local' },
  })`);
  await sleep(800);

  const startDictation = async () => {
    await recorder.evaluate(`window.__wgSession = null`);
    await hub.evaluate(`window.whispergod.toggleDictation()`);
    for (let i = 0; i < 100; i += 1) {
      const session = await recorder.evaluate(`window.__wgSession`);
      if (session) return session;
      await sleep(100);
    }
    throw new Error('the recorder never received a session');
  };
  const stopDictation = async () => {
    await hub.evaluate(`window.whispergod.toggleDictation()`);
    await sleep(1500);
  };

  const recorderPid = await main.evaluate(`(() => {
    const req = typeof require === 'function' ? require : process.mainModule.require.bind(process.mainModule);
    const { webContents } = req('electron');
    const wc = webContents.getAllWebContents().find((w) => w.getURL().includes('/recorder/index.html'));
    return wc ? wc.getOSProcessId() : null;
  })()`);

  // Warm up once: creates the overlay/window set a dictation needs, so the
  // baseline below already includes it.
  {
    const session = await startDictation();
    await recorder.evaluate(`window.whispergodRecorder.send({ type: 'chunk', samples: new Float32Array(1600).fill(0.05), sampleRate: 16000, session: ${JSON.stringify(session)} })`);
    await recorder.evaluate(`window.whispergodRecorder.send({ type: 'result', samples: new Float32Array(0), sampleRate: 16000, session: ${JSON.stringify(session)} })`);
    await sleep(ASR_HOLD_MS + 900);
    await stopDictation();
  }
  // Let the renderers settle after the warm-up.
  await sleep(4000);

  const baselineSamples = [];
  for (let i = 0; i < 5; i += 1) {
    baselineSamples.push(await sample());
    await sleep(200);
  }
  const baseline = new Map();
  for (const snapshot of baselineSamples) {
    for (const m of snapshot ?? []) {
      baseline.set(m.pid, Math.max(baseline.get(m.pid) ?? 0, m.ws));
    }
  }

  const peak = new Map();
  let timer = null;
  const tick = async () => {
    const snapshot = await sample();
    for (const m of snapshot ?? []) {
      peak.set(m.pid, Math.max(peak.get(m.pid) ?? 0, m.ws));
    }
  };
  await tick();
  timer = setInterval(tick, 100);

  const session = await startDictation();
  if (MODE === 'chunks') {
    await recorder.evaluate(`(() => {
      for (let i = 0; i < 300; i += 1) {
        window.whispergodRecorder.send({
          type: 'chunk',
          samples: new Float32Array(16000).fill(0.05),
          sampleRate: 16000,
          session: ${JSON.stringify(session)},
        });
      }
      window.whispergodRecorder.send({ type: 'result', samples: new Float32Array(0), sampleRate: 16000, session: ${JSON.stringify(session)} });
      return true;
    })()`);
  } else {
    await recorder.evaluate(`(() => {
      window.__perfBig = new Float32Array(16000 * 300).fill(0.05);
      window.whispergodRecorder.send({ type: 'result', samples: window.__perfBig, sampleRate: 16000, session: ${JSON.stringify(session)} });
      return true;
    })()`);
  }
  await sleep(ASR_HOLD_MS + 1200);
  clearInterval(timer);

  const requests = await main.evaluate(`globalThis.__perfAudioRequests`);
  const delta = (pid) => (((peak.get(pid) ?? 0) - (baseline.get(pid) ?? 0)) / 1024).toFixed(1);
  const deltas = [...peak.entries()]
    .map(([pid, ws]) => ({ pid, mb: +(((ws - (baseline.get(pid) ?? 0)) / 1024).toFixed(1)) }))
    .filter((row) => row.mb > 0)
    .sort((a, b) => b.mb - a.mb);
  const baseMb = (pid) => +(((baseline.get(pid) ?? 0) / 1024).toFixed(1));
  console.log(JSON.stringify({
    mode: MODE,
    mainPid: app.pid,
    recorderPid,
    mainBaselineMb: baseMb(app.pid),
    recorderBaselineMb: baseMb(recorderPid),
    pathBaselineMb: +(baseMb(app.pid) + baseMb(recorderPid)).toFixed(1),
    mainDeltaMb: +delta(app.pid),
    recorderDeltaMb: +delta(recorderPid),
    pathDeltaMb: +(+delta(app.pid) + +delta(recorderPid)).toFixed(1),
    topDeltas: deltas.slice(0, 6),
    asrRequests: requests,
  }));

  await recorder.evaluate(`window.__perfBig = null`).catch(() => undefined);
  await stopDictation();
} finally {
  try { hub?.close(); } catch { /* ignore */ }
  try { recorder?.close(); } catch { /* ignore */ }
  try { main?.close(); } catch { /* ignore */ }
  app.kill();
  await sleep(1200);
  rmSync(appData, { recursive: true, force: true });
}
