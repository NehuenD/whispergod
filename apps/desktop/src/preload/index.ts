import { contextBridge, ipcRenderer } from 'electron';
import type { Automation, AuditFilter, Contact, DictionaryEntry, Folder, Note, ScratchpadImage, Settings, Style, Todo } from '@whispergod/core';
import {
  CH,
  type AppNotice,
  type ChatAskRequest,
  type ChatDelta,
  type DictationUpdate,
  type FlowBarHostEvent,
  type InteractiveSurface,
  type MeetingApi,
  type ModelProgress,
  type MeetingCommand,
  type MeetingEvent,
  type MeetingUpdate,
  type RecorderApi,
  type RecorderCommand,
  type RecorderEvent,
  type ScratchpadAction,
  type SurfaceAction,
  type SurfaceEvent,
  type TourPayload,
  type WhispergodApi,
} from '../shared/ipc.js';

/** Reject missing/blank/non-string ids before they reach IPC. */
function assertNonEmptyId(id: unknown, label: string): string {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error(`${label} id must be a non-empty string`);
  }
  return id;
}

/** Reject non-string values before they reach IPC. */
function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

/** Reject missing/blank/non-string meeting ids before they reach IPC. */
function assertMeetingId(id: unknown): string {
  return assertNonEmptyId(id, 'meeting');
}

/** Rename titles may be empty, but they must be strings. */
function assertMeetingTitle(title: unknown): string {
  if (typeof title !== 'string') {
    throw new Error('meeting title must be a string');
  }
  return title;
}

