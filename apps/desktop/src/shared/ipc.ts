import type {
  AuditEvent,
  AuditFilter,
  CalendarEvent,
  CalendarPreread,
  LensContext,
  LensEntry,
  Automation,
  AutomationRuns,
  ChatThread,
  ChatTurn,
  Contact,
  DictationOutcome,
  DictationStatus,
  DictationTrigger,
  DictionaryEntry,
  Folder,
  FlowBarState,
  HistoryRecord,
  Insights,
  Meeting,
  MeetingSegment,
  MeetingStatus,
  Note,
  RecordingStatus,
  ScratchpadImage,
  Settings,
  Style,
  Todo,
  VoiceProfile,
} from '@whispergod/core';

export interface ChatAskRequest {
  threadId: string | null;
  question: string;
  /**
   * Identifies this question, so its streamed answer can be told apart from
   * another one in flight, and so it can be cancelled.
   */
  requestId?: string;
}

/** One chunk of a streamed answer. */
export interface ChatDelta {
  requestId: string;
  delta: string;
}

/** Whether the native helper is running, and why not when it is not. */
export interface HelperStatusInfo {
  available: boolean;
  reason: string | null;
}

export interface ChatAnswer {
  threadId: string;
  userTurn: ChatTurn;
  assistantTurn: ChatTurn;
}

export interface McpInfo {
  command: string;
  args: string[];
  dbPath: string;
  config: string;
}

export interface ScratchpadState {
  content: string;
  updatedAt: string;
  /** The images the text refers to, keyed by id. */
  images: Record<string, string>;
}

/** One-shot LLM assists offered by the scratchpad suggestion pill. */
export type ScratchpadAction = 'cleanup' | 'summarize' | 'todos' | 'bullets';

export interface AuditExportResult {
  path: string;
  count: number;
}

/**
 * A user-visible message raised by the main process.
 *
 * Main-process refusals and failures used to reach only the log, so the user
 * saw nothing happen. The hub renders these as a toast; the status bar shows
 * them in its notice area.
 */
export interface AppNoticeAction {
  id: 'undo-learned';
  label: string;
  operationId: string;
}

export interface AppNotice {
  kind: 'info' | 'success' | 'error';
  title: string;
  detail?: string;
  /** Suppresses sound cues and error-banner transitions on transient confirmations. */
  silent?: boolean;
  /** Destination window; default `'all'`. */
  target?: 'status' | 'hub' | 'all';
  /** Optional inline action button rendered by the status bar. */
  action?: AppNoticeAction;
  /** Auto-dismiss lifetime in ms. */
  ttlMs?: number;
}

/** Result of exporting all local user data to a JSON bundle. */
export interface DataExportResult {
  saved: boolean;
  path?: string;
  counts?: Record<string, number>;
}

/** What a "turn this into tasks" action produced. */
export interface TaskExtractionResult {
  /** How many action items the text held. */
  found: number;
  /** How many tasks were created from them. */
  created: number;
  /** The titles of the tasks that were created. */
  titles: string[];
  /**
   * True when the model was asked to reshape the text, which means the text
   * was sent to the configured provider.
   */
  viaModel: boolean;
}

// ---------------------------------------------------------------------------
// ASR model store + whisper.cpp runtime
// ---------------------------------------------------------------------------

/** A model that exists on disk and validates as a whisper.cpp container. */
export interface DownloadedModel {
  id: string;
  path: string;
  sizeBytes: number;
}

export type ModelProgressPhase =
  | 'downloading'
  | 'extracting'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'installing-runtime'
  | 'runtime-done';

/** Live progress for a model download or runtime install. */
export interface ModelProgress {
  id: string;
  phase: ModelProgressPhase;
  receivedBytes?: number;
  totalBytes?: number;
  message?: string;
}

export interface RuntimeStatus {
  installed: boolean;
  path: string | null;
  source: 'configured' | 'managed' | 'path' | 'none';
  /**
   * Which build the runtime is: the managed CPU build, the managed CUDA build,
   * or one the user pointed at themselves (which we cannot classify).
   */
  variant: 'cpu' | 'cuda' | 'custom';
  /** Detected NVIDIA GPU (enables the CUDA runtime), if any. */
  gpu: { nvidia: boolean; name: string | null };
}

/**
 * Whether speech.cpp is installed.
 *
 * speech.cpp ships one Windows x64 build that renders through Vulkan, so there
 * is no CPU/CUDA variant to report: the source of the binary is the whole story.
 */
