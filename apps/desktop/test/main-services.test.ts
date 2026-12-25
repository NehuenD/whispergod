import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_SETTINGS,
  DictationStateMachine,
  createLogger,
  parseScratchpadDoc,
  serializeScratchpadDoc,
  splitScratchpadImages,
  type DecisionResult,
  type Settings,
} from '@whispergod/core';
import { Db } from '../src/main/db.js';
import { DictationController } from '../src/main/dictation.js';
import { ObservationCoordinator } from '../src/main/observe.js';
import { NativeHelperClient } from '../src/main/helper/client.js';
import { WavStreamWriter } from '../src/main/audio/wav-writer.js';
import { startAgentBridge } from '../src/main/bridge.js';
import type { IpcDeps } from '../src/main/ipc.js';
import { CH } from '../src/shared/ipc.js';
import type { HelperClient, UpdateEditedTextEvent } from '@whispergod/helper-protocol';
import { AsrError } from '@whispergod/providers';

test('native helper coalesces concurrent cleanup warms and allows another after failure', async () => {
  const helper = new NativeHelperClient(null, createLogger('test'));
  const client = helper as unknown as { request: (method: string, params: { modelDir: string }) => Promise<unknown> };
  const pending = Promise.withResolvers<unknown>();
  const modelDirs: string[] = [];
  client.request = (method, { modelDir }) => {
    assert.equal(method, 'warmCleanup');
    modelDirs.push(modelDir);
    return modelDirs.length === 1 ? pending.promise : Promise.resolve({ ok: true });
  };

  const first = helper.warmCleanup('model');
  const second = helper.warmCleanup('model');
  assert.equal(first, second);
  await helper.warmCleanup('different-model');
  assert.deepEqual(modelDirs, ['model', 'different-model']);
  pending.reject(new Error('helper restarted'));
  await assert.rejects(first, /helper restarted/);
  await helper.warmCleanup('model');
  assert.deepEqual(modelDirs, ['model', 'different-model', 'model']);
});