const api: WhispergodApi = {
  getSettings: () => ipcRenderer.invoke(CH.settingsGet),
  setSettings: (patch: Partial<Settings>) => ipcRenderer.invoke(CH.settingsSet, patch),
  getAppCapabilities: () => ipcRenderer.invoke(CH.appCapabilities),
  onHelperStatus: (cb: (available: boolean) => void) => {
    const handler = (_e: unknown, available: boolean) => cb(available);
    ipcRenderer.on(CH.helperStatus, handler);
    return () => ipcRenderer.removeListener(CH.helperStatus, handler);
  },
  onSettingsChanged: (cb: (settings: Settings) => void) => {
    const handler = (_e: unknown, settings: Settings) => cb(settings);
    ipcRenderer.on(CH.settingsChanged, handler);
    return () => ipcRenderer.removeListener(CH.settingsChanged, handler);
  },
  onAppNotice: (cb: (notice: AppNotice) => void) => {
    const handler = (_e: unknown, notice: AppNotice) => cb(notice);
    ipcRenderer.on(CH.appNotice, handler);
    return () => ipcRenderer.removeListener(CH.appNotice, handler);
  },
  listHistory: (limit?: number) => ipcRenderer.invoke(CH.historyList, limit),
  searchHistory: (query: string, limit?: number, offset?: number) =>
    ipcRenderer.invoke(CH.historySearch, query, limit, offset),
  historyDayStreak: () => ipcRenderer.invoke(CH.historyDayStreak),
  historyStats: () => ipcRenderer.invoke(CH.historyStats),
  correctHistory: (id: string, correctedText: string) =>
    ipcRenderer.invoke(
      CH.historyCorrect,
      assertNonEmptyId(id, 'history'),
      assertString(correctedText, 'corrected text'),
    ),
  deleteHistory: (id: string) => ipcRenderer.invoke(CH.historyDelete, assertNonEmptyId(id, 'history')),
  listDictionary: () => ipcRenderer.invoke(CH.dictionaryList),
  upsertDictionary: (entry: DictionaryEntry) => ipcRenderer.invoke(CH.dictionaryUpsert, entry),
  deleteDictionary: (id: string) => ipcRenderer.invoke(CH.dictionaryDelete, assertNonEmptyId(id, 'dictionary')),
  onDictionaryChanged: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on(CH.dictionaryChanged, handler);
    return () => ipcRenderer.removeListener(CH.dictionaryChanged, handler);
  },
  undoLearnedDictionary: (operationId: string) =>
    ipcRenderer.invoke(CH.dictionaryUndoLearned, assertNonEmptyId(operationId, 'operation')),
  importDictionary: () => ipcRenderer.invoke(CH.dictionaryImport),
  listStyles: () => ipcRenderer.invoke(CH.stylesList),
  upsertStyle: (style: Style) => ipcRenderer.invoke(CH.stylesUpsert, style),
  deleteStyle: (id: string) => ipcRenderer.invoke(CH.stylesDelete, assertNonEmptyId(id, 'style')),
  listTodos: () => ipcRenderer.invoke(CH.todosList),
  upsertTodo: (todo: Todo) => ipcRenderer.invoke(CH.todosUpsert, todo),
  deleteTodo: (id: string) => ipcRenderer.invoke(CH.todosDelete, assertNonEmptyId(id, 'todo')),
  listFolders: () => ipcRenderer.invoke(CH.foldersList),
  upsertFolder: (folder: Folder) => ipcRenderer.invoke(CH.foldersUpsert, folder),
  deleteFolder: (id: string) => ipcRenderer.invoke(CH.foldersDelete, assertNonEmptyId(id, 'folder')),
  createTasksFrom: (source: { kind: 'note' | 'dictation'; id: string }) =>
    ipcRenderer.invoke(CH.tasksCreateFrom, {
      kind: source.kind,
      id: assertNonEmptyId(source.id, source.kind),
    }),
  listNotes: (limit?: number, offset?: number, folderId?: string | null) =>
    ipcRenderer.invoke(CH.notesList, limit, offset, folderId),
  listNotePreviews: (limit?: number, offset?: number, folderId?: string | null) =>
    ipcRenderer.invoke(CH.notesPreviews, limit, offset, folderId),
  noteCount: () => ipcRenderer.invoke(CH.noteCount),
  getNote: (id: string) => ipcRenderer.invoke(CH.notesGet, assertNonEmptyId(id, 'note')),
  searchNotes: (query: string, limit?: number, offset?: number, folderId?: string | null) =>
    ipcRenderer.invoke(CH.notesSearch, query, limit, offset, folderId),
  upsertNote: (note: Note) => ipcRenderer.invoke(CH.notesUpsert, note),
  deleteNote: (id: string) => ipcRenderer.invoke(CH.notesDelete, assertNonEmptyId(id, 'note')),
  getInsights: () => ipcRenderer.invoke(CH.insightsGet),
  generateVoiceProfile: () => ipcRenderer.invoke(CH.insightsProfile),
  listChatThreads: () => ipcRenderer.invoke(CH.chatList),
  listChatTurns: (threadId: string, limit?: number) =>
    ipcRenderer.invoke(CH.chatTurns, assertNonEmptyId(threadId, 'thread'), limit),
  askChat: (req: ChatAskRequest) => ipcRenderer.invoke(CH.chatAsk, req),
  cancelChat: (requestId: string) => ipcRenderer.invoke(CH.chatCancel, assertNonEmptyId(requestId, 'request')),
  onChatDelta: (cb: (delta: ChatDelta) => void) => {
    const handler = (_e: unknown, delta: ChatDelta) => cb(delta);
    ipcRenderer.on(CH.chatDelta, handler);
    return () => ipcRenderer.removeListener(CH.chatDelta, handler);
  },
  deleteChatThread: (id: string) => ipcRenderer.invoke(CH.chatDelete, assertNonEmptyId(id, 'thread')),
  renameChatThread: (id: string, title: string) =>
    ipcRenderer.invoke(CH.chatRename, assertNonEmptyId(id, 'thread'), assertString(title, 'thread title')),
  getMcpInfo: () => ipcRenderer.invoke(CH.mcpInfo),
  listContacts: () => ipcRenderer.invoke(CH.contactsList),
  upsertContact: (contact: Contact) => ipcRenderer.invoke(CH.contactsUpsert, contact),
  deleteContact: (id: string) => ipcRenderer.invoke(CH.contactsDelete, assertNonEmptyId(id, 'contact')),
  getScratchpad: () => ipcRenderer.invoke(CH.scratchpadGet),
  setScratchpad: (content: string, images?: ScratchpadImage[]) =>
    ipcRenderer.invoke(CH.scratchpadSet, assertString(content ?? '', 'scratchpad'), images ?? []),
  setScratchpadTab: (id: string, content: string, images?: ScratchpadImage[]) =>
    ipcRenderer.invoke(
      CH.scratchpadSetTab,
      assertNonEmptyId(id, 'scratchpad tab'),
      assertString(content ?? '', 'scratchpad'),
      images ?? [],
    ),
  openScratchpad: () => ipcRenderer.invoke(CH.scratchpadOpen),
  refineScratchpad: (content: string, action: ScratchpadAction) =>
    ipcRenderer.invoke(CH.scratchpadRefine, assertString(content ?? '', 'scratchpad'), String(action)),
  listAudit: (limit?: number, offset?: number, filter?: AuditFilter) =>
    ipcRenderer.invoke(CH.auditList, limit, offset, filter ?? null),
  auditCount: (filter?: AuditFilter) => ipcRenderer.invoke(CH.auditCount, filter ?? null),
  listCalendarEvents: () => ipcRenderer.invoke(CH.calendarList),
  refreshCalendar: (source?: { enabled?: boolean; url?: string; filePath?: string }) =>
    ipcRenderer.invoke(CH.calendarRefresh, source ?? null),
  getCalendarPreread: (uid: string) => ipcRenderer.invoke(CH.calendarPreread, uid),
  exportAudit: () => ipcRenderer.invoke(CH.auditExport),
  clearAudit: () => ipcRenderer.invoke(CH.auditClear),
  exportData: () => ipcRenderer.invoke(CH.dataExport),
  eraseLocalData: () => ipcRenderer.invoke(CH.dataErase),
  listModels: () => ipcRenderer.invoke(CH.modelsList),
  downloadModel: (id: string) => ipcRenderer.invoke(CH.modelsDownload, assertNonEmptyId(id, 'model')),
  cancelModelDownload: (id: string) => ipcRenderer.invoke(CH.modelsCancel, assertNonEmptyId(id, 'model')),
  removeModel: (id: string) => ipcRenderer.invoke(CH.modelsRemove, assertNonEmptyId(id, 'model')),
  modelPath: (id: string) => ipcRenderer.invoke(CH.modelsPath, assertNonEmptyId(id, 'model')),
  onModelProgress: (cb: (progress: ModelProgress) => void) => {
    const handler = (_e: unknown, progress: ModelProgress) => cb(progress);
    ipcRenderer.on(CH.modelsProgress, handler);
    return () => ipcRenderer.removeListener(CH.modelsProgress, handler);
  },
  getRuntimeStatus: () => ipcRenderer.invoke(CH.modelsRuntimeStatus),
  installRuntime: (variant?: 'cpu' | 'cuda', force?: boolean) =>
    ipcRenderer.invoke(CH.modelsInstallRuntime, variant === 'cuda' ? 'cuda' : 'cpu', force === true),
  getSpeechRuntimeStatus: () => ipcRenderer.invoke(CH.modelsSpeechRuntimeStatus),
  installSpeechRuntime: () => ipcRenderer.invoke(CH.modelsSpeechInstallRuntime),
  pickModelFile: (kind: 'gguf' | 'binary', engine?: 'whisper-cpp' | 'speech-cpp') =>
    ipcRenderer.invoke(
      CH.modelsPickFile,
      kind === 'binary' ? 'binary' : 'gguf',
      engine === 'speech-cpp' ? 'speech-cpp' : 'whisper-cpp',
    ),
  unloadModels: () => ipcRenderer.invoke(CH.llmUnload),
  getBridgeInfo: () => ipcRenderer.invoke(CH.bridgeInfo),
  importMeetings: () => ipcRenderer.invoke(CH.meetingsImport),
  listAutomations: () => ipcRenderer.invoke(CH.automationsList),
  upsertAutomation: (automation: Automation) => ipcRenderer.invoke(CH.automationsUpsert, automation),
  deleteAutomation: (id: string) => ipcRenderer.invoke(CH.automationsDelete, assertNonEmptyId(id, 'automation')),
  listAutomationRuns: () => ipcRenderer.invoke(CH.automationsRuns),
  runAutomation: (id: string) => ipcRenderer.invoke(CH.automationsRun, assertNonEmptyId(id, 'automation')),
  minimizeWindow: () => ipcRenderer.invoke(CH.windowMinimize),
  maximizeWindow: () => ipcRenderer.invoke(CH.windowMaximize),
  closeWindow: () => ipcRenderer.invoke(CH.windowClose),
  getAppVersion: () => ipcRenderer.invoke(CH.appVersion),
  onHubNavigate: (cb: (tab: string) => void) => {
    const listener = (_e: unknown, tab: unknown) => cb(String(tab));
    ipcRenderer.on(CH.hubNavigate, listener);
    return () => ipcRenderer.removeListener(CH.hubNavigate, listener);
  },
  toggleDictation: () => ipcRenderer.invoke(CH.dictationToggle),
  cancelDictation: () => ipcRenderer.invoke(CH.dictationCancel),
  setDictationLocked: (locked: boolean) => ipcRenderer.invoke(CH.dictationLock, locked === true),
  finishDictation: () => ipcRenderer.invoke(CH.dictationFinish),
  undoPaste: () => ipcRenderer.invoke(CH.dictationUndo),
  openHub: (target?: string) => ipcRenderer.invoke(CH.hubOpen, target ?? null),
  getPendingHubNavigation: () => ipcRenderer.invoke(CH.hubPendingNavigation),
  openLens: () => ipcRenderer.invoke(CH.lensOpen),
  getLensContext: () => ipcRenderer.invoke(CH.lensContext),
  askLens: (question: string) => ipcRenderer.invoke(CH.lensAsk, question),
  lensHistory: (limit?: number) => ipcRenderer.invoke(CH.lensHistory, limit),
  openFlowBarMenu: () => ipcRenderer.invoke(CH.flowBarMenu),
  setFlowBarInteractive: (interactive: boolean) => ipcRenderer.send(CH.flowBarInteractive, interactive === true),
  onFlowBarEvent: (cb: (event: FlowBarHostEvent) => void) => {
    const handler = (_e: unknown, event: FlowBarHostEvent) => cb(event);
    ipcRenderer.on(CH.flowBarEvent, handler);
    return () => ipcRenderer.removeListener(CH.flowBarEvent, handler);
  },
  onSurfaceEvent: (cb: (event: SurfaceEvent) => void) => {
    const handler = (_e: unknown, event: SurfaceEvent) => cb(event);
    ipcRenderer.on(CH.surfaceEvent, handler);
    return () => ipcRenderer.removeListener(CH.surfaceEvent, handler);
  },
  sendSurfaceAction: (action: SurfaceAction) => ipcRenderer.send(CH.surfaceAction, action),
  setSurfaceInteractive: (target: InteractiveSurface, interactive: boolean) =>
    ipcRenderer.send(CH.surfaceInteractive, { target, interactive: interactive === true }),
  openContextMenu: (at?: { x: number; y: number }) => ipcRenderer.invoke(CH.contextMenuOpen, at),
  startTour: (payload: TourPayload) => ipcRenderer.invoke(CH.tourStart, payload),
  showAccessibilityDrop: (reason?: string) => ipcRenderer.invoke(CH.a11yShow, reason),
  helperStatus: () => ipcRenderer.invoke(CH.helperStatus),
  retryPolish: () => ipcRenderer.invoke(CH.polishRetry),
  onDictationUpdate: (cb: (update: DictationUpdate) => void) => {
    const handler = (_e: unknown, update: DictationUpdate) => cb(update);
    ipcRenderer.on(CH.dictationUpdate, handler);
    return () => ipcRenderer.removeListener(CH.dictationUpdate, handler);
  },
  startMeeting: (micDeviceId?: string) => ipcRenderer.invoke(CH.meetingStart, micDeviceId ?? null),
  stopMeeting: () => ipcRenderer.invoke(CH.meetingStop),
  setMeetingMute: (muted: boolean) => ipcRenderer.invoke(CH.meetingMute, muted === true),
  renameMeetingSpeaker: (label: string, name: string) =>
    ipcRenderer.invoke(CH.meetingRenameSpeaker, label, name),
  activeMeeting: () => ipcRenderer.invoke(CH.meetingActive),
  listMeetings: (limit?: number) => ipcRenderer.invoke(CH.meetingList, limit),
  searchMeetings: (query: string, limit?: number) => ipcRenderer.invoke(CH.meetingSearch, query, limit),
  getMeeting: (id: string) => ipcRenderer.invoke(CH.meetingGet, assertMeetingId(id)),
  deleteMeeting: (id: string) => ipcRenderer.invoke(CH.meetingDelete, assertMeetingId(id)),
  renameMeeting: (id: string, title: string) =>
    ipcRenderer.invoke(CH.meetingRename, assertMeetingId(id), assertMeetingTitle(title)),
  setMeetingNotes: (id: string, notes: string) =>
    ipcRenderer.invoke(CH.meetingSetNotes, assertMeetingId(id), assertString(notes, 'meeting notes')),
  setMeetingFolder: (id: string, folderId: string | null) =>
    ipcRenderer.invoke(CH.meetingSetFolder, assertMeetingId(id), folderId ?? null),
  exportMeeting: (id: string) => ipcRenderer.invoke(CH.meetingExport, assertMeetingId(id)),
  copyMeeting: (id: string) => ipcRenderer.invoke(CH.meetingCopy, assertMeetingId(id)),
  copyText: (text: string) => ipcRenderer.invoke(CH.clipboardCopy, assertString(text, 'clipboard text')),
  openMeeting: (id: string) => ipcRenderer.invoke(CH.meetingOpen, assertMeetingId(id)),
  onMeetingUpdate: (cb: (update: MeetingUpdate) => void) => {
    const handler = (_e: unknown, update: MeetingUpdate) => cb(update);
    ipcRenderer.on(CH.meetingUpdate, handler);
    return () => ipcRenderer.removeListener(CH.meetingUpdate, handler);
  },
  platform: process.platform,
};

const recorderApi: RecorderApi = {
  send: (event: RecorderEvent) => ipcRenderer.send(CH.recorderEvent, event),
  onCommand: (cb: (command: RecorderCommand) => void) => {
    const handler = (_e: unknown, command: RecorderCommand) => cb(command);
    ipcRenderer.on(CH.recorderCommand, handler);
    return () => ipcRenderer.removeListener(CH.recorderCommand, handler);
  },
};

const meetingApi: MeetingApi = {
  send: (event: MeetingEvent) => ipcRenderer.send(CH.meetingEvent, event),
  onCommand: (cb: (command: MeetingCommand) => void) => {
    const handler = (_e: unknown, command: MeetingCommand) => cb(command);
    ipcRenderer.on(CH.meetingCommand, handler);
    return () => ipcRenderer.removeListener(CH.meetingCommand, handler);
  },
};

contextBridge.exposeInMainWorld('whispergod', api);
contextBridge.exposeInMainWorld('whispergodRecorder', recorderApi);
contextBridge.exposeInMainWorld('whispergodMeeting', meetingApi);