export interface SpeechRuntimeStatus {
  installed: boolean;
  path: string | null;
  source: 'configured' | 'managed' | 'path' | 'none';
}

export interface BridgeInfo {
  socket: string;
  configPath: string;
  /** Ready-to-run command line that starts the MCP server against this bridge. */
  command: string;
}

/**
 * What this build can do on this machine.
 *
 * The native helper only exists on Windows, and a few controls only work when
 * it is there, so the renderer asks before offering them.
 */
export interface AppCapabilities {
  /** The operating system: 'win32', 'darwin' or 'linux'. */
  platform: string;
  /** The native helper is present and answering. */
  helperAvailable: boolean;
}

/**
 * The tour ids the app knows.
 *
 * The onboarding tour is the same walkthrough, but finishing it means the
 * onboarding is done - so it carries its own id.
 */
export const WELCOME_TOUR_ID = 'welcome';
export const ONBOARDING_TOUR_ID = 'onboarding';

export const CH = {
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsChanged: 'settings:changed',
  appCapabilities: 'app:capabilities',
  helperStatus: 'helper:status',
  /** A user-visible notice raised by the main process. */
  appNotice: 'app:notice',
  /** Total number of audit events, independent of any page limit. */
  auditCount: 'audit:count',
  /** The Screen Lens: a question about what is on the screen. */
  lensOpen: 'lens:open',
  lensContext: 'lens:context',
  lensAsk: 'lens:ask',
  lensHistory: 'lens:history',
  /** The read-only calendar subscription. */
  calendarList: 'calendar:list',
  calendarRefresh: 'calendar:refresh',
  calendarPreread: 'calendar:preread',
  historyList: 'history:list',
  historySearch: 'history:search',
  historyDayStreak: 'history:streak',
  historyStats: 'history:stats',
  historyCorrect: 'history:correct',
  historyDelete: 'history:delete',
  dictionaryList: 'dictionary:list',
  dictionaryUpsert: 'dictionary:upsert',
  dictionaryDelete: 'dictionary:delete',
  /** Main -> Hub broadcast whenever background auto-learn mutates the dictionary. */
  dictionaryChanged: 'dictionary:changed',
  /** Undo an auto-learned batch by operationId. */
  dictionaryUndoLearned: 'dictionary:undo-learned',
  /** Import dictionary rows from a file (JSON, CSV or plain text). */
  dictionaryImport: 'dictionary:import',
  stylesList: 'styles:list',
  stylesUpsert: 'styles:upsert',
  stylesDelete: 'styles:delete',
  todosList: 'todos:list',
  todosUpsert: 'todos:upsert',
  todosDelete: 'todos:delete',
  foldersList: 'folders:list',
  foldersUpsert: 'folders:upsert',
  foldersDelete: 'folders:delete',
  /** Create tasks from the action items in a note or a dictation. */
  tasksCreateFrom: 'tasks:create-from',
  notesList: 'notes:list',
  /**
   * Note rows for a list: the metadata plus the first ~200 characters of the
   * body, so opening Notes no longer transfers every full note over IPC.
   * `notes:list` still returns the full rows (export needs the bodies).
   */
  notesPreviews: 'notes:previews',
  notesGet: 'notes:get',
  noteCount: 'notes:count',
  notesSearch: 'notes:search',
  notesUpsert: 'notes:upsert',
  notesDelete: 'notes:delete',
  insightsGet: 'insights:get',
  insightsProfile: 'insights:profile',
  chatList: 'chat:list',
  chatTurns: 'chat:turns',
  chatAsk: 'chat:ask',
  /** A chunk of a streamed answer, pushed to the renderer as it arrives. */
  chatDelta: 'chat:delta',
  /** Cancel the answer in flight. */
  chatCancel: 'chat:cancel',
  chatDelete: 'chat:delete',
  chatRename: 'chat:rename',
  mcpInfo: 'mcp:info',
  contactsList: 'contacts:list',
  contactsUpsert: 'contacts:upsert',
  contactsDelete: 'contacts:delete',
  scratchpadGet: 'scratchpad:get',
  scratchpadSet: 'scratchpad:set',
  /** Save one tab of the scratchpad; the rest of the document is left alone. */
  scratchpadSetTab: 'scratchpad:setTab',
  scratchpadOpen: 'scratchpad:open',
  scratchpadRefine: 'scratchpad:refine',
  auditList: 'audit:list',
  auditExport: 'audit:export',
  auditClear: 'audit:clear',
  dataExport: 'data:export',
  /** Delete every local artefact: the data, the recordings and the settings. */
  dataErase: 'data:erase',
  /** Copy text to the system clipboard; the main process owns the clipboard. */
  clipboardCopy: 'clipboard:copy',
  modelsList: 'models:list',
  modelsDownload: 'models:download',
  modelsCancel: 'models:cancel',
  modelsRemove: 'models:remove',
  /** The path a catalog model is stored under (downloaded or not). */
  modelsPath: 'models:path',
  modelsProgress: 'models:progress',
  modelsRuntimeStatus: 'models:runtime-status',
  modelsInstallRuntime: 'models:install-runtime',
  /** speech.cpp: the Parakeet / Qwen3-ASR runtime. */
  modelsSpeechRuntimeStatus: 'models:speech-runtime-status',
  modelsSpeechInstallRuntime: 'models:speech-install-runtime',
  modelsPickFile: 'models:pick-file',
  /** Re-run the last polish, after it failed. */
  polishRetry: 'polish:retry',
  /**
   * Unload the local ASR/LLM models from memory now, for the "Performance &
   * storage" settings action. Best-effort; a remote-only setup is a no-op.
   */
  llmUnload: 'llm:unload',
  /** Whether the native helper is running; some features need it. */

  bridgeInfo: 'bridge:info',
  meetingsImport: 'meetings:import',
  automationsList: 'automations:list',
  automationsUpsert: 'automations:upsert',
  automationsDelete: 'automations:delete',
  /** Run one automation now, with a synthetic event. */
  automationsRun: 'automations:run',
  /** The recorded runs of the automations, newest first. */
  automationsRuns: 'automations:runs',
  windowMinimize: 'window:minimize',
  windowMaximize: 'window:maximize',
  windowClose: 'window:close',
  appVersion: 'app:version',
  hubNavigate: 'hub:navigate',
  /** A navigation target the hub should apply when it is ready to read it. */
  hubPendingNavigation: 'hub:pending-navigation',
  dictationToggle: 'dictation:toggle',
  dictationCancel: 'dictation:cancel',
  /** Pin the running dictation so it survives the release of the key. */
  dictationLock: 'dictation:lock',
  /** End the capture and paste the result. */
  dictationFinish: 'dictation:finish',
  dictationUndo: 'dictation:undo',
  dictationUpdate: 'dictation:update',
  hubOpen: 'hub:open',
  flowBarMenu: 'flowbar:menu',
  flowBarEvent: 'flowbar:event',
  flowBarInteractive: 'flowbar:interactive',
  surfaceEvent: 'surface:event',
  surfaceAction: 'surface:action',
  /** Opt a transparent surface into (or out of) receiving pointer events. */
  surfaceInteractive: 'surface:interactive',
  contextMenuOpen: 'contextmenu:open',
  tourStart: 'tour:start',
  a11yShow: 'a11y:show',
  recorderCommand: 'recorder:command',
  recorderEvent: 'recorder:event',
  // Meetings / Notetaker
  meetingStart: 'meeting:start',
  meetingStop: 'meeting:stop',
  meetingList: 'meeting:list',
  meetingSearch: 'meeting:search',
  meetingGet: 'meeting:get',
  meetingDelete: 'meeting:delete',
  meetingRename: 'meeting:rename',
  meetingSetNotes: 'meeting:set-notes',
  meetingSetFolder: 'meeting:set-folder',
  meetingExport: 'meeting:export',
  meetingCopy: 'meeting:copy',
  meetingActive: 'meeting:active',
  meetingOpen: 'meeting:open',
  meetingUpdate: 'meeting:update',
  meetingCommand: 'meeting:command',
  meetingEvent: 'meeting:event',
  meetingMute: 'meeting:mute',
  /** Give a detected speaker a name. */
  meetingRenameSpeaker: 'meeting:rename-speaker',
} as const;

