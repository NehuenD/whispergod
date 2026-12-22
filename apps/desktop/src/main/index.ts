import { writeFileSync, mkdirSync, readFileSync, statSync, readdirSync, rmSync, openSync, writeSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { app, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, powerMonitor, screen, session, type BrowserWindow, type MenuItemConstructorOptions, type Tray, type WebContents } from 'electron';
import {
  DictationStateMachine,
  STARTER_STYLES,
  DICTATION_LANGUAGES,
  checkBlocked,
  createLogger,
  defaultLocaleFor,
  findShortcutConflicts,
  learn,
  levelFromRms,
  loadSettings,
  meetingToMarkdown,
  mergeSettings,
  newId,
  parseActionItems,
  indexDocuments,
  rankIndexedDocuments,
  resolveEffectiveLanguage,
  selectCitedSources,
  selectDictionary,
  weeklyWordQuota,
  isSafeAccelerator,
  parseImport,
  automationMatches,
  renderTemplate,
  resolveContextTokens,
  sanitizeSettings,
  DEFAULT_CLEANUP_MODEL_ID,
  DEFAULT_SETTINGS,
  saveSettings,
  auditToCsv,
  applyFlowBarDictation,
  computeFlowBarView,
  initialFlowBarModel,
  toFlowBarDictation,
  type AuditEventType,
  type AutomationEvent,
  type Automation,
  type IndexedDoc,
  type ChatThread,
  type ChatTurn,
  type Citation,
  type DecisionProvider,
  type DictationTrigger,
  type FlowBarModel,
  type FlowBarState,
  type LearnedPair,
  type LensContext,
  type Meeting,
  type Settings,
  type VoiceProfile,
  parseDictionaryImport,
} from '@whispergod/core';
import { QUICK_ACTIONS, buildFormatMessages, buildMeetingChatMessages, buildPolishMessages, buildVoiceProfileMessages, parseVoiceProfile } from '@whispergod/prompt';
import { createAsrProvider, createDecisionProvider, createLlmProvider, type AsrProvider, type LlmProvider } from '@whispergod/providers';
import { JsonKvStore } from './store.js';
import { loadDotEnv } from './env.js';
import { persistLearnedPairs } from './learned.js';
import { ObservationCoordinator } from './observe.js';
import { Db, deriveChatTitle } from './db.js';
import {
  createA11yWindow,
  createContextMenuWindow,
  createDimmerWindow,
  createHubWindow,
  createLensWindow,
  createMeetingWindow,
  createOverlayWindow,
  createRecorderWindow,
  createScratchpadWindow,
  createStatusWindow,
  createTourWindow,
  moveWindowToDisplay,
  ownProcessIds,
  positionA11yWindow,
  positionOverlayWindow,
  setQuitting,
  setStatusFocusable,
  setStatusInteractive,
  setSurfaceInteractive,
  virtualDesktopBounds,
} from './windows.js';
import { buildTrayMenu, createTray, quitApp, trayTooltip, type TrayHandlers } from './tray.js';
import { startAgentBridge, type BridgeHandle } from './bridge.js';
import { registerShortcuts, unregisterShortcuts } from './shortcuts.js';
import { registerIpc } from './ipc.js';
import { DictationController, withTimeout, type PasteOutcome } from './dictation.js';
import { ModelManager, isModelFileForEngine } from './models.js';
import { CalendarService } from './calendar.js';
import { LensService } from './lens.js';
import { MeetingController, removeMeetingAudioFiles } from './meeting.js';
import { disposePowerShellWorker, getFocusInfo, getSelectedTextViaCopy, pasteTextViaClipboard, pressKeys } from './native/windows.js';
import { NativeHelperClient } from './helper/client.js';
import { acceleratorToBinding } from './helper/accelerator.js';
import {
  HELPER_DEV_RELATIVE_PATH,
  type FocusInfo,
  type HotkeyBinding,
} from '@whispergod/helper-protocol';
import { CH, ONBOARDING_TOUR_ID, type AppNotice, type ChatAnswer, type ChatAskRequest, type DictationUpdate, type FlowBarHostEvent, type McpInfo, type MeetingCommand, type MeetingEvent, type MeetingListItem, type MeetingUpdate, type MenuItemSpec, type OverlayPayload, type RecorderCommand, type RecorderEvent, type SurfaceAction, type SurfaceEvent, type TaskExtractionResult, type TourAction, type TourPayload } from '../shared/ipc.js';

const log = createLogger('main', 'debug');

/**
 * Automation/test hook: redirect every persisted artifact (settings SQLite,
 * model store, exports) to a throwaway directory.
 *
 * `--user-data-dir` is Chromium's switch and an `APPDATA` environment override
 * does not change `app.getPath('appData')` on Windows, so a measurement harness
 * otherwise writes to the real profile. The perf scripts set this env var so a
 * scripted run can never touch the user's settings or history.
 */
const userDataOverride = process.env['WHISPERGOD_USER_DATA'];
if (userDataOverride && userDataOverride.trim()) {
  app.setPath('userData', userDataOverride.trim());
}

let hubWindow: ReturnType<typeof createHubWindow> | null = null;
/**
 * How long a closed Hub keeps its renderer before the window is destroyed.
 *
 * Closing the Hub hides it (the app lives in the tray); five minutes later the
 * ~100–180 MB React renderer is released unless the user opens it again (M2).
 */
const HUB_IDLE_DESTROY_MS = 5 * 60 * 1000;
let hubDestroyTimer: NodeJS.Timeout | null = null;
let calendarService: CalendarService | null = null;
let statusWindow: ReturnType<typeof createStatusWindow> | null = null;
let recorderWindow: ReturnType<typeof createRecorderWindow> | null = null;
let meetingWindow: ReturnType<typeof createMeetingWindow> | null = null;
let scratchpadWindow: ReturnType<typeof createScratchpadWindow> | null = null;
let lensWindow: ReturnType<typeof createLensWindow> | null = null;
let lensService: LensService | null = null;
// Secondary surfaces (U3): created lazily and reused.
let overlayWindow: ReturnType<typeof createOverlayWindow> | null = null;
let dimmerWindow: ReturnType<typeof createDimmerWindow> | null = null;
let contextMenuWindow: ReturnType<typeof createContextMenuWindow> | null = null;
let tourWindow: ReturnType<typeof createTourWindow> | null = null;
let a11yWindow: ReturnType<typeof createA11yWindow> | null = null;
/** Auto-hide timer for the accessibility widget. */
let a11yHideTimer: NodeJS.Timeout | null = null;
/** The widget stays quiet until this moment after the user acted on it. */
let a11ySnoozedUntil = 0;
/** Overlay auto-hide timer for the transient `done` state. */
let overlayHideTimer: NodeJS.Timeout | null = null;
/** Automations already reported as having a missing target (one notice each). */
const automationMissingTargetReported = new Set<string>();
/** The accelerator currently captured to close the selection menu. */
let contextMenuEscape: string | null = null;
/** The accelerator currently captured to close the guided tour. */
let tourEscape: string | null = null;
let tray: Tray | null = null;

/**
 * Raise a user-visible notice.
 *
 * Main-process refusals and failures used to reach only the log, so the user
 * pressed a shortcut and nothing happened. The hub renders these as a toast and
 * the status bar shows them in its notice area.
 */
function notify(notice: AppNotice): void {
  log.info('notice', { kind: notice.kind, title: notice.title, target: notice.target ?? 'all' });
  const target = notice.target ?? 'all';
  const wins =
    target === 'status'
      ? [statusWindow]
      : target === 'hub'
        ? [hubWindow]
        : [hubWindow, statusWindow];
  for (const win of wins) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(CH.appNotice, notice);
    }
  }
  if ((target === 'status' || target === 'all') && notice.silent && !settings?.dictationInPlace) {
    showStatus();
    scheduleStatusHide(notice.ttlMs ?? 6000);
  }
}

function broadcastDictionaryChanged(): void {
  if (hubWindow && !hubWindow.isDestroyed() && !hubWindow.webContents.isDestroyed()) {
    hubWindow.webContents.send(CH.dictionaryChanged);
  }
}

function formatLearnedNoticeTitle(phrases: string[]): string {
  if (phrases.length === 1) return `Added "${phrases[0]}" to Dictionary`;
  if (phrases.length === 2) return `Added "${phrases[0]}", "${phrases[1]}" to Dictionary`;
  const extra = phrases.length - 2;
  return `Added "${phrases[0]}", "${phrases[1]}" (+${extra}) to Dictionary`;
}
let agentBridge: BridgeHandle | null = null;
/** Meeting ids whose completion automations have already fired. */
const automationsFired = new Set<string>();
/**
 * The meetings whose `meeting_completed` automation already fired.
 *
 * The set used to grow for the lifetime of the process. It now keeps only the
 * most recent entries: a meeting that is re-finalized is not expected to
 * re-fire an automation hours later, and a bounded set cannot leak.
 */
const AUTOMATIONS_FIRED_LIMIT = 500;

function rememberAutomationFired(meetingId: string): void {
  automationsFired.add(meetingId);
  while (automationsFired.size > AUTOMATIONS_FIRED_LIMIT) {
    const oldest = automationsFired.values().next();
    if (oldest.done) break;
    automationsFired.delete(oldest.value);
  }
}
let statusHideTimer: NodeJS.Timeout | null = null;
/** While now < this, the status bar stays hidden (set by "Hide for 1 hour"). */
let flowBarHiddenUntil = 0;

let store: JsonKvStore;
let settings: Settings;
let db: Db;
/** Where the meeting recordings live, once the app has started. */
let meetingsDirPath = '';
let controller: DictationController;
let meetings: MeetingController;
let meetingReady = false;
/** Meeting commands sent before the meeting window signals `ready` are queued. */
const pendingMeetingCommands: MeetingCommand[] = [];

let asrHolder: { key: string; provider: AsrProvider } | null = null;
let llmHolder: { key: string; provider: LlmProvider } | null = null;
/** Providers replaced by a settings change; disposed only when dictation is idle. */
const retiredProviders: unknown[] = [];

/** Recorder handshake: commands sent before the worklet is ready are queued once. */
let recorderReady = false;
/** True once the recorder page has sent its `ready` handshake for the current load. */
let recorderHandshake = false;
let pendingRecorderStart: { deviceId: string; session: number } | null = null;
/**
 * The audio chunks streamed by the recorder for the session in flight.
 *
 * The renderer sends ~1 s chunks while the user talks and an empty `result` at
 * the end, so the utterance is never one giant IPC message. Chunks are joined
 * once, on `result`. Keyed by session: a late chunk from a superseded session
 * must never be accumulated.
 */
const recorderChunks = new Map<number, { rate: number; chunks: Float32Array[] }>();
/** The session whose chunks may still arrive (set when `start` is sent). */
let activeRecorderSession: number | null = null;

let helper: NativeHelperClient | null = null;
/** Post-paste observation coordinator (created once the helper exists). */
let observation: ObservationCoordinator | null = null;
let quitting = false;
/** Model manager, held at module scope so `before-quit` can abort downloads. */
let modelManagerRef: ModelManager | null = null;
/** Text of the most recent successful dictation (for undo / paste-last / copy-last). */
let lastTranscript: string | null = null;

/** Resolve the native helper executable (env override → packaged → dev build). */
function resolveHelperPath(): string | null {
  const override = process.env.WHISPERGOD_HELPER_PATH;
  if (override) return override;
  if (app.isPackaged) return join(process.resourcesPath, 'helper', 'WhisperGodHelper.exe');
  // __dirname is <app>/out/main in dev; the helper builds to apps/helper/...
  return join(__dirname, '..', '..', '..', HELPER_DEV_RELATIVE_PATH);
}

/**
 * Binding list for the native helper. `cancel` is included only when it carries
 * a modifier (or is a function key): a bare global key grab would swallow a
 * universal key OS-wide.
 */
function helperHotkeyBindings(): HotkeyBinding[] {
  const bindings: HotkeyBinding[] = [];
  const add = (name: string, accelerator: string): void => {
    if (!accelerator || !isSafeAccelerator(accelerator)) return;
    const binding = acceleratorToBinding(accelerator);
    if (binding) bindings.push({ name, key: binding.key, modifiers: binding.modifiers });
  };
  add('pushToTalk', settings.shortcuts.pushToTalk);
  add('toggle', settings.shortcuts.toggle);
  add('command', settings.shortcuts.command);
  add('meeting', settings.shortcuts.meeting);
  add('undo', settings.shortcuts.undo);
  add('pasteLast', settings.shortcuts.pasteLast);
  add('copyLast', settings.shortcuts.copyLast);
  add('standby', settings.shortcuts.standby);
  add('cancel', settings.shortcuts.cancel);
  return bindings;
}

/**
 * Register input bindings. When the native helper is available — i.e. it has
 * emitted its `ready` event — it owns the global hook (true hold-to-talk and no
 * double-handling with Electron's globalShortcut); otherwise Electron's
 * globalShortcut is used. We never take over on spawn alone.
 */
  async function applyInputBindings(): Promise<void> {
  if (quitting) return;
  if (!helper?.isAvailable()) {
    const failed = registerShortcuts(settings, shortcutHandlers);
    reportShortcutFailures(failed);
    return;
  }
  unregisterShortcuts();
  try {
    // The helper announced `ready`, but that only means it started. Probe it
    // once: a helper that does not answer cannot own the hook, and Electron's
    // globalShortcut is the working fallback.
    if (!(await helper.isReady())) throw new Error('helper did not answer a ping');
    // The helper owns the hook: send the full named binding list.
    await helper.setHotkeys(helperHotkeyBindings());
  } catch (err) {
    // Never leave hotkeys dead: on rejection fall back to Electron's globalShortcut.
    log.warn('helper.setHotkeys failed; falling back to globalShortcut', {
      message: (err as Error).message,
    });
    const failed = registerShortcuts(settings, shortcutHandlers);
    reportShortcutFailures(failed);
  }
  }

  /**
   * Report shortcuts that could not be registered.
   *
   * A failed registration used to reach only the log, so the user believed a
   * binding worked while it silently did nothing.
   */
  function reportShortcutFailures(failed: string[]): void {
    if (failed.length === 0) return;
    log.warn('failed to register shortcuts', { failed });
    notify({
      kind: 'error',
      title: failed.length === 1 ? 'A keyboard shortcut could not be registered.' : 'Some keyboard shortcuts could not be registered.',
      detail: `Another app may already use: ${failed.join(', ')}`,
    });
  }

/** Focused-app info, preferring the helper and falling back to PowerShell. */
async function captureFocus(opts: { includeTextBox?: boolean } = {}): Promise<FocusInfo> {
  const includeTextBox = opts.includeTextBox !== false;
  if (helper?.isAvailable()) {
    let focus: FocusInfo;
    try {
      focus = await helper.getFocusInfo();
    } catch (err) {
      log.debug('helper focus failed; using fallback', { message: (err as Error).message });
      return getFocusInfo();
    }
    rememberForeignFocus(focus);
    if (!includeTextBox) return focus;
    // Best-effort textbox context (used by Screen Lens); never let it fail focus capture.
    try {
      const textBox = await helper.getTextBoxInfo();
      if (textBox) {
        return { ...focus, textBoxContents: textBox.contents, selection: textBox.selectedText };
      }
    } catch (err) {
      log.debug('helper textbox info failed; continuing without it', { message: (err as Error).message });
    }
    return focus;
  }
  return getFocusInfo();
}

/**
 * The last app the user was in that was not whispergod itself.
 *
 * The Lens is opened from our own windows, so the focused app at that moment
 * is usually us — and the helper does not exclude our windows. The Lens needs
 * the app the user was actually working in.
 */
let lastForeignFocus: FocusInfo | null = null;

function rememberForeignFocus(focus: FocusInfo): void {
  const name = (focus.appName ?? '').trim().toLowerCase();
  if (!name || name === 'whispergod' || name === 'electron') return;
  lastForeignFocus = focus;
}

/**
 * The last paste we actually inserted, so an undo cannot hit an unrelated app.
 */
let lastPaste: { app: string | null; at: number } | null = null;

function rememberPaste(app?: string | null): void {
  lastPaste = { app: app ?? null, at: Date.now() };
}

/**
 * Insert text, preferring the helper and falling back to PowerShell.
 *
 * `app` is the app that was focused when the dictation started; it is recorded
 * so an undo can be refused when the focus has since moved elsewhere.
 */
async function insertText(text: string, app?: string | null): Promise<PasteOutcome> {
  if (helper?.isAvailable()) {
    // The helper owns insertion. Do NOT fall back to a second paste path: the
    // helper may have already inserted, and pasting again would duplicate text.
    // Report failure instead of swallowing it so the UI never claims success.
    const result = await helper.pasteText({
      text,
      restoreClipboard: true,
      // When enabled, the helper keeps the transcript on the clipboard if it
      // verifies the paste did not land in a text field, so it can be pasted.
      keepClipboardOnMiss: settings.clipboardFallback,
      // Our own windows must never hold the focus while the text is inserted:
      // the helper hands the focus back to the app the user was in.
      ownerPid: process.pid,
    });
    if (!result.ok) throw new Error('The native helper could not insert the transcript.');
    // Report the helper's real verdict. Masking a miss behind `missed: false`
    // made the UI claim a successful paste that never happened.
    const missed = result.missed === true;
    // The transcript is only on the clipboard when the fallback kept it there.
    const copied = missed && settings.clipboardFallback;
    if (!missed) rememberPaste(app);
    return { missed, copied };
  }
  // The PowerShell fallback cannot verify the insertion, so the transcript is
  // left on the clipboard: it can be pasted anywhere, and it is never lost.
  await pasteTextViaClipboard(text, { restoreClipboard: false });
  return { missed: true, copied: true };
}

/** Read the current selection, preferring the helper. */
async function captureSelection(): Promise<string> {
  if (helper?.isAvailable()) {
    try {
      return await helper.getSelectedText();
    } catch (err) {
      log.debug('helper selection failed; using fallback', { message: (err as Error).message });
    }
  }
  return getSelectedTextViaCopy();
}

/**
 * Undo the last paste by sending Ctrl+Z to the app that received it.
 *
 * Ctrl+Z goes to whatever is focused now, so an unscoped undo can revert an
 * unrelated edit. The undo is refused when there was no paste, or when the
 * focus has moved to a different app since.
 */
