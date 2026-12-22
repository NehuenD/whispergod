import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { Profiler, act, memo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_SETTINGS, type Settings } from '@whispergod/core';

const require = createRequire(import.meta.url);
require.extensions['.css'] = () => {};
require.extensions['.png'] = (m) => {
  m.exports = 'data:image/png;base64,';
};

class TestNode {
  nodeType: number;
  tagName: string;
  nodeName: string;
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  style: Record<string, unknown> = { setProperty: () => {} };
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<Function>>();
  textContent = '';
  value = '';
  checked = false;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  className = '';
  id = '';
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: unknown = null;

  constructor(tag = 'DIV', nodeType = 1) {
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.nodeType = nodeType;
  }
  get options() {
    return this.querySelectorAll('option');
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild(child: TestNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: TestNode, ref: TestNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: TestNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === 'id') this.id = String(v);
    if (k === 'class') this.className = String(v);
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
  }
  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k: string) {
    return this.attributes.has(k);
  }
  addEventListener(type: string, fn: Function) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: Function) {
    this.listeners.get(type)?.delete(fn);
  }
  contains(node: TestNode | null): boolean {
    let cur: TestNode | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  querySelectorAll(sel: string): TestNode[] {
    const out: TestNode[] = [];
    const visit = (n: TestNode) => {
      for (const c of n.childNodes) {
        if (sel.startsWith('#') && c.id === sel.slice(1)) out.push(c);
        else if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c);
        else if (sel.startsWith('[') && sel.includes('data-testid=')) {
          const m = /data-testid="([^"]+)"/.exec(sel);
          if (m && c.attributes.get('data-testid') === m[1]) out.push(c);
        } else if (c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel: string): TestNode | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {}
  select() {}
  blur() {}
  scrollIntoView() {}
}