export interface DictationUpdate {
  status: DictationStatus;
  recording: RecordingStatus;
  session: number;
  outcome?: DictationOutcome;
  /** Final text that was pasted. */
  text?: string;
  rawText?: string;
  error?: string;
  trigger?: DictationTrigger;
  /** ms from stop to paste. */
  latencyMs?: number;
  /** Per-stage timings (ms) for the just-finished dictation, when available. */
  asrMs?: number;
  formatMs?: number;
  activeApp?: string;
  /** The paste did not land in a text field; the transcript is on the clipboard. */
  copiedToClipboard?: boolean;
}

/**
 * Transient Status bar events main pushes to the `status` window. This is a
 * subset of the core `FlowBarEvent` that only the host emits (the renderer
 * owns `menu`/`dismiss`/`preview`).
 */
export type FlowBarHostEvent =
  | { type: 'polish'; phase: 'start' | 'applied' | 'none' | 'failed' }
  | { type: 'auto-cleanup-completed' }
  | { type: 'instruct-completed' }
  | { type: 'hotkey-reminder' }
  /** The live capture level (root-mean-square of the recorded audio). */
  | { type: 'level'; rms: number };

// ---------------------------------------------------------------------------
// Secondary surfaces (overlay / contextMenu / feature_tour / accessibility_drop)
// ---------------------------------------------------------------------------

