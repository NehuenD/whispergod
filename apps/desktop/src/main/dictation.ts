import { setTimeout as delay } from 'node:timers/promises';
import {
  STARTER_STYLES,
  applyVocabulary,
  checkBlocked,
  cleanDictationLocally,
  contactVocabulary,
  countWords,
  defaultLocaleFor,
  dictionaryPrompt,
  needsNeuralCleanup,
  newId,
  normalizeLanguage,
  resolveEffectiveLanguage,
  resolveRoutingRule,
  selectDictionary,
  type DictationMode,
  type DictationStateMachine,
  type DictationTrigger,
  type DictationOutcome,
  type DictionaryEntry,
  type HistoryRecord,
  type LlmUsage,
  type Logger,
  type Settings,
  type Transcript,
} from '@whispergod/core';
import { buildFormatMessages, buildPolishMessages, polishStyleContext, shouldUseFormatted } from '@whispergod/prompt';
import {
  AsrError,
  peakAmplitude,
  peakAmplitudeChunks,
  type AsrProvider,
  type LlmProvider,
  type TranscribeOptions,
} from '@whispergod/providers';
import type { FocusInfo } from '@whispergod/helper-protocol';
import type { Db } from './db.js';
import type { DictationUpdate } from '../shared/ipc.js';

export interface RecorderBridge {
  start(deviceId: string, session: number): void;
  stop(): void;
  cancel(): void;
}

/**
 * Result of inserting text.
 *
 * `missed` is true when insertion was verified as not landing in a text field.
 * `copied` is true when the transcript is currently on the clipboard, so it can
 * be pasted by hand — the two differ when the clipboard fallback is off.
 */
export interface PasteOutcome {
  missed: boolean;
  copied: boolean;
}

export interface DictationDeps {
  state: DictationStateMachine;
  db: Db;
  getSettings: () => Settings;
  getAsr: () => AsrProvider;
  getLlm: () => LlmProvider;
  /** Optional local ONNX neural cleanup tagger (runs in WhisperGodHelper on Windows). */
  runCleanupTagger?: (req: {
    text: string;
    removeFillers: boolean;
    punctuate: boolean;
  }) => Promise<{ text: string; applied: boolean }>;
  recorder: RecorderBridge;
  focus: () => Promise<FocusInfo>;
  /**
   * Insert the transcript. `app` is the app that was focused when the
   * dictation started, so the caller can scope an undo to it.
   */
  paste: (text: string, app?: string | null, pasteId?: string) => Promise<PasteOutcome>;
  readSelection: () => Promise<string>;
  /**
   * Copy text to the system clipboard without inserting it. Used to rescue a
   * transcript whose insertion failed, so a dictation is never lost.
   */
  copyToClipboard?: (text: string) => void | Promise<void>;
  /** Open the Screen Lens with a question, when a routing rule sends dictation there. */
  openLens?: (question: string) => void | Promise<void>;
  /**
   * Fire-and-forget warmup hook. Called as recording begins so the ASR/LLM
   * models load while the user is still speaking, hiding cold-start latency.
   */
  warm?: () => void;
  /** Free-tier weekly metering gate; called before recording begins. */
  checkQuota: () => { allowed: boolean; message?: string };
  /**
   * Begin watching the focused field after a successful paste. Fire-and-forget:
   * must never block or fail the paste path.
   */
  observe?: (paste: {
    pasteId: string;
    historyId: string;
    expectedText: string;
    app: string | null;
    url: string | null;
  }) => void;
  flushObservation?: () => Promise<void> | undefined;
  /**
   * Mute/unmute other apps' audio for the duration of a dictation (best-effort,
   * fire-and-forget). Restored on every terminal outcome.
   */  setSystemAudioSuppressed?: (
    suppressed: boolean,
    opts?: { excludeApps?: string[]; excludePids?: number[] },
  ) => void;
  emit: (update: DictationUpdate) => void;
  log: Logger;
}

const EMPTY_AUDIO = new Float32Array(0);

/** Minimum uncommitted speech duration (seconds) before committing a speculative prefix. */
const SPECULATIVE_MIN_SECONDS = 1.8;
/** Minimum trailing silence window (ms) required to split a speculative prefix cleanly. */
const SPECULATIVE_SILENCE_TAIL_MS = 300;
/** RMS threshold below which a trailing window counts as a natural speech pause. */
const SPECULATIVE_SILENCE_RMS = 0.008;
/** Minimum peak amplitude for uncommitted audio to count as containing speech. */
const SPECULATIVE_SPEECH_PEAK = 0.004;

interface SpeculativeSegmentResult {
  rawText: string;
  cleanedText: string;
  appliedSnippets: string[];
  language: string;
  detectedLanguage: string | null;
  provider: string;
  model: string | null;
  durationMs?: number;
}

interface SpeculativeSegment {
  startIdx: number;
  endIdx: number;
  promise: Promise<SpeculativeSegmentResult | null>;
}

interface StreamOverlapState {
  session: number;
  sampleRate: number;
  chunks: Float32Array[];
  committedIdx: number;
  asrInFlight: boolean;
  abort: AbortController;
  segments: SpeculativeSegment[];
}

/** True when `asr` is a local non-metered engine eligible for speculative chunk overlap. */
function isLocalFastAsr(asr: AsrProvider): boolean {
  if (asr.id === 'local-speech-cpp' || asr.id === 'local-whisper-cpp' || asr.id === 'speech-cpp') {
    return true;
  }
  const ep = (asr.endpoint ?? '').toLowerCase();
  return ep.startsWith('http://127.0.0.1') || ep.startsWith('http://localhost') || ep.startsWith('http://[::1]');
}

/**
 * True when the trailing `minSilenceMs` of `chunk` is quiet (RMS below threshold),
 * indicating a natural phrase/sentence pause where we can split without cutting a word.
 */
function hasTrailingSilencePause(
  chunk: Float32Array,
  sampleRate: number,
  minSilenceMs = SPECULATIVE_SILENCE_TAIL_MS,
  rmsThreshold = SPECULATIVE_SILENCE_RMS,
): boolean {
  if (sampleRate <= 0) return false;
  const tailSamples = Math.floor((sampleRate * minSilenceMs) / 1000);
  if (tailSamples <= 0 || chunk.length < tailSamples) return false;
  const start = chunk.length - tailSamples;
  let sumSq = 0;
  for (let i = start; i < chunk.length; i++) {
    const s = chunk[i]!;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / tailSamples) < rmsThreshold;
}

/** Stitch cleaned text segments with single-space seams. */
function joinCleanedSegments(parts: readonly string[]): string {
  const nonEmpty: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed) nonEmpty.push(trimmed);
  }
  return nonEmpty.join(' ');
}