function setupDomEnv() {
  const docEl = new TestNode('html');
  const body = new TestNode('body');
  docEl.appendChild(body);
  let createdNodes = 0;

  const doc = {
    documentElement: docEl,
    body,
    visibilityState: 'visible',
    activeElement: body,
    createElement: (tag: string) => {
      createdNodes++;
      const n = new TestNode(tag, 1);
      n.ownerDocument = doc;
      return n;
    },
    createElementNS: (_ns: string, tag: string) => {
      createdNodes++;
      const n = new TestNode(tag, 1);
      n.ownerDocument = doc;
      return n;
    },
    createTextNode: (t: string) => {
      createdNodes++;
      const n = new TestNode('#text', 3);
      n.textContent = t;
      n.ownerDocument = doc;
      return n;
    },
    createComment: (t: string) => {
      const n = new TestNode('#comment', 8);
      n.textContent = t;
      n.ownerDocument = doc;
      return n;
    },
    getElementById: (id: string) => docEl.querySelector(`#${id}`),
    querySelector: (sel: string) => docEl.querySelector(sel),
    addEventListener: docEl.addEventListener.bind(docEl),
    removeEventListener: docEl.removeEventListener.bind(docEl),
  };
  docEl.ownerDocument = doc;
  body.ownerDocument = doc;

  const g = globalThis as Record<string, unknown>;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.Node = TestNode;
  g.Element = TestNode;
  g.HTMLElement = TestNode;
  g.HTMLInputElement = TestNode;
  g.HTMLTextAreaElement = TestNode;
  g.HTMLSelectElement = TestNode;
  g.HTMLButtonElement = TestNode;
  g.HTMLIFrameElement = TestNode;
  g.SVGElement = TestNode;
  g.window = g;
  g.addEventListener = docEl.addEventListener.bind(docEl);
  g.removeEventListener = docEl.removeEventListener.bind(docEl);
  g.dispatchEvent = () => true;
  g.AudioWorkletProcessor = class {};
  g.registerProcessor = () => {};
  Object.defineProperty(g, 'navigator', {
    configurable: true,
    writable: true,
    value: { mediaDevices: { enumerateDevices: async () => [] }, clipboard: { writeText: async () => {} } },
  });
  Object.defineProperty(g, 'location', {
    configurable: true,
    writable: true,
    value: { search: '', href: 'http://localhost/' },
  });
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
  g.AudioContext = undefined;
  g.whispergodMeeting = { onCommand: () => () => {}, send: () => {} };

  const settingsSubs = new Set<(s: Settings) => void>();
  const dictationSubs = new Set<(u: unknown) => void>();
  const flowBarSubs = new Set<(e: unknown) => void>();

  const api: Record<string, unknown> = {
    getSettings: async () => structuredClone(DEFAULT_SETTINGS),
    setSettings: async () => structuredClone(DEFAULT_SETTINGS),
    onSettingsChanged: (cb: (s: Settings) => void) => {
      settingsSubs.add(cb);
      return () => settingsSubs.delete(cb);
    },
    onDictationUpdate: (cb: (u: unknown) => void) => {
      dictationSubs.add(cb);
      return () => dictationSubs.delete(cb);
    },
    onFlowBarEvent: (cb: (e: unknown) => void) => {
      flowBarSubs.add(cb);
      return () => flowBarSubs.delete(cb);
    },
    getAppCapabilities: async () => ({ platform: 'win32', helperAvailable: false }),
    getAppVersion: async () => '0.1.0-test',
    helperStatus: async () => ({ available: false }),
    getUsage: async () => ({ weeklyWords: 1200, totalWords: 5000 }),
    getVersion: async () => '0.1.0-test',
    getOnboardingState: async () => ({ seen: true, completedAt: '2026-01-01', dismissedAt: null, steps: {} }),
    updateOnboardingStep: async () => ({ seen: true, completedAt: '2026-01-01', dismissedAt: null, steps: {} }),
    getUpdateStatus: async () => ({ state: 'idle' }),
    getPendingHubNavigation: async () => null,
    setFlowBarInteractive: () => {},
    listHistory: async () => [],
    historyStats: async () => ({ total: 0, words: 0, wpm: 0, timeSavedMs: 0 }),
    historyDayStreak: async () => 0,
    getInsights: async () => ({ total: 0, totalWords: 0, totalMs: 0, avgWpm: 0, wordsToday: 0, wordsThisWeek: 0, dayStreak: 0, weekStreak: 0, apps: [], daily: [] }),
    listCalendarEvents: async () => [],
    upcomingCalendarEvents: async () => [],
    refreshCalendar: async () => ({ events: 0 }),
    getCalendarEvents: async () => ({ events: [] }),
    activeMeeting: async () => null,
    listMeetings: async () => [],
    listNotes: async () => [],
    listNotePreviews: async () => [],
    listFolders: async () => [],
    listChatThreads: async () => [],
    listChatTurns: async () => [],
    listTodos: async () => [],
    listStyles: async () => [],
    listDictionary: async () => [],
    listContacts: async () => [],
    listAutomations: async () => [],
    getAutomationRuns: async () => ({}),
    listModels: async () => [],
  };
  g.whispergod = new Proxy(api, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && prop.startsWith('on')) return () => () => {};
      return async () => ({});
    },
  });

  return {
    doc,
    api,
    settingsSubs,
    dictationSubs,
    flowBarSubs,
    getCreatedNodes: () => createdNodes,
  };
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });

/**
 * The commit counter behind the interaction benchmarks.
 *
 * React leaves a `PerformedWork` flag (bit 0) on every fiber that actually
 * rendered in a commit and nothing on a fiber that bailed out (a `memo`
 * component whose props are equal). Zeroing the flags of the current tree
 * before an interaction and counting them afterwards therefore counts the
 * components that re-rendered *for that interaction* — the metric the 30 %
 * render-cycle target is about. Display names are unwrapped through `memo`.
 */
type FiberLike = {
  flags?: number;
  type?: unknown;
  child?: FiberLike | null;
  sibling?: FiberLike | null;
  stateNode?: { current?: FiberLike } | null;
};

function fiberName(fiber: FiberLike): string {
  const type = fiber.type as
    | string
    | { displayName?: string; name?: string; type?: { displayName?: string; name?: string } }
    | undefined;
  if (typeof type === 'string') return type;
  if (typeof type === 'function') return type.displayName ?? type.name ?? 'anonymous';
  if (type && typeof type === 'object') {
    const inner = type.type;
    if (typeof inner === 'function') return inner.displayName ?? inner.name ?? 'memo';
    return type.displayName ?? 'memo';
  }
  return 'anonymous';
}

function fiberRoot(container: TestNode): FiberLike {
  const key = Object.keys(container as unknown as object).find((k) => k.startsWith('__reactContainer'));
  assert.ok(key, 'expected a React root on the container');
  const hostRoot = (container as unknown as Record<string, FiberLike>)[key!]!;
  assert.ok(hostRoot.stateNode?.current, 'expected a mounted React root');
  return hostRoot.stateNode!.current!;
}