export type SurfaceTarget = 'overlay' | 'menu' | 'tour' | 'a11y';

/** A rectangle in screen coordinates. */
export interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Dictation overlay shown near the caret ("dictation in place"). */
export interface OverlayPayload {
  visible: boolean;
  /**
   * The Status bar state the overlay is showing.
   *
   * The overlay projects the same state machine as the status bar, so the label
   * and the timing come from one place.
   */
  state: FlowBarState;
  /** The label the core projects for that state. */
  label: string;
  text: string | null;
  /** Persistent/locked dictation. */
  popo: boolean;
  /** Caret/field rect in screen coordinates, when the helper knows it. */
  anchor: AnchorRect | null;
  /** The paste missed a text field and the transcript is on the clipboard. */
  copiedToClipboard?: boolean;
  /** The recorder's input level, 0..1: what the waveform shows. */
  level?: number;
}

/** One row in the click-anchored selection menu. */
export interface MenuItemSpec {
  id: string;
  label: string;
  /**
   * The translation key for {@link label}, so the menu follows the app's
   * language; the English label stays as the fallback.
   */
  labelKey?: string;
  hint?: string;
  kind?: 'item' | 'header' | 'separator';
  disabled?: boolean;
}

export interface MenuPayload {
  x: number;
  y: number;
  items: MenuItemSpec[];
  /**
   * Whether a selection is known to exist.
   *
   * `null` means it could not be read without disturbing the app the user is
   * in, so the actions stay enabled and the selection is read when one is
   * picked.
   */
  hasSelection: boolean | null;
}

/**
 * What a tour step's call-to-action asks the host to do.
 *
 * The tour runs in its own window, so an action that opens part of the app
 * (a settings section, another tab) has to be performed by the host.
 */
export type TourAction =
  | { kind: 'open-settings'; section?: string }
  | { kind: 'open-tab'; tab: string };

/** One callout in a guided tour. */
export interface TourStep {
  id: string;
  title: string;
  body: string;
  /** Optional screen rect to spotlight; the callout centres otherwise. */
  anchor?: AnchorRect | null;
  cta?: string;
  /** What the call-to-action does when it is invoked. */
  action?: TourAction;
}

export interface TourPayload {
  tourId: string;
  steps: TourStep[];
}

export interface A11yPayload {
  show: boolean;
  title?: string;
  body?: string;
  /**
   * The translation key for {@link title}, so the notice follows the app's
   * language; the English title stays as the fallback.
   */
  titleKey?: string;
  reason?: string;
}

/** Host → secondary-surface events (payload `null` hides that surface). */
export type SurfaceEvent =
  | { target: 'overlay'; payload: OverlayPayload }
  | { target: 'menu'; payload: MenuPayload | null }
  | { target: 'tour'; payload: TourPayload | null }
  | { target: 'a11y'; payload: A11yPayload };

/** Secondary-surface → host actions. */
export type SurfaceAction =
  | { target: 'overlay'; action: 'popo'; popo: boolean }
  | { target: 'overlay'; action: 'dismiss' }
  | { target: 'menu'; action: 'run'; id: string }
  | { target: 'menu'; action: 'close' }
  | {
      target: 'tour';
      action: 'next' | 'back' | 'done' | 'dismiss' | 'ready';
      tourId: string;
      /** What the step's call-to-action asked the host to do. */
      stepAction?: TourAction;
    }
  | { target: 'a11y'; action: 'open-settings' | 'dismiss' };

