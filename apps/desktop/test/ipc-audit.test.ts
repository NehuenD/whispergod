import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { CH } from '../src/shared/ipc.js';
import type { IpcDeps } from '../src/main/ipc.js';

function* sourceGraph(entry: string, seen = new Set<string>()): Generator<ts.SourceFile> {
  if (seen.has(entry)) return;
  seen.add(entry);
  const source = ts.createSourceFile(entry, readFileSync(entry, 'utf8'), ts.ScriptTarget.Latest, true);
  yield source;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    if (ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly : statement.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;
    const resolved = ts.resolveModuleName(specifier.text, entry, {}, ts.sys).resolvedModule;
    assert.ok(resolved, `Cannot audit IPC in unresolved import ${specifier.text} from ${entry}`);
    yield* sourceGraph(resolved.resolvedFileName, seen);
  }
}

function ipcChannels(entry: string, ipcName: 'ipcRenderer' | 'ipcMain', methods: readonly string[]): Set<string> {
  const channels = new Set<string>();
  for (const source of sourceGraph(fileURLToPath(new URL(entry, import.meta.url)))) {
    const localNames = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== 'electron' || statement.importClause?.isTypeOnly) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const binding of bindings.elements) {
        if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === ipcName) {
          localNames.add(binding.name.text);
        }
      }
    }
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression: receiver, name: method } = node.expression;
        if (ts.isIdentifier(receiver) && localNames.has(receiver.text) && methods.includes(method.text)) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg)) {
            channels.add(arg.text);
          } else if (arg && ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression) &&
            arg.expression.text === 'CH' && Object.hasOwn(CH, arg.name.text)) {
            channels.add(CH[arg.name.text as keyof typeof CH]);
          } else {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            assert.fail(`Cannot determine IPC channel at ${source.fileName}:${line + 1}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    if (localNames.size) visit(source);
  }
  return channels;
}

test('every preload IPC call has a matching main-process registration', () => {
  const preload = '../src/preload/index.ts';
  const main = '../src/main/index.ts';
  const registrations = [
    ['invoke', ['handle', 'handleOnce']],
    ['send', ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']],
  ] as const;
  const missing: string[] = [];
  for (const [method, handlers] of registrations) {
    const calls = ipcChannels(preload, 'ipcRenderer', [method]);
    const registered = ipcChannels(main, 'ipcMain', handlers);
    for (const channel of calls) {
      if (!registered.has(channel)) missing.push(`${method} ${channel}`);
    }
  }
  assert.deepEqual(missing.sort(), []);
});

test('main IPC exposes capabilities, automation runs, and dictation controls', () => {
  let locked = false;
  let stops = 0;
  const invoke = mockIpc({
    helperAvailable: () => false,
    helperStatus: () => ({ available: false, reason: 'helper-not-started' }),
    runAutomation: (id) => ({ ran: true, reason: id }),
    controller: {
      get isLocked() { return locked; },
      lock: () => { locked = true; },
      stop: async () => { locked = false; stops += 1; },
    } as IpcDeps['controller'],
  });
  assert.deepEqual(invoke(1, CH.appCapabilities), { platform: process.platform, helperAvailable: false });
  assert.deepEqual(invoke(1, CH.helperStatus), { available: false, reason: 'helper-not-started' });
  assert.deepEqual(invoke(1, CH.automationsRun, 'rule'), { ran: true, reason: 'rule' });
  assert.throws(() => invoke(1, CH.automationsRun, ' '), /automation id/);
  invoke(1, CH.dictationLock, false);
  assert.equal(stops, 0);
  invoke(1, CH.dictationLock, true);
  assert.equal(locked, true);
  invoke(1, CH.dictationLock, false);
  assert.equal(locked, false);
  invoke(1, CH.dictationFinish);
  assert.equal(stops, 2);
});

test('chat IPC cancels only the matching renderer request and cleans up after it settles', async () => {
  const chatRequests = new Map<string | symbol, AbortController>();
  const invoke = mockIpc({
    chatRequests,
    chatAsk: (_request, _onDelta, signal) => new Promise((_resolve, reject) => {
      assert.ok(signal);
      signal.addEventListener('abort', () => reject(new Error('provider aborted')), { once: true });
    }),
  });
  const request = { requestId: 'ask', threadId: null, question: 'When?' };
  const pending = invoke(1, CH.chatAsk, request) as Promise<unknown>;
  await assert.rejects(invoke(1, CH.chatAsk, request) as Promise<unknown>, /already in flight/);
  assert.equal(invoke(2, CH.chatCancel, request.requestId), false);
  assert.equal(invoke(1, CH.chatCancel, request.requestId), true);
  assert.equal(invoke(1, CH.chatCancel, request.requestId), false);
  await assert.rejects(pending, /The answer was cancelled/);
  assert.equal(chatRequests.size, 0);
});

test('data erase cancels active meeting, dictation, and chat work before wiping', async () => {
  const meeting = Promise.withResolvers<void>();
  const dictation = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  let erased = false;
  const invoke = mockIpc({
    meetings: { cancel: () => meeting.promise } as IpcDeps['meetings'],
    controller: { isBusy: true, cancel: () => dictation.promise } as IpcDeps['controller'],
    chatRequests: new Map(),
    chatAsk: (_request, _onDelta, signal) => new Promise((_resolve, reject) => {
      assert.ok(signal);
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    eraseLocalData: () => {
      assert.equal(signals.length, 2);
      assert.ok(signals.every((signal) => signal.aborted));
      erased = true;
      return { erased };
    },
  });
  const request = { threadId: null, question: 'When?' };
  const canceled = Promise.all([
    assert.rejects(invoke(1, CH.chatAsk, { ...request, requestId: 'ask' }) as Promise<unknown>, /cancelled/),
    assert.rejects(invoke(2, CH.chatAsk, request) as Promise<unknown>, /cancelled/),
  ]);
  const erase = invoke(1, CH.dataErase);
  assert.equal(erased, false);
  meeting.resolve();
  await Promise.resolve();
  assert.equal(erased, false);
  dictation.resolve();
  assert.deepEqual(await erase, { erased: true });
  await canceled;
});

function mockIpc(deps: Partial<IpcDeps>) {
  type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const require = createRequire(import.meta.url);
  const electronPath = require.resolve('electron');
  const electronModule = require.cache[electronPath];
  const ipcPath = require.resolve('../src/main/ipc.ts');
  delete require.cache[ipcPath];
  require.cache[electronPath] = {
    exports: { ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } },
  } as NodeModule;
  try {
    const { registerIpc } = require('../src/main/ipc.ts') as typeof import('../src/main/ipc.js');
    registerIpc(deps as IpcDeps);
  } finally {
    delete require.cache[ipcPath];
    if (electronModule) require.cache[electronPath] = electronModule;
    else delete require.cache[electronPath];
  }
  return (senderId: number, channel: string, ...args: unknown[]): unknown => {
    const handler = handlers.get(channel);
    assert.ok(handler, `expected an IPC handler for ${channel}`);
    return handler({ sender: { id: senderId } }, ...args);
  };
}