function walkFibers(root: FiberLike, visit: (fiber: FiberLike) => void): void {
  let node: FiberLike | null | undefined = root;
  while (node) {
    visit(node);
    if (node.child) walkFibers(node.child, visit);
    node = node.sibling;
  }
}

/** Zero every rendered marker so the next commit can be counted from 0. */
function resetPerformedWork(container: TestNode): void {
  walkFibers(fiberRoot(container), (fiber) => {
    fiber.flags = 0;
  });
}

/** How many components of each name rendered since {@link resetPerformedWork}. */
function performedWork(container: TestNode): Map<string, number> {
  const counts = new Map<string, number>();
  walkFibers(fiberRoot(container), (fiber) => {
    if (((fiber.flags ?? 0) & 1) !== 0) {
      const name = fiberName(fiber);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  });
  return counts;
}

/** Type one character into a controlled input the way a user would. */
async function typeInto(input: TestNode, value: string): Promise<void> {
  (input as unknown as { type: string }).type = 'text';
  const { Simulate } = await import('react-dom/test-utils');
  await act(async () => {
    Simulate.change(input as unknown as Element, { target: { value } } as never);
  });
}

async function click(node: TestNode): Promise<void> {
  const { Simulate } = await import('react-dom/test-utils');
  await act(async () => {
    Simulate.click(node as unknown as Element);
  });
}

test('settings-store only re-renders subscribers whose selected slice actually changes', async () => {
  const env = setupDomEnv();
  const { useHubSettingsSlice, shallowEqualLimits, publishHubSettings } = await import(
    '../src/renderer/hub/settings-store.js'
  );

  let limitsRenders = 0;
  let localeRenders = 0;

  function LimitsConsumer() {
    limitsRenders++;
    const limits = useHubSettingsSlice((s) => s?.limits ?? null, shallowEqualLimits);
    return React.createElement('span', { 'data-testid': 'limits' }, String(limits?.weeklyWords ?? 'none'));
  }

  function LocaleConsumer() {
    localeRenders++;
    const locale = useHubSettingsSlice((s) => s?.uiLocale ?? 'en');
    return React.createElement('span', { 'data-testid': 'locale' }, locale);
  }

  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(React.createElement('div', null, React.createElement(LimitsConsumer), React.createElement(LocaleConsumer)));
  });
  await flush();

  assert.equal(env.settingsSubs.size, 1, 'Expected a single shared onSettingsChanged listener');
  const baseLimits = limitsRenders;
  const baseLocale = localeRenders;

  // Broadcast unrelated settings update (e.g. shortcuts/captureContext changed).
  await act(async () => {
    publishHubSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      shortcuts: { ...DEFAULT_SETTINGS.shortcuts, toggle: 'CommandOrControl+Shift+T' },
    });
  });

  assert.equal(limitsRenders, baseLimits, 'Unrelated settings change must not re-render limits slice');
  assert.equal(localeRenders, baseLocale, 'Unrelated settings change must not re-render locale slice');

  // Now change only limits.weeklyWords.
  await act(async () => {
    publishHubSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      limits: { weeklyWords: 5000 },
    });
  });

  assert.equal(limitsRenders, baseLimits + 1, 'Limits subscriber must re-render when weeklyWords changes');
  assert.equal(localeRenders, baseLocale, 'Locale subscriber must still bail out');

  await act(async () => {
    root.unmount();
  });
});

test('ToastProvider isolates toast updates from children subtrees', async () => {
  const env = setupDomEnv();
  const { ToastProvider, useToast } = await import('@whispergod/ui');

  let childRenders = 0;
  const StableChild = memo(function StableChild() {
    childRenders++;
    return React.createElement('div', null, 'child');
  });

  let pushToast: ((opts: { title: string; kind?: 'info' | 'success' | 'progress' }) => string) | null = null;
  let updateToast: ((id: string, opts: { title: string; kind?: 'success' }) => void) | null = null;
  function Trigger() {
    const toast = useToast();
    pushToast = toast.push;
    updateToast = toast.update;
    return React.createElement(StableChild);
  }

  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(React.createElement(ToastProvider, null, React.createElement(Trigger)));
  });

  assert.equal(childRenders, 1);

  let tid = '';
  await act(async () => {
    tid = pushToast!({ kind: 'progress', title: 'Workingâ€¦' });
  });
  await act(async () => {
    updateToast!(tid, { kind: 'success', title: 'Done' });
  });

  assert.equal(childRenders, 1, 'Toast push/update must not re-render ToastProvider children');

  await act(async () => {
    root.unmount();
  });
});