async function undoLastPaste(): Promise<void> {
  if (!lastPaste) {
    log.warn('undo requested, but no paste has been inserted');
    return;
  }
  const focus = await captureFocus().catch(() => null);
  if (lastPaste.app && focus?.appName && focus.appName !== lastPaste.app) {
    log.warn('undo refused: the focus moved to a different app', {
      pasteApp: lastPaste.app,
      focusApp: focus.appName,
    });
    return;
  }
  try {
    await pressKeys('^z');
  } catch (err) {
    log.warn('undo failed', { message: (err as Error).message });
    notify({ kind: 'error', title: 'Could not undo the last paste.', detail: (err as Error).message });
  }
}

/** Re-insert the last dictation into the focused app. */
async function pasteLastTranscript(): Promise<void> {
  if (!lastTranscript) {
    notify({ kind: 'info', title: 'There is no dictation to paste yet.' });
    return;
  }
  // The user's own app deny-list (a local restriction, not an org policy).
  {
    const focus = await captureFocus();
    const verdict = checkBlocked(settings.policy, focus.appName, focus.url);
    if (verdict.blocked) {
      log.warn('paste-last blocked by policy', {
        app: focus.appName,
        url: focus.url,
        reason: verdict.reason,
      });
      notify({
        kind: 'error',
        title: 'This app is blocked by your organization policy.',
        detail: verdict.reason ?? undefined,
      });
      return;
    }
  }
  try {
    await insertText(lastTranscript);
  } catch (err) {
    log.warn('paste-last failed', { message: (err as Error).message });
    notify({ kind: 'error', title: 'Could not paste the last dictation.', detail: (err as Error).message });
  }
}

/** Copy the last dictation to the clipboard. */
function copyLastTranscript(): void {
  if (!lastTranscript) return;
  clipboard.writeText(lastTranscript);
}

function getSettings(): Settings {
  return settings;
}

function getAsr(): AsrProvider {
  const asr = effectiveAsrSettings();
  const key = JSON.stringify(asr);
  if (!asrHolder || asrHolder.key !== key) {
    // Never dispose inline: a whisper child process may be mid-transcribe.
    // Retire the old provider and reap it once dictation is idle.
    if (asrHolder) retiredProviders.push(asrHolder.provider);
    asrHolder = { key, provider: createAsrProvider(settings.asr, resolveLocalAsr()) };
  }
  return asrHolder.provider;
}

/**
 * The local runtime paths to use when the settings name none.
 *
 * The runtime the app installed itself - or one found on PATH - is a real
 * installation, and the card said so; the ASR provider was built from the
 * settings alone, so it refused to start with "Local ... is not configured"
 * while the app claimed the runtime was installed.
 */
function resolveLocalAsr(): {
  binaryPath: string;
  modelPath: string;
  speechBinaryPath: string;
  speechModelPath: string;
} {
  const local = settings.asr.localWhisperCpp;
  const speech = settings.asr.localSpeechCpp;
  return {
    binaryPath: local.binaryPath.trim() || modelManagerRef?.resolveBinary() || '',
    modelPath: local.modelPath.trim() || modelManagerRef?.defaultModelPath() || '',
    speechBinaryPath: speech.binaryPath.trim() || modelManagerRef?.resolveSpeechBinary() || '',
    speechModelPath: speech.modelPath.trim() || modelManagerRef?.defaultModelPath('speech-cpp') || '',
  };
}

/**
 * The ASR settings with the managed local servers resolved.
 *
 * The server is used from the configured path. When that path is empty, the
 * runtime the app installed itself is used, so a card that says the runtime is
 * installed is true of the dictation as well.
 */
function effectiveAsrSettings(): Settings['asr'] {
  let next = settings.asr;
  const local = settings.asr.localWhisperCpp;
  if (!local.binaryPath.trim()) {
    const managed = modelManagerRef?.managedBinary() ?? null;
    if (managed) next = { ...next, localWhisperCpp: { ...local, binaryPath: managed } };
  }
  const speech = settings.asr.localSpeechCpp;
  if (!speech.binaryPath.trim()) {
    const managed = modelManagerRef?.managedSpeechBinary() ?? null;
    if (managed) next = { ...next, localSpeechCpp: { ...speech, binaryPath: managed } };
  }
  return next;
}

/**
 * Record that a real model request completed (see `WARM_SKIP_AFTER_USE_MS`).
 *
 * The warmup decision needs the *completion* time, not the request time: a
 * model that answered a moment ago is already resident.
 */
function noteLlmCompletion(): void {
  lastLlmCompletionAt = Date.now();
}

/**
 * Wrap a provider so every real request records when the model was last used.
 *
 * `warmProviders` reads that timestamp to skip a redundant warmup; the call
 * sites (dictation formatting, chat, meetings, Lens, …) all go through
 * `getLlm()`, so one wrapper covers every flow without touching them (L9/L14).
 */
function trackLlmUse(provider: LlmProvider): LlmProvider {
  const stream = provider.stream?.bind(provider);
  const warm = provider.warm?.bind(provider);
  const evict = provider.evict?.bind(provider);
  return {
    id: provider.id,
    model: provider.model,
    endpoint: provider.endpoint,
    complete: async (messages, opts) => {
      const answer = await provider.complete(messages, opts);
      // Only a successful request proves the model is loaded and resident.
      noteLlmCompletion();
      return answer;
    },
    stream: stream
      ? async function* trackedStream(messages, opts) {
          yield* stream(messages, opts);
          // Only a stream that ran to the end counts as a completed request.
          noteLlmCompletion();
        }
      : undefined,
    warm: warm ? (messages) => warm(messages) : undefined,
    evict: evict ? () => evict() : undefined,
  };
}

/**
 * The formatter prompt prefix the next dictation is most likely to send.
 *
 * Warming with the real prefix primes a server's prefix cache instead of
 * evicting it with a throwaway 1-token ping (finding L9). The style is the
 * global default: per-app routing can pick another style, but the rules — the
 * bulk of the system prompt — are shared.
 */
function formatWarmPrefix(): ReturnType<typeof buildFormatMessages> | undefined {
  try {
    const language = resolveEffectiveLanguage(settings.asr.language, null);
    const styles = db.listStyles();
    const selected = settings.formatting.styleId
      ? styles.find((s) => s.id === settings.formatting.styleId && s.prompt.trim())
      : undefined;
    const style =
      selected?.prompt.trim() ||
      styles.find((s) => s.isDefault && s.prompt.trim())?.prompt.trim() ||
      settings.formatting.style;
    const locale =
      language === 'en'
        ? ''
        : (settings.formatting.locale || '').trim() || defaultLocaleFor(language);
    const messages = buildFormatMessages('', {
      style,
      language,
      locale,
      removeFillers: settings.formatting.removeFillers,
      punctuate: settings.formatting.punctuate,
    });
    // The system message is the stable prefix; the provider appends its own
    // 1-token user turn when the prefix does not already end in one.
    return messages.slice(0, 1);
  } catch (err) {
    log.debug('could not build the formatter warm prefix', { message: (err as Error).message });
    return undefined;
  }
}

function getLlm(): LlmProvider {
  const key = JSON.stringify(settings.llm);
  if (!llmHolder || llmHolder.key !== key) {
    // LlmProvider has no dispose(); the old instance is simply dropped.
    llmHolder = { key, provider: trackLlmUse(createLlmProvider(settings.llm)) };
  }
  return llmHolder.provider;
}

/** Write an audit event to the DB unconditionally, bypassing the enable flag. */
function persistAudit(
  type: AuditEventType,
  detail: string,
  metadata: Record<string, unknown> | null = null,
): void {
  try {
    db.addAudit({ id: newId(), at: new Date().toISOString(), type, detail, metadata });
  } catch (err) {
    log.warn('failed to record audit event', { message: (err as Error).message });
  }
}

/** Max size of a single imported meeting file (10 MB); larger files are skipped. */
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

/** Import JSON or Markdown meeting exports into local meetings. */
async function importMeetingsFromFiles(): Promise<{ imported: number; canceled: boolean }> {
  const result = await dialog.showOpenDialog({
    title: 'Import meetings',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Meeting export', extensions: ['json', 'md', 'markdown', 'txt'] }],
  });
  if (result.canceled || result.filePaths.length === 0) return { imported: 0, canceled: true };

  let imported = 0;
  for (const file of result.filePaths) {
    try {
      const stats = statSync(file);
      if (stats.size > MAX_IMPORT_BYTES) {
        log.warn('meeting import skipped: file exceeds size limit', { file, size: stats.size });
        continue;
      }
      const items = parseImport(readFileSync(file, 'utf8'), basename(file));
      for (const item of items) {
        db.insertMeeting({
          id: newId(),
          title: item.title,
          createdAt: item.createdAt,
          endedAt: item.createdAt,
          status: 'done',
          durationMs: 0,
          speakerMap: {},
          provider: 'import',
          model: null,
          audioPath: null,
          transcript: item.transcript,
          summary: item.summary,
          actionItems: item.actionItems,
          notes: null,
          folderId: null,
          error: null,
        });
        imported += 1;
      }
    } catch (err) {
      log.warn('meeting import failed', { file, message: (err as Error).message });
    }
  }
  if (imported > 0) recordAudit('meeting_import', `Imported ${imported} meeting(s)`, { files: result.filePaths.length });
  return { imported, canceled: false };
}

/**
 * Run one automation against an event, and say what it did.
 *
 * The rule's own effect (the note it appends to, the task it creates) is the
 * same whether the trigger was a real dictation or a "Run now".
 */
function fireAutomation(
  automation: Automation,
  event: AutomationEvent,
  options: { manual?: boolean } = {},
): { ran: boolean; reason: string } {
  const rendered = renderTemplate(automation.template || '{{text}}', event).trim();
  if (!rendered) return { ran: false, reason: 'The rule produced no text.' };
  if (automation.action === 'append_to_note') {
    const note = automation.targetId ? db.getNote(automation.targetId) : null;
    if (!note) {
      // The target note is gone: the rule can never fire, and it used to
      // keep firing silently on every event. Report it once.
      if (!automationMissingTargetReported.has(automation.id)) {
        automationMissingTargetReported.add(automation.id);
        recordAudit(
          'automation_target_missing',
          `Automation "${automation.name}" targets a note that no longer exists`,
          { automationId: automation.id, targetId: automation.targetId ?? null },
        );
        notify({
          kind: 'error',
          title: `The automation "${automation.name}" has no target note.`,
          detail: 'The note it appends to was deleted. Update the rule or turn it off.',
        });
      }
      return { ran: false, reason: 'Its target note no longer exists.' };
    }
    const now = new Date().toISOString();
    db.upsertNote({ ...note, content: `${note.content}\n${rendered}`.trim(), modifiedAt: now });
    recordAudit('automation_fired', automation.name || automation.action, {
      id: automation.id,
      trigger: automation.trigger,
      ...(options.manual ? { manual: true } : {}),
    });
    return { ran: true, reason: 'It appended the text to the note.' };
  }
  const now = new Date().toISOString();
  db.upsertTodo({
    id: newId(),
    meetingId: event.meetingId ?? null,
    title: rendered.slice(0, 200),
    status: 'open',
    sortOrder: 0,
    createdAt: now,
    modifiedAt: now,
  });
  recordAudit('automation_fired', automation.name || automation.action, {
    id: automation.id,
    trigger: automation.trigger,
    ...(options.manual ? { manual: true } : {}),
  });
  return { ran: true, reason: 'It created a task.' };
}

/** Run matching automations for an event (append to a note or create a task). */
function runAutomations(event: AutomationEvent): void {
  try {
    for (const automation of db.listAutomations()) {
      if (!automationMatches(automation, event)) continue;
      fireAutomation(automation, event);
    }
  } catch (err) {
    log.warn('automation failed', { message: (err as Error).message });
  }
}

/**
 * Run one automation now, with a synthetic event.
 *
 * A rule could only be verified by performing a real dictation or meeting.
 * "Run now" fires the rule with a sample text, so its effect - and its
 * condition - can be seen without one.
 */
function runAutomationNow(id: string): { ran: boolean; reason: string } {
  const automation = db.listAutomations().find((a) => a.id === id);
  if (!automation) return { ran: false, reason: 'That automation no longer exists.' };
  if (!automation.enabled) return { ran: false, reason: 'That automation is turned off.' };
  const event: AutomationEvent = {
    trigger: automation.trigger,
    text: 'Automation test run',
    app: null,
    meetingId: null,
    title: null,
  };
  if (!automationMatches(automation, event)) {
    return { ran: false, reason: `Its condition (“${automation.condition}”) does not match the test text.` };
  }
  return fireAutomation(automation, event, { manual: true });
}

/** Record a policy-relevant event when auditing is enabled. */
function recordAudit(type: AuditEventType, detail: string, metadata: Record<string, unknown> | null = null): void {
  // Clearing the log must always leave a tombstone, even when auditing is off —
  // otherwise the clear itself is unauditable.
  if (!settings.policy.auditEnabled && type !== 'audit_cleared') return;
  persistAudit(type, detail, metadata);
}

/** Export the audit log to a CSV file and return its path. */
function auditExport(): { path: string; count: number } {
  const dir = join(app.getPath('userData'), 'exports');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
  // The whole log, not a page of it: a truncated compliance export is worse
  // than a slow one. It is written page by page, oldest first (what the old
  // one-shot export produced), so a 100k-event log never becomes one array plus
  // one giant string in memory (M11).
  const total = db.auditCount();
  const fd = openSync(filePath, 'w');
  let written = 0;
  let first = true;
  try {
    for (;;) {
      const take = Math.min(AUDIT_CSV_PAGE_ROWS, total - written);
      if (take <= 0) break;
      // `listAudit` pages newest-first, so read the chunk that sits just after
      // what has been written and reverse it: the file stays oldest-first.
      const page = db.listAudit(take, total - written - take);
      page.reverse();
      const csv = auditToCsv(page);
      // auditToCsv always starts with the header; it belongs in the file once.
      writeSync(fd, first ? csv : `\r\n${csv.slice(csv.indexOf('\r\n') + 2)}`);
      first = false;
      written += page.length;
    }
    // An empty log still exports its header, like the one-shot version did.
    if (first) writeSync(fd, auditToCsv([]));
  } finally {
    closeSync(fd);
  }
  recordAudit('audit_export', filePath, { count: written });
  return { path: filePath, count: written };
}

/**
 * Delete every local artefact: the data, the recordings and the settings.
 *
 * A local-first product that markets "your audio, transcripts and notes
 * never leave this device" has to let the user take them away again. The
 * app keeps running, with empty tables, the default settings and the
 * starter styles back.
 */
function eraseLocalData(): { erased: boolean } {
  db.wipe();
  // The meeting recordings on disk.
  try {
    for (const file of readdirSync(meetingsDirPath)) {
      rmSync(join(meetingsDirPath, file), { force: true, recursive: true });
    }
  } catch {
    /* no recordings */
  }
  // The settings go back to their defaults.
  settings = sanitizeSettings(structuredClone(DEFAULT_SETTINGS));
  saveSettings(store, settings);
  broadcastSettings(settings);
  // The starter styles come back with the settings.
  try {
    seedStarterStyles();
  } catch (err) {
    log.warn('could not restore the starter styles', { message: (err as Error).message });
  }
  // The erase itself is auditable: the log is wiped, so the tombstone is
  // written after it.
  recordAudit('data_erased', 'All local data was deleted', null);
  return { erased: true };
}

/**
 * Apply the retention policy at startup.
 *
 * Rows older than `settings.retentionDays` are pruned from the tables that grow
 * without bound (history, audit, segment logs, Lens) and a meeting's WAV files
 * older than the cutoff are deleted from disk. Transcripts, notes and meetings
 * themselves are kept: the setting is about storage, not about deleting what
 * the user wrote. `0` (the default) does nothing at all (D3).
 */
function pruneOldData(meetingsDir: string): void {
  const days = settings.retentionDays;
  if (!Number.isFinite(days) || days <= 0) return;
  const cutoffMs = Date.now() - days * 86_400_000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  try {
    const removed = db.prune(cutoffIso);
    log.info('retention prune', { cutoffIso, days, ...removed });
  } catch (err) {
    log.warn('retention prune failed', { message: (err as Error).message });
  }
  // The recordings on disk: old audio goes, the transcript stays in the DB.
  let files = 0;
  try {
    for (const name of readdirSync(meetingsDir)) {
      if (!name.endsWith('.wav')) continue;
      const path = join(meetingsDir, name);
      try {
        if (statSync(path).mtimeMs >= cutoffMs) continue;
        rmSync(path, { force: true });
        files += 1;
      } catch {
        /* a file that vanished or cannot be removed is not fatal */
      }
    }
  } catch {
    /* no meetings directory yet */
  }
  if (files > 0) log.info('retention removed meeting audio', { files, cutoffIso });
}

/** Rows per page while the JSON bundle is written to disk. */
const EXPORT_PAGE_ROWS = 2000;
/**
 * Meetings per page in the export.
 *
 * A meeting row carries its whole transcript, so this page is much smaller than
 * the flat-table page: one page is a few MB even with very long meetings.
 */
const EXPORT_MEETING_PAGE_ROWS = 25;
/** Audit rows per page while the CSV is written to disk. */
const AUDIT_CSV_PAGE_ROWS = 5000;

/**
 * Write one `"key":[ ... ]` JSON array property, pulling pages as it goes.
 *
 * `readPage` receives the offset already written and returns the next page; an
 * empty (or short) page ends the array. Each page is serialized and dropped
 * before the next one is read, so a 100k-row table never exists twice in memory.
 * Returns the number of rows written.
 */
function writePagedJsonArray(
  write: (text: string) => void,
  key: string,
  readPage: (offset: number) => unknown[],
): number {
  write(`,"${key}":[`);
  let offset = 0;
  let first = true;
  for (;;) {
    const page = readPage(offset);
    if (page.length === 0) break;
    // Strip the array's own brackets: the elements join the open array.
    write(`${first ? '' : ','}${JSON.stringify(page).slice(1, -1)}`);
    first = false;
    offset += page.length;
    if (page.length < EXPORT_PAGE_ROWS) break;
  }
  write(']');
  return offset;
}

/** Write one `"key":value` JSON property. */
function writeJsonProperty(write: (text: string) => void, key: string, value: unknown): void {
  write(`,"${key}":${JSON.stringify(value)}`);
}