/** The transparent surfaces that can opt into receiving pointer events. */
export type InteractiveSurface = 'overlay' | 'menu' | 'tour';

/** Commands main sends to the hidden recorder window. */
export type RecorderCommand =
  | { type: 'start'; deviceId: string; session: number }
  | { type: 'stop' }
  | { type: 'cancel' };

/** Events the recorder window sends to main. */
export type RecorderEvent =
  | { type: 'ready' }
  | { type: 'level'; rms: number }
  /**
   * A ~1 s slice of the capture, streamed while the user is still talking.
   *
   * The dictation used to be assembled in the renderer and shipped as one
   * `Float32Array` at stop — up to 57.6 MB in a single structured clone at the
   * 5-minute cap. Main accumulates these instead, so the renderer never holds
   * the whole utterance.
   */
  | { type: 'chunk'; samples: Float32Array; sampleRate: number; session: number }
  | { type: 'error'; message: string; session: number }
  /** The capture finished; `samples` is empty when the audio arrived as chunks. */
  | { type: 'result'; samples: Float32Array; sampleRate: number; durationMs: number; session: number };

export interface HistoryStats {
  total: number;
  totalWords: number;
  avgWpm: number;
}

/**
 * One row in the notes list.
 *
 * Mirrors `NotePreview` in `main/db.ts`: the metadata plus the first ~200
 * characters of the body (`preview`), never the whole markdown. The renderer
 * repeats the shape because it is not allowed to import the main-process db.
 */
export interface NoteListItem {
  id: string;
  title: string;
  pinned: boolean;
  folderId: string | null;
  createdAt: string;
  modifiedAt: string;
  /** The first ~200 characters of the note body, a real excerpt. */
  preview: string;
}

// ---------------------------------------------------------------------------
// Meetings / Notetaker
// ---------------------------------------------------------------------------

/** Lightweight row for lists. */
export interface MeetingListItem {
  id: string;
  title: string;
  createdAt: string;
  endedAt: string | null;
  status: MeetingStatus;
  durationMs: number;
  wordCount: number;
  hasSummary: boolean;
  folderId: string | null;
}

/** Live update pushed from main to the meeting + hub windows. */
export interface MeetingUpdate {
  kind: 'state' | 'segment' | 'done' | 'error';
  meetingId: string;
  status: MeetingStatus;
  /** Present for kind 'segment'. */
  segment?: MeetingSegment;
  /** Present for kind 'done' / 'state'. */
  meeting?: Meeting;
  error?: string;
}

/** Commands main sends to the meeting window (which owns capture). */
export type MeetingCommand =
  | {
      type: 'begin';
      meetingId: string;
      micDeviceId?: string;
      /**
       * Whether this platform can capture the system audio.
       *
       * The audio loopback is a Windows feature: asking for a screen source
       * where it does not exist shows a share prompt for an audio track that
       * never comes.
       */
      systemAudio?: boolean;
    }
  | { type: 'end' }
  | { type: 'cancel' }
  | { type: 'mute'; muted: boolean }
  | { type: 'load'; meetingId: string };

/** Events the meeting window sends to main. */
export type MeetingEvent =
  | { type: 'ready' }
  | { type: 'chunk'; source: 'mic' | 'system'; samples: Float32Array; sampleRate: number; atMs: number }
  | { type: 'stopped' }
  /**
   * Which capture channels are available.
   *
   * `system` is false where the platform has no audio loopback: the other
   * people in the meeting are then not recorded at all, and the transcript
   * cannot attribute their speech.
   */
  | { type: 'capture-sources'; system: boolean }
  | { type: 'error'; message: string };