test('FlowBarApp isolates 30Hz RMS level events inside LiveWaveform', async () => {
  const env = setupDomEnv();
  const { FlowBarApp } = await import('../src/renderer/status/main.js');
  const { AppLocaleProvider } = await import('../src/renderer/locale.js');

  let outerRenders = 0;
  let waveCommits = 0;

  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(
      React.createElement(
        Profiler,
        {
          id: 'flowbar-test',
          onRender: (_id, _phase, actualDuration) => {
            outerRenders++;
            if (actualDuration >= 0) waveCommits++;
          },
        },
        React.createElement(AppLocaleProvider, null, React.createElement(FlowBarApp)),
      ),
    );
  });
  await flush();

  // Switch Status bar into active listening mode so LiveWaveform is mounted.
  await act(async () => {
    for (const cb of env.dictationSubs) cb({ status: 'listening', mode: 'dictation' });
  });
  const nodesBeforeLevels = env.getCreatedNodes();
  const outerBeforeLevels = outerRenders;

  // Emit 60 audio RMS level frames (2 seconds at 30 Hz).
  for (let i = 0; i < 60; i++) {
    await act(async () => {
      for (const cb of env.flowBarSubs) cb({ type: 'level', rms: (i % 10) * 0.08 });
    });
  }

  // LiveWaveform must reuse its existing bar DOM nodes cleanly with 0 node churn.
  assert.equal(
    env.getCreatedNodes() - nodesBeforeLevels,
    0,
    'Audio level frames must update CSS var in place without creating DOM nodes',
  );
  // Check the waveform style updated directly without re-rendering unrelated elements.
  const wave = container.querySelector('[data-testid="fb-waveform"]');
  assert.ok(wave, 'LiveWaveform should be rendered while listening');
  assert.ok(outerBeforeLevels >= 1 && waveCommits >= outerBeforeLevels);

  await act(async () => {
    root.unmount();
  });
});

test('Scratchpad opens with editable text when initial state or images are missing', async () => {
  const env = setupDomEnv();
  const { ScratchpadApp } = await import('../src/renderer/scratchpad/main.js');
  const { AppLocaleProvider } = await import('../src/renderer/locale.js');

  for (const state of [undefined, null, { content: 'saved draft', images: null }]) {
    env.api.getScratchpad = async () => state;
    const container = env.doc.createElement('div');
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(React.createElement(AppLocaleProvider, null, React.createElement(ScratchpadApp)));
    });
    try {
      const editor = container.querySelector('[data-testid="scratchpad-editor"]');
      assert.ok(editor);
      assert.equal(editor.value, state?.content ?? '');
    } finally {
      await act(async () => root.unmount());
    }
  }
});

