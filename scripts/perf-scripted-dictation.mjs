/**
 * End-to-end peak-memory measurement for the dictation path.
 *
 * It drives the REAL app (main + recorder + hub renderers) through a synthetic
 * five-minute dictation and samples `app.getAppMetrics()` from the main-process
 * inspector. The ASR HTTP call is intercepted in the main process (1.8 s delay)
 * so the audio is held for the duration of the "model call", which is when the
 * peak matters.
 *
 * Two runs are measured on the same app:
 *   A. streamed chunks (the current path): 300 x 1 s blocks across IPC, encoded
 *      straight into the WAV; the renderer never holds the utterance.
 *   B. one pre-joined array (the legacy shape): the renderer allocates 4.8 M
 *      samples (19.2 MB) and sends it as one `result`; that array stays alive
 *      for the request, on top of the main-process copy.
 *
 * Usage:
 *   node scripts/perf-scripted-dictation.mjs
 * The app is launched by this script with a throwaway userData dir
 * (`WHISPERGOD_USER_DATA`), so the real settings/history are never touched.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const APP = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'whispergod', 'whispergod.exe');
const INSPECT = 9229;
const RENDERER = 9342;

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

async function target(fragment, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${RENDERER}/json/list`)).json();
      const found = list.find((t) => t.url.includes(fragment) && t.webSocketDebuggerUrl);
      if (found) return found;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`no renderer target for ${fragment}`);
}

async function mainTarget(tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${INSPECT}/json/list`)).json();
      const found = list.find((t) => t.webSocketDebuggerUrl);
      if (found) return found;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error('main inspector did not start');
}

const appData = mkdtempSync(join(tmpdir(), 'wg-perf-appdata-'));
const app = spawn(APP, [`--inspect=${INSPECT}`, `--remote-debugging-port=${RENDERER}`], {
  env: { ...process.env, APPDATA: appData, WHISPERGOD_USER_DATA: appData, WHISPERGOD_OPEN_HUB: '1' },
  stdio: 'ignore',
});

const main = await connect((await mainTarget()).webSocketDebuggerUrl);
const hub = await connect((await target('/hub/index.html')).webSocketDebuggerUrl);
const recorder = await connect((await target('/recorder/index.html')).webSocketDebuggerUrl);

// Metrics through the main process.
const metricsExpression = `(() => {
  const req = typeof require === 'function' ? require : process.mainModule.require.bind(process.mainModule);
  const app = req('electron').app;
  return app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, ws: m.memory && m.memory.workingSetSize ? m.memory.workingSetSize : 0 }));
})()`;

const sample = async () => {
  try {
    return await main.evaluate(metricsExpression);
  } catch {
    return null;
  }
};

// Intercept the ASR request in main and hold it, so the peak is observable.
await main.evaluate(`(() => {
  if (!globalThis.__perfOrigFetch) globalThis.__perfOrigFetch = globalThis.fetch;
  globalThis.__perfAudioRequests = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/audio/transcriptions')) {
      globalThis.__perfAudioRequests += 1;
      await new Promise((r) => setTimeout(r, 1800));
      return new Response(JSON.stringify({ text: 'scripted dictation for the memory measurement', duration: 300 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return globalThis.__perfOrigFetch(url, init);
  };
  return true;
})()`);

// A synthetic microphone so the recorder starts without hardware.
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

// Point the ASR at the intercepted endpoint (throwaway profile only).
await hub.evaluate(`window.whispergod.setSettings({
  asr: {
    provider: 'openai-compatible',
    language: 'en',
    openai: { baseUrl: 'http://127.0.0.1:8199/v1', apiKey: 'perf', model: 'whisper-1' },
    fallback: { enabled: false, baseUrl: '', apiKey: '', model: '' },
  },
  formatting: { mode: 'fast-local' },
})`);
await sleep(500);

const startDictation = async () => {
  await recorder.evaluate(`window.__wgSession = null`);
  await hub.evaluate(`window.whispergod.toggleDictation()`);
  for (let i = 0; i < 80; i += 1) {
    const session = await recorder.evaluate(`window.__wgSession`);
    if (session) return session;
    await sleep(100);
  }
  throw new Error('the recorder never received a session');
};

const stopDictation = async () => {
  await hub.evaluate(`window.whispergod.toggleDictation()`);
  await sleep(1200);
};

let peak = { total: 0, main: 0, perPid: new Map() };
let sampling = null;
const beginSampling = async () => {
  peak = { total: 0, main: 0, perPid: new Map() };
  const tick = async () => {
    const snapshot = await sample();
    if (!snapshot) return;
    let total = 0;
    for (const m of snapshot) {
      total += m.ws;
      peak.perPid.set(m.pid, Math.max(peak.perPid.get(m.pid) ?? 0, m.ws));
      if (m.pid === app.pid) peak.main = Math.max(peak.main, m.ws);
    }
    peak.total = Math.max(peak.total, total);
  };
  await tick();
  sampling = setInterval(tick, 100);
};
const endSampling = async () => {
  if (sampling) clearInterval(sampling);
  sampling = null;
  await sleep(50);
  return {
    totalMb: +(peak.total / 1024).toFixed(1),
    mainMb: +(peak.main / 1024).toFixed(1),
    top: [...peak.perPid.entries()]
      .map(([pid, ws]) => ({ pid, mb: +(ws / 1024).toFixed(1) }))
      .sort((a, b) => b.mb - a.mb)
      .slice(0, 6),
  };
};

const recorderPid = await main.evaluate(`(() => {
  const req = typeof require === 'function' ? require : process.mainModule.require.bind(process.mainModule);
  const { webContents } = req('electron');
  const wc = webContents.getAllWebContents().find((w) => w.getURL().includes('/recorder/index.html'));
  return wc ? wc.getOSProcessId() : null;
})()`);
if (!recorderPid) throw new Error('could not resolve the recorder process');
console.log(`main pid=${app.pid} recorder pid=${recorderPid}`);

const idle = await sample();
const idleTotal = idle ? idle.reduce((n, m) => n + m.ws, 0) / 1024 : 0;
console.log(`idle total working set: ${idleTotal.toFixed(1)} MB`);

// Warm up the surfaces a dictation creates (overlay etc.) so both runs are
// measured with the same set of processes alive.
{
  const session = await startDictation();
  await recorder.evaluate(`window.whispergodRecorder.send({ type: 'chunk', samples: new Float32Array(1600).fill(0.05), sampleRate: 16000, session: ${JSON.stringify(session)} })`);
  await recorder.evaluate(`window.whispergodRecorder.send({ type: 'result', samples: new Float32Array(0), sampleRate: 16000, session: ${JSON.stringify(session)} })`);
  await sleep(2400);
  await stopDictation();
}

// A. streamed chunks, five minutes of 16 kHz audio.
{
  const session = await startDictation();
  const before = await sample();
  const basePid = new Map((before ?? []).map((m) => [m.pid, m.ws]));
  await beginSampling();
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
  await sleep(2600);
  const result = await endSampling();
  const deltaFor = (pid) => ((peak.perPid.get(pid) ?? 0) - (basePid.get(pid) ?? 0)) / 1024;
  console.log(
    'A chunks  peak:',
    JSON.stringify(result),
    `main +${deltaFor(app.pid).toFixed(1)} MB, recorder +${deltaFor(recorderPid).toFixed(1)} MB, ` +
      `path +${(deltaFor(app.pid) + deltaFor(recorderPid)).toFixed(1)} MB`,
  );
  await stopDictation();
  await sleep(800);
}

// B. one pre-joined array (the legacy shape), kept alive during the request.
{
  const session = await startDictation();
  const before = await sample();
  const basePid = new Map((before ?? []).map((m) => [m.pid, m.ws]));
  await beginSampling();
  await recorder.evaluate(`(() => {
    window.__perfBig = new Float32Array(16000 * 300).fill(0.05);
    window.whispergodRecorder.send({ type: 'result', samples: window.__perfBig, sampleRate: 16000, session: ${JSON.stringify(session)} });
    return true;
  })()`);
  await sleep(2600);
  const result = await endSampling();
  const deltaFor = (pid) => ((peak.perPid.get(pid) ?? 0) - (basePid.get(pid) ?? 0)) / 1024;
  console.log(
    'B joined peak:',
    JSON.stringify(result),
    `main +${deltaFor(app.pid).toFixed(1)} MB, recorder +${deltaFor(recorderPid).toFixed(1)} MB, ` +
      `path +${(deltaFor(app.pid) + deltaFor(recorderPid)).toFixed(1)} MB`,
  );
  await recorder.evaluate(`window.__perfBig = null`);
  await stopDictation();
  await sleep(800);
}

const intercepted = await main.evaluate(`globalThis.__perfAudioRequests`);
console.log(`ASR requests intercepted: ${intercepted}`);

hub.close();
recorder.close();
main.close();
app.kill();
await sleep(800);
rmSync(appData, { recursive: true, force: true });