/**
 * Write the meetings array, one page at a time.
 *
 * A meeting row carries its transcript (the largest column in the database), so
 * the page is small and each meeting's segments are read just-in-time and
 * released with the page. This keeps the export's peak at roughly one page
 * instead of every transcript at once (M6).
 */
function writeMeetingsJson(write: (text: string) => void): number {
  write(',"meetings":[');
  let offset = 0;
  let first = true;
  for (;;) {
    const page = db.listMeetingsPaged(EXPORT_MEETING_PAGE_ROWS, offset);
    const got = page.length;
    if (got === 0) break;
    for (const meeting of page) {
      write(`${first ? '' : ','}${JSON.stringify({ meeting, segments: db.listSegments(meeting.id) })}`);
      first = false;
    }
    offset += got;
    // Release this page's transcripts before the next page is read.
    page.length = 0;
    if (got < EXPORT_MEETING_PAGE_ROWS) break;
  }
  write(']');
  return offset;
}

/** Write the chat threads array, reading each thread's turns on demand. */
function writeChatThreadsJson(write: (text: string) => void): number {
  write(',"chatThreads":[');
  const threads = db.listChatThreads();
  const count = threads.length;
  let first = true;
  for (const thread of threads) {
    write(`${first ? '' : ','}${JSON.stringify({ thread, turns: db.listChatTurns(thread.id) })}`);
    first = false;
  }
  write(']');
  threads.length = 0;
  return count;
}