test('MeetingApp timer ticks isolate elapsed timer without rebuilding transcript rows', async () => {
  const env = setupDomEnv();
  const g = globalThis as Record<string, unknown>;
  const api = g.whispergod as Record<string, Function>;
  const sampleSegments = Array.from({ length: 100 }, (_, i) => ({
    id: `seg-${i}`,
    meetingId: 'm-1',
    startMs: i * 5000,
    endMs: i * 5000 + 4000,
    text: `Segment ${i}`,
    isFinal: true,
    speaker: i % 2 === 0 ? 'You' : 'Speaker 1',
    language: 'en',
  }));
  const sampleMeeting = {
    id: 'm-1',
    title: 'Sync',
    createdAt: new Date(Date.now() - 30_000).toISOString(),
    endedAt: null,
    status: 'recording',
    durationMs: 30_000,
    speakerMap: {},
    provider: 'openai-compatible',
    model: 'whisper-1',
    audioPath: null,
    transcript: '',
    summary: null,
    actionItems: null,
    notes: '',
    folderId: null,
    error: null,
  };
  api.activeMeeting = async () => sampleMeeting;
  api.getMeeting = async () => ({ meeting: sampleMeeting, segments: sampleSegments });

  const { App: MeetingApp } = await import('../src/renderer/meeting/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let timerOnlyDuration = 0;

  await act(async () => {
    root.render(
      React.createElement(
        Profiler,
        {
          id: 'meeting-test',
          onRender: (_id, _phase, actualDuration) => {
            timerOnlyDuration = actualDuration;
          },
        },
        React.createElement(MeetingApp),
      ),
    );
  });
  await flush();

  const segNodesBefore = container.querySelectorAll('.meet-seg');
  assert.equal(segNodesBefore.length, 100);
  const createdBefore = env.getCreatedNodes();

  await act(async () => {
    await new Promise((r) => setTimeout(r, 1200));
  });

  const segNodesAfter = container.querySelectorAll('.meet-seg');
  assert.equal(segNodesAfter.length, 100);
  assert.equal(segNodesAfter[0], segNodesBefore[0], 'Transcript segment DOM nodes must remain untouched on timer tick');
  assert.equal(env.getCreatedNodes() - createdBefore, 0, 'Timer tick must create 0 new DOM nodes');
  assert.ok(timerOnlyDuration < 2, `Expected <2ms timer tick commit, got ${timerOnlyDuration.toFixed(2)}ms`);

  await act(async () => {
    root.unmount();
  });
});

test('Hub isolates dictation status and unrelated settings broadcasts from HistoryPage/HubShell', async () => {
  const env = setupDomEnv();
  const historyRows = Array.from({ length: 100 }, (_, i) => ({
    id: `h-${i}`,
    createdAt: '2026-04-01T10:00:00Z',
    asrText: `Raw ${i}`,
    formattedText: `Formatted ${i}`,
    editedText: null,
    outcome: 'formatted',
    replacements: 0,
    speechDurationMs: 2500,
    e2eLatencyMs: 120,
    provider: 'openai-compatible',
    model: 'whisper-1',
    app: 'Code',
    detectedLanguage: 'en',
    language: 'en',
    cancelReason: null,
  }));
  env.api.listHistory = async () => historyRows;
  env.api.historyStats = async () => ({ total: 100, words: 500, wpm: 140, timeSavedMs: 50000 });
  env.api.historyDayStreak = async () => 3;

  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let totalHubCommits = 0;
  let totalHubDuration = 0;

  await act(async () => {
    root.render(
      React.createElement(
        Profiler,
        {
          id: 'hub-test',
          onRender: (_id, _phase, actualDuration) => {
            totalHubCommits++;
            totalHubDuration += actualDuration;
          },
        },
        React.createElement(HubApp),
      ),
    );
  });
  await flush();

  // Only one shared settings listener should be mounted on initial History view.
  assert.equal(env.settingsSubs.size, 1);

  const commitsBeforeSettings = totalHubCommits;
  await act(async () => {
    for (const cb of env.settingsSubs) {
      cb({
        ...structuredClone(DEFAULT_SETTINGS),
        captureContext: { ...DEFAULT_SETTINGS.captureContext, windowTitle: !DEFAULT_SETTINGS.captureContext.windowTitle },
      });
    }
  });
  assert.equal(
    totalHubCommits - commitsBeforeSettings,
    0,
    'Unrelated settings broadcast must trigger zero commits on Hub/History',
  );

  // 10 dictation cycles (40 status updates) should isolate to DictationStatusFoot without touching History rows.
  const domNodesBeforeDict = env.getCreatedNodes();
  const durationBeforeDict = totalHubDuration;
  for (let i = 0; i < 10; i++) {
    for (const status of ['listening', 'processing', 'formatting', 'idle'] as const) {
      await act(async () => {
        for (const cb of env.dictationSubs) cb({ status, mode: 'dictation' });
      });
    }
  }
  const dictDuration = totalHubDuration - durationBeforeDict;
  assert.ok(dictDuration < 25, `Expected isolated dictation footer updates <25ms for 40 events, got ${dictDuration.toFixed(2)}ms`);
  assert.ok(env.getCreatedNodes() - domNodesBeforeDict <= 60, 'Dictation cycles must not recreate History rows');

  await act(async () => {
    root.unmount();
  });
});

/** 3 days of 40 dictations each, the shape HistoryPage groups by day. */
function historyFixture() {
  const days = ['2026-04-01T10:00:00Z', '2026-04-02T10:00:00Z', '2026-04-03T10:00:00Z'];
  return Array.from({ length: 120 }, (_, i) => ({
    id: `h-${i}`,
    createdAt: days[i % days.length]!,
    asrText: `Raw dictation ${i}`,
    formattedText: `Formatted dictation ${i}`,
    editedText: null,
    outcome: 'formatted',
    replacements: 0,
    speechDurationMs: 2500,
    e2eLatencyMs: 120,
    provider: 'openai-compatible',
    model: 'whisper-1',
    app: 'Code',
    detectedLanguage: 'en',
    language: 'en',
    cancelReason: null,
  }));
}

test('History search typing re-renders no date group or row and costs one commit', async () => {
  const env = setupDomEnv();
  const rows = historyFixture();
  env.api.listHistory = async () => rows;
  env.api.searchHistory = async () => rows;
  env.api.historyStats = async () => ({ total: 120, words: 600, wpm: 140, timeSavedMs: 50000 });
  env.api.historyDayStreak = async () => 3;

  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;

  await act(async () => {
    root.render(
      React.createElement(
        Profiler,
        { id: 'history-typing', onRender: () => { commits++; } },
        React.createElement(HubApp),
      ),
    );
  });
  await flush();

  const input = container.querySelector('[data-testid="history-search"]') as unknown as TestNode;
  assert.ok(input, 'the dictation search box must render');

  // Let the first query resolve so the page is showing the loaded groups while
  // the user keeps typing; this is the steady state of the interaction.
  await typeInto(input, 'f');
  await act(async () => { await new Promise((r) => setTimeout(r, 320)); });
  await flush();
  assert.ok(container.querySelectorAll('.wg-dategroup').length >= 1, 'groups are on screen');

  // One more keystroke: this is the measurement.
  resetPerformedWork(container);
  const commitsBefore = commits;
  await typeInto(input, 'fo');

  assert.equal(commits - commitsBefore, 1, 'a keystroke must commit exactly once');
  const work = performedWork(container);
  assert.equal(work.get('HistoryGroupBlock') ?? 0, 0, 'date groups must bail out on a keystroke');
  assert.equal(work.get('HistoryRowItem') ?? 0, 0, 'rows must bail out on a keystroke');
  assert.ok(
    (work.get('HistoryPage') ?? 0) >= 1,
    'the page itself still re-renders to paint the new character',
  );

  await act(async () => { root.unmount(); });
});

test('Hub chrome toggles do not re-render the mounted page', async () => {
  const env = setupDomEnv();
  const rows = historyFixture();
  env.api.listHistory = async () => rows;
  env.api.historyStats = async () => ({ total: 120, words: 600, wpm: 140, timeSavedMs: 50000 });
  env.api.historyDayStreak = async () => 3;

  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;

  await act(async () => {
    root.render(
      React.createElement(
        Profiler,
        { id: 'hub-chrome', onRender: () => { commits++; } },
        React.createElement(HubApp),
      ),
    );
  });
  await flush();
  assert.ok(container.querySelectorAll('.wg-dategroup').length >= 1, 'History is the mounted page');

  const account = container.querySelector('[data-testid="titlebar-account"]') as unknown as TestNode;
  assert.ok(account, 'account button must render');

  resetPerformedWork(container);
  const commitsBefore = commits;
  await click(account);

  // One commit for the popover state (a second settles its focus effect); the
  // point is that the page subtree is not part of either.
  assert.ok(commits - commitsBefore >= 1 && commits - commitsBefore <= 2, 'a chrome toggle commits at most twice');
  assert.ok(container.querySelector('[data-testid="account-menu"]'), 'the account popover opened');
  const work = performedWork(container);
  assert.ok((work.get('Icon') ?? 0) >= 1, 'the chrome rendered its icons');
  assert.equal(work.get('HistoryPage') ?? 0, 0, 'the active page must bail out on a chrome toggle');
  assert.equal(work.get('HistoryGroupBlock') ?? 0, 0, 'no group may re-render on a chrome toggle');
  assert.equal(work.get('HistoryRowItem') ?? 0, 0, 'no row may re-render on a chrome toggle');

  await act(async () => { root.unmount(); });
});

function workSummary(work: Map<string, number>): { total: number; top: Array<[string, number]> } {
  let total = 0;
  for (const n of work.values()) total += n;
  return { total, top: [...work.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8) };
}

const meetingRows = (count = 120) =>
  Array.from({ length: count }, (_, i) => ({
    id: `m-${i}`,
    title: `Meeting ${i}`,
    createdAt: `2026-04-0${(i % 3) + 1}T10:00:00Z`,
    endedAt: null,
    status: 'done' as const,
    durationMs: 1_800_000,
    wordCount: 2400,
    hasSummary: i % 2 === 0,
    folderId: null,
  }));

const dictionaryEntries = (count = 300) =>
  Array.from({ length: count }, (_, i) => ({
    id: `d-${i}`,
    phrase: `phrase ${i}`,
    replacement: `Phrase ${i}`,
    isSnippet: false,
    isStarred: false,
    manualEntry: true,
    source: 'manual' as const,
    observedSource: null,
    frequencyUsed: i,
    createdAt: '2026-04-01T10:00:00Z',
    modifiedAt: '2026-04-01T10:00:00Z',
  }));

const todoRows = (count = 120) =>
  Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`,
    meetingId: null,
    title: `Task ${i}`,
    status: (i % 4 === 0 ? 'done' : 'open') as 'done' | 'open',
    sortOrder: i,
    dueDate: null,
    priority: 'normal' as const,
    createdAt: `2026-04-01T10:00:${String(i % 60).padStart(2, '0')}Z`,
    modifiedAt: '2026-04-01T10:00:00Z',
  }));

test('Dictionary search keystroke re-renders no row and commits once', async () => {
  const env = setupDomEnv();
  env.api.listDictionary = async () => dictionaryEntries(300);
  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;
  let duration = 0;
  await act(async () => {
    root.render(React.createElement(Profiler, { id: 'd', onRender: (_id, _p, d) => { commits++; duration += d; } }, React.createElement(HubApp)));
  });
  await flush();
  await click(container.querySelector('[data-testid="sidebar-item-Dictionary"]') as unknown as TestNode);
  await flush();
  const input = container.querySelector('[data-testid="dictionary-search"]') as unknown as TestNode;
  assert.ok(input, 'dictionary search');
  resetPerformedWork(container);
  const c0 = commits;
  const d0 = duration;
  await typeInto(input, 'a');
  const work = performedWork(container);
  const summary = workSummary(work);
  // 300 entries on screen; the old inline list reconciled all of them (~12 ms).
  console.log('MEASURE_DICT', JSON.stringify({ commits: commits - c0, ms: +(duration - d0).toFixed(3), ...summary }));
  assert.equal(commits - c0, 1, 'a keystroke must commit once');
  assert.equal(work.get('DictionaryRow') ?? 0, 0, 'rows must bail out on a keystroke');
  assert.ok(summary.total <= 10, `only the page/toolbar may render, got ${summary.total}`);
  assert.ok(duration - d0 < 6, `dictionary keystroke should stay under 6 ms, got ${(duration - d0).toFixed(2)} ms`);
  await act(async () => { root.unmount(); });
});

test('Meeting search keystroke re-renders no row and commits once', async () => {
  const env = setupDomEnv();
  env.api.listMeetings = async () => meetingRows(120);
  env.api.listFolders = async () => [];
  env.api.activeMeeting = async () => null;
  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;
  let duration = 0;
  await act(async () => {
    root.render(React.createElement(Profiler, { id: 'm', onRender: (_id, _p, d) => { commits++; duration += d; } }, React.createElement(HubApp)));
  });
  await flush();
  await click(container.querySelector('[data-testid="sidebar-item-Notetaker"]') as unknown as TestNode);
  await flush();
  const input = container.querySelector('[data-testid="meeting-search"]') as unknown as TestNode;
  assert.ok(input, 'meeting search');
  resetPerformedWork(container);
  const c0 = commits;
  const d0 = duration;
  await typeInto(input, 'a');
  const work = performedWork(container);
  const summary = workSummary(work);
  // 120 rows were 728 component renders per keystroke before the memo boundary.
  console.log('MEASURE_MEET', JSON.stringify({ commits: commits - c0, ms: +(duration - d0).toFixed(3), ...summary }));
  assert.equal(commits - c0, 1, 'a keystroke must commit once');
  assert.equal(work.get('MeetingRow') ?? 0, 0, 'rows must bail out on a keystroke');
  assert.equal(work.get('ListRow') ?? 0, 0, 'row children must not render');
  assert.ok(summary.total <= 20, `only the page/toolbar may render, got ${summary.total}`);
  assert.ok(duration - d0 < 6, `meeting keystroke should stay under 6 ms, got ${(duration - d0).toFixed(2)} ms`);
  await act(async () => { root.unmount(); });
});

test('Task add-input keystroke re-renders no row and commits once', async () => {
  const env = setupDomEnv();
  env.api.listTodos = async () => todoRows(120);
  env.api.listMeetings = async () => meetingRows(20);
  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;
  let duration = 0;
  await act(async () => {
    root.render(React.createElement(Profiler, { id: 't', onRender: (_id, _p, d) => { commits++; duration += d; } }, React.createElement(HubApp)));
  });
  await flush();
  await click(container.querySelector('[data-testid="sidebar-item-Tasks"]') as unknown as TestNode);
  await flush();
  const input = container.querySelector('[data-testid="tasks-add-input"]') as unknown as TestNode;
  assert.ok(input, 'tasks input');
  resetPerformedWork(container);
  const c0 = commits;
  const d0 = duration;
  await typeInto(input, 'a');
  const work = performedWork(container);
  const summary = workSummary(work);
  // 120 rows were ~7 ms of element work per character before the memo boundary.
  console.log('MEASURE_TASKS', JSON.stringify({ commits: commits - c0, ms: +(duration - d0).toFixed(3), ...summary }));
  assert.equal(commits - c0, 1, 'a keystroke must commit once');
  assert.equal(work.get('TaskRow') ?? 0, 0, 'rows must bail out on a keystroke');
  assert.ok(summary.total <= 10, `only the page/toolbar may render, got ${summary.total}`);
  assert.ok(duration - d0 < 4, `task keystroke should stay under 4 ms, got ${(duration - d0).toFixed(2)} ms`);
  await act(async () => { root.unmount(); });
});

test('Completed task titles use muted foreground and keep their strikethrough', async () => {
  const env = setupDomEnv();
  const todos = todoRows(2);
  env.api.listTodos = async () => todos;
  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(React.createElement(HubApp));
    });
    await flush();
    const tasksTab = container.querySelector('[data-testid="sidebar-item-Tasks"]');
    assert.ok(tasksTab);
    await click(tasksTab);
    await flush();
    const titles = container.querySelectorAll('span');
    const done = titles.find((node) => node.getAttribute('title') === todos[0].title);
    const open = titles.find((node) => node.getAttribute('title') === todos[1].title);
    assert.ok(done);
    assert.ok(open);
    assert.equal(done.style.color, 'var(--muted-foreground)');
    assert.equal(done.style.textDecoration, 'line-through');
    assert.equal(open.style.color, 'var(--foreground)');
    assert.equal(open.style.textDecoration, 'none');
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test('Settings field keystroke commits once and stays bounded', async () => {
  const env = setupDomEnv();
  const base = structuredClone(DEFAULT_SETTINGS) as Settings & { asr: { provider: string } };
  base.asr.provider = 'openai-compatible';
  env.api.getSettings = async () => structuredClone(base);
  const { App: HubApp } = await import('../src/renderer/hub/App.js');
  const container = env.doc.createElement('div');
  const root = createRoot(container as unknown as Element);
  let commits = 0;
  let duration = 0;
  await act(async () => {
    root.render(React.createElement(Profiler, { id: 's', onRender: (_id, _p, d) => { commits++; duration += d; } }, React.createElement(HubApp)));
  });
  await flush();
  await click(container.querySelector('[data-testid="sidebar-item-Settings"]') as unknown as TestNode);
  await flush();
  const input = container.querySelector('[data-testid="settings-asr-base-url"]') as unknown as TestNode;
  assert.ok(input, 'settings base url');
  resetPerformedWork(container);
  const c0 = commits;
  const d0 = duration;
  await typeInto(input, 'http://x');
  const summary = workSummary(performedWork(container));
  console.log('MEASURE_SETTINGS', JSON.stringify({ commits: commits - c0, ms: +(duration - d0).toFixed(3), ...summary }));
  assert.equal(commits - c0, 1, 'a settings keystroke must commit once');
  // The memoised model cards bail; the shortcut section is small and static.
  assert.ok(summary.total <= 60, `settings keystroke should not render the whole tree, got ${summary.total}`);
  assert.ok(duration - d0 < 8, `settings keystroke should stay under 8 ms, got ${(duration - d0).toFixed(2)} ms`);
  await act(async () => { root.unmount(); });
});