test('Db caches dictionary, contacts, and styles and invalidates on writes and wipe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-db-cache-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    assert.equal(db.listDictionary().length, 0);
    db.upsertDictionary({
      id: 'd1',
      phrase: 'kubernetes',
      replacement: 'Kubernetes',
      isSnippet: false,
      isStarred: false,
      manualEntry: true,
      source: 'manual',
      observedSource: null,
      frequencyUsed: 0,
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });
    assert.equal(db.listDictionary().length, 1);
    // Caller mutation of returned shallow slice must not poison DB cache.
    db.listDictionary().pop();
    assert.equal(db.listDictionary().length, 1);

    db.deleteDictionary('d1');
    assert.equal(db.listDictionary().length, 0);

    db.upsertContact({
      id: 'c1',
      name: 'Alex',
      aliases: ['Al'],
      notes: '',
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });
    assert.equal(db.listContacts().length, 1);
    db.wipe();
    assert.equal(db.listContacts().length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scratchpad IPC persists legacy drafts, tab edits, and referenced images across database opens', () => {
  const require = createRequire(import.meta.url);
  const electronPath = require.resolve('electron');
  const electronModule = require.cache[electronPath];
  type Handler = (event: unknown, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  require.cache[electronPath] = {
    exports: { ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } },
  } as NodeModule;
  let registerIpc: typeof import('../src/main/ipc.js').registerIpc;
  try {
    ({ registerIpc } = require('../src/main/ipc.ts') as typeof import('../src/main/ipc.js'));
  } finally {
    if (electronModule) require.cache[electronPath] = electronModule;
    else delete require.cache[electronPath];
  }

  const invoke = (channel: string, ...args: unknown[]): unknown => {
    const handler = handlers.get(channel);
    assert.ok(handler, `expected an IPC handler for ${channel}`);
    return handler(undefined, ...args);
  };
  const settings = structuredClone(DEFAULT_SETTINGS);
  const dir = mkdtempSync(join(tmpdir(), 'wg-scratchpad-'));
  const path = join(dir, 'test.sqlite');
  let db = new Db(path);
  const deps = { get db() { return db; }, getSettings: () => settings } as IpcDeps;
  try {
    registerIpc(deps);
    assert.deepEqual(invoke(CH.scratchpadGet), { content: '', updatedAt: '', images: {} });
    invoke(CH.scratchpadSet, 'legacy draft');
    invoke(CH.scratchpadSetTab, 'scratch', 'edited legacy draft');

    const doc = parseScratchpadDoc(db.getScratchpad().content);
    const first = doc.tabs[0]!;
    assert.equal(first.content, 'edited legacy draft');
    first.title = 'Renamed';
    const image = splitScratchpadImages('![sketch](data:image/png;base64,AAAA)');
    doc.tabs.push({ ...first, id: 'second', title: 'Second', content: image.content });
    doc.activeId = 'second';
    invoke(CH.scratchpadSet, serializeScratchpadDoc(doc), image.images);
    invoke(CH.scratchpadSetTab, 'second', `new draft\n${image.content}`);
    assert.throws(() => invoke(CH.scratchpadSetTab, 'missing', 'not saved'), /tab not found/i);

    db.close();
    db = new Db(path);
    const state = db.getScratchpad();
    const stored = parseScratchpadDoc(state.content);
    assert.deepEqual(stored.tabs[0], first);
    assert.equal(stored.activeId, 'second');
    assert.equal(stored.tabs[1]?.title, 'Second');
    assert.equal(stored.tabs[1]?.content, `new draft\n${image.content}`);
    const { id, dataUrl } = image.images[0]!;
    assert.deepEqual(invoke(CH.scratchpadGet), { ...state, images: { [id]: dataUrl } });

    invoke(CH.scratchpadSetTab, 'second', 'removed the image');
    assert.deepEqual(db.listScratchpadImages(), {});
    settings.policy.scratchpadLocked = true;
    assert.throws(() => invoke(CH.scratchpadSetTab, 'second', 'not saved'), /locked by policy/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WavStreamWriter reuses scratch buffer across writes and patches RIFF/data sizes on close', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-wav-writer-'));
  const file = join(dir, 'out.wav');
  try {
    const writer = new WavStreamWriter(file, 16000);
    writer.open();
    writer.write(new Float32Array([0, 0.5, -1, 1]));
    writer.write(new Float32Array([0.25, -0.25]));
    writer.close();

    const buf = readFileSync(file);
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(buf.readUInt32LE(4), 36 + 12);
    assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
    assert.equal(buf.readUInt32LE(40), 12);
    assert.equal(buf.length, 44 + 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startAgentBridge handles split lines cleanly and closes connected sockets on stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-bridge-'));
  const db = new Db(join(dir, 'test.sqlite'));
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\wg-test-bridge-${process.pid}-${Date.now()}`
      : join(dir, 'bridge.sock');
  const configPath = join(dir, 'bridge.json');
  const bridge = startAgentBridge({
    db,
    log: createLogger('test-bridge', 'error'),
    socketPath,
    configPath,
    getCorpus: () => [],
    getContext: async () => ({ appName: 'test', identifier: null, windowTitle: null, url: null }),
  });

  try {
    await new Promise<void>((r) => setTimeout(r, 80));
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as { token: string };
    const client = connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => {
      client.once('close', () => resolve());
    });
    const authReply = new Promise<string>((resolve) => {
      let buf = '';
      client.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) resolve(buf.trim());
      });
    });
    client.write(`{"jsonrpc":"2.0","id":1,"method":"auth","params":{"token":"${cfg.token}"}}\n`);
    const reply = JSON.parse(await authReply) as { result?: { ok?: boolean } };
    assert.equal(reply.result?.ok, true);

    bridge.stop();
    await closed;
  } finally {
    bridge.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DictationController Fast Local mode cleans EN via tagger+ITN and ES via deterministic ITN without calling LLM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-fast-local-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    let settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let llmCalls = 0;
    let taggerCalls = 0;
    let pasted = '';
    let transcriptResult = {
      text: 'um send it to john dot doe at gmail dot com at two thirty pm',
      language: 'en',
      provider: 'speech-cpp',
      model: 'parakeet-tdt-0.6b-v3',
      durationMs: 1200,
    };

    const state = new DictationStateMachine();
    let startedSession = 0;
    const ctrl = new DictationController({
      state,
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async () => transcriptResult,
      }),
      getLlm: () => ({
        id: 'local',
        model: 'qwen3.5:0.8b',
        endpoint: 'http://127.0.0.1:11434/v1',
        complete: async () => {
          llmCalls += 1;
          return 'Send it to john.doe@gmail.com at 2:30 PM via email.';
        },
        stream: async function* () {
          yield '';
        },
      }),
      runCleanupTagger: async ({ text }) => {
        taggerCalls += 1;
        return {
          text: text.replace(/^um\s+/i, ''),
          applied: true,
        };
      },
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => ({ appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-dictation', 'error'),
    });

    const speechSample = new Float32Array(1600).fill(0.1);

    // 1. English in Fast Local mode -> tagger + ITN, 0 LLM calls.
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speechSample, 16000, startedSession);
    assert.equal(llmCalls, 0);
    assert.equal(taggerCalls, 1);
    assert.equal(pasted, 'Send it to john.doe@gmail.com at 2:30 PM.');

    // 2. Spanish in Fast Local mode -> skips English tagger, runs Spanish cleanup + ITN, 0 LLM calls.
    transcriptResult = {
      text: 'eh manda esto a maria punto gomez arroba gmail punto com a las tres y media',
      language: 'es',
      provider: 'speech-cpp',
      model: 'parakeet-tdt-0.6b-v3',
      durationMs: 1200,
    };
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speechSample, 16000, startedSession);
    assert.equal(llmCalls, 0);
    assert.equal(taggerCalls, 1);
    assert.equal(pasted, 'Manda esto a maria.gomez@gmail.com a las 3:30.');

    // 3. Hybrid mode with a custom non-Default style invokes the LLM.
    db.upsertStyle({
      id: 'email-style',
      name: 'Email',
      prompt: 'Format as a formal email.',
      isDefault: false,
      category: 'email',
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });
    settings = {
      ...settings,
      formatting: { ...settings.formatting, mode: 'hybrid', styleId: 'email-style' },
    };
    transcriptResult = {
      text: 'Send it to john dot doe at gmail dot com at two thirty pm',
      language: 'en',
      provider: 'speech-cpp',
      model: 'parakeet-tdt-0.6b-v3',
      durationMs: 1200,
    };
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speechSample, 16000, startedSession);
    assert.equal(llmCalls, 1);
    assert.equal(pasted, 'Send it to john.doe@gmail.com at 2:30 PM via email.');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Db transactional learned batch, Option A scoping promotion, usage bump, and guarded undo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-learned-db-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    // Manual entry blocks colliding auto-learn insertion ("PR" vs "P.R.").
    db.upsertDictionary({
      id: 'manual-pr',
      phrase: 'PR',
      replacement: null,
      isSnippet: false,
      isStarred: false,
      manualEntry: true,
      source: 'manual',
      observedSource: null,
      frequencyUsed: 0,
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });

    const first = db.insertLearnedBatch([
      {
        id: 'dup-pr',
        phrase: 'P.R.',
        replacement: null,
        observedSource: 'perro',
        isSnippet: false,
        isStarred: false,
        manualEntry: false,
        source: 'learned',
        frequencyUsed: 1,
        lastUsed: '2026-01-02T00:00:00Z',
        rewriteMode: 'scoped',
        rewriteLanguage: 'en',
        createdAt: '2026-01-02T00:00:00Z',
        modifiedAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'odysseus-1',
        phrase: 'Odysseus',
        replacement: null,
        observedSource: 'Audios',
        isSnippet: false,
        isStarred: false,
        manualEntry: false,
        source: 'learned',
        frequencyUsed: 1,
        lastUsed: '2026-01-02T00:00:00Z',
        rewriteMode: 'scoped',
        rewriteApp: 'Cursor',
        rewriteLanguage: 'en',
        createdAt: '2026-01-02T00:00:00Z',
        modifiedAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'mcp-1',
        phrase: 'MCP',
        replacement: null,
        observedSource: 'MSP',
        isSnippet: false,
        isStarred: false,
        manualEntry: false,
        source: 'learned',
        frequencyUsed: 1,
        lastUsed: '2026-01-02T00:00:00Z',
        rewriteMode: 'global',
        createdAt: '2026-01-02T00:00:00Z',
        modifiedAt: '2026-01-02T00:00:00Z',
      },
    ]);
    assert.deepEqual(
      first.created.map((e) => e.phrase),
      ['Odysseus', 'MCP'],
    );
    assert.equal(first.created[0]?.frequencyUsed, 1);

    // 2nd confirmation of Odysseus in a different app (Slack) promotes scoped -> global.
    const second = db.insertLearnedBatch([
      {
        id: 'odysseus-2',
        phrase: 'Odysseus',
        replacement: null,
        observedSource: 'Audios',
        isSnippet: false,
        isStarred: false,
        manualEntry: false,
        source: 'learned',
        frequencyUsed: 1,
        lastUsed: '2026-01-03T00:00:00Z',
        rewriteMode: 'scoped',
        rewriteApp: 'Slack',
        rewriteLanguage: 'en',
        createdAt: '2026-01-03T00:00:00Z',
        modifiedAt: '2026-01-03T00:00:00Z',
      },
    ]);
    assert.equal(second.created.length, 0);
    assert.equal(second.updated.length, 1);
    assert.equal(second.updated[0]?.frequencyUsed, 2);
    assert.equal(second.updated[0]?.rewriteMode, 'global');
    assert.equal(second.updated[0]?.rewriteApp, null);

    // Star MCP before undo: guarded undo skips starred MCP and leaves manual PR alone.
    const mcp = db.listDictionary().find((d) => d.id === 'mcp-1')!;
    db.upsertDictionary({ ...mcp, isStarred: true });
    assert.equal(
      db.deleteLearnedIfUntouched([
        { id: 'mcp-1', modifiedAt: mcp.modifiedAt },
        { id: 'manual-pr', modifiedAt: '2026-01-01T00:00:00Z' },
      ]),
      0,
    );

    // Unstarred, unmodified row deletes cleanly via guarded undo.
    db.insertLearnedBatch([
      {
        id: 'pew-1',
        phrase: 'PewDiePie',
        replacement: null,
        observedSource: 'Pydpy',
        isSnippet: false,
        isStarred: false,
        manualEntry: false,
        source: 'learned',
        frequencyUsed: 1,
        createdAt: '2026-01-04T00:00:00Z',
        modifiedAt: '2026-01-04T00:00:00Z',
      },
    ]);
    assert.equal(db.deleteLearnedIfUntouched([{ id: 'pew-1', modifiedAt: '2026-01-04T00:00:00Z' }]), 1);
    assert.equal(db.listDictionary().some((d) => d.id === 'pew-1'), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ObservationCoordinator learns with Option A scoping, bumps existing terms, respects untrusted ends and undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-observe-coord-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    let settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let editedListener: ((e: UpdateEditedTextEvent) => void) | null = null;
    const learnedEvents: Array<{ operationId: string; phrases: string[] }> = [];

    // Seed an existing dictionary word to verify usage bumping even without new edits.
    db.upsertDictionary({
      id: 'existing-qwen',
      phrase: 'Qwen',
      replacement: null,
      isSnippet: false,
      isStarred: false,
      manualEntry: true,
      source: 'manual',
      observedSource: null,
      frequencyUsed: 2,
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });

    const insertHistory = (id: string, text: string, lang = 'en') => {
      db.insertHistory({
        id,
        createdAt: new Date().toISOString(),
        asrText: text,
        formattedText: text,
        editedText: null,
        app: 'Slack',
        url: null,
        title: null,
        durationMs: 1000,
        speechDurationMs: 900,
        numWords: 4,
        numWordsCorrected: 0,
        numDictionaryReplacements: 0,
        e2eLatencyMs: 200,
        status: 'formatted',
        language: lang,
        detectedLanguage: lang,
        cancelReason: null,
        micDevice: null,
        trigger: 'hotkey',
        mode: 'dictation',
        provider: 'speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        context: null,
        rawText: text,
      });
    };

    const helperStub: HelperClient = {
      isAvailable: () => true,
      isReady: async () => true,
      getFocusInfo: async () => ({ appName: 'Slack', identifier: null, windowTitle: null, url: null }),
      getTextBoxInfo: async () => null,
      getSelectedText: async () => '',
      pasteText: async () => ({ ok: true, strategy: 'clipboard', verified: true, missed: false }),
      startEditObservation: async () => {},
      stopEditObservation: async () => {},
      flushEditObservation: async () => {},
      setHotkeys: async () => {},
      suppressSystemAudio: async () => {},
      restoreSystemAudio: async () => {},
      onHotkey: () => () => {},
      onEditedText: (cb) => {
        editedListener = cb;
        return () => {
          editedListener = null;
        };
      },
      onStatus: () => () => {},
      dispose: async () => {},
    };

    const coord = new ObservationCoordinator({
      helper: helperStub,
      db,
      getSettings: () => settings,
      getProvider: () => undefined,
      audit: () => {},
      log: createLogger('test-observe', 'error'),
      onDictionaryLearned: (b) => {
        learnedEvents.push({ operationId: b.operationId, phrases: b.created.map((e) => e.phrase) });
      },
    });

    // 1. Anchored edit learns PewDiePie globally + bumps existing "Qwen".
    insertHistory('h1', 'Ask Qwen about Pydpy');
    coord.observe({ pasteId: 'p1', historyId: 'h1', expectedText: 'Ask Qwen about Pydpy', app: 'Slack', url: null });
    editedListener!({
      pasteId: 'p1',
      editedText: 'Ask Qwen about PewDiePie',
      editDistanceToDictated: 0.25,
      keystrokeCount: 8,
      endReason: 'focus_changed',
      atMs: 1200,
      lastKeystroke: 'other',
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(learnedEvents.length, 1);
    assert.deepEqual(learnedEvents[0]?.phrases, ['PewDiePie']);
    assert.equal(db.listDictionary().find((d) => d.id === 'existing-qwen')?.frequencyUsed, 3);
    assert.equal(db.listDictionary().find((d) => d.phrase === 'PewDiePie')?.rewriteMode, 'global');

    // Guarded Undo reverts PewDiePie cleanly.
    const undone = coord.undoBatch(learnedEvents[0]!.operationId);
    assert.equal(undone, 1);
    assert.equal(db.listDictionary().some((d) => d.phrase === 'PewDiePie'), false);

    // 2. Untrusted endReason ('edit_distance_exceeded') must not store editedText or learn.
    insertHistory('h2', 'hello perro');
    coord.observe({ pasteId: 'p2', historyId: 'h2', expectedText: 'hello perro', app: 'Slack', url: null });
    editedListener!({
      pasteId: 'p2',
      editedText: 'completely unrelated text PR',
      editDistanceToDictated: 0.95,
      keystrokeCount: 20,
      endReason: 'edit_distance_exceeded',
      atMs: 900,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(db.getHistory('h2')?.editedText ?? null, null);
    assert.equal(db.listDictionary().some((d) => d.phrase === 'PR'), false);

    // 3. Toggling decisions.observe off mid-flight invalidates the session via settingsEpoch.
    insertHistory('h3', 'open MSP server');
    coord.observe({ pasteId: 'p3', historyId: 'h3', expectedText: 'open MSP server', app: 'Slack', url: null });
    settings = { ...settings, decisions: { ...settings.decisions, observe: false } };
    coord.onSettingsChanged(settings);
    settings = { ...settings, decisions: { ...settings.decisions, observe: true } };
    coord.onSettingsChanged(settings);
    editedListener!({
      pasteId: 'p3',
      editedText: 'open MCP server',
      editDistanceToDictated: 0.1,
      keystrokeCount: 2,
      endReason: 'observation_window_elapsed',
      atMs: 3000,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(db.listDictionary().some((d) => d.phrase === 'MCP'), false);

    coord.dispose();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Db prompt reads are bounded and drop the columns the prompt never uses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-db-prompt-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    db.upsertChatThread({
      id: 'th',
      title: 'Thread',
      createdAt: '2026-01-01T00:00:00Z',
      modifiedAt: '2026-01-01T00:00:00Z',
    });
    const bigCitation = {
      meetingId: 'm',
      noteId: null,
      title: 'Source',
      snippet: 'x'.repeat(1200),
      snippetStart: 0,
      text: 'x'.repeat(1200),
    };
    for (let i = 0; i < 30; i += 1) {
      db.addChatTurn({
        id: `turn-${i}`,
        threadId: 'th',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}`,
        citations: i % 2 === 0 ? [] : Array.from({ length: 4 }, () => bigCitation),
        createdAt: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
      });
    }
    // The prompt replay reads at most its own window, and never the citations.
    const promptTurns = db.listChatPromptTurns('th', 7);
    assert.equal(promptTurns.length, 7);
    assert.equal(promptTurns[0]?.content, 'turn 23');
    assert.equal(promptTurns[6]?.content, 'turn 29');
    assert.deepEqual(promptTurns[0]?.citations, []);
    // The UI path still returns the same bounded window with citations parsed.
    assert.equal(db.listChatTurns('th', 7).length, 7);

    db.insertMeeting({
      id: 'meeting-1',
      title: 'Long meeting',
      createdAt: '2026-01-01T00:00:00Z',
      endedAt: null,
      status: 'done',
      durationMs: 1000,
      speakerMap: {},
      provider: 'local-whisper-cpp',
      model: 'base',
      audioPath: null,
      transcript: 't'.repeat(60_000),
      summary: 'Summary',
      actionItems: null,
      notes: null,
      folderId: null,
      error: null,
    });
    for (let i = 0; i < 5; i += 1) {
      db.insertSegment({
        id: `seg-${i}`,
        meetingId: 'meeting-1',
        startMs: i * 1000,
        endMs: i * 1000 + 900,
        text: `segment ${i}`,
        isFinal: true,
        speaker: 'You',
        language: 'en',
      });
    }
    // The MCP bridge asks for the first 500; the read stops in SQLite.
    assert.equal(db.listSegments('meeting-1', 3).length, 3);
    assert.equal(db.listSegments('meeting-1').length, 5);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DictationController hands streamed blocks to transcribeChunks instead of joining', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-chunks-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const state = new DictationStateMachine();
    let startedSession = 0;
    let chunkedCalls = 0;
    let singleCalls = 0;
    let pasted = '';
    const ctrl = new DictationController({
      state,
      db,
      getSettings: () => structuredClone(DEFAULT_SETTINGS),
      getAsr: () => ({
        id: 'test-asr',
        model: 'test-model',
        endpoint: 'http://127.0.0.1:1',
        transcribe: async () => {
          singleCalls += 1;
          return { text: 'single array', provider: 'test-asr', model: 'test-model', durationMs: 1 };
        },
        transcribeChunks: async (chunks, sampleRate) => {
          chunkedCalls += 1;
          // The blocks reach the provider unjoined, at the capture rate.
          assert.equal(sampleRate, 16000);
          assert.equal(chunks.length, 2);
          assert.equal(chunks[0]?.length, 1600);
          return { text: 'hello world', provider: 'test-asr', model: 'test-model', durationMs: 150 };
        },
      }),
      getLlm: () => ({
        id: 'local',
        model: 'test',
        endpoint: 'http://127.0.0.1:1',
        complete: async () => {
          throw new Error('the formatter must not run for a trivial dictation');
        },
      }),
      runCleanupTagger: async ({ text }) => ({ text, applied: false }),
      recorder: {
        start: (_device, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => ({ appName: 'Code', identifier: null, windowTitle: null, url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-chunks', 'error'),
    });

    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(new Float32Array(0), 16000, startedSession, [
      new Float32Array(1600).fill(0.1),
      new Float32Array(800).fill(0.1),
    ]);

    assert.equal(chunkedCalls, 1, 'the block entry point must be used');
    assert.equal(singleCalls, 0, 'the joined array entry point must not be used');
    assert.equal(pasted, 'Hello world.');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('erase-time cancellation drops a pending transcription retry before it can paste or restore history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-retry-erase-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const state = new DictationStateMachine();
    const retrying = Promise.withResolvers<void>();
    state.subscribe((snapshot) => {
      if (snapshot.status === 'retrying') retrying.resolve();
    });
    let asrCalls = 0;
    let pasted = '';
    const ctrl = new DictationController({
      state,
      db,
      getSettings: () => structuredClone(DEFAULT_SETTINGS),
      getAsr: () => ({
        id: 'test-asr',
        model: 'test',
        endpoint: 'http://127.0.0.1:1',
        transcribe: async () => {
          if (++asrCalls === 1) throw new AsrError('temporary ASR failure', 503, true);
          return { text: 'pre-erase dictation', provider: 'test-asr', model: 'test', durationMs: 150 };
        },
      }),
      getLlm: () => { throw new Error('unexpected LLM use'); },
      runCleanupTagger: async ({ text }) => ({ text, applied: false }),
      recorder: { start: () => {}, stop: () => {}, cancel: () => {} },
      focus: async () => ({ appName: 'Code', identifier: null, windowTitle: null, url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-retry-erase', 'error'),
    });
    await ctrl.start();
    await ctrl.stop();
    const transcription = ctrl.onRecorderResult(new Float32Array(2400).fill(0.1), 16000, ctrl.session);
    await retrying.promise;
    if (ctrl.isBusy) await ctrl.cancel();
    db.wipe();
    await transcription;

    assert.deepEqual(db.listHistory(5), []);
    assert.equal(pasted, '');
    assert.equal(asrCalls, 1);
    assert.equal(state.state.status, 'idle');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DictationController fast-path bypasses neural tagger for clean text and runs multi-line tagger in parallel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-fastpath-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let taggerCalls = 0;
    let inFlightTagger = 0;
    let maxConcurrentTagger = 0;
    let pasted = '';
    let transcriptText = 'Send the quarterly report to Sarah by Friday.';
    let startedSession = 0;

    const ctrl = new DictationController({
      state: new DictationStateMachine(),
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'local-speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async () => ({
          text: transcriptText,
          language: 'en',
          provider: 'local-speech-cpp',
          model: 'parakeet-tdt-0.6b-v3',
          durationMs: 100,
        }),
      }),
      getLlm: () => ({
        id: 'local',
        model: 'qwen',
        endpoint: 'http://127.0.0.1:11434/v1',
        complete: async () => {
          throw new Error('LLM should not run in local mode');
        },
      }),
      runCleanupTagger: async ({ text }) => {
        taggerCalls += 1;
        inFlightTagger += 1;
        maxConcurrentTagger = Math.max(maxConcurrentTagger, inFlightTagger);
        await new Promise((r) => setTimeout(r, 30));
        inFlightTagger -= 1;
        return { text: text.replace(/\blike\s+/gi, ''), applied: true };
      },
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => ({ appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-fastpath', 'error'),
    });

    const speech = new Float32Array(1600).fill(0.1);

    // 1. Clean punctuated English bypasses neural tagger completely (0 calls).
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speech, 16000, startedSession);
    assert.equal(taggerCalls, 0);
    assert.equal(pasted, 'Send the quarterly report to Sarah by Friday.');

    // 2. Unambiguous hesitation filler on punctuated English also uses deterministic fast-path (0 tagger calls).
    transcriptText = 'Um, send the report, uh, by Friday.';
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speech, 16000, startedSession);
    assert.equal(taggerCalls, 0);
    assert.equal(pasted, 'Send the report, by Friday.');

    // 3. Multi-line transcript with 1 clean line and 2 filler lines tags ONLY the 2 filler lines in parallel.
    transcriptText = [
      'Clean line stays untouched.',
      'I was like thinking about the launch.',
      'We should like review it tomorrow.',
    ].join('\n');
    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(speech, 16000, startedSession);
    assert.equal(taggerCalls, 2);
    assert.equal(maxConcurrentTagger, 2, 'non-clean lines must be tagged concurrently');
    assert.equal(
      pasted,
      ['Clean line stays untouched.', 'I was thinking about the launch.', 'We should review it tomorrow.'].join('\n'),
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const speculative of [false, true]) {
  test(`DictationController learns the previous correction before ${speculative ? 'speculative' : 'final'} ASR`, async () => {
    const db = new Db(':memory:');
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.asr.language = 'en';
    settings.formatting.enabled = speculative;
    settings.formatting.mode = 'local';
    settings.decisions.enabled = true;
    const before = 'Today I watched Pydpy again.';
    const after = 'Today I watched PewDiePie again.';
    const prompts: Array<string | undefined> = [];
    const pasted: Array<{ text: string; pasteId?: string }> = [];
    let resolveDecision!: (result: DecisionResult) => void;
    const decision = new Promise<DecisionResult>((resolve) => { resolveDecision = resolve; });
    let editedListener: ((event: UpdateEditedTextEvent) => void) | undefined;
    let observedId: string | undefined;
    let flushes = 0;
    const coord = new ObservationCoordinator({
      db,
      getSettings: () => settings,
      getProvider: () => ({ id: 'test', model: 'test', endpoint: '', decide: () => decision }),
      audit: () => {},
      log: createLogger('test-flush', 'error'),
      helper: {
        isAvailable: () => true,
        onEditedText(cb) {
          editedListener = cb;
          return () => { editedListener = undefined; };
        },
        startEditObservation: async ({ pasteId }) => { observedId = pasteId; },
        stopEditObservation: async () => {},
        flushEditObservation: async () => {
          flushes += 1;
          if (flushes === 2) throw new Error('helper disconnected');
          const event = {
            pasteId: observedId!,
            editedText: after,
            editDistanceToDictated: 0.25,
            keystrokeCount: 8,
            endReason: 'next_dictation_started',
            atMs: 200,
          };
          editedListener!(event);
          editedListener!(event);
        },
      },
    });
    try {
      const ctrl = new DictationController({
        state: new DictationStateMachine(),
        db,
        getSettings: () => settings,
        getAsr: () => ({
          id: 'local-whisper-cpp',
          model: 'test',
          endpoint: 'http://127.0.0.1:1',
          transcribe: async (_samples, _rate, options) => {
            prompts.push(options?.prompt);
            return { text: before, provider: 'test', model: 'test', durationMs: 1 };
          },
        }),
        getLlm: () => { throw new Error('not an LLM format'); },
        recorder: { start: () => {}, stop: () => {}, cancel: () => {} },
        focus: async () => ({ appName: 'Editor', identifier: null, windowTitle: null, url: null }),
        paste: async (text, _app, pasteId) => {
          pasted.push({ text, pasteId });
          return { missed: false, copied: false };
        },
        readSelection: async () => '',
        checkQuota: () => ({ allowed: true }),
        observe: (entry) => coord.observe(entry),
        flushObservation: () => coord.flushBeforeDictation(),
        emit: () => {},
        log: createLogger('test-dictation-flush', 'error'),
      });
      const speech = new Float32Array(32000);
      speech.fill(0.1, 0, 25000);
      await ctrl.start();
      await ctrl.stop();
      await ctrl.onRecorderResult(speech, 16000, ctrl.session);
      assert.equal(flushes, 0);
      assert.equal(pasted[0]?.text, before);
      assert.equal(pasted[0]?.pasteId, observedId);

      await ctrl.start();
      assert.equal(flushes, 1);
      if (speculative) ctrl.onRecorderChunk(speech, 16000, ctrl.session);
      await ctrl.stop();
      const second = ctrl.onRecorderResult(speech, 16000, ctrl.session, speculative ? [speech] : undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(prompts.length, 1, 'ASR must wait for the learn decision, not just the helper reply');
      resolveDecision({ answers: { c0: { type: 'noul', probability: 1 } } });
      await second;
      assert.equal(prompts.length, 2);
      assert.match(prompts[1] ?? '', /PewDiePie/);
      assert.equal(pasted[1]?.text, after);
      assert.equal(db.listDictionary().find((entry) => entry.phrase === 'PewDiePie')?.frequencyUsed, 1);

      await ctrl.start();
      await ctrl.stop();
      await ctrl.onRecorderResult(speech, 16000, ctrl.session);
      assert.equal(flushes, 2);
      assert.equal(pasted[2]?.text, after, 'a flush failure must not block dictation');
    } finally {
      coord.dispose();
      db.close();
    }
  });
}

test('DictationController overlaps focus capture with ASR and still enforces paste-time policy block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-overlap-focus-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let focusStartedAt = 0;
    let asrStartedAt = 0;
    let focusFinishedAt = 0;
    let pasted = '';
    let startedSession = 0;
    let focusCalls = 0;

    const ctrl = new DictationController({
      state: new DictationStateMachine(),
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'local-speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async () => {
          asrStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 40));
          return { text: 'Ship it today.', language: 'en', provider: 'local-speech-cpp', model: 'parakeet' };
        },
      }),
      getLlm: () => ({ id: 'local', model: 'q', endpoint: 'http://127.0.0.1:1', complete: async () => '' }),
      runCleanupTagger: async ({ text }) => ({ text, applied: false }),
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => {
        focusCalls += 1;
        // First call is at start(); second call is paste-time focus in onRecorderResult().
        if (focusCalls >= 2) {
          focusStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 60));
          focusFinishedAt = Date.now();
        }
        return { appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null };
      },
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-overlap-focus', 'error'),
    });

    await ctrl.start('hotkey');
    await ctrl.stop();
    await ctrl.onRecorderResult(new Float32Array(1600).fill(0.1), 16000, startedSession);

    assert.equal(pasted, 'Ship it today.');
    assert.ok(
      asrStartedAt < focusFinishedAt,
      `ASR (${asrStartedAt}) should start before paste-time focus finishes (${focusFinishedAt})`,
    );
    assert.ok(focusStartedAt > 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DictationController never starts ASR when paste-time focus is blocked during observation flush', async () => {
  const db = new Db(':memory:');
  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.policy.blockAppsEnabled = true;
    settings.policy.blockApps = ['Private Editor'];
    let releaseFlush!: () => void;
    const flush = new Promise<void>((resolve) => { releaseFlush = resolve; });
    let focusCalls = 0;
    let asrCalls = 0;
    let pasteCalls = 0;
    let outcome: string | undefined;
    const ctrl = new DictationController({
      db,
      state: new DictationStateMachine(),
      getSettings: () => settings,
      getAsr: () => ({
        id: 'openai-compatible',
        model: 'test',
        endpoint: 'https://example.test',
        transcribe: async () => {
          asrCalls += 1;
          return { text: 'test', provider: 'test', model: 'test' };
        },
      }),
      getLlm: () => { throw new Error('no formatter expected'); },
      recorder: { start: () => {}, stop: () => {}, cancel: () => {} },
      focus: async () => ({
        appName: ++focusCalls === 1 ? 'Editor' : 'Private Editor',
        identifier: null,
        windowTitle: null,
        url: null,
      }),
      paste: async () => {
        pasteCalls += 1;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      flushObservation: () => flush,
      emit: (update) => { outcome = update.outcome; },
      log: createLogger('test-flush-policy', 'error'),
    });

    await ctrl.start();
    await ctrl.stop();
    const result = ctrl.onRecorderResult(new Float32Array(1600).fill(0.1), 16000, ctrl.session);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(focusCalls, 2);
    assert.equal(asrCalls, 0);
    releaseFlush();
    await result;
    assert.equal(outcome, 'blocked');
    assert.equal(asrCalls, 0);
    assert.equal(pasteCalls, 0);
  } finally {
    db.close();
  }
});