/** Join streamed blocks for a provider that has no block entry point. */
function joinSamples(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const joined = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

function sanitizeCachedFocus(f: FocusInfo): FocusInfo {
  return {
    appName: f.appName,
    identifier: f.identifier,
    windowTitle: f.windowTitle,
    url: f.url,
  };
}

export class DictationController {
  private readonly defaultFocus: FocusInfo = { appName: 'unknown', identifier: null, windowTitle: null, url: null };
  /** Foreground context captured for the current session (resolved in the async path). */
  private focusPromise: Promise<FocusInfo> | null = null;
  /** Most recent foreground context observed, used to pre-empt mic activation in denied apps (C21). */
  private lastFocusInfo: FocusInfo | null = null;
  private stoppedAt: number | null = null;
  private trigger: DictationTrigger = 'hotkey';
  private mode: 'dictation' | 'command' = 'dictation';
  /** Session id of the in-flight dictation; stale recorder results are dropped. */
  private activeSession = 0;
  /** True while the recorder still owes the active session a capture result. */
  private capturePending = false;
  /** True while we have muted other apps' audio for the current dictation. */
  private audioSuppressed = false;
  /** Aborts the in-flight transcription when the session is cancelled. */
  private asrAbort: AbortController | null = null;
  /** Speculative chunk-level transcription + cleanup overlap state for the active session. */
  private streamState: StreamOverlapState | null = null;
  private observationBeforeAsr: Promise<void> | undefined;
  /** Recognition-bias prompt reused while the dictionary/contacts caches hold. */
  private promptCache: {
    dictionary: readonly DictionaryEntry[];
    contacts: readonly unknown[];
    prompt: string;
  } | null = null;
  /** Watchdog for a recorder that never delivers a result (D8). */
  private completionTimer: NodeJS.Timeout | null = null;
  /**
   * Watchdog for a PTT session whose key-up never arrives (hook hiccup, helper
   * restart, focus switch). Without it a lost key-up leaves the mic recording and
   * audio muted until the user hits cancel.
   */
  private listenTimer: NodeJS.Timeout | null = null;
  /**
   * Covers stop -> paste. Must exceed the local ASR budget, which is
   * CPU-bound and can be many times realtime on a large model.
   */
  private static readonly COMPLETION_TIMEOUT_MS = 120000;
  /**
   * Budget for a single transcription. It stays below the completion watchdog
   * (120 s) so a slow ASR fails with a clear error instead of the session
   * being torn down from under it.
   */
  private static readonly ASR_TIMEOUT_MS = 60000;
  /** Pause before the second transcription attempt. */
  private static readonly RETRY_DELAY_MS = 500;
  /** Maximum time a single dictation may keep the mic hot before auto-stop. */
  private static readonly MAX_LISTEN_MS = 300000;

  constructor(private readonly deps: DictationDeps) {}

  get isActive(): boolean {
    return this.deps.state.isActive;
  }

  /** True while a dictation is mid-flight and a new start must be refused. */
  get isBusy(): boolean {
    const s = this.deps.state.state.status;
    return s === 'initializing' || s === 'listening' || s === 'stopping' || s === 'processing' || s === 'retrying';
  }

  /** Id of the in-flight dictation session (used to drop stale recorder results). */
  get session(): number {
    return this.activeSession;
  }

  /** True when the dictation is pinned: it survives the release of the key. */
  get isLocked(): boolean {
    return this.trigger === 'popo';
  }

  /**
   * Pin the running dictation so it keeps listening after the key is released.
   *
   * The user pins it from the status bar or from the near-caret overlay: the
   * mic stays open until they stop it, the bar says "Listening · locked" and
   * the history row records the `popo` trigger.
   */
  lock(): void {
    if (!this.isActive) return;
    const status = this.deps.state.state.status;
    if (status !== 'listening' && status !== 'initializing') return;
    if (this.isLocked) return;
    this.trigger = 'popo';
    // The session itself does not change; the trigger does, and the bar and
    // the overlay read it from here.
    this.emit({
      status: 'listening',
      recording: 'recording',
      session: this.activeSession,
      trigger: 'popo',
    });
  }

  /** Toggle behaviour for the tap shortcut (and the helper's toggle chord). */
  async toggle(trigger: DictationTrigger = 'hotkey'): Promise<void> {
    const status = this.deps.state.state.status;
    if (status === 'listening' || status === 'initializing' || status === 'stopping') {
      await this.stop();
      return;
    }
    if (status === 'processing') return;
    await this.start(trigger);
  }

  async start(trigger: DictationTrigger = 'hotkey'): Promise<void> {
    if (this.isBusy) return;
    this.clearCompletionWatchdog();
    const settings = this.deps.getSettings();
    // Standby: the user asked to be left alone. Every entry point - helper
    // hotkey, Electron shortcut, tray, status bar, IPC - funnels through here,
    // so this one check covers them all.
    if (settings.standby) {
      this.deps.log.debug('dictation refused: standby is on', { trigger });
      return;
    }
    // C21: refuse to activate the mic inside a denied app, using the focus
    // captured by the previous session, so we never record audio that would
    // only be discarded at paste time.
    const cached = this.lastFocusInfo;
    if (cached && this.denyListEnabled(settings)) {
      const cachedVerdict = checkBlocked(settings.policy, cached.appName, cached.url);
      if (cachedVerdict.blocked) {
        this.deps.log.warn('dictation blocked by policy (cached focus)', {
          app: cached.appName,
          url: cached.url,
          reason: cachedVerdict.reason,
        });
        this.emit({
          status: 'dismissed',
          recording: 'idle',
          session: this.activeSession,
          outcome: 'blocked',
          error: 'Blocked by policy',
          activeApp: cached.appName,
        });
        return;
      }
    }
    // The local word limit: refuse to record once the weekly word quota is spent.
    const quota = this.deps.checkQuota();
    if (!quota.allowed) {
      const message = quota.message ?? 'Weekly limit reached. Raise or remove the limit in Settings.';
      this.deps.log.info('dictation refused: weekly quota reached');
      this.emit({ status: 'dismissed', recording: 'idle', session: this.activeSession, outcome: 'quota', error: message });
      return;
    }
    this.mode = 'dictation';
    this.trigger = trigger;
    this.stoppedAt = null;
    this.resetStreamState(true);
    this.activeSession = this.deps.state.start();
    this.observationBeforeAsr = this.deps.flushObservation?.()?.catch((err: unknown) => {
      this.deps.log.debug('could not finalize previous dictation observation', { message: (err as Error).message });
    });
    this.capturePending = true;
    // The mic is not up yet: the bar shows "Starting…" until the capture
    // command has been sent to the recorder.
    this.emit({ status: 'initializing', recording: 'recording', session: this.activeSession, trigger });
    this.deps.recorder.start(settings.micDeviceId, this.activeSession);
    this.emit({ status: 'listening', recording: 'recording', session: this.activeSession, trigger });
    // Safety net: if the key-up never arrives, stop (and process) the session
    // rather than leaving the mic hot forever.
    this.armListenWatchdog(this.activeSession);
    // Mute other apps' audio so the mic captures only the speaker.
    this.suppressSystemAudio(settings);
    // Capture foreground context concurrently with recording; the async path
    // awaits this promise rather than reading shared mutable state.
    this.focusPromise = this.deps.focus().catch(() => this.defaultFocus);
    void this.focusPromise.then((f) => {
      this.lastFocusInfo = sanitizeCachedFocus(f);
    });
    // Warm the models while the user speaks so the first dictation after an idle
    // pause does not stall on a cold model load. Fire-and-forget.
    this.deps.warm?.();
  }

  async stop(): Promise<void> {
    if (!this.isActive) return;
    this.clearListenWatchdog();
    // Speaking is done; restore other apps' audio first so a throw below (emit /
    // recorder bridge) cannot leave it muted.
    this.releaseSystemAudio();
    this.stoppedAt = Date.now();
    this.deps.state.stop();
    this.emit({ status: 'processing', recording: 'compressing', session: this.activeSession, trigger: this.trigger });
    this.deps.recorder.stop();
    this.armCompletionWatchdog(this.activeSession);
  }

  /** Hold-to-talk: begin on key down (refused while a dictation is busy). */
  async pttDown(): Promise<void> {
    if (this.isBusy) return;
    await this.start('ptt');
  }

  /** Hold-to-talk: finish on key up. Only a PTT-initiated session stops here. */
  async pttUp(): Promise<void> {
    const status = this.deps.state.state.status;
    // A pinned dictation has a trigger of its own, so the key release does
    // not end it: it runs until the user stops it.
    if (this.trigger === 'ptt' && (status === 'listening' || status === 'initializing')) await this.stop();
  }

  /**
   * Popo: a locked dictation, begun on key down.
   *
   * The trigger is `popo`, so the status bar shows the locked state and the
   * session is stopped by {@link popoUp} rather than by a timeout.
   */
  async popoDown(): Promise<void> {
    if (this.isBusy) return;
    await this.start('popo');
  }

  /** Popo: finish the locked dictation on key up. */
  async popoUp(): Promise<void> {
    const status = this.deps.state.state.status;
    if (this.trigger === 'popo' && (status === 'listening' || status === 'initializing')) await this.stop();
  }

  /**
   * Popo without a key-up (the Electron fallback has none).
   *
   * One press starts a locked dictation; the next press ends it.
   */
  async togglePopo(): Promise<void> {
    const status = this.deps.state.state.status;
    if (status === 'listening' || status === 'initializing' || status === 'stopping') {
      await this.stop();
      return;
    }
    if (status === 'processing') return;
    await this.start('popo');
  }

  /**
   * Report an unrecoverable recorder error (mic gone, worklet failed, ...).
   * `session` identifies the capture the error belongs to, so a late error
   * from a previous session cannot abort the current one.
   */
  failRecorder(message: string, session: number): void {
    // A stale error from a previous session's teardown must not touch the
    // current session.
    if (!this.deps.state.isActive) return;
    if (session !== this.activeSession) {
      this.deps.log.debug('ignoring recorder error from a stale session', {
        session,
        activeSession: this.activeSession,
      });
      return;
    }
    this.abortSession(message);
  }

  /**
   * The recorder window itself is gone (its renderer crashed or hung): no
   * capture result can arrive any more, so a session that is still waiting for
   * one is aborted with a clear reason instead of hanging until the
   * completion watchdog fires.
   */
  failRecorderGone(message: string): void {
    if (!this.isBusy) return;
    // The audio already reached the pipeline: the recorder is no longer part
    // of this session, so a crash must not abort the transcription.
    if (!this.capturePending) return;
    this.abortSession(message);
  }

  /** Invalidate the active session and report it as failed. */
  private abortSession(message: string): void {
    // Invalidate the session so a late recorder result cannot paste after an error.
    this.activeSession = -1;
    this.capturePending = false;
    this.focusPromise = null;
    this.resetStreamState(true);
    this.clearCompletionWatchdog();
    this.clearListenWatchdog();
    this.releaseSystemAudio();
    this.deps.recorder.cancel();
    this.deps.state.fail(message);
    this.emit({ status: 'error', recording: 'idle', session: this.activeSession, outcome: 'error', error: message });
  }

  /**
   * Cancel the running dictation.
   *
   * `reason` says why it stopped, and is stored on the History row: a
   * cancelled dictation used to leave no trace of why it was cancelled.
   */
  async cancel(reason = 'cancelled by the user'): Promise<void> {
    if (this.deps.state.state.status === 'idle') return;
    const session = this.activeSession;
    const stoppedAt = this.stoppedAt ?? Date.now();
    const focusInfo = this.lastFocusInfo ?? this.defaultFocus;
    this.clearCompletionWatchdog();
    this.clearListenWatchdog();
    // Invalidate the in-flight session so any late recorder result is dropped.
    this.activeSession = -1;
    this.capturePending = false;
    this.focusPromise = null;
    // Stop paying for a transcription nobody is waiting for.
    this.abortTranscription();
    this.resetStreamState(true);
    this.releaseSystemAudio();
    this.deps.recorder.cancel();
    // A cancelled dictation is still an attempt: record it, so History shows
    // it. A failed capture is already recorded, and a deliberate abort used to
    // be invisible.
    this.record(
      '',
      '',
      'dismissed',
      0,
      0,
      Date.now() - stoppedAt,
      '',
      null,
      focusInfo,
      resolveEffectiveLanguage(this.deps.getSettings().asr.language, null),
      null,
      reason,
    );
    this.deps.state.cancel();
    this.emit({ status: 'dismissed', recording: 'idle', session, outcome: 'dismissed' });
    this.deps.state.reset();
  }

  /** Mute other apps' audio while dictating (best-effort; restored on stop). */
  private suppressSystemAudio(settings: Settings): void {
    if (!settings.audio.muteWhileDictating) return;
    this.audioSuppressed = true;
    this.deps.setSystemAudioSuppressed?.(true, { excludeApps: settings.audio.excludeApps });
  }

  /** Restore audio muted by suppressSystemAudio. Idempotent. */
  private releaseSystemAudio(): void {
    if (!this.audioSuppressed) return;
    this.audioSuppressed = false;
    this.deps.setSystemAudioSuppressed?.(false);
  }

  /** Arm the completion watchdog so a silent recorder cannot wedge the pipeline. */
  private armCompletionWatchdog(session: number): void {
    this.clearCompletionWatchdog();
    this.completionTimer = setTimeout(() => {
      this.completionTimer = null;
      if (session !== this.activeSession) return;
      this.deps.log.warn('dictation completion watchdog fired', { session });
      this.activeSession = -1;
      this.capturePending = false;
      this.focusPromise = null;
      this.resetStreamState(true);
      this.releaseSystemAudio();
      this.deps.recorder.cancel();
      this.deps.state.reset();
      this.emit({ status: 'idle', recording: 'idle', session, outcome: 'timeout' });
    }, DictationController.COMPLETION_TIMEOUT_MS);
  }

  private clearCompletionWatchdog(): void {
    if (this.completionTimer) {
      clearTimeout(this.completionTimer);
      this.completionTimer = null;
    }
  }

  /** Arm the max-listen safety net for a session that is still recording. */
  private armListenWatchdog(session: number): void {
    this.clearListenWatchdog();
    this.listenTimer = setTimeout(() => {
      this.listenTimer = null;
      if (session !== this.activeSession) return;
      const status = this.deps.state.state.status;
      if (status !== 'listening' && status !== 'initializing') return;
      this.deps.log.warn('dictation listen watchdog fired (missed key-up?)', { session });
      void this.stop();
    }, DictationController.MAX_LISTEN_MS);
  }

  private clearListenWatchdog(): void {
    if (this.listenTimer) {
      clearTimeout(this.listenTimer);
      this.listenTimer = null;
    }
  }

  /** The app deny-list is a local restriction the user sets for themselves. */
  private denyListEnabled(settings: Settings): boolean {
    return settings.policy.blockAppsEnabled;
  }

  /** Clear speculative streaming state, optionally aborting in-flight speculative work. */
  private resetStreamState(abort: boolean): void {
    const state = this.streamState;
    this.streamState = null;
    if (abort && state) {
      state.abort.abort();
    }
  }

  /**
   * True when the current dictation will use the local cleanup pipeline rather
   * than a generative LLM (eligible for speculative prefix cleanup during speech).
   */
  private usesLocalFormatting(settings: Settings, appName: string | null): boolean {
    if (!settings.formatting.enabled) return false;
    const mode = settings.formatting.mode ?? 'local';
    if (mode === 'llm') return false;
    if (mode === 'local') return true;
    const styleInfo = this.resolveStyleInfo(settings, this.routedStyleId(settings, appName));
    return !styleInfo.isCustom;
  }

  /**
   * Called by main as each ~1 s audio block streams in during recording.
   *
   * When the user pauses naturally mid-dictation (low-RMS silence tail after
   * ≥ 1.8 s of speech) on a local fast ASR engine, we speculatively transcribe
   * the completed prefix and immediately kick off its filler-word cleanup in
   * the background. By the time the user finishes speaking, earlier phrases are
   * already transcribed and cleaned, and any in-flight prefix cleanup overlaps
   * with the final tail ASR call.
   */
  onRecorderChunk(samples: Float32Array, sampleRate: number, session: number): void {
    if (session !== this.activeSession || samples.length === 0 || sampleRate <= 0) return;
    const status = this.deps.state.state.status;
    if (status !== 'listening' && status !== 'initializing') return;

    let state = this.streamState;
    if (!state || state.session !== session) {
      this.resetStreamState(true);
      state = {
        session,
        sampleRate,
        chunks: [],
        committedIdx: 0,
        asrInFlight: false,
        abort: new AbortController(),
        segments: [],
      };
      this.streamState = state;
    }
    state.chunks.push(samples);

    if (state.asrInFlight) return;

    const settings = this.deps.getSettings();
    const asr = this.deps.getAsr();
    if (!isLocalFastAsr(asr)) return;
    const focusApp = this.lastFocusInfo?.appName ?? null;
    if (this.routedMode(settings, focusApp) === 'lens') return;
    if (!this.usesLocalFormatting(settings, focusApp)) return;

    // Require enough uncommitted speech AND a trailing silence pause so we
    // never split mid-word.
    let uncommittedSamples = 0;
    let maxPeak = 0;
    for (let i = state.committedIdx; i < state.chunks.length; i++) {
      const c = state.chunks[i]!;
      uncommittedSamples += c.length;
      const p = peakAmplitude(c);
      if (p > maxPeak) maxPeak = p;
    }
    if (uncommittedSamples < sampleRate * SPECULATIVE_MIN_SECONDS) return;
    if (maxPeak < SPECULATIVE_SPEECH_PEAK) return;
    if (!hasTrailingSilencePause(samples, sampleRate)) return;

    const startIdx = state.committedIdx;
    const endIdx = state.chunks.length;
    const segChunks = state.chunks.slice(startIdx, endIdx);
    state.committedIdx = endIdx;
    state.asrInFlight = true;

    const promise = this.runSpeculativeSegment(state, segChunks, sampleRate, settings, asr);
    state.segments.push({ startIdx, endIdx, promise });
  }

  /** Transcribe one speculative prefix segment, then immediately overlap its cleanup. */
  private async runSpeculativeSegment(
    state: StreamOverlapState,
    segChunks: readonly Float32Array[],
    sampleRate: number,
    settings: Settings,
    asr: AsrProvider,
  ): Promise<SpeculativeSegmentResult | null> {
    let transcript: Transcript;
    try {
      if (this.observationBeforeAsr) await this.observationBeforeAsr;
      if (state.abort.signal.aborted || state.session !== this.activeSession) return null;
      const prompt = this.recognitionPrompt();
      const request: TranscribeOptions = {
        language: normalizeLanguage(settings.asr.language) || undefined,
        prompt: prompt || undefined,
        signal: state.abort.signal,
        timeoutMs: DictationController.ASR_TIMEOUT_MS,
      };
      const useChunks = segChunks.length > 1 && asr.transcribeChunks != null;
      transcript = useChunks
        ? await asr.transcribeChunks!(segChunks, sampleRate, request)
        : await asr.transcribe(segChunks.length === 1 ? segChunks[0]! : joinSamples(segChunks), sampleRate, request);
    } catch (err) {
      if (!state.abort.signal.aborted) {
        this.deps.log.debug('speculative prefix ASR failed; will fall back to full utterance', {
          message: (err as Error).message,
        });
      }
      return null;
    } finally {
      // Release the ASR slot immediately so the next prefix or tail ASR can
      // overlap with this segment's filler-word cleanup pass below.
      state.asrInFlight = false;
    }

    if (state.abort.signal.aborted || state.session !== this.activeSession) return null;

    const rawText = transcript.text.trim();
    const language = resolveEffectiveLanguage(settings.asr.language, transcript.language ?? null);
    if (!rawText) {
      return {
        rawText: '',
        cleanedText: '',
        appliedSnippets: [],
        language,
        detectedLanguage: transcript.language ?? null,
        provider: transcript.provider,
        model: transcript.model ?? null,
        durationMs: transcript.durationMs,
      };
    }

    const dict = this.activeDictionary();
    let toFormat = rawText;
    let appliedSnippets: string[] = [];
    if (settings.formatting.applySnippets) {
      const expanded = applyVocabulary(rawText, dict, { dictionary: false, snippets: true });
      toFormat = expanded.text;
      appliedSnippets = expanded.appliedSnippets;
    }

    const cleanedText = await this.runLocalCleanupPipeline(toFormat, settings, language);
    if (state.abort.signal.aborted || state.session !== this.activeSession) return null;

    return {
      rawText,
      cleanedText,
      appliedSnippets,
      language,
      detectedLanguage: transcript.language ?? null,
      provider: transcript.provider,
      model: transcript.model ?? null,
      durationMs: transcript.durationMs,
    };
  }

  /**
   * Run the fast-path-guarded local cleanup pipeline (optional neural tagger
   * for lines that genuinely need disambiguation/punctuation + deterministic
   * filler/stutter/ITN cleanup).
   */
  private async runLocalCleanupPipeline(
    toFormat: string,
    settings: Settings,
    language: string,
  ): Promise<string> {
    const removeFillers = settings.formatting.removeFillers !== false;
    const punctuate = settings.formatting.punctuate !== false;

    if (settings.formatting.skipTrivial && isTrivialTranscript(toFormat, language)) {
      return formatTrivialLocally(toFormat, punctuate);
    }

    let candidate = toFormat;
    let taggerApplied = false;
    if (settings.formatting.taggerEnabled !== false && language === 'en' && this.deps.runCleanupTagger) {
      try {
        const lines = candidate.split('\n');
        const tagIndices: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (needsNeuralCleanup(lines[i]!, { removeFillers, punctuate })) {
            tagIndices.push(i);
          }
        }
        if (tagIndices.length > 0) {
          const taggedResults = await Promise.all(
            tagIndices.map((idx) =>
              this.deps.runCleanupTagger!({
                text: lines[idx]!,
                removeFillers,
                punctuate,
              }),
            ),
          );
          let anyApplied = false;
          for (let j = 0; j < tagIndices.length; j++) {
            const res = taggedResults[j]!;
            if (res.applied) {
              anyApplied = true;
              lines[tagIndices[j]!] = res.text;
            }
          }
          if (anyApplied) {
            candidate = lines.join('\n');
            taggerApplied = true;
          }
        }
      } catch (err) {
        this.deps.log.warn('cleanup tagger failed, using deterministic cleanup', {
          message: (err as Error).message,
        });
      }
    }

    return cleanDictationLocally(candidate, {
      language,
      removeFillers,
      punctuate,
      taggerApplied,
    });
  }

  /**
   * Called by main when the recorder window delivers captured audio.
   *
   * `chunks` carries the streamed blocks (the normal path). They are handed to
   * the ASR client unjoined so it can encode them straight into the WAV body;
   * `samples` is the legacy single array and is only used when no chunks exist.
   */
  async onRecorderResult(
    samples: Float32Array,
    sampleRate: number,
    session: number,
    chunks?: readonly Float32Array[],
  ): Promise<void> {
    if (session !== this.activeSession) return;
    // The audio is in the pipeline now: the recorder is no longer part of
    // this session.
    this.capturePending = false;
    const stoppedAt = this.stoppedAt ?? Date.now();
    const settings = this.deps.getSettings();
    const streamState = this.streamState?.session === session ? this.streamState : null;
    this.streamState = null;

    const focusPromise = this.focusPromise;
    this.focusPromise = null;
    const focusInfo = (await focusPromise) ?? this.defaultFocus;
    if (session !== this.activeSession) {
      streamState?.abort.abort();
      return;
    }

    // C29: evaluate paste-time focus for the deny-list, but overlap it with
    // ASR instead of stalling transcription behind a helper round-trip.
    const focusStartedAt = Date.now();
    const freshFocusPromise = this.deps
      .focus()
      .then((fresh) => ({ focus: fresh, ms: Date.now() - focusStartedAt }))
      .catch(() => ({ focus: focusInfo, ms: Date.now() - focusStartedAt }));
    let blockedFocus: FocusInfo | undefined;
    if (this.denyListEnabled(settings)) {
      void freshFocusPromise.then(({ focus: fresh }) => {
        if (session !== this.activeSession) return;
        if (checkBlocked(settings.policy, fresh.appName, fresh.url).blocked) {
          blockedFocus = fresh;
          this.abortTranscription();
          streamState?.abort.abort();
        }
      });
    }

    try {
      const hasChunks = chunks != null && chunks.length > 0;
      let sampleCount = 0;
      if (hasChunks) {
        for (const chunk of chunks!) sampleCount += chunk.length;
      } else {
        sampleCount = samples.length;
      }
      if (sampleCount === 0 || (hasChunks ? peakAmplitudeChunks(chunks!) : peakAmplitude(samples)) < 0.002) {
        streamState?.abort.abort();
        const { focus: fresh } = await freshFocusPromise;
        if (session !== this.activeSession) return;
        this.lastFocusInfo = sanitizeCachedFocus(fresh);
        if (this.dismissIfBlocked(settings, fresh)) return;
        // Still record the attempt so History reflects every dictation.
        this.record('', '', 'no_audio', 0, 0, Date.now() - stoppedAt, '', null, focusInfo, resolveEffectiveLanguage(settings.asr.language, null));
        this.finish('no_audio', '', '', stoppedAt, 0, focusInfo);
        return;
      }

      if (this.observationBeforeAsr) await this.observationBeforeAsr;
      if (session !== this.activeSession) return;
      if (blockedFocus) {
        this.lastFocusInfo = sanitizeCachedFocus(blockedFocus);
        this.dismissIfBlocked(settings, blockedFocus);
        return;
      }
      const asr = this.deps.getAsr();
      const speechDurationMs = Math.round((sampleCount / sampleRate) * 1000);
      const prompt = this.recognitionPrompt();
      const asrStartedAt = Date.now();

      // Overlapped speculative path: if one or more prefix segments were already
      // transcribed + cleaned while the user spoke, transcribe only the tail in
      // parallel with any still-in-flight prefix cleanup.
      let rawText = '';
      let finalText = '';
      let outcome: DictationOutcome = 'raw_transcript';
      let replacements = 0;
      let language = resolveEffectiveLanguage(settings.asr.language, null);
      let detectedLanguage: string | null = null;
      let transcriptProvider = asr.id;
      let transcriptModel: string | null = asr.model ?? null;
      let providerDurationMs: number | undefined;
      let asrMs = 0;
      let formatMs = 0;
      let vocabularyMs = 0;
      let usedSpeculative = false;

      if (
        streamState &&
        streamState.segments.length > 0 &&
        hasChunks &&
        chunks!.length >= streamState.committedIdx &&
        this.routedMode(settings, focusInfo.appName) !== 'lens'
      ) {
        const tailChunks = chunks!.slice(streamState.committedIdx);
        let tailSampleCount = 0;
        for (const c of tailChunks) tailSampleCount += c.length;
        const tailHasSpeech = tailSampleCount > 0 && peakAmplitudeChunks(tailChunks) >= 0.002;

        const prefixPromise = Promise.all(streamState.segments.map((s) => s.promise));
        const tailAsrPromise = tailHasSpeech
          ? this.transcribe(
              asr,
              EMPTY_AUDIO,
              sampleRate,
              {
                language: normalizeLanguage(settings.asr.language) || undefined,
                prompt: prompt || undefined,
              },
              tailChunks,
            )
          : Promise.resolve(null);

        const [prefixResults, tailTranscript] = await Promise.all([prefixPromise, tailAsrPromise]);
        if (prefixResults.every((r): r is SpeculativeSegmentResult => r !== null)) {
          asrMs = Date.now() - asrStartedAt;
          usedSpeculative = true;
          samples = EMPTY_AUDIO;
          chunks = undefined;

          const { focus: fresh, ms: focusMs } = await freshFocusPromise;
          if (session !== this.activeSession) return;
          this.lastFocusInfo = sanitizeCachedFocus(fresh);
          if (this.dismissIfBlocked(settings, fresh)) return;

          const rawParts: string[] = [];
          const cleanedParts: string[] = [];
          const appliedSnippets: string[] = [];
          for (const seg of prefixResults) {
            if (seg.rawText) rawParts.push(seg.rawText);
            if (seg.cleanedText) cleanedParts.push(seg.cleanedText);
            if (seg.appliedSnippets.length > 0) appliedSnippets.push(...seg.appliedSnippets);
            if (seg.detectedLanguage) detectedLanguage = seg.detectedLanguage;
            language = seg.language;
            transcriptProvider = seg.provider;
            transcriptModel = seg.model;
            if (seg.durationMs !== undefined) {
              providerDurationMs = (providerDurationMs ?? 0) + seg.durationMs;
            }
          }

          const tailRaw = tailTranscript?.text.trim() ?? '';
          if (tailTranscript) {
            transcriptProvider = tailTranscript.provider;
            transcriptModel = tailTranscript.model ?? transcriptModel;
            if (tailTranscript.language) detectedLanguage = tailTranscript.language;
            if (tailTranscript.durationMs !== undefined) {
              providerDurationMs = (providerDurationMs ?? 0) + tailTranscript.durationMs;
            }
          }
          if (tailRaw) rawParts.push(tailRaw);
          rawText = joinCleanedSegments(rawParts);

          if (!rawText) {
            this.record('', '', 'empty', 0, speechDurationMs, Date.now() - stoppedAt, asr.id, transcriptModel, focusInfo, resolveEffectiveLanguage(settings.asr.language, detectedLanguage), detectedLanguage);
            this.finish('empty', '', '', stoppedAt, 0, focusInfo);
            return;
          }

          if (this.routedMode(settings, fresh.appName) === 'lens') {
            if (session !== this.activeSession) return;
            this.deps.openLens?.(rawText);
            this.record(rawText, rawText, 'raw_transcript', 0, speechDurationMs, Date.now() - stoppedAt, asr.id, transcriptModel, focusInfo, resolveEffectiveLanguage(settings.asr.language, detectedLanguage), detectedLanguage);
            this.finish('raw_transcript', rawText, rawText, stoppedAt, Date.now() - stoppedAt, focusInfo, providerDurationMs);
            return;
          }

          const formatStartedAt = Date.now();
          const dict = this.activeDictionary();
          if (tailRaw) {
            const tailLanguage = resolveEffectiveLanguage(settings.asr.language, tailTranscript?.language ?? detectedLanguage);
            language = tailLanguage;
            let tailToFormat = tailRaw;
            if (settings.formatting.applySnippets) {
              const expanded = applyVocabulary(tailRaw, dict, { dictionary: false, snippets: true });
              tailToFormat = expanded.text;
              appliedSnippets.push(...expanded.appliedSnippets);
            }
            const tailCleaned = settings.formatting.enabled
              ? await this.runLocalCleanupPipeline(tailToFormat, settings, tailLanguage)
              : tailToFormat;
            if (tailCleaned) cleanedParts.push(tailCleaned);
          }
          finalText = joinCleanedSegments(cleanedParts);
          outcome = settings.formatting.enabled ? 'formatted' : 'raw_transcript';
          formatMs = Date.now() - formatStartedAt;

          const vocabularyStartedAt = Date.now();
          if (settings.formatting.applyDictionary) {
            const applied = applyVocabulary(finalText, dict, {
              dictionary: true,
              snippets: false,
              protected: appliedSnippets,
              app: focusInfo.appName,
              language,
            });
            finalText = applied.text;
            replacements = applied.replacements;
          }
          vocabularyMs = Date.now() - vocabularyStartedAt;

          await this.deliverTranscript({
            session,
            rawText,
            finalText,
            outcome,
            replacements,
            language,
            detectedLanguage,
            provider: transcriptProvider,
            model: transcriptModel,
            providerDurationMs,
            stoppedAt,
            speechDurationMs,
            focusInfo,
            focusMs,
            asrMs,
            formatMs,
            vocabularyMs,
          });
          return;
        }
      }

      if (!usedSpeculative) {
        // Standard full-utterance path (still overlaps `freshFocusPromise` with ASR!).
        const transcript = await this.transcribe(asr, samples, sampleRate, {
          language: normalizeLanguage(settings.asr.language) || undefined,
          prompt: prompt || undefined,
        }, chunks);
        asrMs = Date.now() - asrStartedAt;
        rawText = transcript.text.trim();
        // Release the PCM buffers from the suspended async frame before awaiting
        // focus/formatting/UI paste.
        samples = EMPTY_AUDIO;
        chunks = undefined;

        const { focus: fresh, ms: focusMs } = await freshFocusPromise;
        if (session !== this.activeSession) return;
        this.lastFocusInfo = sanitizeCachedFocus(fresh);
        if (this.dismissIfBlocked(settings, fresh)) return;

        if (!rawText) {
          this.record('', '', 'empty', 0, speechDurationMs, Date.now() - stoppedAt, asr.id, transcript.model ?? null, focusInfo, resolveEffectiveLanguage(settings.asr.language, transcript.language ?? null), transcript.language ?? null);
          this.finish('empty', '', '', stoppedAt, 0, focusInfo);
          return;
        }

        // A per-app routing rule can send the dictation somewhere else. The Lens
        // asks a question about the screen, so the spoken words are the question:
        // they are not run through the formatter, which would turn them into
        // prose.
        if (this.routedMode(settings, focusInfo.appName) === 'lens') {
          if (session !== this.activeSession) return;
          this.deps.openLens?.(rawText);
          this.record(rawText, rawText, 'raw_transcript', 0, speechDurationMs, Date.now() - stoppedAt, asr.id, transcript.model ?? null, focusInfo, resolveEffectiveLanguage(settings.asr.language, transcript.language ?? null), transcript.language ?? null);
          this.finish('raw_transcript', rawText, rawText, stoppedAt, Date.now() - stoppedAt, focusInfo, transcript.durationMs);
          return;
        }

        const formatted = await this.format(
          rawText,
          settings,
          transcript.provider,
          transcript.model ?? null,
          focusInfo,
          transcript.language ?? null,
        );

        await this.deliverTranscript({
          session,
          rawText,
          finalText: formatted.text,
          outcome: formatted.outcome,
          replacements: formatted.replacements,
          language: formatted.language,
          detectedLanguage: transcript.language ?? null,
          provider: transcript.provider,
          model: transcript.model ?? null,
          providerDurationMs: transcript.durationMs,
          stoppedAt,
          speechDurationMs,
          focusInfo,
          focusMs,
          asrMs,
          formatMs: formatted.formatMs,
          vocabularyMs: formatted.vocabularyMs,
        });
      }
    } catch (err) {
      // A cancelled or superseded session must not report a failure: the abort
      // is the user's own doing, and the session was already closed out.
      if (session !== this.activeSession) return;
      // If a policy block aborted ASR mid-flight, dismiss cleanly instead of
      // reporting an abort error.
      const { focus: fresh } = await freshFocusPromise.catch(() => ({ focus: focusInfo, ms: 0 }));
      if (session !== this.activeSession) return;
      this.lastFocusInfo = sanitizeCachedFocus(fresh);
      if (this.dismissIfBlocked(settings, fresh)) return;

      const message = (err as Error).message;
      this.clearCompletionWatchdog();
      this.releaseSystemAudio();
      this.deps.log.error('dictation failed', { message });
      this.deps.state.fail(message);
      this.emit({ status: 'error', recording: 'idle', session: this.activeSession, outcome: 'error', error: message });
    }
  }

  /** Check admin policy against paste-time focus; dismiss session if blocked. */
  private dismissIfBlocked(settings: Settings, fresh: FocusInfo): boolean {
    const verdict = this.denyListEnabled(settings)
      ? checkBlocked(settings.policy, fresh.appName, fresh.url)
      : { blocked: false, reason: null };
    if (!verdict.blocked) return false;
    const reason = verdict.reason ?? 'Dictation blocked by policy';
    this.clearCompletionWatchdog();
    this.deps.log.warn('dictation blocked by policy', { app: fresh.appName, url: fresh.url, reason });
    this.deps.state.cancel();
    this.emit({
      status: 'dismissed',
      recording: 'idle',
      session: this.activeSession,
      outcome: 'blocked',
      error: reason,
      activeApp: fresh.appName,
    });
    this.deps.state.reset();
    return true;
  }

  /** Paste, log timing, persist history, emit terminal state, and start observation. */
  private async deliverTranscript(p: {
    session: number;
    rawText: string;
    finalText: string;
    outcome: DictationOutcome;
    replacements: number;
    language: string;
    detectedLanguage: string | null;
    provider: string;
    model: string | null;
    providerDurationMs?: number;
    stoppedAt: number;
    speechDurationMs: number;
    focusInfo: FocusInfo;
    focusMs: number;
    asrMs: number;
    formatMs: number;
    vocabularyMs: number;
  }): Promise<void> {
    if (p.session !== this.activeSession) return;

    const pasteId = newId();
    let pasteResult: PasteOutcome | undefined;
    let insertError: string | null = null;
    let copiedToClipboard = false;
    const pasteStartedAt = Date.now();
    try {
      pasteResult = await this.deps.paste(p.finalText, p.focusInfo.appName || null, pasteId);
      if (pasteResult.missed && !pasteResult.copied) {
        insertError = 'The transcript did not land in a text field, and the clipboard fallback is off.';
      } else if (pasteResult.copied) {
        copiedToClipboard = true;
      }
    } catch (err) {
      insertError = (err as Error).message;
      this.deps.log.warn('paste failed; keeping the transcript on the clipboard', { message: insertError });
      copiedToClipboard = await this.rescueToClipboard(p.finalText);
    }
    const pasteMs = Date.now() - pasteStartedAt;

    const latencyMs = Date.now() - p.stoppedAt;
    this.deps.log.info('dictation timing', {
      focusMs: p.focusMs,
      asrMs: p.asrMs,
      formatMs: p.formatMs,
      vocabularyMs: p.vocabularyMs,
      pasteMs,
      providerMs: p.providerDurationMs ?? undefined,
      totalMs: latencyMs,
    });
    if (p.session !== this.activeSession) return;
    const historyId = this.record(
      p.rawText,
      p.finalText,
      p.outcome,
      p.replacements,
      p.speechDurationMs,
      latencyMs,
      p.provider,
      p.model,
      p.focusInfo,
      p.language,
      p.detectedLanguage,
    );
    if (!insertError && !pasteResult?.missed) {
      this.deps.observe?.({
        pasteId,
        historyId,
        expectedText: p.finalText,
        app: p.focusInfo.appName || null,
        url: p.focusInfo.url,
      });
    }
    this.finish(
      p.outcome,
      p.rawText,
      p.finalText,
      p.stoppedAt,
      latencyMs,
      p.focusInfo,
      p.providerDurationMs,
      copiedToClipboard,
      p.asrMs,
      p.formatMs,
      insertError,
    );
    if (insertError) {
      this.deps.log.warn('dictation was not inserted', { message: insertError });
    }
  }

  /**
   * Transcribe the captured audio, retrying once on a transient failure.
   *
   * The recording is already captured, so a second attempt costs only time: a
   * server error or a dropped connection is worth one more try before the
   * dictation is reported as failed. A cancellation or a timeout is not
   * retried - the user asked for it to stop.
   */
  private async transcribe(
    asr: AsrProvider,
    samples: Float32Array,
    sampleRate: number,
    opts: TranscribeOptions,
    chunks?: readonly Float32Array[],
  ): Promise<Transcript> {
    const abort = new AbortController();
    this.abortTranscription();
    this.asrAbort = abort;
    const request: TranscribeOptions = {
      ...opts,
      signal: abort.signal,
      timeoutMs: DictationController.ASR_TIMEOUT_MS,
    };
    // Prefer the block entry point so the ASR client writes the WAV straight
    // from the streamed chunks. A provider without it gets one joined copy,
    // built before the retry so a retry does not allocate it again.
    const useChunks = chunks != null && chunks.length > 1 && asr.transcribeChunks != null;
    const audio = chunks != null && !useChunks ? joinSamples(chunks) : samples;
    const run = (): Promise<Transcript> =>
      useChunks
        ? asr.transcribeChunks!(chunks!, sampleRate, request)
        : asr.transcribe(audio, sampleRate, request);
    try {
      return await run();
    } catch (err) {
      abort.signal.throwIfAborted();
      if (!(err instanceof AsrError) || !err.retryable) throw err;
      this.deps.log.warn('transcription failed; retrying once', { message: (err as Error).message });
      this.deps.state.retry();
      await delay(DictationController.RETRY_DELAY_MS, undefined, { signal: abort.signal });
      this.deps.state.resumeProcessing();
      return await run();
    } finally {
      if (this.asrAbort === abort) this.asrAbort = null;
    }
  }

  /** Abort the in-flight transcription, if any. */
  private abortTranscription(): void {
    if (!this.asrAbort) return;
    this.asrAbort.abort();
    this.asrAbort = null;
  }

  /**
   * Transform the current selection with an instruction (Command Mode / Polish).
   *
   * Returns whether a transform was applied so callers (the status bar) can show
   * the right completion state. The transform is a real edit: it is recorded
   * in the history like a dictation, with the original selection and the
   * rewritten text, so nothing the user did is invisible.
   */
  async transformSelection(
    instruction: string,
    trigger: DictationTrigger = 'hotkey',
  ): Promise<{ applied: boolean; text?: string; error?: string; copiedToClipboard?: boolean }> {
    const quota = this.deps.checkQuota();
    if (!quota.allowed) return { applied: false, error: quota.message ?? 'Weekly limit reached' };
    try {
      const selected = await this.deps.readSelection();
      if (!selected.trim()) return { applied: false };
      const settings = this.deps.getSettings();
      const llm = this.deps.getLlm();
      // Command mode is standalone: always capture focus fresh for this invocation
      // rather than reusing a stale dictation focus promise.
      const focusInfo = await this.deps.focus().catch(() => this.defaultFocus);
      this.lastFocusInfo = sanitizeCachedFocus(focusInfo);
      // C16: Command Mode pastes LLM output too; enforce the admin deny-list
      // here as well (previously only the dictation path checked it).
      const verdict = this.denyListEnabled(settings)
        ? checkBlocked(settings.policy, focusInfo.appName, focusInfo.url)
        : { blocked: false, reason: null };
      if (verdict.blocked) {
        this.deps.log.warn('transform blocked by policy', {
          app: focusInfo.appName,
          url: focusInfo.url,
          reason: verdict.reason,
        });
        return { applied: false, error: verdict.reason ?? 'Blocked by policy' };
      }
      const messages = buildPolishMessages(selected, instruction, {
        appName: focusInfo.appName,
        url: focusInfo.url,
        // A chosen transform is a style instruction in its own right: adding
        // the active style on top of it would give the model two style
        // directives to arbitrate.
        style: polishStyleContext(
          instruction,
          this.stylePrompts(),
          this.resolveStyle(settings, this.routedStyleId(settings, focusInfo.appName)),
        ),
        locale: this.localeHint(settings),
      });
      const startedAt = Date.now();
      const result = await withTimeout(
        llm.complete(messages, {
          temperature: settings.llm.temperature,
          // A rewrite is roughly 1:1 with the selection, which can be long, so
          // the global cap stays authoritative here (finding L5).
          maxTokens: settings.llm.maxTokens,
          timeoutMs: settings.formatting.timeoutMs * 4,
          // Token accounting for this flow (finding L6): logged, never part of
          // the text or the error path.
          onUsage: (usage) => this.logUsage('transform', llm.id, llm.model ?? null, usage),
        }),
        settings.formatting.timeoutMs * 4,
      );
      const transformed = result.trim();
      if (!transformed) return { applied: false };

      // A failed insertion must not lose the rewritten text either: it goes to
      // the clipboard, exactly like a dictation that did not land.
      let copiedToClipboard = false;
      let insertError: string | null = null;
      try {
        const outcome = await this.deps.paste(transformed, focusInfo.appName || null);
        if (outcome.missed && !outcome.copied) {
          insertError = 'The rewritten text did not land in a text field, and the clipboard fallback is off.';
        } else if (outcome.copied) {
          copiedToClipboard = true;
        }
      } catch (err) {
        insertError = (err as Error).message;
        this.deps.log.warn('transform paste failed; keeping the text on the clipboard', {
          message: insertError,
        });
        copiedToClipboard = await this.rescueToClipboard(transformed);
      }

      // The transform is history: the original selection and the rewritten
      // text, in the command mode.
      this.mode = 'command';
      this.trigger = trigger;
      this.record(
        selected.trim(),
        transformed,
        'formatted',
        0,
        0,
        Date.now() - startedAt,
        llm.id,
        llm.model ?? null,
        focusInfo,
        resolveEffectiveLanguage(settings.asr.language, null),
      );
      if (insertError) {
        return { applied: false, error: insertError, text: transformed, copiedToClipboard };
      }
      return { applied: true, text: transformed, copiedToClipboard };
    } catch (err) {
      const message = (err as Error).message;
      this.deps.log.error('transform failed', { message });
      return { applied: false, error: message };
    }
  }

  /**
   * The prompts of the saved styles, so a transform that came from a style can
   * be told apart from a generic instruction.
   */
  private stylePrompts(): string[] {
    try {
      return this.deps.db.listStyles().map((s) => s.prompt);
    } catch {
      return [];
    }
  }

  /**
   * Resolve the active "My Voice" style prompt and whether it is a custom rewrite
   * instruction beyond the default starter cleanup style.
   */
  private resolveStyleInfo(
    settings: Settings,
    styleIdOverride: string | null = null,
  ): { prompt: string; isCustom: boolean } {
    const defaultPrompt = STARTER_STYLES[0]?.prompt ?? '';
    try {
      const styles = this.deps.db.listStyles();
      const styleId = styleIdOverride ?? settings.formatting.styleId;
      if (styleId) {
        const chosen = styles.find((s) => s.id === styleId);
        if (chosen?.prompt.trim()) {
          const isBuiltInDefault = chosen.name === 'Default' && chosen.prompt === defaultPrompt;
          return { prompt: chosen.prompt, isCustom: !isBuiltInDefault };
        }
      }
      const fallback = styles.find((s) => s.isDefault);
      if (fallback?.prompt.trim()) {
        const isBuiltInDefault = fallback.name === 'Default' && fallback.prompt === defaultPrompt;
        return { prompt: fallback.prompt, isCustom: !isBuiltInDefault };
      }
    } catch {
      /* fall through to freeform */
    }
    const freeform = settings.formatting.style;
    return { prompt: freeform, isCustom: Boolean(freeform.trim()) };
  }

  private resolveStyle(settings: Settings, styleIdOverride: string | null = null): string {
    return this.resolveStyleInfo(settings, styleIdOverride).prompt;
  }

  /** The style id routed for the given app, or null to use the global default. */
  private routedStyleId(settings: Settings, app: string | null): string | null {
    return resolveRoutingRule(settings.routing, app)?.styleId ?? null;
  }

  /**
   * The mode routed for the given app.
   *
   * The routing rules carry a per-app mode override, and it was never read:
   * the rules could say "in this app, do something else" and nothing happened.
   */
  private routedMode(settings: Settings, app: string | null): DictationMode {
    return resolveRoutingRule(settings.routing, app)?.mode ?? 'dictation';
  }

  /**
   * The dictionary entries that apply to this user: personal always, plus
   * team/department entries only when the plan unlocks the shared dictionary.
   * Used for both the recognition-bias prompt and the correction pass so the
   * two can never disagree.
   */
  private activeDictionary(): DictionaryEntry[] {
    return selectDictionary(this.deps.db.listDictionary());
  }

  /**
   * The recognition-bias prompt, reused until the dictionary or contacts change.
   *
   * `listDictionary`/`listContacts` return cached arrays whose identity changes
   * exactly when the cache is invalidated (upsert, learned batch, wipe), so the
   * array identity is a sound key. Rebuilding it filtered, sorted and joined
   * every entry on every dictation; in a meeting the same work ran every 12 s.
   */
  private recognitionPrompt(): string {
    const dictionary = this.deps.db.listDictionary();
    const contacts = this.deps.db.listContacts();
    const cached = this.promptCache;
    if (cached && cached.dictionary === dictionary && cached.contacts === contacts) {
      return cached.prompt;
    }
    const prompt = dictionaryPrompt(selectDictionary(dictionary), {
      pinnedWords: contactVocabulary(contacts),
    });
    this.promptCache = { dictionary, contacts, prompt };
    return prompt;
  }

  /**
   * The output locale hint for non-English text, or '' for the English default.
   * English needs no locale hint (the system prompt already keeps the language).
   */
  private localeHint(settings: Settings, detected: string | null = null): string {
    const language = resolveEffectiveLanguage(settings.asr.language, detected);
    if (language === 'en') return '';
    return (settings.formatting.locale || '').trim() || defaultLocaleFor(language);
  }

  private async format(
    rawText: string,
    settings: Settings,
    provider: string,
    model: string | null,
    focusInfo: FocusInfo,
    detectedLanguage: string | null,
  ): Promise<{
    text: string;
    outcome: DictationOutcome;
    replacements: number;
    language: string;
    /** How long the formatter (the model call) took. */
    formatMs: number;
    /** How long the dictionary and snippet pass took, counted apart. */
    vocabularyMs: number;
  }> {
    let text = rawText;
    let outcome: DictationOutcome = 'raw_transcript';
    // The formatter needs the language whisper actually detected (the `auto`
    // case); fall back to the configured language, then English.
    const language = resolveEffectiveLanguage(settings.asr.language, detectedLanguage);
    const locale = this.localeHint(settings, detectedLanguage);

    const formatStartedAt = Date.now();
    // The snippet expansion runs on the raw speech, before the formatter: a
    // trigger the formatter rewrote or punctuated would otherwise never match,
    // and the user's own text would be lost.
    const dict = this.activeDictionary();
    let toFormat = rawText;
    let appliedSnippets: string[] = [];
    if (settings.formatting.applySnippets) {
      const expanded = applyVocabulary(rawText, dict, { dictionary: false, snippets: true });
      toFormat = expanded.text;
      appliedSnippets = expanded.appliedSnippets;
    }
    if (settings.formatting.enabled) {
      const mode = settings.formatting.mode ?? 'local';
      const styleInfo = this.resolveStyleInfo(settings, this.routedStyleId(settings, focusInfo.appName));
      const useLlm = mode === 'llm' || (mode === 'hybrid' && styleInfo.isCustom);

      // L12: a two-word clean dictation ("yes please") only needs
      // capitalisation and a full stop. Formatting it locally skips the whole
      // ~359-token prompt and its prefill; everything else (any punctuation,
      // filler, longer text, a non-Latin script) takes the model or local cleanup path below.
      if (settings.formatting.skipTrivial && isTrivialTranscript(toFormat, language)) {
        text = formatTrivialLocally(toFormat, settings.formatting.punctuate !== false);
        outcome = 'formatted';
        this.deps.log.info('formatting skipped (trivial dictation)', {
          flow: 'dictation',
          words: countWords(toFormat),
          provider,
          model,
          punctuate: settings.formatting.punctuate,
        });
      } else if (!useLlm) {
        text = await this.runLocalCleanupPipeline(toFormat, settings, language);
        outcome = 'formatted';
      } else {
        const llm = this.deps.getLlm();
        try {
          const messages = buildFormatMessages(toFormat, {
            appName: focusInfo.appName,
            windowTitle: focusInfo.windowTitle,
            url: focusInfo.url,
            style: styleInfo.prompt,
            language,
            locale,
            removeFillers: settings.formatting.removeFillers,
            punctuate: settings.formatting.punctuate,
          });
          // L5: per-flow output cap. A dictation's answer is about as long as
          // what was heard; the global cap also serves long rewrites, so it is
          // clamped here to bound a runaway generation against the 8 s
          // formatting timeout. min() keeps the user's setting authoritative
          // and can only lower the cap, so a legitimate answer is not clipped.
          const maxTokens = dictationMaxTokens(settings.llm.maxTokens, countWords(toFormat));
          const candidate = await withTimeout(
            llm.complete(messages, {
              temperature: settings.llm.temperature,
              maxTokens,
              timeoutMs: settings.formatting.timeoutMs,
              // L6: token accounting for this flow, logged only.
              onUsage: (usage) => this.logUsage('dictation', provider, model, usage),
            }),
            settings.formatting.timeoutMs,
          );
          const { use, score } = shouldUseFormatted(rawText, candidate);
          if (use && candidate.trim()) {
            text = candidate.trim();
            outcome = 'formatted';
          } else {
            outcome = 'fallback';
            this.deps.log.warn('formatting rejected (divergence)', { score, provider, model });
          }
        } catch (err) {
          outcome = 'fallback';
          this.deps.log.warn('formatting failed, pasting raw', { message: (err as Error).message });
        }
      }
    }
    const formatMs = Date.now() - formatStartedAt;

    // The dictionary pass is not part of the formatter: it is timed apart, so
    // a slow model is not blamed for it.
    const vocabularyStartedAt = Date.now();
    let replacements = 0;
    if (settings.formatting.applyDictionary) {
      // One pass over the frozen text: a dictionary entry never rewrites the
      // inside of a snippet expansion the user wrote themselves.
      const applied = applyVocabulary(text, dict, {
        dictionary: true,
        snippets: false,
        protected: appliedSnippets,
        app: focusInfo.appName,
        language,
      });
      text = applied.text;
      replacements = applied.replacements;
    }
    const vocabularyMs = Date.now() - vocabularyStartedAt;

    return { text, outcome, replacements, language, formatMs, vocabularyMs };
  }

  /**
   * Log one LLM request's token accounting (finding L6).
   *
   * A server that reports no `usage` never invokes the callback, so nothing is
   * logged and the request path is unchanged. The line is separate from the
   * timing line so the two can be grepped independently.
   */
  private logUsage(
    flow: 'dictation' | 'transform',
    provider: string,
    model: string | null,
    usage: LlmUsage,
  ): void {
    this.deps.log.info(`${flow} usage`, {
      flow,
      provider,
      model: model ?? undefined,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      // OpenRouter reports the request's dollar cost; most servers do not.
      ...(usage.cost != null ? { costUsd: usage.cost } : {}),
    });
  }

  private record(
    asrText: string,
    formattedText: string,
    outcome: DictationOutcome,
    replacements: number,
    speechDurationMs: number,
    latencyMs: number,
    provider: string,
    model: string | null,
    focusInfo: FocusInfo,
    language: string | null,
    detectedLanguage: string | null = null,
    cancelReason: string | null = null,
  ): string {
    const settings = this.deps.getSettings();
    const rec: HistoryRecord = {
      id: newId(),
      createdAt: new Date().toISOString(),
      asrText,
      formattedText,
      rawText: asrText,
      editedText: null,
      app: focusInfo.appName,
      url: focusInfo.url,
      title: focusInfo.windowTitle,
      durationMs: speechDurationMs,
      speechDurationMs,
      numWords: countWords(formattedText),
      numWordsCorrected: 0,
      numDictionaryReplacements: replacements,
      e2eLatencyMs: latencyMs,
      status: outcome,
      language,
      // What the ASR heard, next to the language the pipeline used: an `auto`
      // configuration keeps its audit trail.
      detectedLanguage,
      cancelReason,
      micDevice: settings.micDeviceId,
      trigger: this.trigger,
      mode: this.mode,
      provider,
      model,
      // The focused field's contents (up to tens of kB) used to be serialised
      // into JSON here, and `insertHistory` then wrote NULL for the column:
      // every dictation paid for a string nobody read. The record keeps the
      // app/url/window title above; stop building the discarded payload.
      context: null,
    };
    try {
      this.deps.db.insertHistory(rec);
    } catch (err) {
      this.deps.log.error('failed to persist history', { message: (err as Error).message });
    }
    return rec.id;
  }

  private finish(
    outcome: DictationOutcome,
    rawText: string,
    text: string,
    stoppedAt: number,
    latencyMs: number,
    focusInfo: FocusInfo,
    providerDurationMs?: number,
    copiedToClipboard = false,
    asrMs?: number,
    formatMs?: number,
    insertError?: string | null,
  ): void {
    this.clearCompletionWatchdog();
    // The transcript was produced either way; only the insertion can fail. A
    // failed insertion is still a terminal state, reported once.
    if (insertError) this.deps.state.fail(insertError);
    else this.deps.state.succeed();
    this.emit({
      status: insertError ? 'error' : 'idle',
      recording: 'idle',
      session: this.activeSession,
      outcome: insertError ? 'error' : outcome,
      text,
      rawText: rawText || undefined,
      latencyMs: latencyMs > 0 ? latencyMs : Date.now() - stoppedAt,
      asrMs: asrMs && asrMs > 0 ? asrMs : undefined,
      formatMs: formatMs && formatMs > 0 ? formatMs : undefined,
      activeApp: focusInfo.appName,
      copiedToClipboard: copiedToClipboard || undefined,
      error: insertError ?? undefined,
    });
    if (providerDurationMs !== undefined) {
      // The provider's own duration is worth keeping: it says how much of the
      // wait was the model and how much was everything around it.
      this.deps.log.debug('dictation provider duration', { providerDurationMs });
    }
  }

  /**
   * Put a transcript on the clipboard so a failed insertion is recoverable.
   * Returns whether the copy actually happened.
   */
  private async rescueToClipboard(text: string): Promise<boolean> {
    if (!this.deps.copyToClipboard) return false;
    try {
      await this.deps.copyToClipboard(text);
      return true;
    } catch (err) {
      this.deps.log.warn('could not copy the transcript to the clipboard', {
        message: (err as Error).message,
      });
      return false;
    }
  }

  private emit(update: DictationUpdate): void {
    this.deps.emit(update);
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The most words a dictation may have to be formatted locally (finding L12). */
const TRIVIAL_MAX_WORDS = 2;

/**
 * Filler words and disfluencies the formatter removes.
 *
 * Mirrors the divergence guard's list (`packages/prompt/src/format.ts`
 * `FILLERS`): a transcript the formatter would clean up is never "trivial".
 * Duplicated rather than imported because that set is not exported from
 * `@whispergod/prompt` (that package is outside this work item's scope; the
 * clean follow-up is to export it there and import it here).
 */
const TRIVIAL_FILLERS: ReadonlySet<string> = new Set([
  'um', 'uh', 'erm', 'er', 'ah', 'hmm', 'mm', 'hmmm',
  'este', 'eh', 'em', 'bueno', 'pues', 'oye',
  'like', 'well', 'so',
  'euh', 'voilà', 'bah', 'du coup', 'en fait',
  'äh', 'halt', 'quasi', 'eigentlich', 'irgendwie',
  'hum', 'né', 'olha', 'a saber',
  'ehm', 'cioè', 'insomma',
]);

/**
 * Languages whose writing system the local "capitalise + full stop" emulation
 * matches. CJK/Devanagari etc. keep the model call: the local ASCII full stop
 * would be visibly wrong there, so their behaviour is unchanged.
 */
const TRIVIAL_LOCAL_LANGUAGES: ReadonlySet<string> = new Set(['en', 'es', 'fr', 'de', 'pt', 'it']);

/** Letters, digits, apostrophes and spaces only: nothing whose punctuation matters. */
const TRIVIAL_CLEAN_TEXT = /^[\p{L}\p{N}\s'’]+$/u;

/** Text that already ends in terminal punctuation keeps the model path. */
const TERMINAL_PUNCTUATION = /[.!?…]["'”’)\]]*\s*$/u;

/**
 * 3-letter sentence starters that are unambiguously ordinary words.
 *
 * A 3-letter first word is usually a plausible acronym or identifier ("sql",
 * "api"), so it takes the model path; these common function words are the
 * exception that keeps the skip for ordinary prose like "yes please".
 */
const TRIVIAL_SAFE_SHORT_STARTERS: ReadonlySet<string> = new Set([
  'the', 'and', 'but', 'for', 'you', 'can', 'let', 'get', 'see', 'use', 'try',
  'all', 'any', 'how', 'why', 'who', 'new', 'our', 'its', 'she', 'now', 'too',
  'not', 'yet', 'out', 'off', 'yes', 'ask', 'add', 'run', 'put', 'buy', 'set',
]);

/**
 * Whether a dictation can be formatted locally instead of paying a model call
 * (finding L12): at most two words of plain prose, no filler word the formatter
 * would remove, and no terminal punctuation to preserve. Anything that fails a
 * check takes the existing model path.
 *
 * All-lowercase ASR output carries no signal about the intended casing, so the
 * skip is additionally limited to text that is not obviously an acronym, brand
 * or identifier: every word is lower case and at least 3 characters long
 * ("id", "ok", "API" go to the model), and the first word is longer than 3
 * characters ("sql query", "api") unless it is one of the ordinary 3-letter
 * sentence starters above. Anything that might need real casing is left to the
 * formatter, which knows to produce "SQL." / "API." instead of "Sql." / "Api.".
 */
function isTrivialTranscript(text: string, language: string): boolean {
  if (!TRIVIAL_LOCAL_LANGUAGES.has(language)) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (countWords(trimmed) > TRIVIAL_MAX_WORDS) return false;
  if (!TRIVIAL_CLEAN_TEXT.test(trimmed)) return false;
  if (TERMINAL_PUNCTUATION.test(trimmed)) return false;
  const rawWords = trimmed.split(/\s+/).filter(Boolean);
  // Casing in the ASR output is meaningful: "SQL", "API" and "iPhone" must keep
  // it, and the local pass would lower-to-title-case them, so the model runs.
  if (rawWords.some((word) => word !== word.toLowerCase())) return false;
  const words = rawWords.map((word) => word.toLowerCase());
  // An acronym or identifier is often 1-2 characters ("id", "ok"): not prose.
  if (words.some((word) => word.length < 3)) return false;
  // A 3-letter first word is a plausible acronym ("sql", "api"); only the
  // unambiguous sentence starters are trusted to be ordinary words.
  const first = words[0] ?? '';
  const firstIsSafe =
    first.length > 3 || (first.length === 3 && TRIVIAL_SAFE_SHORT_STARTERS.has(first));
  if (!firstIsSafe) return false;
  // The whole text catches two-word fillers ("du coup", "en fait") that the
  // token-by-token check below cannot see.
  if (TRIVIAL_FILLERS.has(words.join(' '))) return false;
  if (words.some((word) => TRIVIAL_FILLERS.has(word))) return false;
  return true;
}

/**
 * Format a trivial dictation locally: capitalise the first letter and add the
 * terminal full stop the formatter would add. With `punctuate` off the
 * formatter is told to leave case and punctuation alone, so this pass does too.
 */
function formatTrivialLocally(text: string, punctuate: boolean): string {
  const trimmed = text.trim();
  if (!trimmed || !punctuate) return trimmed;
  const chars = Array.from(trimmed);
  const firstWord = /^[\p{L}']+/u.exec(trimmed)?.[0] ?? '';
  // Only capitalise a word written in lower case: "iPhone" and "OK" keep their
  // casing, exactly as the formatter's preserve-proper-nouns rule would.
  const head =
    firstWord !== '' && firstWord === firstWord.toLowerCase()
      ? (chars[0] ?? '').toUpperCase()
      : (chars[0] ?? '');
  return `${head}${chars.slice(1).join('')}.`;
}

/**
 * Output cap for the dictation formatter (finding L5).
 *
 * A dictation answers in roughly as many tokens as it heard, so
 * `words * 3 + 32` leaves generous headroom, with a floor of 64 for a short
 * answer. `min()` keeps the user's configured `maxTokens` authoritative: the
 * clamp can only lower it, so a legitimate answer is never clipped; it exists
 * to bound a runaway generation against the formatting timeout.
 */
export function dictationMaxTokens(configured: number, words: number): number {
  return Math.min(configured, Math.max(64, words * 3 + 32));
}
