import { ipcMain, BrowserWindow, app, clipboard } from 'electron';
import {
  MAX_SCRATCHPAD_LENGTH,
  isIsoDate,
  isTodoPriority,
  sanitizeAutomationCondition,
  STYLE_CATEGORIES,
} from '@whispergod/core';
import type {
  Automation,
  Contact,
  DictionaryEntry,
  Folder,
  Note,
  ScratchpadImage,
  Settings,
  Style,
  Todo,
  VoiceProfile,
} from '@whispergod/core';
import type { Db } from './db.js';
import type { CalendarService } from './calendar.js';
import type { DictationController } from './dictation.js';
import { CH } from '../shared/ipc.js';
import type {
  AppCapabilities,
  ChatAnswer,
  ChatAskRequest,
  BridgeInfo,
  DataExportResult,
  DownloadedModel,
  HelperStatusInfo,
  McpInfo,
  RuntimeStatus,
  ScratchpadState,
  SpeechRuntimeStatus,
  TaskExtractionResult,
} from '../shared/ipc.js';
import type { AuditEventType } from '@whispergod/core';

export interface IpcDeps {
  getSettings: () => Settings;
  setSettings: (patch: Partial<Settings>) => Settings;
  /** Whether the native helper is present and answering (Windows only). */
  helperAvailable: () => boolean;
  db: Db;
  calendar: CalendarService;
  controller: DictationController;
  /** Run one automation now, with a synthetic event. */
  runAutomation: (id: string) => { ran: boolean; reason: string };
  openHub: () => void;
  /** Screen Lens: opens the window and captures the screen context. */
  lens: {
    open: () => Promise<import('@whispergod/core').LensContext>;
    current: () => import('@whispergod/core').LensContext;
    ask: (question: string) => Promise<import('@whispergod/core').LensEntry>;
    history: (limit?: number) => import('@whispergod/core').LensEntry[];
  };
  /** Send a navigation target to the hub (a tab, or `settings:<sectionId>`). */
  navigateHub: (target: string) => void;
  /** Take the navigation target held for a hub that was not ready yet. */
  takePendingHubNavigation: () => string | null;
  insightsProfile: () => Promise<VoiceProfile>;
  chatAsk: (req: ChatAskRequest, onDelta?: (delta: string) => void, signal?: AbortSignal) => Promise<ChatAnswer>;
  /** The chat answers in flight, so one of them can be cancelled. */
  chatRequests: Map<string | symbol, AbortController>;
  mcpInfo: () => McpInfo;
  audit: (type: AuditEventType, detail: string, metadata?: Record<string, unknown> | null) => void;
  auditExport: () => { path: string; count: number };
  exportData: () => DataExportResult;
  /** Delete every local artefact: the data, the recordings and the settings. */
  eraseLocalData: () => { erased: boolean };
  models: {
    list: () => DownloadedModel[];
    download: (id: string) => Promise<DownloadedModel>;
    cancel: (id: string) => void;
    remove: (id: string) => void;
    /** The path a catalog model is stored under, downloaded or not. */
    pathFor: (id: string) => string;
    runtimeStatus: () => Promise<RuntimeStatus>;
    installRuntime: (variant?: 'cpu' | 'cuda', force?: boolean) => Promise<string>;
    /** speech.cpp (Parakeet / Qwen3-ASR). */
    speechRuntimeStatus: () => SpeechRuntimeStatus;
    installSpeechRuntime: () => Promise<string>;
  };
  pickModelFile: (kind: 'gguf' | 'binary', engine?: 'whisper-cpp' | 'speech-cpp') => Promise<string | null>;
  /**
   * Unload the local ASR/LLM models from memory ("Unload models" action).
   *
   * Optional on purpose: the desktop wires it once the providers can evict, and
   * the tree has to compile either way. Without it the channel answers
   * `{ ok: false, message: 'unavailable' }` instead of failing.
   */
  unloadModels?: () => Promise<{ ok: boolean; message?: string }>;
  /** Whether the native helper is running; some features need it. */
  helperStatus: () => HelperStatusInfo;
  bridgeInfo: () => BridgeInfo | null;
  /** Import dictionary rows from files the user picks. */
  importDictionary: () => Promise<{ imported: number; canceled: boolean; failed: string[] }>;
  /** Revert an auto-learned batch by operationId if entries are untouched. */
  undoLearnedDictionary?: (operationId: string) => number;
  importMeetings: () => Promise<{ imported: number; canceled: boolean }>;
  openScratchpad: () => void;
  refineScratchpad: (content: string, action: string) => Promise<string>;
  /** Turn the action items in a note or a dictation into tasks. */
  createTasksFrom: (source: { kind: 'note' | 'dictation'; id: string }) => Promise<TaskExtractionResult>;
  meetings: {
    start: (micDeviceId?: string) => Promise<unknown>;
    stop: () => Promise<void>;
    cancel: () => Promise<void>;
    setMute: (muted: boolean) => void;
    renameSpeaker: (label: string, name: string) => void;
    search: (query: string, limit?: number) => unknown[];
    active: () => unknown;
    list: (limit?: number) => unknown;
    get: (id: string) => unknown;
    remove: (id: string) => void;
    rename: (id: string, title: string) => void;
    setNotes: (id: string, notes: string) => void;
    setFolder: (id: string, folderId: string | null) => void;
    export: (id: string) => Promise<{ saved: boolean; path?: string }>;
    copy: (id: string) => void;
    open: (id: string) => void;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Clamp a requested history limit to an integer in [1, 1000]. */
function clampHistoryLimit(limit: unknown): number {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 100;
  return Math.min(1000, Math.max(1, Math.trunc(n)));
}

/** Clamp a requested meeting-list limit to an integer in [1, 500]. */
function clampMeetingLimit(limit: unknown): number {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 100;
  return Math.min(500, Math.max(1, Math.trunc(n)));
}

/** A page size for a list that is paged rather than capped. */
function clampPageLimit(limit: unknown, fallback: number): number {
  const n = Number(limit);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(2000, Math.max(1, Math.trunc(n)));
}

/**
 * Clamp a requested chat-turn limit.
 *
 * The default is the last 50 turns: the prompt builder only replays six, and a
 * long thread otherwise transfers its whole history over IPC for every read.
 */
function clampChatTurnLimit(limit: unknown): number {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 50;
  return Math.min(500, Math.max(1, Math.trunc(n)));
}

/** The offset of a page. */
function pageOffset(offset: unknown): number {
  const n = Number(offset);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

/** Reject non-string or blank ids instead of coercing them. */
function requireId(id: unknown, label: string): string {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error(`${label} id must be a non-empty string`);
  }
  return id;
}

/** Reject non-string or blank meeting ids instead of coercing them. */
function requireMeetingId(id: unknown): string {
  return requireId(id, 'meeting');
}

/** Reject non-string values instead of coercing them. */
function requireString(value: unknown, label: string, nonEmpty = false): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  if (nonEmpty && value.trim() === '') throw new Error(`${label} must be a non-empty string`);
  return value;
}

/** Validate an untrusted notes:upsert payload before it reaches the DB. */
function requireNote(note: unknown): Note {
  if (!isPlainObject(note)) throw new Error('notes:upsert expects a note object');
  if (typeof note.pinned !== 'boolean') throw new Error('note pinned must be a boolean');
  const folderId = note.folderId;
  if (folderId !== undefined && folderId !== null && typeof folderId !== 'string') {
    throw new Error('note folderId must be a string or null');
  }
  return {
    id: requireId(note.id, 'note'),
    title: requireString(note.title, 'note title'),
    content: requireString(note.content, 'note content'),
    pinned: note.pinned,
    folderId: typeof folderId === 'string' && folderId.trim() ? folderId : null,
    createdAt: requireString(note.createdAt, 'note createdAt', true),
    modifiedAt: requireString(note.modifiedAt, 'note modifiedAt', true),
  };
}

/**
 * The folder a notes query is looking at.
 *
 * undefined is every note, null the unfiled ones, and a string a folder id.
 */
function requireFolderId(folderId: unknown): string | null | undefined {
  if (folderId === undefined) return undefined;
  if (folderId === null) return null;
  if (typeof folderId !== 'string') throw new Error('folder id must be a string or null');
  return folderId.trim() ? folderId : null;
}

/** Validate an untrusted tasks:create-from payload before it reaches the store. */
function requireTaskSource(source: unknown): { kind: 'note' | 'dictation'; id: string } {
  if (!isPlainObject(source)) throw new Error('tasks:create-from expects an object');
  const kind = source.kind;
  if (kind !== 'note' && kind !== 'dictation') {
    throw new Error('tasks:create-from expects a source of note or dictation');
  }
  return { kind, id: requireId(source.id, kind) };
}

/** Validate an untrusted contacts:upsert payload before it reaches the DB. */
function requireContact(contact: unknown): Contact {
  if (!isPlainObject(contact)) throw new Error('contacts:upsert expects a contact object');
  const aliases = contact.aliases;
  if (!Array.isArray(aliases)) throw new Error('contact aliases must be an array of strings');
  return {
    id: requireId(contact.id, 'contact'),
    name: requireString(contact.name, 'contact name', true),
    aliases: aliases.map((a) => requireString(a, 'contact alias')),
    notes: requireString(contact.notes, 'contact notes'),
    createdAt: requireString(contact.createdAt, 'contact createdAt', true),
    modifiedAt: requireString(contact.modifiedAt, 'contact modifiedAt', true),
  };
}

/** Validate an untrusted dictionary:upsert payload before it reaches the DB. */
function requireDictionary(entry: unknown): DictionaryEntry {
  if (!isPlainObject(entry)) throw new Error('dictionary:upsert expects an object');
  const replacement = entry.replacement;
  if (replacement !== null && typeof replacement !== 'string') {
    throw new Error('dictionary replacement must be a string or null');
  }
  const source = entry.source;
  if (source !== 'manual' && source !== 'default' && source !== 'learned') {
    throw new Error('dictionary source must be one of manual, default, learned');
  }
  const frequencyUsed = entry.frequencyUsed;
  if (typeof frequencyUsed !== 'number' || !Number.isFinite(frequencyUsed)) {
    throw new Error('dictionary frequencyUsed must be a number');
  }
  const observedSource = entry.observedSource;
  if (observedSource !== undefined && observedSource !== null && typeof observedSource !== 'string') {
    throw new Error('dictionary observedSource must be a string or null');
  }
  const lastUsed = entry.lastUsed;
  if (lastUsed !== undefined && lastUsed !== null && typeof lastUsed !== 'string') {
    throw new Error('dictionary lastUsed must be a string or null');
  }
  const rewriteMode = entry.rewriteMode;
  if (
    rewriteMode !== undefined &&
    rewriteMode !== null &&
    rewriteMode !== 'global' &&
    rewriteMode !== 'scoped' &&
    rewriteMode !== 'off'
  ) {
    throw new Error('dictionary rewriteMode must be global, scoped, off, or null');
  }
  const rewriteApp = entry.rewriteApp;
  if (rewriteApp !== undefined && rewriteApp !== null && typeof rewriteApp !== 'string') {
    throw new Error('dictionary rewriteApp must be a string or null');
  }
  const rewriteLanguage = entry.rewriteLanguage;
  if (rewriteLanguage !== undefined && rewriteLanguage !== null && typeof rewriteLanguage !== 'string') {
    throw new Error('dictionary rewriteLanguage must be a string or null');
  }
  return {
    id: requireId(entry.id, 'dictionary'),
    phrase: requireString(entry.phrase, 'dictionary phrase', true),
    replacement,
    isSnippet: entry.isSnippet === true,
    isStarred: entry.isStarred === true,
    manualEntry: entry.manualEntry === true,
    source,
    observedSource: typeof observedSource === 'string' ? observedSource : null,
    frequencyUsed,
    lastUsed: typeof lastUsed === 'string' ? lastUsed : null,
    rewriteMode: rewriteMode ?? null,
    rewriteApp: typeof rewriteApp === 'string' ? rewriteApp : null,
    rewriteLanguage: typeof rewriteLanguage === 'string' ? rewriteLanguage : null,
    createdAt: requireString(entry.createdAt, 'dictionary createdAt', true),
    modifiedAt: requireString(entry.modifiedAt, 'dictionary modifiedAt', true),
  };
}

/** The category ids a style may be filed under. */
const STYLE_CATEGORY_IDS: ReadonlySet<string> = new Set(STYLE_CATEGORIES.map((c) => c.id));

/** Validate an untrusted styles:upsert payload before it reaches the DB. */
function requireStyle(style: unknown): Style {
  if (!isPlainObject(style)) throw new Error('styles:upsert expects a style object');
  if (typeof style.isDefault !== 'boolean') throw new Error('style isDefault must be a boolean');
  // A style with no prompt is never applied: the resolver skips it and falls
  // through to another style, so the user would never see their style used.
  const category = style.category;
  if (category !== undefined && category !== null && !STYLE_CATEGORY_IDS.has(category as string)) {
    throw new Error('style category must be one of ' + [...STYLE_CATEGORY_IDS].join(', '));
  }
  return {
    id: requireId(style.id, 'style'),
    name: requireString(style.name, 'style name', true),
    prompt: requireString(style.prompt, 'style prompt', true),
    isDefault: style.isDefault,
    category: (category as Style['category'] | null | undefined) ?? null,
    createdAt: requireString(style.createdAt, 'style createdAt', true),
    modifiedAt: requireString(style.modifiedAt, 'style modifiedAt', true),
  };
}

/** Validate an untrusted todos:upsert payload before it reaches the DB. */
function requireTodo(todo: unknown): Todo {
  if (!isPlainObject(todo)) throw new Error('todos:upsert expects a todo object');
  const meetingId = todo.meetingId;
  if (meetingId !== null && typeof meetingId !== 'string') {
    throw new Error('todo meetingId must be a string or null');
  }
  const status = todo.status;
  if (status !== 'open' && status !== 'done') throw new Error('todo status must be one of open, done');
  if (typeof todo.sortOrder !== 'number' || !Number.isFinite(todo.sortOrder)) {
    throw new Error('todo sortOrder must be a number');
  }
  // The due date and the priority are optional: a client that only knows the
  // original fields still gets a valid task.
  const rawDueDate = todo.dueDate;
  if (rawDueDate !== undefined && rawDueDate !== null && !isIsoDate(rawDueDate)) {
    throw new Error('todo dueDate must be a date (YYYY-MM-DD) or null');
  }
  const rawPriority = todo.priority;
  if (rawPriority !== undefined && !isTodoPriority(rawPriority)) {
    throw new Error('todo priority must be one of none, low, normal, high');
  }
  return {
    id: requireId(todo.id, 'todo'),
    meetingId,
    title: requireString(todo.title, 'todo title'),
    status,
    sortOrder: todo.sortOrder,
    dueDate: isIsoDate(rawDueDate) ? rawDueDate : null,
    priority: isTodoPriority(rawPriority) ? rawPriority : 'normal',
    createdAt: requireString(todo.createdAt, 'todo createdAt', true),
    modifiedAt: requireString(todo.modifiedAt, 'todo modifiedAt', true),
  };
}

/** Validate an untrusted folders:upsert payload before it reaches the DB. */
function requireFolder(folder: unknown): Folder {
  if (!isPlainObject(folder)) throw new Error('folders:upsert expects a folder object');
  return {
    id: requireId(folder.id, 'folder'),
    name: requireString(folder.name, 'folder name'),
    createdAt: requireString(folder.createdAt, 'folder createdAt', true),
    modifiedAt: requireString(folder.modifiedAt, 'folder modifiedAt', true),
  };
}

function requireScratchpadImages(value: unknown): ScratchpadImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('scratchpad images must be an array');
  return value.map((image: unknown) => {
    if (
      !isPlainObject(image) ||
      typeof image.id !== 'string' ||
      !/^[a-f0-9]{16}$/.test(image.id) ||
      typeof image.dataUrl !== 'string' ||
      image.dataUrl.length > MAX_SCRATCHPAD_LENGTH ||
      !/^data:[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(image.dataUrl)
    ) {
      throw new Error('scratchpad image must have a valid id and base64 data URL');
    }
    return { id: image.id, dataUrl: image.dataUrl };
  });
}

/** Scratchpad suggestion-pill actions understood by the refine handler. */
const SCRATCHPAD_ACTIONS = ['cleanup', 'summarize', 'todos', 'bullets'];

/** Max automation template length accepted from the renderer. */
const MAX_AUTOMATION_TEMPLATE_LENGTH = 10_000;

/** Validate an untrusted automations:upsert payload before it reaches the DB. */
function requireAutomation(automation: unknown): Automation {
  if (!isPlainObject(automation)) throw new Error('automations:upsert expects an automation object');
  const trigger = automation.trigger;
  if (trigger !== 'dictation_completed' && trigger !== 'meeting_completed') {
    throw new Error('automation trigger must be one of dictation_completed, meeting_completed');
  }
  const action = automation.action;
  if (action !== 'append_to_note' && action !== 'create_todo') {
    throw new Error('automation action must be one of append_to_note, create_todo');
  }
  if (typeof automation.enabled !== 'boolean') throw new Error('automation enabled must be a boolean');
  const template = requireString(automation.template, 'automation template');
  if (template.length > MAX_AUTOMATION_TEMPLATE_LENGTH) {
    throw new Error(`automation template exceeds ${MAX_AUTOMATION_TEMPLATE_LENGTH} characters`);
  }
  return {
    id: requireId(automation.id, 'automation'),
    name: typeof automation.name === 'string' ? automation.name : '',
    enabled: automation.enabled,
    trigger,
    action,
    targetId: typeof automation.targetId === 'string' && automation.targetId.trim() ? automation.targetId.trim() : null,
    condition: sanitizeAutomationCondition(automation.condition),
    template,
    createdAt: requireString(automation.createdAt, 'automation createdAt', true),
    modifiedAt: requireString(automation.modifiedAt, 'automation modifiedAt', true),
  };
}

/** Reject scratchpad access when the user has locked it. */
function requireScratchpad(deps: IpcDeps): void {
  const settings = deps.getSettings();
  if (settings.policy.scratchpadLocked) {
    throw new Error('The scratchpad is locked by policy.');
  }
}

export function registerIpc(deps: IpcDeps): void {
  ipcMain.handle(CH.settingsGet, () => deps.getSettings());
  ipcMain.handle(CH.settingsSet, (_e, patch: Partial<Settings>) => {
    if (!isPlainObject(patch)) throw new Error('settings:set expects an object patch');
    return deps.setSettings(patch);
  });
  ipcMain.handle(CH.historyList, (_e, limit?: number) => deps.db.listHistory(clampHistoryLimit(limit)));
  ipcMain.handle(CH.historySearch, (_e, query: unknown, limit?: unknown, offset?: unknown) => {
    if (typeof query !== 'string') throw new Error('history:search expects a query');
    return deps.db.searchHistory(
      query,
      clampHistoryLimit(limit),
      typeof offset === 'number' && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    );
  });
  ipcMain.handle(CH.historyDayStreak, () => deps.db.historyDayStreak());
  ipcMain.handle(CH.historyStats, () => deps.db.historyStats());
  ipcMain.handle(CH.historyDelete, (_e, id: unknown) => {
    deps.db.deleteHistory(requireId(id, 'history'));
  });
  ipcMain.handle(CH.clipboardCopy, (_e, text: unknown) => {
    // The main process owns the clipboard, so a copy works even when the hub
    // window is not focused.
    clipboard.writeText(requireString(text, 'clipboard text'));
  });
  ipcMain.handle(CH.dictionaryList, () => deps.db.listDictionary());
  ipcMain.handle(CH.dictionaryUpsert, (_e, entry: unknown) => {
    const validated = requireDictionary(entry);
    deps.db.upsertDictionary(validated);
    deps.audit('dictionary_upsert', String(validated.phrase ?? ''), { id: validated.id });
  });
  ipcMain.handle(CH.dictionaryDelete, (_e, id: unknown) => {
    const dictId = requireId(id, 'dictionary');
    deps.db.deleteDictionary(dictId);
    deps.audit('dictionary_delete', '', { id: dictId });
  });
  ipcMain.handle(CH.dictionaryUndoLearned, (_e, operationId: unknown) => {
    const opId = requireId(operationId, 'operation');
    return deps.undoLearnedDictionary?.(opId) ?? 0;
  });
  ipcMain.handle(CH.stylesList, () => deps.db.listStyles());
  ipcMain.handle(CH.stylesUpsert, (_e, style: unknown) => deps.db.upsertStyle(requireStyle(style)));
  ipcMain.handle(CH.stylesDelete, (_e, id: unknown) => deps.db.deleteStyle(requireId(id, 'style')));
  ipcMain.handle(CH.todosList, () => deps.db.listTodos());
  ipcMain.handle(CH.todosUpsert, (_e, todo: unknown) => deps.db.upsertTodo(requireTodo(todo)));
  ipcMain.handle(CH.todosDelete, (_e, id: unknown) => deps.db.deleteTodo(requireId(id, 'todo')));
  ipcMain.handle(CH.foldersList, () => deps.db.listFolders());
  ipcMain.handle(CH.foldersUpsert, (_e, folder: unknown) => deps.db.upsertFolder(requireFolder(folder)));
  ipcMain.handle(CH.foldersDelete, (_e, id: unknown) => deps.db.deleteFolder(requireId(id, 'folder')));
  ipcMain.handle(CH.tasksCreateFrom, (_e, source: unknown) => deps.createTasksFrom(requireTaskSource(source)));
  ipcMain.handle(CH.notesList, (_e, limit?: unknown, offset?: unknown, folderId?: unknown) => {
    return deps.db.listNotes(clampPageLimit(limit, 500), pageOffset(offset), requireFolderId(folderId));
  });
  // The list-row projection: metadata plus a body excerpt, never the whole
  // note, so opening (and every autosave refresh of) the Notes page stays small.
  ipcMain.handle(CH.notesPreviews, (_e, limit?: unknown, offset?: unknown, folderId?: unknown) => {
    return deps.db.listNotePreviews(
      clampPageLimit(limit, 500),
      pageOffset(offset),
      requireFolderId(folderId),
    );
  });
  ipcMain.handle(CH.noteCount, () => deps.db.noteCount());
  ipcMain.handle(CH.notesSearch, (_e, query: unknown, limit?: unknown, offset?: unknown, folderId?: unknown) => {
    if (typeof query !== 'string') throw new Error('notes:search expects a query');
    return deps.db.searchNotes(
      query,
      clampPageLimit(limit, 500),
      pageOffset(offset),
      requireFolderId(folderId),
    );
  });
  ipcMain.handle(CH.notesGet, (_e, id: unknown) => {
    return deps.db.getNote(requireId(id, 'note'));
  });
  ipcMain.handle(CH.notesUpsert, (_e, note: unknown) => {
    return deps.db.upsertNote(requireNote(note));
  });
  ipcMain.handle(CH.notesDelete, (_e, id: unknown) => {
    return deps.db.deleteNote(requireId(id, 'note'));
  });
  ipcMain.handle(CH.insightsGet, () => {
    return deps.db.insights();
  });
  ipcMain.handle(CH.insightsProfile, () => {
    return deps.insightsProfile();
  });
  ipcMain.handle(CH.chatList, () => {
    return deps.db.listChatThreads();
  });
  ipcMain.handle(CH.chatTurns, (_e, id: unknown, limit?: unknown) => {
    // Bounded by default: a long thread used to be transferred in full on every
    // read, while the transcript view and the prompt only need the recent tail.
    return deps.db.listChatTurns(requireId(id, 'thread'), clampChatTurnLimit(limit));
  });
  ipcMain.handle(CH.chatAsk, async (e, req: unknown) => {
    if (!isPlainObject(req)) throw new Error('chat:ask expects an object');
    const request = req as unknown as ChatAskRequest;
    const key = request.requestId === undefined
      ? Symbol()
      : `${e.sender.id}:${requireId(request.requestId, 'request')}`;
    if (deps.chatRequests.has(key)) throw new Error('Chat request already in flight');
    const abort = new AbortController();
    deps.chatRequests.set(key, abort);
    try {
      return await deps.chatAsk(request, undefined, abort.signal);
    } catch (err) {
      abort.signal.throwIfAborted();
      throw err;
    } finally {
      deps.chatRequests.delete(key);
    }
  });
  ipcMain.handle(CH.chatCancel, (e, id: unknown) => {
    const request = deps.chatRequests.get(`${e.sender.id}:${requireId(id, 'request')}`);
    if (!request || request.signal.aborted) return false;
    request.abort(new Error('The answer was cancelled.'));
    return true;
  });
  ipcMain.handle(CH.chatDelete, (_e, id: unknown) => {
    return deps.db.deleteChatThread(requireId(id, 'thread'));
  });
  ipcMain.handle(CH.chatRename, (_e, id: unknown, title: unknown) => {
    return deps.db.renameChatThread(requireId(id, 'thread'), requireString(title, 'thread title', true));
  });
  ipcMain.handle(CH.mcpInfo, () => {
    return deps.mcpInfo();
  });
  ipcMain.handle(CH.auditList, (_e, limit?: number, offset?: number) => {
    return deps.db.listAudit(clampPageLimit(limit, 500), pageOffset(offset));
  });
  ipcMain.handle(CH.auditExport, () => {
    return deps.auditExport();
  });
  ipcMain.handle(CH.auditClear, () => {
  // Clear first, then record the tombstone, or the clear deletes its own event.
  // The tombstone records how much was destroyed: a compliance log that only
  // says "cleared" cannot show what was lost.
  const cleared = deps.db.auditCount();
  deps.db.clearAudit();
  deps.audit('audit_cleared', 'Audit log cleared', { cleared });
  });
  ipcMain.handle(CH.auditCount, () => deps.db.auditCount());
  ipcMain.handle(CH.calendarList, () => deps.calendar.events());
  ipcMain.handle(CH.calendarRefresh, (_e, source?: unknown) => {
    // The caller may pass the subscription it is editing, so a refresh does
    // not have to wait for the settings to be persisted.
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      return deps.calendar.refresh();
    }
    const v = source as Record<string, unknown>;
    const stored = deps.getSettings().calendar;
    return deps.calendar.refresh({
      enabled: typeof v.enabled === 'boolean' ? v.enabled : stored.enabled,
      url: typeof v.url === 'string' ? v.url : stored.url,
      filePath: typeof v.filePath === 'string' ? v.filePath : stored.filePath,
      prereadMinutes: stored.prereadMinutes,
      refreshMinutes: stored.refreshMinutes,
    });
  });
  ipcMain.handle(CH.calendarPreread, (_e, uid: unknown) => {
    if (typeof uid !== 'string' || uid.trim() === '') throw new Error('calendar:preread expects an event uid');
    return deps.db.calendarPreread(uid);
  });
  ipcMain.handle(CH.dataExport, () => deps.exportData());
  ipcMain.handle(CH.dataErase, async () => {
    await deps.meetings.cancel();
    if (deps.controller.isBusy) await deps.controller.cancel();
    for (const request of deps.chatRequests.values()) {
      request.abort(new Error('The answer was cancelled.'));
    }
    return deps.eraseLocalData();
  });
  ipcMain.handle(CH.modelsList, () => deps.models.list());
  ipcMain.handle(CH.modelsDownload, (_e, id: unknown) => deps.models.download(requireId(id, 'model')));
  ipcMain.handle(CH.modelsCancel, (_e, id: unknown) => deps.models.cancel(requireId(id, 'model')));
  ipcMain.handle(CH.modelsRemove, (_e, id: unknown) => deps.models.remove(requireId(id, 'model')));
  ipcMain.handle(CH.modelsPath, (_e, id: unknown) => deps.models.pathFor(requireId(id, 'model')));
  ipcMain.handle(CH.modelsRuntimeStatus, () => deps.models.runtimeStatus());
  ipcMain.handle(CH.modelsInstallRuntime, (_e, variant: unknown) =>
    deps.models.installRuntime(variant === 'cuda' ? 'cuda' : 'cpu'),
  );
  ipcMain.handle(CH.modelsSpeechRuntimeStatus, () => deps.models.speechRuntimeStatus());
  ipcMain.handle(CH.modelsSpeechInstallRuntime, () => deps.models.installSpeechRuntime());
  ipcMain.handle(CH.modelsPickFile, (_e, kind: unknown, engine: unknown) =>
    deps.pickModelFile(
      kind === 'binary' ? 'binary' : 'gguf',
      engine === 'speech-cpp' ? 'speech-cpp' : 'whisper-cpp',
    ),
  );
  // "Unload models now" (finding L14): the desktop wires the optional dep; when
  // it is absent the action reports unavailable rather than throwing at the user.
  ipcMain.handle(CH.llmUnload, async () => {
    if (!deps.unloadModels) return { ok: false, message: 'unavailable' };
    try {
      return await deps.unloadModels();
    } catch (err) {
      // A best-effort action reports its failure as a value, never as a
      // rejected invoke the renderer would have to catch.
      return { ok: false, message: (err as Error).message };
    }
  });
  ipcMain.handle(CH.bridgeInfo, () => deps.bridgeInfo());
  ipcMain.handle(CH.meetingsImport, () => deps.importMeetings());
  ipcMain.handle(CH.dictionaryImport, () => deps.importDictionary());
  ipcMain.handle(CH.automationsList, () => deps.db.listAutomations());
  ipcMain.handle(CH.automationsUpsert, (_e, automation: unknown) => deps.db.upsertAutomation(requireAutomation(automation)));
  ipcMain.handle(CH.automationsDelete, (_e, id: unknown) => deps.db.deleteAutomation(requireId(id, 'automation')));
  ipcMain.handle(CH.automationsRun, (_e, id: unknown) => deps.runAutomation(requireId(id, 'automation')));
  ipcMain.handle(CH.automationsRuns, () => deps.db.listAutomationRuns());
  ipcMain.handle(CH.windowMinimize, (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.handle(CH.windowMaximize, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle(CH.windowClose, (e) => BrowserWindow.fromWebContents(e.sender)?.close());
  ipcMain.handle(CH.appVersion, () => app.getVersion());
  ipcMain.handle(CH.appCapabilities, (): AppCapabilities => ({
    platform: process.platform,
    helperAvailable: deps.helperAvailable(),
  }));
  ipcMain.handle(CH.helperStatus, () => deps.helperStatus());
  ipcMain.handle(CH.contactsList, () => deps.db.listContacts());
  ipcMain.handle(CH.contactsUpsert, (_e, contact: unknown) => deps.db.upsertContact(requireContact(contact)));
  ipcMain.handle(CH.contactsDelete, (_e, id: unknown) => deps.db.deleteContact(requireId(id, 'contact')));
  ipcMain.handle(CH.scratchpadGet, (): ScratchpadState => {
    requireScratchpad(deps);
    return { ...deps.db.getScratchpad(), images: deps.db.listScratchpadImages() };
  });
  ipcMain.handle(CH.scratchpadSet, (_e, content: unknown, images?: unknown) => {
    requireScratchpad(deps);
    if (typeof content !== 'string') throw new Error('scratchpad:set expects a string');
    deps.db.setScratchpad(content, requireScratchpadImages(images));
  });
  ipcMain.handle(CH.scratchpadSetTab, (_e, id: unknown, content: unknown, images?: unknown) => {
    requireScratchpad(deps);
    if (typeof content !== 'string') throw new Error('scratchpad:setTab expects string content');
    if (content.length > MAX_SCRATCHPAD_LENGTH) {
      throw new Error(`scratchpad content exceeds ${MAX_SCRATCHPAD_LENGTH} characters`);
    }
    deps.db.setScratchpadTab(requireId(id, 'scratchpad tab'), content, requireScratchpadImages(images));
  });
  ipcMain.handle(CH.scratchpadOpen, () => {
    requireScratchpad(deps);
    deps.openScratchpad();
  });
  ipcMain.handle(CH.scratchpadRefine, (_e, content: unknown, action: unknown) => {
    requireScratchpad(deps);
    if (typeof content !== 'string') throw new Error('scratchpad:refine expects string content');
    if (content.length > MAX_SCRATCHPAD_LENGTH) {
      throw new Error(`scratchpad content exceeds ${MAX_SCRATCHPAD_LENGTH} characters`);
    }
    if (typeof action !== 'string' || !SCRATCHPAD_ACTIONS.includes(action)) {
      throw new Error('scratchpad:refine received an unknown action');
    }
    return deps.refineScratchpad(content, action);
  });
  ipcMain.handle(CH.dictationToggle, () => deps.controller.toggle('hotkey'));
  ipcMain.handle(CH.dictationCancel, () => deps.controller.cancel());
  ipcMain.handle(CH.dictationLock, (_e, locked: unknown) => {
    if (typeof locked !== 'boolean') throw new Error('dictation:lock expects a boolean');
    if (locked) deps.controller.lock();
    else if (deps.controller.isLocked) return deps.controller.stop();
  });
  ipcMain.handle(CH.dictationFinish, () => deps.controller.stop());
  ipcMain.handle(CH.hubOpen, (_e, target?: unknown) => {
    // A renderer can ask the hub to open a tab or a Settings section.
    if (typeof target === 'string' && target.trim() !== '') {
      deps.navigateHub(target.trim());
      return;
    }
    deps.openHub();
  });
  ipcMain.handle(CH.hubPendingNavigation, () => deps.takePendingHubNavigation());
  ipcMain.handle(CH.lensOpen, async () => {
    const context = await deps.lens.open();
    return context;
  });
  ipcMain.handle(CH.lensContext, () => deps.lens.current());
  ipcMain.handle(CH.lensAsk, (_e, question: unknown) => {
    if (typeof question !== 'string') throw new Error('lens:ask expects a question');
    return deps.lens.ask(question);
  });
  ipcMain.handle(CH.lensHistory, (_e, limit?: unknown) =>
    deps.lens.history(typeof limit === 'number' ? limit : 50),
  );
  // Meetings / Notetaker
  ipcMain.handle(CH.meetingStart, (_e, micDeviceId?: unknown) => {
    const device = typeof micDeviceId === 'string' && micDeviceId.trim() ? micDeviceId : undefined;
    return deps.meetings.start(device);
  });
  ipcMain.handle(CH.meetingStop, () => deps.meetings.stop());
  ipcMain.handle(CH.meetingMute, (_e, muted: unknown) => deps.meetings.setMute(muted === true));
  ipcMain.handle(CH.meetingRenameSpeaker, (_e, label: unknown, name: unknown) => {
    if (typeof label !== 'string' || label.trim() === '') {
      throw new Error('meeting:rename-speaker expects a speaker label');
    }
    if (typeof name !== 'string') throw new Error('meeting:rename-speaker expects a name');
    deps.meetings.renameSpeaker(label.trim(), name);
  });
  ipcMain.handle(CH.meetingActive, () => deps.meetings.active());
  ipcMain.handle(CH.meetingList, (_e, limit?: number) => deps.meetings.list(clampMeetingLimit(limit)));
  ipcMain.handle(CH.meetingSearch, (_e, query: unknown, limit?: number) => {
    if (typeof query !== 'string') throw new Error('meeting:search expects a query');
    return deps.meetings.search(query, clampMeetingLimit(limit));
  });
  ipcMain.handle(CH.meetingGet, (_e, id: unknown) => deps.meetings.get(requireMeetingId(id)));
  ipcMain.handle(CH.meetingDelete, (_e, id: unknown) => deps.meetings.remove(requireMeetingId(id)));
  ipcMain.handle(CH.meetingRename, (_e, id: unknown, title: unknown) => {
    if (typeof title !== 'string') throw new Error('meeting title must be a string');
    return deps.meetings.rename(requireMeetingId(id), title);
  });
  ipcMain.handle(CH.meetingSetNotes, (_e, id: unknown, notes: unknown) => {
    if (typeof notes !== 'string') throw new Error('meeting notes must be a string');
    return deps.meetings.setNotes(requireMeetingId(id), notes);
  });
  ipcMain.handle(CH.meetingSetFolder, (_e, id: unknown, folderId: unknown) =>
    deps.meetings.setFolder(requireMeetingId(id), typeof folderId === 'string' && folderId ? folderId : null),
  );
  ipcMain.handle(CH.meetingExport, (_e, id: unknown) => deps.meetings.export(requireMeetingId(id)));
  ipcMain.handle(CH.meetingCopy, (_e, id: unknown) => deps.meetings.copy(requireMeetingId(id)));
  ipcMain.handle(CH.meetingOpen, (_e, id: unknown) => deps.meetings.open(requireMeetingId(id)));
}