test('DictationController speculatively overlaps prefix ASR + cleanup with a trailing pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-speculative-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    const asrChunksSeen: number[] = [];
    let taggerCalls = 0;
    let pasted = '';
    let startedSession = 0;

    // 1 s of speech (16 kHz)
    const speechChunk = new Float32Array(16_000).fill(0.15);
    // 1 s chunk with 600 ms speech followed by 400 ms silence pause
    const pauseChunk = new Float32Array(16_000);
    pauseChunk.fill(0.15, 0, 9_600);
    const tailChunk = new Float32Array(16_000);

    const ctrl = new DictationController({
      state: new DictationStateMachine(),
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'local-speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async (samples) => {
          asrChunksSeen.push(samples.length);
          await new Promise((r) => setTimeout(r, 40));
          return {
            text: 'And send it before Friday.',
            language: 'en',
            provider: 'local-speech-cpp',
            model: 'parakeet-tdt-0.6b-v3',
            durationMs: 40,
          };
        },
        transcribeChunks: async (chunks) => {
          const total = chunks.reduce((n, c) => n + c.length, 0);
          asrChunksSeen.push(total);
          await new Promise((r) => setTimeout(r, 40));
          return {
            text: 'I was like thinking we should finish the report.',
            language: 'en',
            provider: 'local-speech-cpp',
            model: 'parakeet-tdt-0.6b-v3',
            durationMs: 40,
          };
        },
      }),
      getLlm: () => ({ id: 'local', model: 'q', endpoint: 'http://127.0.0.1:1', complete: async () => '' }),
      runCleanupTagger: async ({ text }) => {
        taggerCalls += 1;
        await new Promise((r) => setTimeout(r, 50));
        return { text: text.replace(/\blike\s+/gi, ''), applied: true };
      },
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => ({ appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-speculative', 'error'),
    });

    await ctrl.start('hotkey');
    // Stream 2 s prefix ending in a 400 ms natural pause -> triggers speculative ASR + cleanup!
    ctrl.onRecorderChunk(speechChunk, 16_000, startedSession);
    ctrl.onRecorderChunk(pauseChunk, 16_000, startedSession);
    // Allow prefix ASR + cleanup to run before release.
    await new Promise((r) => setTimeout(r, 120));
    ctrl.onRecorderChunk(tailChunk, 16_000, startedSession);
    assert.equal(taggerCalls, 1);

    const stopStartedAt = Date.now();
    await ctrl.stop();
    await ctrl.onRecorderResult(new Float32Array(0), 16_000, startedSession, [
      speechChunk,
      pauseChunk,
      tailChunk,
    ]);
    const stopToPasteMs = Date.now() - stopStartedAt;

    assert.equal(pasted, 'I was thinking we should finish the report.');
    // The silent tail does not trigger another ASR call.
    assert.deepEqual(asrChunksSeen, [32_000]);
    assert.equal(taggerCalls, 1);
    assert.ok(stopToPasteMs < 110, `expected overlapped stop->paste < 110ms, got ${stopToPasteMs}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const tailTiming of ['streamed', 'flushed at release'] as const) {
  test(`DictationController formats the whole sentence when speech resumes after a pause (${tailTiming})`, async () => {
    const db = new Db(':memory:');
    try {
      const settings: Settings = structuredClone(DEFAULT_SETTINGS);
      const prefixText = 'I would like to do something about';
      const wholeText = `${prefixText} this project`;
      const speechChunk = new Float32Array(16_000).fill(0.15);
      const pauseChunk = new Float32Array(16_000);
      pauseChunk.fill(0.15, 0, 9_600);
      const tailChunk = new Float32Array(16_000).fill(0.12);
      const asrCalls: number[] = [];
      const cleanupCalls: string[] = [];
      const prefix = Promise.withResolvers<string>();
      let prefixSignal: AbortSignal | undefined;
      let pasted = '';

      const ctrl = new DictationController({
        state: new DictationStateMachine(),
        db,
        getSettings: () => settings,
        getAsr: () => ({
          id: 'local-whisper-cpp',
          model: 'whisper',
          endpoint: 'http://127.0.0.1:8178',
          transcribe: async (samples) => {
            asrCalls.push(samples.length);
            prefix.resolve(prefixText);
            return { text: 'this project', language: 'en', provider: 'local-whisper-cpp' };
          },
          transcribeChunks: async (chunks, _rate, opts) => {
            const count = chunks.reduce((n, c) => n + c.length, 0);
            asrCalls.push(count);
            if (count === 32_000) prefixSignal = opts?.signal;
            else prefix.resolve(prefixText);
            return {
              text: count === 32_000 ? await prefix.promise : wholeText,
              language: 'en',
              provider: 'local-whisper-cpp',
            };
          },
        }),
        getLlm: () => ({ id: 'local', model: 'q', endpoint: 'http://127.0.0.1:1', complete: async () => '' }),
        runCleanupTagger: async ({ text }) => {
          cleanupCalls.push(text);
          return { text, applied: false };
        },
        recorder: { start: () => {}, stop: () => {}, cancel: () => {} },
        focus: async () => ({ appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null }),
        paste: async (text) => {
          pasted = text;
          return { missed: false, copied: false };
        },
        readSelection: async () => '',
        checkQuota: () => ({ allowed: true }),
        emit: () => {},
        log: createLogger('test-mid-sentence-pause', 'error'),
      });

      await ctrl.pttDown();
      const session = ctrl.session;
      ctrl.onRecorderChunk(speechChunk, 16_000, session);
      ctrl.onRecorderChunk(pauseChunk, 16_000, session);
      assert.deepEqual(asrCalls, [32_000]);
      assert.equal(prefixSignal?.aborted, false);
      if (tailTiming === 'streamed') {
        ctrl.onRecorderChunk(tailChunk, 16_000, session);
        assert.equal(prefixSignal?.aborted, true);
      }
      await ctrl.pttUp();
      await ctrl.onRecorderResult(new Float32Array(0), 16_000, session, [
        speechChunk,
        pauseChunk,
        tailChunk,
      ]);
      assert.equal(prefixSignal?.aborted, true);
      assert.deepEqual(asrCalls, [32_000, 48_000]);
      assert.deepEqual(cleanupCalls, [wholeText]);
      assert.equal(pasted, 'I would like to do something about this project.');
    } finally {
      db.close();
    }
  });
}

test('DictationController falls back to full-utterance ASR when speculative prefix fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-spec-fallback-'));
  const db = new Db(join(dir, 'test.sqlite'));
  try {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let pasted = '';
    let startedSession = 0;
    let callIdx = 0;

    const speechChunk = new Float32Array(16_000).fill(0.15);
    const pauseChunk = new Float32Array(16_000);
    pauseChunk.fill(0.15, 0, 9_600);
    const tailChunk = new Float32Array(16_000);

    const ctrl = new DictationController({
      state: new DictationStateMachine(),
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'local-speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async () => ({
          text: 'Tail only.',
          language: 'en',
          provider: 'local-speech-cpp',
          model: 'parakeet-tdt-0.6b-v3',
        }),
        transcribeChunks: async () => {
          callIdx += 1;
          if (callIdx === 1) throw new Error('transient speculative error');
          return {
            text: 'Full fallback transcript works.',
            language: 'en',
            provider: 'local-speech-cpp',
            model: 'parakeet-tdt-0.6b-v3',
          };
        },
      }),
      getLlm: () => ({ id: 'local', model: 'q', endpoint: 'http://127.0.0.1:1', complete: async () => '' }),
      runCleanupTagger: async ({ text }) => ({ text, applied: false }),
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => ({ appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null }),
      paste: async (text) => {
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('test-spec-fallback', 'error'),
    });

    await ctrl.start('hotkey');
    ctrl.onRecorderChunk(speechChunk, 16_000, startedSession);
    ctrl.onRecorderChunk(pauseChunk, 16_000, startedSession);
    await new Promise((r) => setTimeout(r, 30));
    ctrl.onRecorderChunk(tailChunk, 16_000, startedSession);
    await ctrl.stop();
    await ctrl.onRecorderResult(new Float32Array(0), 16_000, startedSession, [
      speechChunk,
      pauseChunk,
      tailChunk,
    ]);

    assert.equal(pasted, 'Full fallback transcript works.');
    assert.equal(callIdx, 2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