/** Export every local record to a JSON bundle (secrets redacted) via a save dialog. */
function exportData(): { saved: boolean; path?: string; counts?: Record<string, number> } {
  // Never include API keys or other secrets in an export the user may share.
  const redacted: Settings = {
    ...settings,
    asr: { ...settings.asr, openai: { ...settings.asr.openai, apiKey: '' } },
    llm: { ...settings.llm, apiKey: '', fallback: { ...settings.llm.fallback, apiKey: '' } },
    decisions: { ...settings.decisions, apiKey: '' },
  };
  const target = dialog.showSaveDialogSync({
    title: 'Export whispergod data',
    defaultPath: `whispergod-export-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (!target) return { saved: false };

  // The bundle is streamed table by table and the rows are released as they
  // are written: peak memory is roughly one table plus one page, instead of
  // every table in JS *and* a pretty-printed copy of all of it (M6). It is
  // still one JSON object with the same keys; only whitespace changed.
  const counts: Record<string, number> = {
    history: 0,
    dictionary: 0,
    styles: 0,
    notes: 0,
    todos: 0,
    folders: 0,
    contacts: 0,
    automations: 0,
    meetings: 0,
    chatThreads: 0,
    audit: 0,
  };
  let fd: number | null = null;
  try {
    const out = openSync(target, 'w');
    fd = out;
    const write = (text: string): void => {
      writeSync(out, text);
    };
    write(
      `{"app":"whispergod","schema":1,"exportedAt":${JSON.stringify(new Date().toISOString())},"settings":${JSON.stringify(redacted)}`,
    );
    counts.history = writePagedJsonArray(write, 'history', (offset) =>
      db.listHistory(EXPORT_PAGE_ROWS, offset),
    );
    const dictionary = db.listDictionary();
    counts.dictionary = dictionary.length;
    writeJsonProperty(write, 'dictionary', dictionary);
    const styles = db.listStyles();
    counts.styles = styles.length;
    writeJsonProperty(write, 'styles', styles);
    counts.notes = writePagedJsonArray(write, 'notes', (offset) =>
      db.listNotes(EXPORT_PAGE_ROWS, offset),
    );
    const todos = db.listTodos();
    counts.todos = todos.length;
    writeJsonProperty(write, 'todos', todos);
    const folders = db.listFolders();
    counts.folders = folders.length;
    writeJsonProperty(write, 'folders', folders);
    const contacts = db.listContacts();
    counts.contacts = contacts.length;
    writeJsonProperty(write, 'contacts', contacts);
    const automations = db.listAutomations();
    counts.automations = automations.length;
    writeJsonProperty(write, 'automations', automations);
    counts.meetings = writeMeetingsJson(write);
    counts.chatThreads = writeChatThreadsJson(write);
    // The images are stored apart from the text, so the export carries them too.
    const scratchpad = db.getScratchpad();
    write(
      `,"scratchpad":{"content":${JSON.stringify(scratchpad.content)},"updatedAt":${JSON.stringify(scratchpad.updatedAt)},"images":${JSON.stringify(db.listScratchpadImages())}}`,
    );
    // The audit log is read (and written) once, in pages. It used to be fetched
    // twice, with both copies alive at the same time.
    counts.audit = writePagedJsonArray(write, 'audit', (offset) =>
      db.listAudit(EXPORT_PAGE_ROWS, offset),
    );
    write('}');
  } catch (err) {
    log.error('data export failed', { message: (err as Error).message });
    // A half-written bundle must not be left behind looking like an export.
    try {
      rmSync(target, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
  recordAudit('data_export', target, counts);
  return { saved: true, path: target, counts };
}

/** Native picker for a local model file or a server binary. */
async function pickModelFile(
  kind: 'gguf' | 'binary',
  engine: 'whisper-cpp' | 'speech-cpp' = 'whisper-cpp',
): Promise<string | null> {
  const binaryLabel = engine === 'speech-cpp' ? 'speech.cpp server' : 'whisper.cpp server';
  const filters =
    kind === 'binary'
      ? [{ name: binaryLabel, extensions: [process.platform === 'win32' ? 'exe' : '*'] }]
      : [
          { name: engine === 'speech-cpp' ? 'GGUF model' : 'GGML model', extensions: ['bin', 'gguf'] },
          { name: 'All files', extensions: ['*'] },
        ];
  const result = await dialog.showOpenDialog({ properties: ['openFile'], filters });
  if (result.canceled || !result.filePaths[0]) return null;
  const picked = result.filePaths[0];
  if (kind === 'gguf' && !isModelFileForEngine(picked, engine)) {
    // The file is written straight to the model path and handed to the
    // server, so a wrong file is rejected here rather than at transcription
    // time.
    throw new Error(
      engine === 'speech-cpp'
        ? 'That file is not a speech.cpp model. A speech.cpp model is a GGUF container (the files speech.cpp downloads).'
        : 'That file is not a whisper.cpp model. A model is a GGML or GGUF container (the files whisper.cpp downloads).',
    );
  }
  return picked;
}

/** Generate an AI voice profile from usage stats + recent dictations, and persist it. */async function generateVoiceProfile(): Promise<VoiceProfile> {
  const stats = db.insights();
  // The sample is the raw ASR text: the formatted text has already had its
  // fillers removed by design, so a model reading it could not observe the
  // speaker's most-used disfluency and would have to invent one.
  const sample = db
    .listHistory(50)
    .map((h) => h.asrText || h.formattedText || '')
    .filter((t) => t.trim())
    .join('\n')
    .slice(0, 4000);
  const messages = buildVoiceProfileMessages({
    totalDictations: stats.total,
    totalWords: stats.totalWords,
    avgWpm: stats.avgWpm,
    topApps: stats.apps.map((a) => a.app),
    sample,
  });
  const raw = await getLlm().complete(messages, { temperature: 0.7, maxTokens: 512 });
  const profile = parseVoiceProfile(raw, new Date().toISOString());
  // A failed parse yields an all-empty profile; never overwrite a good one.
  if (!profile.headline.trim() && !profile.persona.trim()) {
    throw new Error('Voice profile generation failed: model returned an empty profile');
  }
  setSettings({ voiceProfile: profile });
  return profile;
}

/**
 * The chat corpus, tokenized once.
 *
 * The corpus is every transcript and every note, so reading and tokenizing it
 * for every question made each question cost the whole corpus. It is cached
 * and rebuilt only when the corpus itself changes.
 */
let chatIndex: { fingerprint: string; docs: IndexedDoc[] } | null = null;

function chatCorpusIndex(): IndexedDoc[] {
  const fingerprint = db.chatCorpusFingerprint();
  if (chatIndex && chatIndex.fingerprint === fingerprint) return chatIndex.docs;
  // Release the old index *before* allocating the new corpus + tokens. While
  // the rebuild runs (typing in a note, finalizing a meeting) the old and the
  // new index used to be alive together, doubling the 20–80 MB retrieval
  // footprint at its worst moment. With the reference dropped, the allocator
  // can reclaim it under pressure.
  chatIndex = null;
  const docs = indexDocuments(db.chatCorpus());
  chatIndex = { fingerprint, docs };
  return docs;
}

/**
 * Release the tokenized retrieval index.
 *
 * The index holds every indexed document's tokens (~20–80 MB on a large
 * corpus) and is only needed while chat is in use. Dropping it when the Hub is
 * destroyed costs one rebuild on the next question, negligible next to the LLM
 * call (finding M3a).
 */
function releaseChatIndex(): void {
  chatIndex = null;
}

/**
 * The chat answers in flight, so the user can cancel one.
 *
 * A local model can take two minutes to answer, and there was no way to
 * stop it.
 */
const chatAborts = new Map<string, AbortController>();
/**
 * Chat answers currently in a model call.
 *
 * `chatAborts` is a cancel hand-off that nothing populates today (there is no
 * cancel channel), so it cannot answer "is a chat answer running?". This
 * counter does, and `unloadModels` refuses while it is non-zero.
 */
let chatAnswersInFlight = 0;
/** The most turns loaded for a thread; the prompt only keeps a few (M8/R2). */
const CHAT_HISTORY_TURNS = 50;
/** The answer the chat gives when the local corpus has nothing to say. */
const NOTHING_FOUND = "I couldn't find anything about that in your meetings or notes.";

/** Answer a question grounded in the user's meetings and notes. */
async function askChat(
  req: ChatAskRequest,
  onDelta?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<ChatAnswer> {
  const question = typeof req?.question === 'string' ? req.question.trim() : '';
  if (!question) throw new Error('Question cannot be empty');
  const trimmed = question.slice(0, 2000);

  const now = new Date().toISOString();
  const threadIdRaw: unknown = req?.threadId;
  const isNewThread = threadIdRaw === null || threadIdRaw === undefined;
  let thread: ChatThread;
  if (isNewThread) {
    // New thread: defer persistence until we have a successful answer.
    thread = { id: newId(), title: deriveChatTitle(trimmed), createdAt: now, modifiedAt: now };
  } else if (typeof threadIdRaw === 'string' && threadIdRaw.trim() !== '') {
    const existing = db.getChatThread(threadIdRaw);
    if (!existing) throw new Error(`Chat thread not found: ${threadIdRaw}`);
    thread = existing;
  } else {
    throw new Error('threadId must be a non-empty string or null');
  }

  // Bound the replay: a long thread is reloaded on every question, while the
  // prompt itself only keeps `historyTurns` (M8). The projection reads role and
  // content only — parsing 25 assistant turns' citation JSON (~120 kB) per
  // question bought nothing, because the replay strips citation markers anyway.
  const replayLimit = Math.min(
    CHAT_HISTORY_TURNS,
    Math.max(1, Math.floor(Number(settings.chat.historyTurns) || 6) + 1),
  );
  const history = db.listChatPromptTurns(thread.id, replayLimit);
  // The retrieval follows the conversation: a follow-up like "and who said
  // that?" needs the previous question to find anything at all. A reverse loop
  // replaces the copy `[...history].reverse()` made of the whole array.
  let lastQuestion = '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i]!;
    if (turn.role === 'user') {
      lastQuestion = turn.content;
      break;
    }
  }
  const searchQuery = lastQuestion ? `${lastQuestion}\n${trimmed}` : trimmed;

  const hits = rankIndexedDocuments(searchQuery, chatCorpusIndex(), 4);
  const citations: Citation[] = hits.map((h) => ({
    meetingId: h.doc.kind === 'meeting' ? h.doc.id : null,
    noteId: h.doc.kind === 'note' ? h.doc.id : null,
    title: h.doc.title,
    snippet: h.snippet,
    // The match offset lets the prompt send the window around the match
    // instead of the document's first 8 000 characters (L1).
    snippetStart: h.snippetStart,
    // The model answers from the document, not from a fragment of it.
    text: h.doc.text,
  }));

  const userTurn: ChatTurn = {
    id: newId(),
    threadId: thread.id,
    role: 'user',
    content: trimmed,
    citations: [],
    createdAt: now,
  };

  // Nothing was retrieved and there is no conversation to answer from: the
  // model could only refuse or hallucinate, so give the canned answer without
  // paying for a call (L8). The turns are still persisted, so the UI behaves
  // exactly like any other answer.
  if (hits.length === 0 && history.length === 0) {
    const assistantTurn: ChatTurn = {
      id: newId(),
      threadId: thread.id,
      role: 'assistant',
      content: NOTHING_FOUND,
      citations: [],
      createdAt: new Date().toISOString(),
    };
    saveChatAnswer(thread, userTurn, assistantTurn, isNewThread);
    return { threadId: thread.id, userTurn, assistantTurn };
  }

  // The sources are budgeted: the prompt windows each match instead of sending
  // every document head, and the model window comes from the settings (L1/L2).
  const messages = buildMeetingChatMessages(trimmed, citations, history, {
    focusedSources: settings.chat.focusedSources,
    historyTurns: settings.chat.historyTurns,
    contextTokens: resolveContextTokens(settings),
  });
  // Every other LLM call site bounds the request; chat used to fall back to
  // the provider default and could hang indefinitely.
  const chatTimeoutMs = settings.formatting.timeoutMs * 4;
  const llm = getLlm();
  // Usage is observability only: servers that do not report it simply skip the
  // callback, and it can never change the answer (P1).
  const onUsage = (usage: { promptTokens: number; completionTokens: number; totalTokens: number; cost?: number }): void => {
    log.info('chat model usage', {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      cost: usage.cost ?? null,
    });
  };
  let answerText: string;
  // Count the answer as in flight for the whole model call: the "unload models"
  // action must not pull the weights out from under a streaming answer. (The
  // `chatAborts` map is only a cancel hand-off and is not populated today — the
  // IPC channel to cancel a chat answer does not exist yet — so this counter is
  // what makes the guard real.)
  chatAnswersInFlight += 1;
  try {
    if (llm.stream && onDelta) {
      // The answer is streamed, so it appears as it is written.
      const parts: string[] = [];
      try {
        for await (const delta of llm.stream(messages, {
          temperature: 0.2,
          maxTokens: 1024,
          timeoutMs: chatTimeoutMs,
          signal,
          onUsage,
        })) {
          parts.push(delta);
          onDelta(delta);
        }
        answerText = parts.join('').trim();
      } catch (err) {
        if (signal?.aborted) throw new Error('The answer was cancelled.');
        throw err;
      }
    } else {
      answerText = (
        await withTimeout(
          llm.complete(messages, { temperature: 0.2, maxTokens: 1024, timeoutMs: chatTimeoutMs, signal, onUsage }),
          chatTimeoutMs,
        )
      ).trim();
    }
  } finally {
    chatAnswersInFlight -= 1;
  }

  // The retrieval hits are candidates, not sources: only the ones the answer
  // cites are attached to it, and the answer's markers are renumbered to match.
  const selected = selectCitedSources(answerText, citations);

  const assistantTurn: ChatTurn = {
    id: newId(),
    threadId: thread.id,
    role: 'assistant',
    content: selected.answer,
    // The document text is for the prompt; the stored citation keeps the
    // snippet, so an answer does not carry a copy of every source.
    citations: selected.citations.map((c) => ({ ...c, text: '' })),
    createdAt: new Date().toISOString(),
  };

  saveChatAnswer(thread, userTurn, assistantTurn, isNewThread);
  return { threadId: thread.id, userTurn, assistantTurn };
}

/**
 * Persist a finished chat answer: the thread and both turns.
 *
 * The thread may have been deleted while the answer was being produced.
 * Re-creating it here would undo that delete, so nothing is persisted then.
 */
function saveChatAnswer(
  thread: ChatThread,
  userTurn: ChatTurn,
  assistantTurn: ChatTurn,
  isNewThread: boolean,
): void {
  // Persist only after a successful answer: no orphan thread on LLM failure.
  if (!isNewThread && !db.getChatThread(thread.id)) return;
  db.upsertChatThread({ ...thread, modifiedAt: assistantTurn.createdAt });
  db.addChatTurn(userTurn);
  db.addChatTurn(assistantTurn);
}

/** Open the hub and ask it to switch to a given tab. */
function navigateHub(tab: string): void {
  openHub();
  sendHubNavigation(tab);
}

/**
 * Open the hub's Settings at a section.
 *
 * The hub reads a `settings:<sectionId>` navigation target, so the status bar
 * can send the user straight to the calendar subscription instead of the hub's
 * home page.
 */
function openSettingsSection(sectionId: string): void {
  navigateHub(`settings:${sectionId}`);
}

/**
 * A navigation target for the hub, waiting for the hub to be able to read it.
 *
 * The hub window is created on first use, so a target sent right after
 * `openHub()` would arrive before the renderer had subscribed and be lost.
 * The target is held until the hub asks for it.
 */
let pendingHubNavigation: string | null = null;
/** True once the hub's renderer has loaded and can receive a target. */
let hubReady = false;

/** Send a navigation target to the hub, or hold it until the hub can read it. */
function sendHubNavigation(target: string): void {
  if (!hubWindow || hubWindow.isDestroyed() || hubWindow.webContents.isDestroyed() || !hubReady) {
    pendingHubNavigation = target;
    return;
  }
  hubWindow.webContents.send(CH.hubNavigate, target);
}

/** Hand the held navigation target to the hub, if there is one. */
function takePendingHubNavigation(): string | null {
  // The renderer asking for the target is what proves it is listening, so
  // later targets go straight to it instead of being held.
  hubReady = true;
  const target = pendingHubNavigation;
  pendingHubNavigation = null;
  return target;
}

/** Describe how to launch the local MCP server against this app's database. */
function mcpInfo(): McpInfo {
  const dbPath = join(app.getPath('userData'), 'whispergod.sqlite');
  const script = mcpServerScript();
  const args = [script, '--db', dbPath];
  // A packaged app must not assume a system `node` on PATH (or a Node new enough
  // for node:sqlite). Run the MCP entry through Electron itself as Node.
  const command = app.isPackaged ? process.execPath : 'node';
  const server: Record<string, unknown> = { command, args };
  if (app.isPackaged) server.env = { ELECTRON_RUN_AS_NODE: '1' };
  const config = JSON.stringify({ mcpServers: { whispergod: server } }, null, 2);
  return { command, args, dbPath, config };
}

/** Absolute path to the bundled MCP server entry point. */
function mcpServerScript(): string {
  // Packaged builds ship the MCP server under resources/mcp (see
  // electron-builder.yml); in dev it lives in the source tree.
  return app.isPackaged
    ? join(process.resourcesPath, 'mcp', 'dist', 'index.js')
    : join(app.getAppPath(), '..', '..', 'apps', 'mcp', 'dist', 'index.js');
}

/**
 * A ready-to-run command line for the MCP server in bridge mode.
 *
 * The paths are absolute, so the command works from any working directory,
 * and a packaged build runs the entry through Electron as Node.
 */
function mcpBridgeCommand(configPath: string): string {
  const script = mcpServerScript();
  if (app.isPackaged) {
    return `set ELECTRON_RUN_AS_NODE=1&& "${process.execPath}" "${script}" --bridge-config "${configPath}"`;
  }
  return `node "${script}" --bridge-config "${configPath}"`;
}

function disposeProvider(p?: unknown): void {
  (p as { dispose?: () => void } | undefined)?.dispose?.();
}

/** Dispose providers retired by settings changes, but only when dictation is idle. */
function reapProviders(): void {
  if (controller?.isBusy) return;
  // Never dispose a provider while a meeting could still be transcribing.
  if (meetings?.isBusy) return;
  if (retiredProviders.length === 0) return;
  const retired = retiredProviders.splice(0, retiredProviders.length);
  for (const p of retired) disposeProvider(p);
}

// --- Model warmup ----------------------------------------------------------
// Local models (whisper.cpp, Ollama) load lazily and can be evicted during idle
// or an OS sleep, so the first dictation after a pause is slow. We proactively
// warm the models on a few triggers and keep them resident during active use.

/**
 * How often to re-warm while the user is active.
 *
 * A real request refreshes the server's own `keep_alive` (~30 min), so the
 * loop only has to bridge idle gaps; re-pinging every 4 minutes was traffic the
 * app did not need (finding L9).
 */
const KEEP_WARM_INTERVAL_MS = 10 * 60 * 1000;
/** Stop re-warming this long after the last dictation. */
const KEEP_WARM_WINDOW_MS = 20 * 60 * 1000;

let warmInFlight: Promise<void> | null = null;
let lastModelUseAt = 0;
let keepWarmTimer: NodeJS.Timeout | null = null;
/**
 * When a real LLM request last completed.
 *
 * A warm is only useful after an idle gap: a model that answered < 60 s ago is
 * already resident, and a redundant ping would only cost work (and, before the
 * real-prefix warm, hurt the formatter's prefix cache — finding L9).
 */
let lastLlmCompletionAt = 0;
/** Skip the warmup when a real request completed this recently. */
const WARM_SKIP_AFTER_USE_MS = 60_000;

/** Load the ASR and LLM models concurrently; de-duplicated so bursts coalesce. */
function warmProviders(reason: string): Promise<void> {
  if (warmInFlight) return warmInFlight;
  const startedAt = Date.now();
  const llmUsedRecently = Date.now() - lastLlmCompletionAt < WARM_SKIP_AFTER_USE_MS;
  // Warm both providers in parallel. On a cold start the whisper.cpp server can
  // take seconds to load; running the LLM load after it would serialize the two
  // cold starts and delay the model the formatter/chat actually needs.
  const skipLlmWarm =
    llmUsedRecently || !settings.formatting.enabled || (settings.formatting.mode ?? 'local') === 'local';
  warmInFlight = Promise.allSettled([
    (async () => {
      try {
        await getAsr().warm?.();
      } catch (err) {
        log.debug('asr warmup failed', { reason, message: (err as Error).message });
      }
    })(),
    (async () => {
      // A model that answered a moment ago is resident already; this is the
      // per-dictation ping that used to evict the formatter's prefix cache.
      // Fast Local dictation mode skips Ollama/LLM warmup altogether.
      if (skipLlmWarm) return;
      try {
        // Prime the real formatter prefix rather than sending a throwaway
        // "ping": the next dictation reuses the cached prompt (L9).
        await getLlm().warm?.(formatWarmPrefix());
      } catch (err) {
        log.debug('llm warmup failed', { reason, message: (err as Error).message });
      }
    })(),
    (async () => {
      // Pre-load & JIT-warm the local ONNX cleanup tagger in parallel with ASR
      // while the user speaks (or on boot/resume) so the first dictation never
      // stalls on a cold ModernBERT load.
      if (!settings.formatting.enabled || settings.formatting.taggerEnabled === false) return;
      if ((settings.formatting.mode ?? 'local') === 'llm') return;
      if (!helper?.isAvailable() || !helper.warmCleanup) return;
      const modelDir = modelManagerRef?.cleanupModelDir(DEFAULT_CLEANUP_MODEL_ID);
      if (!modelDir) return;
      try {
        await helper.warmCleanup(modelDir);
      } catch (err) {
        log.debug('cleanup tagger warmup failed', { reason, message: (err as Error).message });
      }
    })(),
  ])
    .then(() => undefined)
    .finally(() => {
      warmInFlight = null;
      log.debug('warmup complete', { reason, ms: Date.now() - startedAt });
    });
  return warmInFlight;
}

/**
 * Start the periodic re-warm loop (no-op when disabled or already running). It
 * keeps the model resident while the app is in recent use and stops once the
 * idle window elapses, so it never wakes the machine indefinitely.
 */
function startKeepWarm(): void {
  if (!settings.llm.keepWarm || keepWarmTimer) return;
  keepWarmTimer = setInterval(() => {
    if (Date.now() - lastModelUseAt > KEEP_WARM_WINDOW_MS) {
      stopKeepWarm();
      return;
    }
    void warmProviders('keep-warm');
  }, KEEP_WARM_INTERVAL_MS);
  keepWarmTimer.unref?.();
}

/**
 * Warm now and keep the model resident for a while. Called as a dictation
 * starts, on wake/unlock, and as the hub opens (chat / voice profile).
 */
function noteModelUse(): void {
  lastModelUseAt = Date.now();
  startKeepWarm();
}

function stopKeepWarm(): void {
  if (keepWarmTimer) clearInterval(keepWarmTimer);
  keepWarmTimer = null;
}

/**
 * Unload the local models now: the "Unload models" action (finding L14).
 *
 * Stops the keep-warm loop, asks the local LLM server to drop its weights
 * (`keep_alive: 0`), and disposes the local ASR server process (whisper.cpp or
 * speech.cpp) when this app owns one. The next dictation reloads whatever it
 * needs; remote providers are a no-op. Refused while a flow is still using the
 * models, so an in-flight dictation or answer cannot be cut off mid-request.
 */
async function unloadModels(): Promise<{ ok: boolean; message?: string }> {
  stopKeepWarm();
  // `chatAnswersInFlight` is the authoritative chat signal (see its declaration);
  // `chatAborts` stays in the check for a future cancel channel that populates it.
  if (controller?.isBusy || meetings?.isBusy || chatAnswersInFlight > 0 || chatAborts.size > 0) {
    return {
      ok: false,
      message: 'A dictation, meeting or chat answer is still using the models. Try again when it finishes.',
    };
  }
  try {
    await getLlm().evict?.();
  } catch (err) {
    log.debug('llm evict failed', { message: (err as Error).message });
  }
  try {
    await helper?.unloadCleanup?.();
  } catch {
    /* ignore */
  }
  // Only a local ASR server is a child process this app owns; a remote ASR has
  // no local memory to release.
  if (effectiveAsrSettings().provider !== 'openai-compatible') {
    const held = asrHolder;
    asrHolder = null;
    if (held) disposeProvider(held.provider);
  }
  // The next warm is a real reload, not a skip.
  lastLlmCompletionAt = 0;
  log.info('models unloaded on request');
  return { ok: true, message: 'Models unloaded. They will reload on the next dictation.' };
}

function applyLoginItemSettings(): void {
  try {
    app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin });
  } catch (err) {
    log.warn('failed to apply login item settings', { message: (err as Error).message });
  }
}

/** Insert the built-in "My Voice" styles on first run (once). */
function seedStarterStyles(): void {
  try {
    if (db.listStyles().length > 0) return;
    const now = new Date().toISOString();
    STARTER_STYLES.forEach((s, index) => {
      db.upsertStyle({
        id: newId(),
        name: s.name,
        prompt: s.prompt,
        isDefault: index === 0,
        category: s.category,
        createdAt: now,
        modifiedAt: now,
      });
    });
  } catch (err) {
    log.warn('failed to seed starter styles', { message: (err as Error).message });
  }
}

/** Push the current settings to every window that renders them. */
function broadcastSettings(next: Settings): void {
  // Every window, not just the hub and the status bar: the app language lives in
  // the settings, so a surface that is already open has to follow it.
  for (const win of [
    hubWindow,
    statusWindow,
    overlayWindow,
    meetingWindow,
    scratchpadWindow,
    lensWindow,
    contextMenuWindow,
    tourWindow,
    a11yWindow,
  ]) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(CH.settingsChanged, next);
    }
  }
}

/** Tell the renderers whether the native helper is there. */
function broadcastHelperStatus(available: boolean): void {
  for (const win of [hubWindow]) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(CH.helperStatus, available);
    }
  }
}

/** Tray menu handlers derived from the current plan and policy. */
function trayHandlers(): TrayHandlers {
  return {
    onToggleDictation: () => void controller.toggle('hotkey'),
    onToggleStandby: () => toggleStandby(),
    standby: settings.standby,
    onOpenHub: openHub,
    onOpenSelectionMenu: () => void openContextMenuAt(),
    onOpenScratchpad: !settings.policy.scratchpadLocked ? () => openScratchpadWindow() : undefined,
    onQuit: quitApp,
  };
}

  /** Open (lazily creating) the Scratchpad window and focus it. */
  function openScratchpadWindow(): void {
    if (!scratchpadWindow || scratchpadWindow.isDestroyed()) scratchpadWindow = createScratchpadWindow();
    scratchpadWindow.show();
    scratchpadWindow.focus();
    // The suggestion pill runs one-shot LLM assists; warm on open for lead time.
    noteModelUse();
    void warmProviders('scratchpad-open');
  }

  /**
   * Open the Screen Lens and capture what the user is looking at.
   *
   * The context is captured when the Lens opens, so the answer is about the app
   * the user was in rather than the one they are in now.
   */
  async function openLensWindow(): Promise<LensContext> {
    if (!lensWindow || lensWindow.isDestroyed()) lensWindow = createLensWindow();
    const context = await lensService!.capture();
    lensWindow.show();
    lensWindow.focus();
    noteModelUse();
    void warmProviders('lens-open');
    return context;
  }


/** The instruction that turns a piece of text into a checklist of action items. */
const CHECKLIST_INSTRUCTION =
  'Turn these notes into a concise checklist of action items, one per line prefixed with "- [ ] ". Return only the checklist.';

/** One-shot LLM assists for the scratchpad suggestion pill. */
const SCRATCHPAD_INSTRUCTIONS: Record<string, string> = {
  cleanup:
    'Clean up these notes: fix spelling and grammar, tighten the wording, and keep every distinct point. Return only the cleaned notes.',
  summarize:
    'Summarize these notes as one short paragraph followed by up to five bullet points. Return only the summary.',
  todos: CHECKLIST_INSTRUCTION,
  bullets: 'Rewrite these notes as a flat list of bullet points, one point per line. Return only the bullets.',
};

async function refineScratchpad(content: string, action: string): Promise<string> {
  const instruction = SCRATCHPAD_INSTRUCTIONS[action];
  if (!instruction) throw new Error('unknown scratchpad action');
  const text = content.trim();
  if (!text) return '';
  const current = getSettings();
  const llm = getLlm();
  const scratchpadLanguage = resolveEffectiveLanguage(current.asr.language, null);
  // The model only ever sees the first 20,000 characters. Say so, rather than
  // quietly refining half the text and dropping the rest.
  const REFINE_LIMIT = 20_000;
  if (text.length > REFINE_LIMIT) {
    log.warn('scratchpad refine truncated', { chars: text.length, limit: REFINE_LIMIT });
    notify({
      kind: 'info',
      title: 'Only the first 20,000 characters were refined.',
      detail: 'The rest was left as it was.',
    });
  }
  const messages = buildPolishMessages(text.slice(0, REFINE_LIMIT), instruction, {
    appName: 'Scratchpad',
    style: '',
    locale:
      scratchpadLanguage === 'en'
        ? ''
        : (current.formatting.locale || '').trim() || defaultLocaleFor(scratchpadLanguage),
  });
  const out = await withTimeout(
    llm.complete(messages, {
      temperature: current.llm.temperature,
      maxTokens: current.llm.maxTokens,
      timeoutMs: current.formatting.timeoutMs * 4,
    }),
    current.formatting.timeoutMs * 4,
  );
  return out.trim();
}

/** True when a model is configured well enough to ask it for a checklist. */
function llmConfigured(s: Settings): boolean {
  if (!s.llm.baseUrl.trim() || !s.llm.model.trim()) return false;
  if (s.llm.provider === 'local') return true;
  return s.llm.apiKey.trim() !== '';
}

/**
 * Ask the model to turn free text into a checklist the extractor can read.
 *
 * A note and a dictation are prose, and the extractor reads lists, so the
 * model does the reshaping. Without a model the text is used as it is.
 */
async function proposeChecklist(text: string, appName: string): Promise<string | null> {
  const current = getSettings();
  if (!llmConfigured(current)) return null;
  // The model only ever sees the first 20,000 characters.
  const LIMIT = 20_000;
  const deadline = Math.min(current.formatting.timeoutMs * 4, 30_000);
  try {
    const out = await withTimeout(
      getLlm().complete(
        buildPolishMessages(text.slice(0, LIMIT), CHECKLIST_INSTRUCTION, {
          appName,
          style: '',
          locale: '',
        }),
        {
          temperature: current.llm.temperature,
          maxTokens: current.llm.maxTokens,
          timeoutMs: deadline,
        },
      ),
      deadline,
    );
    return out.trim();
  } catch (err) {
    // The offline extractor still runs, so a missing model is not fatal.
    log.warn('checklist proposal failed', { message: (err as Error).message });
    return null;
  }
}

/**
 * Turn the action items in a piece of text into tasks.
 *
 * The extractor is the one the meeting flow uses, so a note, a dictation and a
 * meeting all produce the same tasks. Text that is not already a list is
 * first offered to the model, which turns it into a checklist the extractor
 * can read.
 */
async function createTasksFromText(text: string, appName: string): Promise<TaskExtractionResult> {
  const source = text.trim();
  if (!source) return { found: 0, created: 0, titles: [], viaModel: false };
  let titles = parseActionItems(source);
  // The model is only asked when the text is not already a list, so the
  // report says whether the text was sent to the provider.
  let viaModel = false;
  if (titles.length === 0) {
    const checklist = await proposeChecklist(source, appName);
    if (checklist) {
      const proposed = parseActionItems(checklist);
      if (proposed.length > 0) {
        titles = proposed;
        viaModel = true;
      }
    }
  }
  // A task that already exists is not created twice: the user may press the
  // button more than once.
  const existing = new Set(db.listTodos().map((t) => t.title));
  const now = new Date().toISOString();
  const created: string[] = [];
  titles.forEach((title, index) => {
    if (existing.has(title)) return;
    existing.add(title);
    db.upsertTodo({
      id: newId(),
      meetingId: null,
      title,
      status: 'open',
      sortOrder: index,
      createdAt: now,
      modifiedAt: now,
    });
    created.push(title);
  });
  return { found: titles.length, created: created.length, titles: created, viaModel };
}

/**
 * Create tasks from the action items in a note or a dictation.
 *
 * Nothing is extracted on its own: the user asks for it, from the thing they
 * are looking at.
 */
async function createTasksFrom(source: { kind: 'note' | 'dictation'; id: string }): Promise<TaskExtractionResult> {
  if (source.kind === 'note') {
    const note = db.getNote(source.id);
    if (!note) throw new Error('That note no longer exists.');
    return createTasksFromText(note.content, 'Notes');
  }
  const record = db.getHistory(source.id);
  if (!record) throw new Error('That dictation no longer exists.');
  return createTasksFromText(record.editedText ?? record.formattedText, record.app ?? 'Dictation');
}

/** Re-apply the tray context menu so plan/policy changes take effect. */
function refreshTray(): void {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(trayTooltip(settings.standby));
  tray.setContextMenu(buildTrayMenu(trayHandlers()));
}

function setSettings(patch: Partial<Settings>): Settings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('settings patch must be an object');
  }
  // Snapshot the prior settings and policy so redundant saves do not broadcast
  // across every renderer window or re-write disk/tray state.
  const prevSnapshot = JSON.stringify(settings);
  const prevPolicy = JSON.stringify(settings.policy);
  const wasAuditEnabled = settings.policy.auditEnabled;
  const merged = mergeSettings(settings, patch) as Settings;
  // Deep-merge patch over current settings, sanitize, then persist.
  const next = sanitizeSettings(merged);
  if (JSON.stringify(next) === prevSnapshot) {
    return settings;
  }
  settings = next;
  saveSettings(store, settings);
  if (Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin')) applyLoginItemSettings();
  if (patch.shortcuts) void applyInputBindings();
  // Turning keep-warm off stops the loop now. The check inside the timer would
  // only notice after the idle window elapsed, so the switch would have been a
  // lie for the next twenty minutes.
  const keepWarmPatch = (patch.llm as { keepWarm?: boolean } | undefined)?.keepWarm;
  if (keepWarmPatch === false) stopKeepWarm();
  // A changed feed is re-read at once rather than at the next tick.
  if (patch.calendar) {
    calendarService?.stop();
    calendarService?.start();
  }
  // Leaving dictation-in-place hides the overlay + its screen dimmer.
  if (Object.prototype.hasOwnProperty.call(patch, 'dictationInPlace') && !settings.dictationInPlace) {
    hideOverlay();
  }
  // A Status bar the user moved, or moved back to its docked place.
  if (Object.prototype.hasOwnProperty.call(patch, 'flowBarPosition')) {
    applyFlowBarPosition();
  }
  // Let the hub + Status bar reflect the change immediately.
  broadcastSettings(settings);
  observation?.onSettingsChanged(settings);
  // The tray Scratchpad item depends on plan/policy; rebuild it.
  refreshTray();
  // Only audit an actual policy change; a full-object save is otherwise a no-op.
  if (JSON.stringify(settings.policy) !== prevPolicy) {
    const metadata = { policy: settings.policy };
    if (!settings.policy.auditEnabled && wasAuditEnabled) {
      // Auditing was just turned off: recordAudit would skip, so persist directly.
      persistAudit('settings_changed', 'policy settings changed', metadata);
    } else {
      recordAudit('settings_changed', 'policy settings changed', metadata);
    }
  }
  const conflicts = findShortcutConflicts(settings);
  if (conflicts.length) {
    log.warn('shortcut conflicts detected', { conflicts });
  }
  return settings;
}

/**
 * The instruction of the last polish, so a failed one can be retried.
 *
 * The Status bar's Retry used to start a new dictation instead of re-running
 * the polish that had failed.
 */
let lastPolishInstruction: string | null = null;

/** Run a Command Mode / Polish transform and reflect its phases on the status bar. */
function runPolish(instruction: string, trigger: DictationTrigger = 'hotkey'): void {
  sendFlowBarEvent({ type: 'polish', phase: 'start' });
  void controller
    .transformSelection(instruction, trigger)
    .then((result) => {
      if (result.error) sendFlowBarEvent({ type: 'polish', phase: 'failed' });
      else sendFlowBarEvent({ type: 'polish', phase: result.applied ? 'applied' : 'none' });
    })
    .catch((err: unknown) => {
      log.warn('polish failed', { message: (err as Error).message });
      sendFlowBarEvent({ type: 'polish', phase: 'failed' });
    });
}

/**
 * Enter or leave standby.
 *
 * While on, every dictation trigger is ignored: the helper/Electron hotkeys,
 * the tray button and the status bar all funnel into the controller, whose start
 * path refuses. The standby shortcut always fires, so the user can always get
 * back out.
 */
function toggleStandby(): void {
  const next = !settings.standby;
  // A user reaching for standby mid-recording wants the mic closed now: finish
  // the session rather than leaving it hot behind the paused UI.
  if (next && controller.isActive) void controller.stop();
  setSettings({ standby: next });
  notify({
    kind: 'info',
    title: next ? 'Standby on' : 'Standby off',
    detail: next
      ? 'Dictation is paused. Press your standby shortcut or use the tray menu to resume.'
      : 'Dictation shortcuts are active again.',
  });
}

const shortcutHandlers = {
  onToggle: () => void controller.toggle('hotkey'),
  onCancel: () => controller.cancel(),
  onStandby: () => toggleStandby(),
  onCommand: () => runPolish(QUICK_ACTIONS.fixGrammar),
  onMeeting: () => void toggleMeeting(),
  onUndo: () => void undoLastPaste(),
  onPasteLast: () => void pasteLastTranscript(),
  onCopyLast: () => copyLastTranscript(),
};

function sendToWindow(win: ReturnType<typeof createHubWindow> | null, update: DictationUpdate): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(CH.dictationUpdate, update);
}

/** Send a command to the hidden recorder window, guarding a destroyed window. */
function sendToRecorder(command: RecorderCommand): void {
  if (!recorderWindow || recorderWindow.isDestroyed() || recorderWindow.webContents.isDestroyed()) return;
  if (command.type === 'start') {
    // A new capture is a new session: nothing from an older one may leak in.
    activeRecorderSession = command.session;
    recorderChunks.clear();
  } else if (command.type === 'cancel') {
    clearRecorderAudio();
  }
  recorderWindow.webContents.send(CH.recorderCommand, command);
}

/** Drop recorder audio held for one session, or for every session. */
function clearRecorderAudio(session?: number): void {
  if (session === undefined) {
    recorderChunks.clear();
    activeRecorderSession = null;
    return;
  }
  recorderChunks.delete(session);
  if (activeRecorderSession === session) activeRecorderSession = null;
}

/**
 * Take the ordered chunks of one session.
 *
 * The chunks are handed to the ASR client as blocks; it encodes them straight
 * into the WAV body, so main never allocates the joined utterance array (4
 * bytes per sample, i.e. 19 MB for the five-minute cap). The map entry is
 * released here and the blocks are dropped once the transcription returns.
 */
function takeRecorderChunks(session: number): { chunks: Float32Array[]; rate: number } | null {
  const held = recorderChunks.get(session);
  if (!held || held.chunks.length === 0) return null;
  recorderChunks.delete(session);
  return { chunks: held.chunks, rate: held.rate };
}

/**
 * Update the recorder readiness flag. A ready recorder immediately receives
 * the start command that was queued while it was unavailable.
 */
function setRecorderReady(ready: boolean): void {
  recorderReady = ready;
  if (!ready) return;
  const pending = pendingRecorderStart;
  if (!pending) return;
  pendingRecorderStart = null;
  sendToRecorder({ type: 'start', deviceId: pending.deviceId, session: pending.session });
}

function emitUpdate(update: DictationUpdate): void {
  // Remember the last successful dictation for undo / paste-last / copy-last.
  if (update.status === 'idle' && update.text) lastTranscript = update.text;
  if (update.outcome === 'blocked') {
    recordAudit('dictation_blocked', update.error ?? 'Blocked by policy', { app: update.activeApp ?? null });
  }
  if (update.status === 'idle' && update.text && update.outcome !== 'blocked') {
    runAutomations({ trigger: 'dictation_completed', text: update.text, app: update.activeApp ?? null });
  }
  sendToWindow(hubWindow, update);

  if (settings.dictationInPlace) {
    // Dictation-in-place: mirror into the near-caret overlay and keep the
    // status bar out of the way.
    updateOverlay(update);
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }
    statusWindow?.hide();
  } else {
    sendToWindow(statusWindow, update);
    if (update.status === 'listening') {
      // The bar never steals focus: it is shown inactive and click-through until
      // the pointer opts it in (see setStatusInteractive).
      showStatus();
    } else if (update.status === 'processing') {
      // Keep the bar visible during processing, but arm a fallback hide so a hung
      // pipeline cannot pin it on screen forever.
      showStatus();
      scheduleStatusHide(20000);
    } else {
      // Idle/error/dismissed: hide shortly after the outcome is shown.
      scheduleStatusHide();
    }
  }

  if (update.status === 'idle') {
    // Only reap when genuinely idle: on `error`/`dismissed` a provider may still
    // be mid-transcribe and must not be disposed.
    reapProviders();
  }
}

function showStatus(): void {
  if (Date.now() < flowBarHiddenUntil) return;
  if (statusHideTimer) {
    clearTimeout(statusHideTimer);
    statusHideTimer = null;
  }
  statusWindow?.showInactive();
}

function hideStatus(): void {
  // Always return the panel to click-through when it goes away.
  setStatusInteractive(statusWindow, false);
  statusWindow?.hide();
}

function scheduleStatusHide(delayMs = 4000): void {
  if (statusHideTimer) clearTimeout(statusHideTimer);
  statusHideTimer = setTimeout(() => hideStatus(), delayMs);
}

/** Push a transient Status bar event (polish/reminder/completion) to the pill. */
function sendFlowBarEvent(event: FlowBarHostEvent): void {
  if (!statusWindow || statusWindow.isDestroyed() || statusWindow.webContents.isDestroyed()) return;
  if (Date.now() < flowBarHiddenUntil) return;
  statusWindow.webContents.send(CH.flowBarEvent, event);
  showStatus();
  if (event.type === 'hotkey-reminder') scheduleStatusHide(8000);
}

/**
 * Forward the live capture level to the status bar.
 *
 * It arrives about thirty times a second while the mic is open, so it goes
 * straight to the renderer: showing the bar again for every sample would be
 * pointless work.
 */
function sendFlowBarLevel(rms: number): void {
  if (settings?.dictationInPlace) return;
  if (!statusWindow || statusWindow.isDestroyed() || statusWindow.webContents.isDestroyed()) return;
  if (!statusWindow.isVisible() || Date.now() < flowBarHiddenUntil) return;
  statusWindow.webContents.send(CH.flowBarEvent, { type: 'level', rms } satisfies FlowBarHostEvent);
}

// ---------------------------------------------------------------------------
// Secondary surfaces (overlay / contextMenu / feature_tour / accessibility_drop)
// ---------------------------------------------------------------------------

/** Route a host event to the renderer that owns it. */
function sendSurface(event: SurfaceEvent): void {
  const target =
    event.target === 'overlay'
      ? overlayWindow
      : event.target === 'menu'
        ? contextMenuWindow
        : event.target === 'tour'
          ? tourWindow
          : a11yWindow;
  if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
  target.webContents.send(CH.surfaceEvent, event);
}

/**
 * Send a surface payload once the target renderer can receive it.
 *
 * The tour and the helper widget are created on first use now (finding M1), so
 * the first payload would race the renderer's mount effect that subscribes to
 * the channel. A window that is already loaded is addressed immediately (the
 * pre-laziness behaviour); one that is still loading is addressed after
 * `did-finish-load` plus a macrotask, when the mount effects have run.
 */
const pendingSurfaceReady = new WeakMap<WebContents, { event: SurfaceEvent; after?: () => void }>();

function sendSurfaceWhenReady(target: BrowserWindow, event: SurfaceEvent, after?: () => void): void {
  const contents = target.webContents;
  if (!contents.isLoading()) {
    if (target.isDestroyed() || contents.isDestroyed()) return;
    contents.send(CH.surfaceEvent, event);
    after?.();
    return;
  }
  const alreadyHooked = pendingSurfaceReady.has(contents);
  pendingSurfaceReady.set(contents, { event, after });
  if (!alreadyHooked) {
    contents.once('did-finish-load', () => {
      // A short delay after the load event: it lets the renderer's mount effects
      // register the channel listener (React runs them after the first commit).
      setTimeout(() => {
        const queued = pendingSurfaceReady.get(contents);
        pendingSurfaceReady.delete(contents);
        if (!queued || target.isDestroyed() || contents.isDestroyed()) return;
        contents.send(CH.surfaceEvent, queued.event);
        queued.after?.();
      }, 50);
    });
  }
}

// --- Overlay (dictation in place) ---

let overlayPopo = false;
let overlayAnchor: { x: number; y: number; width: number; height: number } | null = null;

function clearOverlayHideTimer(): void {
  if (overlayHideTimer) {
    clearTimeout(overlayHideTimer);
    overlayHideTimer = null;
  }
}

function showOverlay(payload: OverlayPayload): void {
  if (!overlayWindow) return;
  positionOverlayWindow(overlayWindow, payload.anchor);
  sendSurface({ target: 'overlay', payload });
  if (payload.visible) {
    overlayWindow.showInactive();
    // The screen dimmer is only used for locked (popo) dictation. It dims the
    // whole screen: there is no cut-out around the field. Created on first use
    // rather than at boot (finding M1).
    if (payload.popo) {
      if (!dimmerWindow || dimmerWindow.isDestroyed()) dimmerWindow = createDimmerWindow();
      moveWindowToDisplay(dimmerWindow, payload.anchor ?? screen.getCursorScreenPoint());
      dimmerWindow.showInactive();
    } else {
      dimmerWindow?.hide();
    }
  } else {
    overlayWindow.hide();
    dimmerWindow?.hide();
    // A hidden overlay must never keep the clicks for itself.
    setSurfaceInteractive(overlayWindow, false);
  }
}

function hideOverlay(): void {
  clearOverlayHideTimer();
  // A finished session leaves no lock behind: the next dictation starts
  // unlocked.
  overlayPopo = false;
  showOverlay({ visible: false, state: 'resting', label: 'Ready', text: null, popo: false, anchor: null });
}

/**
 * The overlay's own view of the dictation.
 *
 * The overlay projects the same state machine as the status bar, so the label
 * and the auto-dismiss timing come from the core instead of a second set of
 * literals that could drift.
 */
let overlayModel: FlowBarModel = initialFlowBarModel();
let overlayState: FlowBarState = 'resting';
let overlayLabel = 'Ready';
let overlayText: string | null = null;
/** The recorder's input level, 0..1: what the overlay's waveform shows. */
let overlayLevel = 0;

/** The payload the overlay is showing right now. */
function overlayPayload(visible: boolean): OverlayPayload {
  return {
    visible,
    state: overlayState,
    label: overlayLabel,
    text: overlayText,
    popo: overlayPopo,
    anchor: overlayAnchor,
    level: overlayLevel,
  };
}

/** Refresh the caret anchor from the helper, then reposition the overlay. */
async function refreshOverlayAnchor(): Promise<void> {
  if (!helper?.isAvailable()) {
    overlayAnchor = null;
    return;
  }
  try {
    const box = await helper.getTextBoxInfo();
    // The caret is the insertion point; the element rect is the whole field.
    // The caret is preferred, and the field rect is the fallback.
    overlayAnchor = box?.caretRect ?? box?.rect ?? null;
    if (!overlayAnchor) return;
    if (dictationInPlaceVisible()) {
      showOverlay(overlayPayload(true));
    }
  } catch {
    overlayAnchor = null;
  }
}

function dictationInPlaceVisible(): boolean {
  return Boolean(settings.dictationInPlace && overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible());
}

function updateOverlay(update: DictationUpdate): void {
  // The lock is a property of the running dictation, not a sticky flag: it
  // follows the trigger the controller reports, and it is cleared with the
  // session (see hideOverlay).
  overlayPopo = update.trigger === 'popo';
  overlayModel = applyFlowBarDictation(overlayModel, toFlowBarDictation(update));
  const view = computeFlowBarView(overlayModel);
  overlayState = view.state;
  overlayLabel = view.label;
  if (update.status === 'listening') {
    overlayText = null;
    clearOverlayHideTimer();
    showOverlay(overlayPayload(true));
    void refreshOverlayAnchor();
  } else if (update.status === 'processing' || update.status === 'stopping') {
    overlayText = null;
    clearOverlayHideTimer();
    showOverlay(overlayPayload(true));
    void refreshOverlayAnchor();
  } else if (update.status === 'error') {
    overlayText = update.error ?? 'Something went wrong';
    showOverlay(overlayPayload(true));
    clearOverlayHideTimer();
    // The timing comes from the core table, so the overlay and the status bar
    // hide the same state after the same time.
    const delay = view.autoDismissMs ?? 8000;
    overlayHideTimer = setTimeout(() => hideOverlay(), delay);
  } else if (update.status === 'dismissed') {
    hideOverlay();
  } else if (update.status === 'idle') {
    if (update.text) {
      overlayText = update.text;
      showOverlay({
        ...overlayPayload(true),
        copiedToClipboard: update.copiedToClipboard,
      });
      clearOverlayHideTimer();
      const delay = view.autoDismissMs ?? 4000;
      overlayHideTimer = setTimeout(() => hideOverlay(), delay);
      void refreshOverlayAnchor();
    } else {
      hideOverlay();
    }
  }
}

// --- Context menu (selection actions) ---

/**
 * The current selection, read without disturbing the clipboard.
 *
 * The helper can read the selected text through UI Automation, which costs
 * nothing and does not interrupt the app the user is typing in. When the
 * helper is not there the answer is unknown: reading it the old way means
 * sending a real Ctrl+C into the focused app, which must not happen just
 * because a menu opened. Returns null when the answer is unknown.
 */
async function readSelectionQuietly(): Promise<string | null> {
  if (!helper?.isAvailable()) return null;
  try {
    const box = await helper.getTextBoxInfo();
    return box?.selectedText ?? null;
  } catch (err) {
    log.debug('helper selection read failed; the selection is unknown', {
      message: (err as Error).message,
    });
    return null;
  }
}

const SELECTION_ACTIONS: Array<{ id: string; label: string; labelKey: string; instruction: string }> = [
  { id: 'polish.fix', label: 'Fix grammar & spelling', labelKey: 'menu.fixGrammar', instruction: QUICK_ACTIONS.fixGrammar },
  { id: 'polish.shorten', label: 'Make shorter', labelKey: 'menu.makeShorter', instruction: QUICK_ACTIONS.shorten },
  { id: 'polish.expand', label: 'Make longer', labelKey: 'menu.makeLonger', instruction: QUICK_ACTIONS.expand },
  { id: 'polish.professional', label: 'More professional', labelKey: 'menu.moreProfessional', instruction: QUICK_ACTIONS.formal },
  { id: 'polish.casual', label: 'More casual', labelKey: 'menu.moreCasual', instruction: QUICK_ACTIONS.friendly },
];

function buildSelectionMenu(hasSelection: boolean | null): MenuItemSpec[] {
  const items: MenuItemSpec[] = [{ id: 'h.polish', label: 'Polish', labelKey: 'menu.polish', kind: 'header' }];
  for (const a of SELECTION_ACTIONS) {
    items.push({ id: a.id, label: a.label, labelKey: a.labelKey, disabled: hasSelection === false });
  }
  items.push({ id: 'sep.transforms', label: '', kind: 'separator' });
  items.push({ id: 'h.transforms', label: 'Transforms', labelKey: 'menu.transforms', kind: 'header' });
  let styles: ReturnType<typeof db.listStyles> = [];
  try {
    styles = db.listStyles();
  } catch {
    styles = [];
  }
  if (styles.length === 0) {
    items.push({
      id: 'transforms.none',
      label: 'No transforms yet',
      labelKey: 'menu.noTransforms',
      disabled: true,
    });
  } else {
    for (const s of styles) {
      // A style with no instruction has nothing to run: it is listed, but it
      // says so and cannot be picked.
      const empty = !s.prompt.trim();
      items.push({
        id: `transform:${s.id}`,
        label: s.name,
        hint: empty ? 'No prompt' : undefined,
        disabled: hasSelection === false || empty,
      });
    }
  }
  items.push({ id: 'sep.app', label: '', kind: 'separator' });
  items.push({ id: 'app.open', label: 'Open whispergod…', labelKey: 'menu.openApp' });
  return items;
}

  async function openContextMenuAt(at?: { x: number; y: number }): Promise<void> {
  if (!contextMenuWindow || contextMenuWindow.isDestroyed()) return;
  const point = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? at : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const x = Math.min(Math.max(point.x - display.bounds.x, 8), Math.max(8, display.bounds.width - 240));
  const y = Math.min(Math.max(point.y - display.bounds.y, 8), Math.max(8, display.bounds.height - 48));
  // Opening the menu must not interrupt the app the user is in: the old
  // selection read sent a real Ctrl+C into the focused app and churned the
  // clipboard, just to grey out a few rows. The helper can read the
  // selection without touching either; without the helper the answer stays
  // unknown and the selection is read when an action is actually picked.
  const selected = await readSelectionQuietly();
  const hasSelection = selected === null ? null : selected.trim().length > 0;
  // The selection read is async; the window may have closed in the meantime.
  if (!contextMenuWindow || contextMenuWindow.isDestroyed()) return;
  moveWindowToDisplay(contextMenuWindow, point);
  sendSurface({ target: 'menu', payload: { x, y, items: buildSelectionMenu(hasSelection), hasSelection } });
  contextMenuWindow.showInactive();
  // The menu window is deliberately not focusable, so it never receives the
  // keydown its renderer listens for. Capture Escape globally while it is
  // open, the way a native context menu does.
  trapContextMenuEscape();
}

function hideContextMenu(): void {
  releaseContextMenuEscape();
  // The menu must not keep the clicks once it is gone.
  setSurfaceInteractive(contextMenuWindow, false);
  contextMenuWindow?.hide();
}

/**
 * Capture Escape while the selection menu is open.
 *
 * The menu window does not take focus (the user is typing in another app), so
 * its renderer never sees the key. A temporary global shortcut closes it
 * instead, and is released as soon as the menu closes.
 */
function trapContextMenuEscape(): void {
  if (contextMenuEscape) return;
  try {
    if (globalShortcut.register('Escape', () => hideContextMenu())) {
      contextMenuEscape = 'Escape';
    }
  } catch {
    // Another app owns Escape: the menu is still dismissible by clicking.
  }
}

function releaseContextMenuEscape(): void {
  if (!contextMenuEscape) return;
  try {
    globalShortcut.unregister(contextMenuEscape);
  } catch {
    /* ignore */
  }
  contextMenuEscape = null;
}

function runContextMenuAction(id: string): void {
  hideContextMenu();
  const action = SELECTION_ACTIONS.find((a) => a.id === id);
  if (action) {
    // The transform came from the status bar's selection menu.
    runPolish(action.instruction, 'flow_bar');
    return;
  }
  if (id.startsWith('transform:')) {
    const styleId = id.slice('transform:'.length);
    const style = db.listStyles().find((s) => s.id === styleId);
    if (style?.prompt.trim()) runPolish(style.prompt, 'flow_bar');
    else if (style) {
      // The style exists but has no prompt of its own. Running a different
      // transformation under its name would be a lie.
      notify({
        kind: 'error',
        title: `“${style.name}” has no prompt.`,
        detail: 'Give it an instruction in Settings → Styles first.',
      });
    }
    else {
      // The style was deleted between opening the menu and clicking it. Say so
      // instead of closing the menu with no visible effect.
      notify({ kind: 'error', title: 'That transform no longer exists.' });
    }
    return;
  }
  if (id === 'app.open') openHub();
}

// --- Guided tour ---

/**
 * How long the tour may stay unacknowledged before the host gives up on it.
 *
 * The renderer acknowledges the payload before the window is shown: a message
 * that arrives before the renderer listens used to leave an invisible,
 * click-blocking, full-screen window with no way to dismiss it.
 */
const TOUR_ACK_TIMEOUT_MS = 4000;
let tourAckTimer: NodeJS.Timeout | null = null;
/** The payload waiting to be acknowledged, so a missed delivery can be retried. */
let pendingTour: { tourId: string; steps: TourPayload['steps'] } | null = null;
let tourAckRetried = false;

function armTourAckTimeout(): void {
  clearTourAckTimer();
  tourAckTimer = setTimeout(() => {
    tourAckTimer = null;
    // A lazily created tour window can miss the first payload while its
    // renderer is still mounting. The window is still hidden (it is shown only
    // on the ack), so resending cannot disturb anything the user has seen.
    if (
      !tourAckRetried &&
      pendingTour &&
      tourWindow &&
      !tourWindow.isDestroyed() &&
      !tourWindow.isVisible()
    ) {
      tourAckRetried = true;
      sendSurface({ target: 'tour', payload: pendingTour });
      armTourAckTimeout();
      return;
    }
    log.warn('the tour never acknowledged its payload; the window stays hidden');
  }, TOUR_ACK_TIMEOUT_MS);
}

function clearTourAckTimer(): void {
  if (tourAckTimer) {
    clearTimeout(tourAckTimer);
    tourAckTimer = null;
  }
}

function startTour(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const p = payload as { tourId?: unknown; steps?: unknown };
  if (typeof p.tourId !== 'string' || !Array.isArray(p.steps)) return;
  const steps = p.steps.filter(
    (s): s is TourPayload['steps'][number] =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as { id?: unknown }).id === 'string' &&
      typeof (s as { title?: unknown }).title === 'string' &&
      typeof (s as { body?: unknown }).body === 'string',
  );
  if (steps.length === 0) return;
  pendingTour = { tourId: p.tourId, steps };
  tourAckRetried = false;
  // Created on first use (finding M1). The payload is delivered once the
  // renderer can receive it, and the window is shown when it acknowledges.
  if (!tourWindow || tourWindow.isDestroyed()) tourWindow = createTourWindow();
  const win = tourWindow;
  // The window covers the whole desktop, so a callout anchored on a second
  // monitor lands in the right place.
  win.setBounds(virtualDesktopBounds());
  sendSurfaceWhenReady(win, { target: 'tour', payload: pendingTour }, armTourAckTimeout);
}

/** Show the tour window: the renderer has the payload and can draw it. */
function showTour(): void {
  if (!tourWindow || tourWindow.isDestroyed()) return;
  clearTourAckTimer();
  // The payload is delivered and acknowledged: no more retries are needed.
  pendingTour = null;
  // Shown without the focus: the tour guides the app the user is working in,
  // and must not take the keyboard away from it.
  tourWindow.showInactive();
  trapTourEscape();
}

/**
 * Capture Escape while the tour is open.
 *
 * The tour window does not hold the focus - that is the point - so its
 * renderer never sees the key. A temporary global shortcut closes it instead,
 * the way a native callout would.
 */
function trapTourEscape(): void {
  if (tourEscape) return;
  try {
    if (globalShortcut.register('Escape', () => hideTour())) {
      tourEscape = 'Escape';
    }
  } catch {
    // Another app owns Escape: the tour is still dismissible with Skip.
  }
}

function releaseTourEscape(): void {
  if (!tourEscape) return;
  try {
    globalShortcut.unregister(tourEscape);
  } catch {
    /* ignore */
  }
  tourEscape = null;
}

function hideTour(): void {
  clearTourAckTimer();
  releaseTourEscape();
  pendingTour = null;
  setSurfaceInteractive(tourWindow, false);
  tourWindow?.hide();
}

/**
 * Perform a tour step's call-to-action.
 *
 * The tour lives in its own window, so opening a settings section or another
 * tab is the host's job.
 */
function performTourAction(action: TourAction): void {
  if (action.kind === 'open-settings') {
    openSettingsSection(action.section ?? 's-general');
    return;
  }
  if (action.kind === 'open-tab') navigateHub(action.tab);
}

// --- Accessibility permission widget ---

/**
 * Wording for the native-helper notice.
 *
 * Windows has no accessibility grant to request: the widget only appears when
 * the native helper is missing or has stopped, so it reports that fact and
 * what the user loses without it rather than promising an opt-in.
 */
function a11yNotice(reason?: string): { title: string; titleKey: string; body: string } {
  const missing = reason === 'helper-not-found';
  const stopped = typeof reason === 'string' && reason.startsWith('exited:');
  const title = missing
    ? 'Native helper not installed'
    : stopped
      ? 'Native helper stopped'
      : 'Native helper unavailable';
  const titleKey = missing
    ? 'a11y.notInstalled'
    : stopped
      ? 'a11y.stopped'
      : 'a11y.title';
  const detail = missing
    ? 'The native helper could not be found.'
    : stopped
      ? 'The native helper stopped running.'
      : 'The native helper is not responding.';
  return {
    title,
    titleKey,
    body: `Without it, whispergod can’t type into other apps, and hold-to-talk degrades to a toggle. ${detail}`,
  };
}

/** How long the accessibility widget stays up before it hides itself. */
const A11Y_AUTO_HIDE_MS = 12_000;
/** How long the widget stays quiet after the user has acted on it. */
const A11Y_SNOOZE_MS = 10 * 60_000;

function showA11y(reason?: string): void {
  // A helper that flaps (it exits, restarts, exits again) must not keep
  // re-pinning the widget in front of the user.
  if (Date.now() < a11ySnoozedUntil) return;
  // Created on first use: only a missing/broken helper ever needs it (M1).
  if (!a11yWindow || a11yWindow.isDestroyed()) a11yWindow = createA11yWindow();
  const win = a11yWindow;
  const notice = a11yNotice(reason);
  const payload = { show: true, title: notice.title, titleKey: notice.titleKey, body: notice.body, reason };
  sendSurfaceWhenReady(win, { target: 'a11y', payload }, () => {
    // Shown only once the copy is on its way: a lazily created window would
    // otherwise flash an empty transparent panel on the helper's first miss.
    positionA11yWindow(win);
    win.showInactive();
    // The widget is informational: it hides itself rather than staying pinned
    // above the user's other apps until they act on it.
    if (a11yHideTimer) clearTimeout(a11yHideTimer);
    a11yHideTimer = setTimeout(() => hideA11y(), A11Y_AUTO_HIDE_MS);
  });
}

function hideA11y(): void {
  if (a11yHideTimer) {
    clearTimeout(a11yHideTimer);
    a11yHideTimer = null;
  }
  // The payload carries the visibility too, so the widget is never showing
  // stale copy behind the host's window hide.
  sendSurface({ target: 'a11y', payload: { show: false } });
  a11yWindow?.hide();
}

/** Hide the widget and remember that the user has already seen it. */
function dismissA11y(): void {
  a11ySnoozedUntil = Date.now() + A11Y_SNOOZE_MS;
  hideA11y();
}

/** Only a window that hosts a secondary surface may send a surface action. */
function isSurfaceSender(wc: WebContents): boolean {
  return (
    (!!overlayWindow && !overlayWindow.isDestroyed() && wc === overlayWindow.webContents) ||
    (!!contextMenuWindow && !contextMenuWindow.isDestroyed() && wc === contextMenuWindow.webContents) ||
    (!!tourWindow && !tourWindow.isDestroyed() && wc === tourWindow.webContents) ||
    (!!a11yWindow && !a11yWindow.isDestroyed() && wc === a11yWindow.webContents)
  );
}

/** Validate an untrusted surface:action payload before it reaches a handler. */
function isSurfaceAction(v: unknown): v is SurfaceAction {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  switch (a.target) {
    case 'overlay':
      if (a.action === 'dismiss') return true;
      return a.action === 'popo' && typeof a.popo === 'boolean';
    case 'menu':
      if (a.action === 'close') return true;
      return a.action === 'run' && typeof a.id === 'string';
    case 'tour':
      return (
        (a.action === 'next' ||
          a.action === 'back' ||
          a.action === 'done' ||
          a.action === 'dismiss' ||
          a.action === 'ready') &&
        typeof a.tourId === 'string'
      );
    case 'a11y':
      return a.action === 'open-settings' || a.action === 'dismiss';
    default:
      return false;
  }
}

/** Dispatch an action sent by a secondary surface. */
function handleSurfaceAction(action: SurfaceAction): void {
  switch (action.target) {
    case 'overlay':
      if (action.action === 'popo') {
        if (action.popo) {
          // Pin the dictation: the mic stays open after the key is released.
          controller.lock();
        } else if (controller.isLocked) {
          // Unpinning ends the dictation: the key that would have stopped it
          // has already been released.
          void controller.stop();
        }
        overlayPopo = action.popo;
        if (overlayWindow?.isVisible()) {
          showOverlay(overlayPayload(true));
        }
      } else {
        hideOverlay();
        if (controller.isBusy) void controller.cancel();
      }
      break;
    case 'menu':
      if (action.action === 'run') runContextMenuAction(action.id);
      else hideContextMenu();
      break;
    case 'tour':
      // Only a finished or dismissed tour closes the surface. A next or a
      // back is progress, and closing on it would end the tour on the first
      // step the user advanced from.
      if (action.action === 'next' || action.action === 'back') break;
      if (action.action === 'ready') {
        showTour();
        break;
      }
      hideTour();
      // A tour taken from the onboarding card finishes the onboarding: the
      // card must not ask for the same four steps again afterwards.
      if (action.action === 'done' && action.tourId === ONBOARDING_TOUR_ID) {
        setSettings({ onboardingDismissed: true });
      }
      if (action.action === 'done' && action.stepAction) performTourAction(action.stepAction);
      break;
    case 'a11y':
      // The helper provides the hold-to-talk hook, so the shortcuts are the
      // section the user can still act on.
      if (action.action === 'open-settings') openSettingsSection('s-shortcuts');
      dismissA11y();
      break;
  }
}

/**
 * Create the hub window and arm its navigation handshake.
 *
 * The renderer asks for its navigation target once it is listening; a reload
 * starts the handshake over, so a target that arrives in between is held.
 */
function createHub(): ReturnType<typeof createHubWindow> {
  const win = createHubWindow();
  win.webContents.on('did-start-loading', () => {
    hubReady = false;
  });
  // Closing the Hub only hides it (the app lives in the tray). A while later
  // the renderer is released unless the user comes back (finding M2). The
  // windows.ts close handler does the hide; this only starts the idle clock.
  win.on('close', () => {
    if (!quitting) scheduleHubDestroy();
  });
  win.on('closed', () => {
    if (hubWindow === win) onHubClosed();
  });
  hubWindow = win;
  return win;
}

/** Cancel the pending destroy of a hidden Hub (the user reopened it). */
function cancelHubDestroy(): void {
  if (hubDestroyTimer) {
    clearTimeout(hubDestroyTimer);
    hubDestroyTimer = null;
  }
}

/** Destroy a Hub that has been closed for a while, releasing its renderer. */
function scheduleHubDestroy(): void {
  cancelHubDestroy();
  hubDestroyTimer = setTimeout(() => {
    hubDestroyTimer = null;
    if (!hubWindow || hubWindow.isDestroyed()) return;
    // `destroy()` skips the `close` handler that would turn this into a hide.
    hubWindow.destroy();
  }, HUB_IDLE_DESTROY_MS);
  hubDestroyTimer.unref?.();
}

/** The Hub's window and the caches that only serve it are gone. */
function onHubClosed(): void {
  cancelHubDestroy();
  hubWindow = null;
  hubReady = false;
  pendingHubNavigation = null;
  releaseChatIndex();
}

/**
 * Put the status bar where the user asked for: the position they dragged it to,
 * or the app's own docked placement.
 */
function applyFlowBarPosition(): void {
  if (!statusWindow || statusWindow.isDestroyed()) return;
  const saved = settings.flowBarPosition;
  if (saved) {
    statusWindow.setPosition(saved.x, saved.y);
    return;
  }
  // The default placement: docked to the left edge, vertically centred.
  const display = screen.getPrimaryDisplay().workArea;
  const size = statusWindow.getSize();
  const height = size[1] ?? 614;
  statusWindow.setPosition(
    Math.round(display.x + 8),
    Math.round(display.y + (display.height - height) / 2),
  );
}

/** Debounce for saving the dragged Status bar position. */
let flowBarPositionTimer: NodeJS.Timeout | null = null;

/** Remember where the user dragged the status bar. */
function rememberFlowBarPosition(): void {
  if (!statusWindow || statusWindow.isDestroyed()) return;
  const position = statusWindow.getPosition();
  const x = position[0] ?? 0;
  const y = position[1] ?? 0;
  if (flowBarPositionTimer) clearTimeout(flowBarPositionTimer);
  flowBarPositionTimer = setTimeout(() => {
    flowBarPositionTimer = null;
    const current = settings.flowBarPosition;
    if (current && current.x === x && current.y === y) return;
    settings = sanitizeSettings({ ...settings, flowBarPosition: { x, y } });
    saveSettings(store, settings);
  }, 400);
}

/**
 * Import dictionary rows from files the user picks.
 *
 * Each row is upserted with the manual source: the user chose it, so it is
 * theirs. A file that cannot be read is reported rather than swallowed, so an
 * import that imports nothing says why.
 */
async function importDictionaryFromFiles(): Promise<{ imported: number; canceled: boolean; failed: string[] }> {
  const result = await dialog.showOpenDialog({
    title: 'Import dictionary',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Dictionary', extensions: ['json', 'csv', 'tsv', 'txt', 'md'] }],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { imported: 0, canceled: true, failed: [] };
  }

  let imported = 0;
  const failed: string[] = [];
  for (const file of result.filePaths) {
    try {
      const stats = statSync(file);
      if (stats.size > MAX_IMPORT_BYTES) {
        failed.push(`${basename(file)}: larger than ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB`);
        continue;
      }
      const rows = parseDictionaryImport(readFileSync(file, 'utf8'), basename(file));
      const now = new Date().toISOString();
      for (const row of rows) {
        db.upsertDictionary({
          id: newId(),
          phrase: row.phrase,
          replacement: row.replacement,
          isSnippet: row.isSnippet,
          isStarred: false,
          manualEntry: true,
          source: 'manual',
          observedSource: null,
          frequencyUsed: 0,
          createdAt: now,
          modifiedAt: now,
        });
        imported += 1;
      }
      if (rows.length === 0) failed.push(`${basename(file)}: no dictionary entries found`);
    } catch (err) {
      failed.push(`${basename(file)}: ${(err as Error).message}`);
    }
  }
  if (imported > 0) {
    recordAudit('dictionary_import', `Imported ${imported} dictionary entr${imported === 1 ? 'y' : 'ies'}`, {
      files: result.filePaths.length,
    });
  }
  return { imported, canceled: false, failed };
}

let hubRevealPending: BrowserWindow | null = null;

function openHub(): void {
  cancelHubDestroy();
  // The hub's renderer subscribes to navigation targets once it has loaded, so
  // a target that arrives before that is held and taken on request.
  const created = !hubWindow || hubWindow.isDestroyed();
  if (created) {
    hubWindow = createHub();
    hubRevealPending = null;
  }
  const win = hubWindow;
  if (!win) return;
  const reveal = (): void => {
    if (hubRevealPending === win) hubRevealPending = null;
    if (quitting || hubWindow !== win || win.isDestroyed()) return;
    win.show();
    win.focus();
  };
  if (win.isVisible()) {
    win.focus();
  } else if (created || win.webContents.isLoading()) {
    // First open: reveal the window on its first paint instead of showing a
    // blank frame while the 7.6k-line app boots (finding M2).
    if (hubRevealPending !== win) {
      hubRevealPending = win;
      win.once('ready-to-show', reveal);
    }
  } else {
    reveal();
  }
  // Opening the hub is the user's entry point to Chat / voice profile, which
  // call the LLM directly and previously never warmed it. Warm while they read
  // the UI so their first message is not a cold load.
  noteModelUse();
  void warmProviders('hub-open');
}

// ---------------------------------------------------------------------------
// Status bar menu + learned corrections
// ---------------------------------------------------------------------------

/** Pop a native menu from the status bar: language, style, hide, open hub. */
function showFlowBarMenu(): void {
  if (!statusWindow) return;
  const languageItems: MenuItemConstructorOptions[] = DICTATION_LANGUAGES.map((l) => ({
    label: l.label,
    type: 'radio',
    checked: settings.asr.language === l.code,
    click: () => setSettings({ asr: { ...settings.asr, language: l.code } }),
  }));
  const styles = db.listStyles();
  // With no explicit selection, the `isDefault` style is the effective one.
  const effectiveStyleId = settings.formatting.styleId ?? styles.find((s) => s.isDefault)?.id ?? null;
  const styleItems: MenuItemConstructorOptions[] = [
    {
      // "None" means "no style of its own": the style marked as the default
      // applies, exactly as the hub's Styles page says.
      label: 'None (use the default style)',
      type: 'radio',
      checked: effectiveStyleId === null,
      click: () => setSettings({ formatting: { ...settings.formatting, styleId: null } }),
    },
    ...styles.map((s) => ({
      label: s.name,
      type: 'radio' as const,
      checked: effectiveStyleId === s.id,
      click: () => setSettings({ formatting: { ...settings.formatting, styleId: s.id } }),
    })),
  ];
  const template: MenuItemConstructorOptions[] = [
    { label: 'Languages', submenu: languageItems },
    { label: 'Style', submenu: styleItems },
    { type: 'separator' },
    {
      label: 'Dictation in place',
      type: 'checkbox',
      checked: settings.dictationInPlace,
      click: (item) => setSettings({ dictationInPlace: item.checked }),
    },
    { label: 'Selection actions…', click: () => void openContextMenuAt() },
    { type: 'separator' },
    { label: 'Microphone…', click: () => openHub() },
    {
      label: 'Hide for 1 hour',
      click: () => {
        flowBarHiddenUntil = Date.now() + 3_600_000;
        statusWindow?.hide();
      },
    },
    { type: 'separator' },
    { label: 'Open whispergod', click: () => openHub() },
    { label: 'Settings', click: () => openHub() },
  ];
  const menu = Menu.buildFromTemplate(template);
  // The Status bar never holds the keyboard focus (the helper pastes into
  // whatever is focused, so a focused Status bar would swallow the transcript).
  // The native menu needs it for as long as it is open, and gives it back.
  setStatusFocusable(statusWindow, true);
  menu.on('menu-will-close', () => setStatusFocusable(statusWindow, false));
  menu.popup({ window: statusWindow });
}

/** Max corrected-text length accepted from the renderer. */
const MAX_CORRECTED_TEXT = 20_000;
/** Budget for the learn-gate decision call (runs off the paste path). */
const DECISION_TIMEOUT_MS = 10_000;

/**
 * Persist a corrected transcript and learn dictionary entries from the edit.
 *
 * Candidate extraction is deterministic; when the decision layer is enabled the
 * candidates are gated by the decision provider, otherwise (or on failure) the
 * filtered heuristic is used. Returns the learned pairs.
 */
async function correctHistory(id: unknown, correctedText: unknown): Promise<LearnedPair[]> {
  if (typeof id !== 'string' || id.trim() === '') return [];
  if (typeof correctedText !== 'string') return [];
  const corrected = correctedText.slice(0, MAX_CORRECTED_TEXT);
  if (!corrected.trim()) return [];
  const row = db.getHistory(id);
  if (!row) return [];
  // Diff against the last saved edit when present, else the formatted text.
  const original = row.editedText ?? row.formattedText;
  const dictionary = selectDictionary(db.listDictionary());
  const provider = settings.decisions.enabled ? decisionProvider() : undefined;
  const result = await learn({
    dictated: original,
    edited: corrected,
    dictionary,
    provider,
    threshold: settings.decisions.learnThreshold,
    app: row.app ?? undefined,
    // The row already carries the language the dictation was resolved to, so
    // the stopword list matches the text. The raw configured value is often
    // 'auto', which would always select the English list.
    language: row.language ?? settings.asr.language,
    timeoutMs: DECISION_TIMEOUT_MS,
  });
  if (result.source === 'gate-fallback') {
    log.warn('learn gate failed; used heuristic fallback', { learned: result.pairs.length });
  }
  const persisted = persistLearnedPairs(
    db,
    result.pairs,
    (detail, metadata) => recordAudit('dictionary_upsert', detail, metadata),
    { app: row.app, language: row.language ?? settings.asr.language },
  );
  if (persisted.created.length > 0 || persisted.updated.length > 0) {
    broadcastDictionaryChanged();
  }
  db.updateHistoryEditedText(id, corrected);
  return result.pairs;
}

/** Build the decision provider, or undefined when it cannot be constructed. */
function decisionProvider(): DecisionProvider | undefined {
  try {
    return createDecisionProvider(settings.decisions);
  } catch (err) {
    log.warn('decisions provider unavailable', { message: (err as Error).message });
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Meetings / Notetaker
// ---------------------------------------------------------------------------

/** Send a command to the meeting window, queueing until it signals `ready`. */
function sendMeetingCommand(cmd: MeetingCommand): void {
  if (!meetingReady) {
    pendingMeetingCommands.push(cmd);
    return;
  }
  if (!meetingWindow || meetingWindow.isDestroyed() || meetingWindow.webContents.isDestroyed()) return;
  meetingWindow.webContents.send(CH.meetingCommand, cmd);
}

/** The Notetaker: created on first use, like the other feature windows (M1). */
function openMeetingWindow(id?: string): void {
  if (!meetingWindow || meetingWindow.isDestroyed()) meetingWindow = createMeetingWindow();
  meetingWindow.show();
  meetingWindow.focus();
  if (id) sendMeetingCommand({ type: 'load', meetingId: id });
}

function emitMeetingUpdate(update: MeetingUpdate): void {
  // Meeting completion is signalled by the finalize path as `kind: 'done'`.
  // `kind: 'state'` (rename/setNotes/setFolder) must never fire automations.
  if (
    update.kind === 'done' &&
    update.status === 'done' &&
    update.meeting &&
    !automationsFired.has(update.meeting.id)
  ) {
    rememberAutomationFired(update.meeting.id);
    runAutomations({
      trigger: 'meeting_completed',
      text: update.meeting.summary || update.meeting.transcript || '',
      meetingId: update.meeting.id,
      title: update.meeting.title,
    });
  }
  // The Notetaker window owns the meeting object (transcript, summary, notes).
  // The Hub only uses `kind`/`meetingId`/`segment`/`status` and then re-reads
  // its list projections, so sending it the full `Meeting` copied up to ~100 kB
  // of transcript into a renderer that never read it — on every notes autosave
  // (debounced at 500 ms), rename, folder move and state emission.
  const { meeting: _meeting, ...hubUpdate } = update;
  const send = (win: BrowserWindow | null, payload: MeetingUpdate): void => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(CH.meetingUpdate, payload);
    }
  };
  send(meetingWindow, update);
  send(hubWindow, (update.meeting ? hubUpdate : update) as MeetingUpdate);
}

function handleMeetingEvent(event: MeetingEvent): void {
  switch (event.type) {
    case 'ready': {
      meetingReady = true;
      log.info('meeting window ready');
      // Replay commands queued while the window was still warming up.
      for (const cmd of pendingMeetingCommands.splice(0, pendingMeetingCommands.length)) {
        if (meetingWindow && !meetingWindow.isDestroyed() && !meetingWindow.webContents.isDestroyed()) {
          meetingWindow.webContents.send(CH.meetingCommand, cmd);
        }
      }
      // The window is created on first use now, so a state change emitted while
      // its renderer was still booting can have been dropped. Replaying the
      // active meeting is a no-op for an idle window and cheap for a recording.
      const active = meetings.activeMeeting();
      if (active && meetingWindow && !meetingWindow.isDestroyed() && !meetingWindow.webContents.isDestroyed()) {
        meetingWindow.webContents.send(CH.meetingUpdate, {
          kind: 'state',
          meetingId: active.id,
          status: active.status,
          meeting: active,
        } satisfies MeetingUpdate);
      }
      break;
    }
    case 'chunk':
      meetings.onChunk(event.samples, event.sampleRate, event.atMs, event.source);
      break;
    case 'stopped':
      meetings.onCaptureStopped();
      break;
    case 'capture-sources':
      // The renderer reports whether the system-audio channel exists: without
      // it the transcript cannot tell the other people in the room apart.
      meetings.setSystemAudioAvailable(event.system);
      break;
    case 'error':
      log.error('meeting capture error', { message: event.message });
      meetings.failCapture(event.message);
      break;
  }
}

/** Toggle a Notetaker recording (used by the meeting hotkey and the tray). */
async function toggleMeeting(): Promise<void> {
  if (meetings.isRecording) {
    await meetings.stop();
    return;
  }
  // Ignore the toggle while a meeting is still draining; it is not recording yet.
  if (meetings.isBusy) return;
  // The Notetaker is a local feature with one tier: there is nothing to be
  // entitled to, so it always starts.
  openMeetingWindow();
  // The meeting summary/refine kick in at stop time; warm while recording so the
  // first LLM call is not a cold load.
  noteModelUse();
  void warmProviders('meeting');
  await meetings.start();
}

/** Production CSP; skipped in dev so HMR / the Vite websocket keep working. */
function applyCsp(): void {
  if (!app.isPackaged) return;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          // `file:` is required for the renderer's own packaged assets: a
          // file:// document does not reliably match `'self'` for sub-resources.
          "default-src 'self' file:; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: file:; connect-src 'self' http: https:",
        ],
      },
    });
  });
}

/** Validate an untrusted recorder:event payload before it reaches the controller. */
function isRecorderEvent(v: unknown): v is RecorderEvent {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  switch (e.type) {
    case 'ready':
      return true;
    case 'level':
      return Number.isFinite(e.rms);
    case 'error':
      return typeof e.message === 'string' && Number.isFinite(e.session);
    case 'chunk':
      // The streamed audio of a session: ~1 s of mono float samples (A1/M9).
      return (
        e.samples instanceof Float32Array &&
        typeof e.sampleRate === 'number' &&
        Number.isFinite(e.sampleRate) &&
        e.sampleRate > 0 &&
        Number.isFinite(e.session)
      );
    case 'result':
      return (
        e.samples instanceof Float32Array &&
        Number.isFinite(e.sampleRate) &&
        Number.isFinite(e.session)
      );
    default:
      return false;
  }
}

/** Validate an untrusted meeting:event payload before it reaches the controller. */
function isMeetingEvent(v: unknown): v is MeetingEvent {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  switch (e.type) {
    case 'ready':
    case 'stopped':
      return true;
    case 'chunk':
      return (
        e.samples instanceof Float32Array &&
        Number.isFinite(e.sampleRate) &&
        Number.isFinite(e.atMs) &&
        (e.source === 'mic' || e.source === 'system')
      );
    case 'capture-sources':
      return typeof e.system === 'boolean';
    case 'error':
      return typeof e.message === 'string';
    default:
      return false;
  }
}

function handleRecorderEvent(event: RecorderEvent): void {
  switch (event.type) {
    case 'ready': {
      recorderHandshake = true;
      setRecorderReady(true);
      log.info('recorder ready');
      break;
    }
    case 'chunk': {
      // A chunk from a superseded session must never be accumulated.
      if (event.session !== activeRecorderSession) return;
      const held = recorderChunks.get(event.session);
      if (held) held.chunks.push(event.samples);
      else recorderChunks.set(event.session, { rate: event.sampleRate, chunks: [event.samples] });
      controller.onRecorderChunk(event.samples, event.sampleRate, event.session);
      break;
    }
    case 'result': {
      // The renderer streams the audio as `chunk`s and sends an empty
      // `samples` here; the blocks reach the ASR client unjoined. A legacy
      // non-streamed result (samples present, no chunks) still works.
      const taken = takeRecorderChunks(event.session);
      const sampleRate = Number.isFinite(event.sampleRate) ? event.sampleRate : (taken?.rate ?? 0);
      activeRecorderSession = null;
      void controller.onRecorderResult(event.samples, sampleRate, event.session, taken?.chunks);
      break;
    }
    case 'error':
      clearRecorderAudio(event.session);
      log.error('recorder error', { message: event.message, session: event.session });
      controller.failRecorder(event.message, event.session);
      break;
    case 'level':
      // The live capture level drives the status bar's waveform.
      sendFlowBarLevel(event.rms);
      // The recorder's input level drives the overlay's waveform.
      overlayLevel = levelFromRms(event.rms);
      if (overlayWindow?.isVisible() && overlayState === 'active_ptt') {
        sendSurface({ target: 'overlay', payload: overlayPayload(true) });
      }
      break;
  }
}

/**
 * The recorder page (re)loaded. Its `ready` handshake arrives while the page
 * boots, so readiness is (re)established here once that handshake is in.
 */
function handleRecorderPageLoad(): void {
  // A reload discards the capture that was in flight.
  clearRecorderAudio();
  if (!recorderHandshake) {
    log.warn('recorder page loaded without a handshake');
    return;
  }
  setRecorderReady(true);
}

/**
 * The recorder renderer crashed or stopped responding. The readiness flag has
 * to be cleared so no command is sent into a dead webContents, and the
 * in-flight dictation must fail fast with a clear reason instead of hanging
 * until the completion watchdog fires.
 */
function handleRecorderUnavailable(reason: string): void {
  recorderHandshake = false;
  setRecorderReady(false);
  pendingRecorderStart = null;
  clearRecorderAudio();
  log.error('recorder renderer unavailable', { reason });
  controller.failRecorderGone(`The recorder stopped unexpectedly (${reason}). Please try again.`);
}

async function bootstrap(): Promise<void> {
  // Give the app its own Windows taskbar identity so it does not inherit the
  // Electron/dev icon (and matches the packaged appId).
  app.setAppUserModelId('com.whispergod.desktop');
  // Load a local .env first so secrets (e.g. OPENROUTER_API_KEY) are available
  // before any provider is created. Real env vars still win over the file.
  const dotEnvPath = loadDotEnv([
    join(process.cwd(), '.env'),
    join(app.getAppPath(), '.env'),
    join(app.getAppPath(), '..', '..', '.env'),
  ]);
  if (dotEnvPath) log.info('loaded environment file', { path: dotEnvPath });
  store = JsonKvStore.inUserData(app.getPath('userData'));
  settings = loadSettings(store);
  // Persist the sanitised settings once at boot, so a config file written by an
  // earlier build does not keep carrying keys this build no longer has (a
  // plan, an org, a BAA record).
  saveSettings(store, settings);
  db = new Db(join(app.getPath('userData'), 'whispergod.sqlite'));
  seedStarterStyles();
  // Retention: opt-in pruning of the tables (and meeting audio) that otherwise
  // grow forever. A no-op at the default `retentionDays = 0` (D3).
  pruneOldData(join(app.getPath('userData'), 'meetings'));

  // The Screen Lens: a question about what is on the screen.
  lensService = new LensService({
    db,
    getLlm,
    captureFocus: () => captureFocus(),
    lastForeignFocus: () => lastForeignFocus,
    log,
  });

  // A read-only calendar subscription: an .ics feed the user points at.
  calendarService = new CalendarService({
    db,
    getSettings: () => settings.calendar,
    getLlm,
    log,
    onPreread: (event, preread) => {
      notify({
        kind: 'info',
        title: `Coming up: ${event.title}`,
        detail: preread.summary,
      });
    },
  });
  // Read the feed once the app is up, then on the refresh timer.
  calendarService.start();

  const state = new DictationStateMachine();
  controller = new DictationController({
    state,
    db,
    getSettings,
    getAsr,
    getLlm,
    runCleanupTagger: async ({ text, removeFillers, punctuate }) => {
      if (!helper?.isAvailable()) return { text, applied: false };
      const modelDir = modelManager.cleanupModelDir(DEFAULT_CLEANUP_MODEL_ID);
      if (!modelDir) return { text, applied: false };
      const res = await helper.cleanText({ text, modelDir, removeFillers, punctuate });
      return { text: res.text, applied: res.applied };
    },
    recorder: {
      start: (deviceId, session) => {
        if (!recorderReady) {
          // Queue and retry once the worklet handshake arrives.
          pendingRecorderStart = { deviceId, session };
          return;
        }
        sendToRecorder({ type: 'start', deviceId, session });
      },
      stop: () => {
        pendingRecorderStart = null;
        sendToRecorder({ type: 'stop' });
      },
      cancel: () => {
        pendingRecorderStart = null;
        sendToRecorder({ type: 'cancel' });
      },
    },
    // Dictation never uses textBoxContents/selection; skip the UIA COM call on
    // the dictation hot path (Screen Lens still uses full captureFocus).
    focus: () => captureFocus({ includeTextBox: false }),
    paste: (text, app) => insertText(text, app),
    // Rescue a transcript whose insertion failed, so a dictation is never lost.
    copyToClipboard: (text) => {
      clipboard.writeText(text);
    },
    // A routing rule can send the dictation to the Lens, where the spoken
    // words are a question about the screen.
    openLens: (question) => {
      void openLensWindow()
        .then(() => lensService!.ask(question))
        .catch((err: unknown) => {
          log.warn('lens ask failed', { message: (err as Error).message });
          notify({
            kind: 'error',
            title: 'The Lens could not answer that.',
            detail: (err as Error).message,
          });
        });
    },
    readSelection: captureSelection,
    warm: () => {
      noteModelUse();
      void warmProviders('dictation');
    },
    observe: (paste) => observation?.observe(paste),
    setSystemAudioSuppressed: (suppressed, opts) => {
      if (!helper?.isAvailable()) return;
      const pending = suppressed
        ? helper.suppressSystemAudio({
            excludeApps: opts?.excludeApps,
            // Keep our own renderers unmuted so dictation cues still play.
            excludePids: ownProcessIds(),
          })
        : helper.restoreSystemAudio();
      pending.catch((err: Error) =>
        log.debug('system audio toggle failed', { message: err.message }),
      );
    },
    checkQuota: () => {
      try {
        const q = weeklyWordQuota(settings.limits, db.insights().wordsThisWeek);
        if (q.exceeded) {
          return {
            allowed: false,
            message: `You've used your ${q.limit!.toLocaleString()}-word weekly limit. Raise or remove the limit in Settings.`,
          };
        }
      } catch (err) {
        // Never block dictation because metering failed.
        log.warn('quota check failed; allowing dictation', { message: (err as Error).message });
      }
      return { allowed: true };
    },
    emit: emitUpdate,
    log: log.child('dictation'),
  });

  const meetingsDir = join(app.getPath('userData'), 'meetings');
  meetingsDirPath = meetingsDir;
  meetings = new MeetingController({
    db,
    meetingsDir,
    getSettings,
    getAsr,
    getLlm,
    command: sendMeetingCommand,
    emit: emitMeetingUpdate,
    log: log.child('meeting'),
  });

  const meetingService = {
    start: (micDeviceId?: string): Promise<Meeting> => {
      openMeetingWindow();
      noteModelUse();
      void warmProviders('meeting');
      return meetings.start('', micDeviceId);
    },
    stop: (): Promise<void> => meetings.stop(),
    setMute: (muted: boolean): void => meetings.setMute(muted),
  renameSpeaker: (label: string, name: string): void => meetings.renameSpeaker(label, name),
  // The list projection never reads a transcript: the Hub re-fetches on every
  // meeting event, and reading ~5 MB of text per refresh was the dominant
  // main-thread cost while recording (findings D1, amplified by the event storm).
  search: (query: string, limit?: number): MeetingListItem[] =>
    db.searchMeetingSummaries(query, limit ?? 100),
    active: () => meetings.activeMeeting(),
    list: (limit?: number): MeetingListItem[] => db.listMeetingSummaries(limit ?? 100),
    get: (id: string) => {
      const meeting = db.getMeeting(id);
      return meeting ? { meeting, segments: db.listSegments(id) } : null;
    },
    remove: (id: string) => {
      if (meetings.activeMeeting()?.id === id) {
        throw new Error('Stop the meeting before deleting it.');
      }
      db.deleteMeeting(id);
      // Remove both per-source WAVs (`<id>.mic.wav` + `<id>.system.wav`).
      removeMeetingAudioFiles(meetingsDir, id);
    },
    rename: (id: string, title: string) => {
      db.updateMeeting(id, { title });
      const meeting = db.getMeeting(id);
      if (meeting) emitMeetingUpdate({ kind: 'state', meetingId: id, status: meeting.status, meeting });
    },
    setNotes: (id: string, notes: string) => {
      db.updateMeeting(id, { notes });
      const meeting = db.getMeeting(id);
      if (meeting) emitMeetingUpdate({ kind: 'state', meetingId: id, status: meeting.status, meeting });
    },
    setFolder: (id: string, folderId: string | null) => {
      db.updateMeeting(id, { folderId });
      const meeting = db.getMeeting(id);
      if (meeting) emitMeetingUpdate({ kind: 'state', meetingId: id, status: meeting.status, meeting });
    },
    export: async (id: string): Promise<{ saved: boolean; path?: string }> => {
      const meeting = db.getMeeting(id);
      if (!meeting) return { saved: false };
      const markdown = meetingToMarkdown(meeting, db.listSegments(id));
      const safeName = (meeting.title || 'meeting').replace(/[^\w\- ]+/g, '').trim() || 'meeting';
      const result = await dialog.showSaveDialog({
        defaultPath: `${safeName}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (result.canceled || !result.filePath) return { saved: false };
      writeFileSync(result.filePath, markdown, 'utf8');
      recordAudit('meeting_export', meeting.title || 'Untitled meeting', { id, path: result.filePath });
      return { saved: true, path: result.filePath };
    },
    copy: (id: string) => {
      const meeting = db.getMeeting(id);
      if (meeting) clipboard.writeText(meetingToMarkdown(meeting, db.listSegments(id)));
    },
    open: (id: string) => openMeetingWindow(id),
  };

  const modelManager = new ModelManager(
    (progress) => {
      if (hubWindow && !hubWindow.isDestroyed() && !hubWindow.webContents.isDestroyed()) {
        hubWindow.webContents.send(CH.modelsProgress, progress);
      }
      if (statusWindow && !statusWindow.isDestroyed() && !statusWindow.webContents.isDestroyed()) {
        statusWindow.webContents.send(CH.modelsProgress, progress);
      }
    },
    () => settings.asr.localWhisperCpp.binaryPath,
    () => settings.asr.localSpeechCpp.binaryPath,
  );
  modelManagerRef = modelManager;

  registerIpc({ getSettings, setSettings, helperAvailable: () => helper?.isAvailable() ?? false, db, calendar: calendarService!, controller, openHub, navigateHub, takePendingHubNavigation,
    runAutomation: (id: string) => runAutomationNow(id),
    importDictionary: importDictionaryFromFiles,
    undoLearnedDictionary: (operationId: string) => observation?.undoBatch(operationId) ?? 0,
    lens: {
      open: () => openLensWindow(),
      current: () => lensService!.current(),
      ask: (question: string) => lensService!.ask(question),
      history: (limit?: number) => lensService!.history(limit),
    }, openScratchpad: openScratchpadWindow, refineScratchpad, createTasksFrom, meetings: meetingService, insightsProfile: generateVoiceProfile, chatAsk: askChat, chatRequests: chatAborts, mcpInfo, audit: recordAudit, auditExport, exportData, eraseLocalData, unloadModels, bridgeInfo: () => {
  const info = agentBridge?.info;
  if (!info) return null;
  return { ...info, command: mcpBridgeCommand(info.configPath) };
  }, importMeetings: importMeetingsFromFiles, models: { list: () => modelManager.list(), download: (id) => modelManager.download(id), cancel: (id) => modelManager.cancel(id), remove: (id) => { if (id === DEFAULT_CLEANUP_MODEL_ID) void helper?.unloadCleanup?.().catch(() => undefined); modelManager.remove(id); }, pathFor: (id) => modelManager.pathFor(id), runtimeStatus: () => modelManager.runtimeStatus(), installRuntime: (variant) => modelManager.installRuntime(variant), speechRuntimeStatus: () => modelManager.speechRuntimeStatus(), installSpeechRuntime: () => modelManager.installSpeechRuntime(), }, pickModelFile, helperStatus: () => {
  const status = helper?.status() ?? { available: false, reason: 'helper-not-started' };
  return { available: status.available, reason: status.reason ?? null };
} });
  ipcMain.on(CH.recorderEvent, (e, event: unknown) => {
    if (e.sender !== recorderWindow?.webContents) return;
    if (!isRecorderEvent(event)) return;
    handleRecorderEvent(event);
  });
  ipcMain.on(CH.meetingEvent, (e, event: unknown) => {
    if (e.sender !== meetingWindow?.webContents) return;
    if (!isMeetingEvent(event)) return;
    handleMeetingEvent(event);
  });
  ipcMain.handle(CH.flowBarMenu, () => showFlowBarMenu());
  ipcMain.handle(CH.polishRetry, () => {
    if (!lastPolishInstruction) return false;
    runPolish(lastPolishInstruction);
    return true;
  });
  ipcMain.handle(CH.dictationUndo, () => undoLastPaste());
  // Secondary surfaces (U3).
  ipcMain.on(CH.surfaceAction, (e, action: unknown) => {
    if (!isSurfaceSender(e.sender)) return;
    if (!isSurfaceAction(action)) return;
    handleSurfaceAction(action);
  });
  ipcMain.handle(CH.contextMenuOpen, (_e, at?: { x: number; y: number }) => openContextMenuAt(at));
  ipcMain.handle(CH.tourStart, (_e, payload: TourPayload) => startTour(payload));
  ipcMain.handle(CH.a11yShow, (_e, reason?: string) => showA11y(reason));
  // Only the status bar may opt the transparent status panel into interaction.
  ipcMain.on(CH.flowBarInteractive, (e, interactive: unknown) => {
    if (!statusWindow || statusWindow.isDestroyed()) return;
    if (e.sender !== statusWindow.webContents) return;
    setStatusInteractive(statusWindow, interactive === true);
  });
  // The overlay and the selection menu only take the clicks while the pointer
  // is over their own content, so they never block the app underneath.
  ipcMain.on(CH.surfaceInteractive, (e, payload: unknown) => {
    if (!isSurfaceSender(e.sender)) return;
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { target?: unknown; interactive?: unknown };
    if (p.target !== 'overlay' && p.target !== 'menu' && p.target !== 'tour') return;
    const interactive = p.interactive === true;
    if (p.target === 'overlay') setSurfaceInteractive(overlayWindow, interactive);
    else if (p.target === 'menu') setSurfaceInteractive(contextMenuWindow, interactive);
    else setSurfaceInteractive(tourWindow, interactive);
  });
  ipcMain.handle(CH.historyCorrect, (_e, id: unknown, correctedText: unknown) =>
    correctHistory(id, correctedText),
  );

  // System-audio loopback for meeting capture. A screen source is included so
  // getDisplayMedia({ video: true, audio: true }) resolves on Windows.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const frameUrl = (request as { frame?: { url?: string } }).frame?.url ?? '';
    if (frameUrl && !frameUrl.includes('/meeting/')) {
      log.warn('display-media request denied (unexpected origin)', { frameUrl });
      callback({});
      return;
    }
    let settled = false;
    const respond = (streams: Parameters<typeof callback>[0]): void => {
      if (settled) return;
      settled = true;
      callback(streams);
    };
    desktopCapturer
      // Only the source id is used for the loopback, so no thumbnails: without
      // this Chromium captures a full-resolution bitmap per display and throws
      // it away (M12).
      .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        if (sources.length === 0) {
          respond({});
          return;
        }
        // System-audio loopback is only supported on Windows.
        if (process.platform === 'win32') respond({ video: sources[0], audio: 'loopback' });
        else respond({ video: sources[0] });
      })
      .catch(() => respond({}));
  });

  applyCsp();

  // Only the surfaces on the dictation-latency path are built up-front: the
  // Status bar, the hidden recorder, and the overlay + selection menu (they have
  // to be on screen the instant a dictation starts). The Hub, the Notetaker,
  // the dimmer, the tour and the helper widget are created on first use, which
  // takes five renderers off the idle process count (findings M1/M2).
  statusWindow = createStatusWindow();
  // The Status bar must never hold the keyboard focus: the native helper
  // inserts the transcript into whatever is focused, so a focused Status bar
  // would send the text nowhere.
  setStatusFocusable(statusWindow, false);
  // The user can drag the status bar to where they want it, so the window has
  // to be movable, and the position they chose is remembered.
  statusWindow.setMovable(true);
  statusWindow.on('moved', () => rememberFlowBarPosition());
  applyFlowBarPosition();
  recorderWindow = createRecorderWindow({
    onLoad: () => handleRecorderPageLoad(),
    onUnavailable: (reason) => handleRecorderUnavailable(reason),
  });
  overlayWindow = createOverlayWindow();
  contextMenuWindow = createContextMenuWindow();

  // Native helper: global keyboard hook (hold-to-talk), reliable paste, AX.
  helper = new NativeHelperClient(resolveHelperPath(), log.child('helper'));
  observation = new ObservationCoordinator({
    helper,
    db,
    getSettings,
    getProvider: decisionProvider,
    audit: (detail, metadata) => recordAudit('dictionary_upsert', detail, metadata),
    onDictionaryLearned: ({ operationId, created }) => {
      if (created.length === 0 || !operationId) return;
      notify({
        kind: 'success',
        title: formatLearnedNoticeTitle(created.map((e) => e.phrase)),
        silent: true,
        target: 'status',
        ttlMs: 6500,
        action: { id: 'undo-learned', label: 'Undo', operationId },
      });
    },
    onDictionaryChanged: broadcastDictionaryChanged,
    log: log.child('observe'),
  });
  helper.onStatus((status) => {
    log.info('helper status', status);
    broadcastHelperStatus(status.available);
    if (!status.available && !quitting && controller.isBusy) {
      // Helper vanished mid-dictation (e.g. a held PTT); cancel so it cannot wedge.
      void controller.cancel();
    }
    // Surface the accessibility/permission widget when the helper is unavailable.
    if (!quitting) {
      if (status.available) hideA11y();
      else showA11y(status.reason);
    }
    void applyInputBindings();
  });
  helper.onHotkey((event) => {
    if (quitting) return;
    if (event.name === 'pushToTalk') {
      if (event.phase === 'down') void controller.pttDown();
      else void controller.pttUp();
    } else if (event.name === 'toggle' && event.phase === 'down') {
      void controller.toggle('hotkey');
    } else if (event.name === 'cancel' && event.phase === 'down') {
      void controller.cancel();
    } else if (event.name === 'command' && event.phase === 'down') {
      runPolish(QUICK_ACTIONS.fixGrammar);
    } else if (event.name === 'meeting' && event.phase === 'down') {
      void toggleMeeting();
    } else if (event.name === 'undo' && event.phase === 'down') {
      void undoLastPaste();
    } else if (event.name === 'pasteLast' && event.phase === 'down') {
      void pasteLastTranscript();
    } else if (event.name === 'copyLast' && event.phase === 'down') {
      copyLastTranscript();
    } else if (event.name === 'standby' && event.phase === 'down') {
      toggleStandby();
    }
  });
  helper.start();

  // Local MCP bridge: lets spawned agents (editors/extensions) query this app.
  try {
    const userData = app.getPath('userData');
    // Namespace the Windows pipe per user profile (a fixed name is globally
    // predictable and invites squatting/DoS on a shared machine).
    const pipeSuffix = createHash('sha256').update(userData).digest('hex').slice(0, 12);
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\whispergod-agent-bridge-${pipeSuffix}`
        : join(userData, 'agent-bridge.sock');
    agentBridge = startAgentBridge({
      db,
      log,
      socketPath,
      configPath: join(userData, 'agent-bridge.json'),
      getContext: captureFocus,
      // Share the host's tokenized corpus with MCP search: the same cache that
      // serves chat, so an agent search does not rebuild it every call (M3c).
      getCorpus: chatCorpusIndex,
    });
  } catch (err) {
    log.warn('failed to start agent bridge', { message: (err as Error).message });
  }

  // Fallback bindings are applied immediately if the helper is unavailable;
  // applyInputBindings() is also invoked by the helper status callback.
  void applyInputBindings();

  tray = createTray(trayHandlers());

  applyLoginItemSettings();

  log.info('whispergod ready', { version: app.getVersion() });

  // Load the models in the background so the first dictation is not the one that
  // pays for a cold start, re-warm after the machine wakes (sleep evicts the
  // resident model), and arm the keep-warm loop from boot rather than only after
  // the first dictation, so an app that sits idle does not cold-load on first use.
  noteModelUse();
  void warmProviders('boot');
  const onPowerResume = (): void => {
    noteModelUse();
    void warmProviders('resume');
  };
  const onPowerUnlock = (): void => {
    noteModelUse();
    void warmProviders('unlock');
  };
  powerMonitor.on('resume', onPowerResume);
  powerMonitor.on('unlock-screen', onPowerUnlock);

  app.once('will-quit', () => {
    powerMonitor.removeListener('resume', onPowerResume);
    powerMonitor.removeListener('unlock-screen', onPowerUnlock);
  });

  if (process.env.WHISPERGOD_OPEN_HUB === '1') openHub();

  // Dev/smoke helper: boot, then quit after N ms (used by CI and quick checks).
  const smokeExitMs = Number(process.env.WHISPERGOD_SMOKE_EXIT_MS ?? '0');
  if (smokeExitMs > 0) setTimeout(() => quitApp(), smokeExitMs);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // A stray rejection in a fire-and-forget path (paste-last, meeting toggle, …)
  // would otherwise become an uncaught exception and abort the whole app. Log
  // it and keep running instead.
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled promise rejection', {
      message: reason instanceof Error ? reason.message : String(reason),
    });
  });

  app.on('second-instance', openHub);

  app.whenReady().then(bootstrap).catch((err) => {
    log.error('bootstrap failed', { message: (err as Error).message });
    app.quit();
  });

  app.on('window-all-closed', () => {
    // Tray app: keep running.
  });

  app.on('before-quit', () => {
    setQuitting(true);
    calendarService?.stop();
    quitting = true;
    stopKeepWarm();
    // A pending Hub destroy must not fire while the process is tearing down.
    cancelHubDestroy();
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }
    clearOverlayHideTimer();
    clearTourAckTimer();
    if (a11yHideTimer) {
      clearTimeout(a11yHideTimer);
      a11yHideTimer = null;
    }
    if (flowBarPositionTimer) {
      clearTimeout(flowBarPositionTimer);
      flowBarPositionTimer = null;
    }
    clearRecorderAudio();
    unregisterShortcuts();
    disposePowerShellWorker();
    // Abort any in-flight model/runtime download so its progress callback cannot
    // fire into destroyed windows after the app starts tearing down.
    try {
      modelManagerRef?.dispose();
      modelManagerRef = null;
    } catch {
      /* ignore */
    }
    pendingRecorderStart = null;
    pendingMeetingCommands.length = 0;
    if (meetings?.isRecording) void meetings.cancel();
    // Stop meeting timers/writer before the DB is closed so no late finalize
    // can touch a closed database.
    meetings?.shutdown();
    observation?.dispose();
    observation = null;
    void helper?.dispose();
    helper = null;
    for (const p of retiredProviders.splice(0, retiredProviders.length)) disposeProvider(p);
    disposeProvider(asrHolder?.provider);
    asrHolder = null;
    // LlmProvider has no dispose(); just drop the reference.
    llmHolder = null;
    try {
      agentBridge?.stop();
      agentBridge = null;
    } catch {
      /* ignore */
    }
    try {
      tray?.destroy();
      tray = null;
    } catch {
      /* ignore */
    }
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  });
}