/** API exposed on `window.whispergod` for hub + status windows. */
export interface WhispergodApi {
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  onSettingsChanged(cb: (settings: Settings) => void): () => void;
  /** What this build can do on this machine (platform, native helper). */
  getAppCapabilities(): Promise<AppCapabilities>;
  /** Subscribe to the native helper coming up or going away. */
  onHelperStatus(cb: (available: boolean) => void): () => void;
  /** Subscribe to user-visible notices raised by the main process. */
  onAppNotice(cb: (notice: AppNotice) => void): () => void;
  listHistory(limit?: number): Promise<HistoryRecord[]>;
  /** Search the whole history, including the raw ASR text. */
  searchHistory(query: string, limit?: number, offset?: number): Promise<HistoryRecord[]>;
  /** The consecutive days ending today that contain a dictation. */
  historyDayStreak(): Promise<number>;
  historyStats(): Promise<HistoryStats>;
  /** Save a corrected transcript and learn dictionary entries from the edit. */
  correctHistory(id: string, correctedText: string): Promise<Array<{ phrase: string; observedSource: string }>>;
  /** Remove one dictation record from the local history. */
  deleteHistory(id: string): Promise<void>;
  listDictionary(): Promise<DictionaryEntry[]>;
  upsertDictionary(entry: DictionaryEntry): Promise<void>;
  deleteDictionary(id: string): Promise<void>;
  /** Subscribe to background dictionary updates (e.g. from auto-learn or undo). */
  onDictionaryChanged(cb: () => void): () => void;
  /** Revert an auto-learned batch by operationId if entries are still untouched. */
  undoLearnedDictionary(operationId: string): Promise<number>;
  /** Import dictionary rows from a file the user picks. */
  importDictionary(): Promise<{ imported: number; canceled: boolean; failed: string[] }>;
  listStyles(): Promise<Style[]>;
  upsertStyle(style: Style): Promise<void>;
  deleteStyle(id: string): Promise<void>;
  listTodos(): Promise<Todo[]>;
  upsertTodo(todo: Todo): Promise<void>;
  deleteTodo(id: string): Promise<void>;
  listFolders(): Promise<Folder[]>;
  upsertFolder(folder: Folder): Promise<void>;
  deleteFolder(id: string): Promise<void>;
  /**
   * Turn the action items in a note or a dictation into tasks.
   *
   * The main process extracts them and reports what it created.
   */
  createTasksFrom(source: { kind: 'note' | 'dictation'; id: string }): Promise<TaskExtractionResult>;
  /** The notes of the vault; a folder id narrows them to one folder. */
  listNotes(limit?: number, offset?: number, folderId?: string | null): Promise<Note[]>;
  /**
   * The notes of the vault as list rows: metadata plus a body excerpt, in the
   * same order and with the same folder semantics as {@link listNotes}.
   *
   * `notes:list` is unchanged for callers that need the bodies (export); this
   * channel exists so opening/refreshing the Notes page does not move every
   * full body over IPC.
   */
  listNotePreviews(
    limit?: number,
    offset?: number,
    folderId?: string | null,
  ): Promise<NoteListItem[]>;
  /** One note, for opening a cited source. */
  getNote(id: string): Promise<Note | null>;
  /** The total number of notes. */
  noteCount(): Promise<number>;
  /** Search the notes, including their bodies. */
  searchNotes(query: string, limit?: number, offset?: number, folderId?: string | null): Promise<Note[]>;
  upsertNote(note: Note): Promise<void>;
  deleteNote(id: string): Promise<void>;
  getInsights(): Promise<Insights>;
  generateVoiceProfile(): Promise<VoiceProfile>;
  listChatThreads(): Promise<ChatThread[]>;
  /**
   * The turns of a thread, oldest first.
   *
   * `limit` bounds the read to the last N turns (default 50 at the IPC
   * boundary); omit it only when the whole thread is genuinely needed.
   */
  listChatTurns(threadId: string, limit?: number): Promise<ChatTurn[]>;
  askChat(req: ChatAskRequest): Promise<ChatAnswer>;
  /** Cancel the answer in flight. */
  cancelChat(requestId: string): Promise<boolean>;
  /** The chunks of a streamed answer, as they arrive. */
  onChatDelta(cb: (delta: ChatDelta) => void): () => void;
  deleteChatThread(id: string): Promise<void>;
  /** Give a chat thread a title of the user's own choosing. */
  renameChatThread(id: string, title: string): Promise<void>;
  getMcpInfo(): Promise<McpInfo>;
  listContacts(): Promise<Contact[]>;
  upsertContact(contact: Contact): Promise<void>;
  deleteContact(id: string): Promise<void>;
  getScratchpad(): Promise<ScratchpadState>;
  setScratchpad(content: string, images?: ScratchpadImage[]): Promise<void>;
  /** Save one tab of the scratchpad, so a keystroke does not ship the whole document. */
  setScratchpadTab(id: string, content: string, images?: ScratchpadImage[]): Promise<void>;
  /** Open (and focus) the scratchpad window, subject to policy. */
  openScratchpad(): Promise<void>;
  /** Run a one-shot LLM assist over scratchpad text; returns the rewritten text. */
  refineScratchpad(content: string, action: ScratchpadAction): Promise<string>;
  listAudit(limit?: number, offset?: number, filter?: AuditFilter): Promise<AuditEvent[]>;
  /** Total number of audit events, independent of any page limit. */
  auditCount(filter?: AuditFilter): Promise<number>;
  /** The events from the read-only calendar subscription. */
  listCalendarEvents(): Promise<CalendarEvent[]>;
  /**
   * Re-read the calendar feed now.
   *
   * source overrides the stored subscription, so a caller that has just edited
   * the feed does not have to wait for the settings to be persisted.
   */
  refreshCalendar(source?: {
    enabled?: boolean;
    url?: string;
    filePath?: string;
  }): Promise<{ events: number; error?: string }>;
  /** The pre-read produced for an event, if any. */
  getCalendarPreread(uid: string): Promise<CalendarPreread | null>;
  exportAudit(): Promise<AuditExportResult>;
  clearAudit(): Promise<void>;
  /** Export all local user data (settings redact secrets) to a JSON file. */
  exportData(): Promise<DataExportResult>;
  /** Delete every local artefact: the data, the recordings and the settings. */
  eraseLocalData(): Promise<{ erased: boolean }>;
  /** Downloaded local models on disk that validate (both engines). */
  listModels(): Promise<DownloadedModel[]>;
  /** Download a catalog model; returns its on-disk record when complete. */
  downloadModel(id: string): Promise<DownloadedModel>;
  cancelModelDownload(id: string): Promise<void>;
  /** Remove a downloaded catalog model. */
  removeModel(id: string): Promise<void>;
  /** The path a catalog model is stored under, whether or not it is downloaded. */
  modelPath(id: string): Promise<string>;
  onModelProgress(cb: (progress: ModelProgress) => void): () => void;
  getRuntimeStatus(): Promise<RuntimeStatus>;
  /** Install the managed whisper.cpp server; returns its path. */
  installRuntime(variant?: 'cpu' | 'cuda', force?: boolean): Promise<string>;
  /** Whether speech.cpp (Parakeet / Qwen3-ASR) is installed. */
  getSpeechRuntimeStatus(): Promise<SpeechRuntimeStatus>;
  /** Install the managed speech.cpp server; returns its path. */
  installSpeechRuntime(): Promise<string>;
  /**
   * Native picker for a local model or server binary.
   *
   * `engine` selects the container the model must be: whisper.cpp reads GGML
   * and GGUF, speech.cpp reads GGUF.
   */
  pickModelFile(kind: 'gguf' | 'binary', engine?: 'whisper-cpp' | 'speech-cpp'): Promise<string | null>;
  /**
   * Unload the local models from memory now (the "Unload models" action).
   *
   * Best-effort: `ok` is false with a reason when there is nothing to unload or
   * the action is unavailable; a remote-only configuration is a no-op. Pinned
   * models remain loaded until this is called.
   */
  unloadModels(): Promise<{ ok: boolean; message?: string }>;
  getBridgeInfo(): Promise<BridgeInfo | null>;
  importMeetings(): Promise<{ imported: number; canceled: boolean }>;
  listAutomations(): Promise<Automation[]>;
  upsertAutomation(automation: Automation): Promise<void>;
  deleteAutomation(id: string): Promise<void>;
  /** The recorded runs of the automations, newest first. */
  listAutomationRuns(): Promise<AutomationRuns>;
  /**
   * Run one automation now, with a synthetic event.
   *
   * A rule could only be checked by performing a real dictation or meeting;
   * this fires it once so the user can see what it does.
   */
  runAutomation(id: string): Promise<{ ran: boolean; reason: string }>;
  minimizeWindow(): Promise<void>;
  maximizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  /** The packaged app version (Electron `app.getVersion()`), e.g. "0.1.0". */
  getAppVersion(): Promise<string>;
  onHubNavigate(cb: (tab: string) => void): () => void;
  /** Take the navigation target held for a hub that was not ready yet. */
  getPendingHubNavigation(): Promise<string | null>;
  /** Open the Screen Lens and capture what the user is looking at. */
  openLens(): Promise<LensContext>;
  /** The context the Lens captured when it opened. */
  getLensContext(): Promise<LensContext>;
  /** Ask the Lens a question about the captured context. */
  askLens(question: string): Promise<LensEntry>;
  /** The Lens exchanges so far, newest first. */
  lensHistory(limit?: number): Promise<LensEntry[]>;
  toggleDictation(): Promise<void>;
  cancelDictation(): Promise<void>;
  /**
   * Pin the running dictation so it keeps listening after the key is
   * released. Unpinning ends it: the key that would have stopped it has
   * already been released.
   */
  setDictationLocked(locked: boolean): Promise<void>;
  /** End the capture and paste the result (the pill's Finish button). */
  finishDictation(): Promise<void>;
  /** Undo the most recent paste in the focused app. */
  undoPaste(): Promise<void>;
  /**
   * Open the hub, optionally at a navigation target (a tab, or
   * `settings:<sectionId>` for a settings section).
   */
  openHub(target?: string): Promise<void>;
  openFlowBarMenu(): Promise<void>;
  /** Opt the transparent status panel into receiving pointer/click events. */
  setFlowBarInteractive(interactive: boolean): void;
  onFlowBarEvent(cb: (event: FlowBarHostEvent) => void): () => void;
  /** Subscribe to host events for the secondary surfaces (overlay/menu/tour/a11y). */
  onSurfaceEvent(cb: (event: SurfaceEvent) => void): () => void;
  /** Send an action from a secondary surface back to the host. */
  sendSurfaceAction(action: SurfaceAction): void;
  /**
   * Opt a transparent surface into (or out of) receiving pointer events.
   *
   * The overlay and the selection menu cover the app the user is working in,
   * so they are click-through until the pointer is over their own content.
   */
  setSurfaceInteractive(target: InteractiveSurface, interactive: boolean): void;
  /** Open the click-anchored selection menu (defaults to the cursor position). */
  openContextMenu(at?: { x: number; y: number }): Promise<void>;
  /** Start a guided tour (anchors are screen coordinates). */
  startTour(payload: TourPayload): Promise<void>;
  /** Show the floating "grant access" permission widget. */
  showAccessibilityDrop(reason?: string): Promise<void>;
  /** Whether the native helper is running; some features need it. */
  helperStatus(): Promise<HelperStatusInfo>;
  /**
   * Re-run the last polish, after it failed.
   *
   * Returns false when there is no polish to retry.
   */
  retryPolish(): Promise<boolean>;
  onDictationUpdate(cb: (update: DictationUpdate) => void): () => void;
  // Meetings
  startMeeting(micDeviceId?: string): Promise<Meeting>;
  stopMeeting(): Promise<void>;
  /** Mute/unmute the meeting microphone while recording. */
  setMeetingMute(muted: boolean): Promise<void>;
  /** Give a detected speaker a name; the rename applies to the whole transcript. */
  renameMeetingSpeaker(label: string, name: string): Promise<void>;
  activeMeeting(): Promise<Meeting | null>;
  listMeetings(limit?: number): Promise<MeetingListItem[]>;
  /** Search meetings by title or transcript. */
  searchMeetings(query: string, limit?: number): Promise<MeetingListItem[]>;
  getMeeting(id: string): Promise<{ meeting: Meeting; segments: MeetingSegment[] } | null>;
  deleteMeeting(id: string): Promise<void>;
  renameMeeting(id: string, title: string): Promise<void>;
  setMeetingNotes(id: string, notes: string): Promise<void>;
  setMeetingFolder(id: string, folderId: string | null): Promise<void>;
  exportMeeting(id: string): Promise<{ saved: boolean; path?: string }>;
  copyMeeting(id: string): Promise<void>;
  /** Put text on the system clipboard. */
  copyText(text: string): Promise<void>;
  openMeeting(id: string): Promise<void>;
  onMeetingUpdate(cb: (update: MeetingUpdate) => void): () => void;
  platform: NodeJS.Platform;
}

/** API exposed on `window.whispergodRecorder` for the hidden recorder window. */
export interface RecorderApi {
  send(event: RecorderEvent): void;
  onCommand(cb: (command: RecorderCommand) => void): () => void;
}

/** API exposed on `window.whispergodMeeting` for the meeting window (owns capture). */
export interface MeetingApi {
  send(event: MeetingEvent): void;
  onCommand(cb: (command: MeetingCommand) => void): () => void;
}

declare global {
  interface Window {
    whispergod: WhispergodApi;
    whispergodRecorder: RecorderApi;
    whispergodMeeting: MeetingApi;
  }
}
