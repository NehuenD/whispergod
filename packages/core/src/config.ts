import type { DictationMode } from './types.js';
import { POLISH_ACTION_IDS, type PolishActionId } from './types.js';
import type { VoiceProfile } from './insights.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import { DEFAULT_LOCAL_LIMITS, type LocalLimits } from './limits.js';
import type { RoutingRule } from './routing.js';

const ROUTING_MODES: DictationMode[] = ['dictation', 'command', 'lens'];

/**
 * The formatting timeout is clamped, not merely bounded from below by zero.
 *
 * A zero timeout made the dictation path abort the completion immediately, so
 * every dictation silently fell back to the raw ASR text; a persisted zero also
 * survived a load/save round trip. One second is the smallest value that still
 * gives a local model a chance to answer.
 */
export const MIN_FORMATTING_TIMEOUT_MS = 1000;
/** Upper bound: a formatting call that waits longer than this is a broken one. */
export const MAX_FORMATTING_TIMEOUT_MS = 120_000;

/**
 * Persistence abstraction so the same config code runs in Electron (backed by
 * electron-store / a JSON file) and in tests (in-memory).
 */
export interface KvStore {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, value: T): void;
}

/** In-memory store; also the seed for the file-backed Electron store. */
export class MemoryKvStore implements KvStore {
  private readonly map = new Map<string, unknown>();
  get<T>(key: string, fallback: T): T {
    return this.map.has(key) ? (this.map.get(key) as T) : fallback;
  }
  set<T>(key: string, value: T): void {
    this.map.set(key, value);
  }
  dump(): Record<string, unknown> {
    return Object.fromEntries(this.map);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * ASR = speech to text. Separate from the formatting LLM by design.
 *
 * Two local engines are offered because they run different model families:
 * whisper.cpp serves the Whisper GGML models, speech.cpp serves the GGUF
 * conversions of NVIDIA Parakeet and Qwen3-ASR. Both speak the same
 * OpenAI `/audio/transcriptions` contract, so the rest of the app does not
 * care which one produced a transcript.
 */
export type AsrProviderId = 'local-whisper-cpp' | 'local-speech-cpp' | 'openai-compatible';

/** The local server settings both engines share. */
export interface AsrLocalServerSettings {
  /** Path to the server binary (or an empty string: the app uses the one it installed). */
  binaryPath: string;
  /** Path to the model file the server loads. */
  modelPath: string;
  /** Local port for the HTTP server. */
  port: number;
  threads: number;
  /** Extra CLI args appended to the server command. */
  extraArgs: string[];
}

export interface AsrLocalWhisperCppSettings extends AsrLocalServerSettings {
  /** Path to a whisper.cpp `whisper-server` binary (or `main` in server mode). */
  binaryPath: string;
  /** Path to a GGML/GGUF whisper model file, e.g. ggml-large-v3-turbo.bin. */
  modelPath: string;
}

/**
 * speech.cpp: one `speech` binary that runs the Parakeet and Qwen3-ASR GGUF
 * models and serves them on OpenAI's audio API.
 */
export interface AsrLocalSpeechCppSettings extends AsrLocalServerSettings {
  /** Path to a speech.cpp `speech` binary. */
  binaryPath: string;
  /** Path to a speech.cpp model file (.gguf). */
  modelPath: string;
}

export interface AsrOpenAiCompatibleSettings {
  baseUrl: string;
  apiKey: string;
  /** e.g. whisper-1, whisper-large-v3-turbo, distil-whisper-large-v3-en */
  model: string;
}

/**
 * A read-only calendar subscription.
 *
 * There is no Google or Microsoft account and no OAuth: a calendar is an
 * `.ics` feed the user points at. A private feed URL contains a secret, and it
 * is stored on this device like any other setting.
 */
export interface CalendarSettings {
  /** Read the feed at all. */
  enabled: boolean;
  /** An `.ics` URL. */
  url: string;
  /** A local `.ics` file, used when there is no URL. */
  filePath: string;
  /** How long before an event its pre-read is produced. */
  prereadMinutes: number;
  /** How often the feed is re-read. */
  refreshMinutes: number;
}

export interface AsrSettings {
  provider: AsrProviderId;
  /** BCP-47 language code or 'auto'. */
  language: string;
  localWhisperCpp: AsrLocalWhisperCppSettings;
  localSpeechCpp: AsrLocalSpeechCppSettings;
  openai: AsrOpenAiCompatibleSettings;
  /**
   * Optional backup used when the primary provider fails.
   *
   * The local whisper.cpp server is the primary in a local-first product, but
   * it can be down, busy, or missing a model. When a fallback is configured
   * the dictation is retried there, so one broken local server does not lose
   * the recording. The provider that answered is recorded on the History row.
   */
  fallback: AsrFallbackSettings;
}

/**
 * The backup speech-to-text endpoint, in OpenAI-compatible shape.
 *
 * It is deliberately a separate block from {@link AsrOpenAiCompatibleSettings}:
 * that one describes the *primary* cloud provider, this one is only reached
 * when the primary fails.
 */
export interface AsrFallbackSettings {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  /** e.g. "whisper-1" */
  model: string;
}

/** Formatting / polish / summary LLM. Local or OpenRouter (both OpenAI-compatible). */
export type LlmProviderId = 'local' | 'openrouter' | 'openai-compatible';

export interface LlmSettings {
  provider: LlmProviderId;
  /** e.g. http://127.0.0.1:11434/v1 (Ollama), :1234/v1 (LM Studio), https://openrouter.ai/api/v1 */
  baseUrl: string;
  apiKey: string;
  /** Model id, e.g. "qwen3.5:0.8b" (Ollama) or "anthropic/claude-3.5-haiku" (OpenRouter). */
  model: string;
  temperature: number;
  maxTokens: number;
  /**
   * Context window of the configured model, in tokens.
   *
   * `0` means auto: a conservative 4 096 for a loopback/local server (Ollama's
   * default is 2 k–4 k depending on build) and 32 768 for anything remote. Prompt
   * budgets derive from this instead of the old hardcoded character limits, so a
   * local model is never silently truncated by the server (see
   * `docs/perf/findings-llm.md` L2).
   */
  contextTokens: number;
  /**
   * Keep a local model resident across idle gaps: re-warm it periodically so
   * the first dictation after a pause is not slowed by a cold model load.
   * No-op for remote providers.
   */
  keepWarm: boolean;
  /**
   * How long a local server (Ollama) keeps the model resident after the last
   * request, e.g. "30m" or "1h". Sent as `keep_alive` so an idle pause does not
   * evict the model and force a cold load on the next request. Servers that do
   * not understand the field (LM Studio, llama.cpp, cloud APIs) ignore it.
   */
  keepAlive: string;
  /** Optional fallback used when the primary provider fails. */
  fallback: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
  };
}

export type FormattingMode = 'local' | 'hybrid' | 'llm';
export const FORMATTING_MODES: readonly FormattingMode[] = ['local', 'hybrid', 'llm'];

export interface FormattingSettings {
  enabled: boolean;
  /**
   * How dictated text is cleaned up:
   * - `'local'`: Fast Local (yapp-tidy ONNX tagger + deterministic ITN/rules; never calls an LLM).
   * - `'hybrid'`: Fast Local for standard dictation; calls the LLM when a custom style is active.
   * - `'llm'`: Always use the configured generative LLM formatter (requires Ollama or cloud API).
   */
  mode: FormattingMode;
  /** Use the downloaded local neural cleanup tagger (`yapp-tidy`) for supported languages. */
  taggerEnabled: boolean;
  /** Freeform style instruction injected into the formatting prompt. */
  style: string;
  /**
   * Output locale for non-English formatting (e.g. "es-419", "es-ES").
   * Empty string derives the locale from the resolved language.
   */
  locale: string;
  /** Remove filler words (um, uh, like...). */
  removeFillers: boolean;
  /** Auto-capitalize + punctuate. */
  punctuate: boolean;
  /** Apply dictionary replacements after formatting. */
  applyDictionary: boolean;
  /**
   * Expand snippets.
   *
   * The snippet expansion runs on the raw speech, before the formatter, so a
   * trigger the formatter rewrote cannot be lost. It is its own switch: a
   * user who wants the boilerplate expanded does not need the dictionary
   * corrections, and the other way round.
   */
  applySnippets: boolean;
  /** Max ms to wait for formatting before pasting raw ASR text. */
  timeoutMs: number;
  /** Active "My Voice" style id; overrides the freeform `style` when set. */
  styleId: string | null;
  /**
   * Skip the model for trivial dictations.
   *
   * A one- or two-word transcript that is already lowercase-free text gets the
   * same capitalise + terminal-period treatment locally, which saves a full
   * prompt + generation round trip (usually ~1 s on a local model). Set false to
   * always ask the model (`docs/perf/findings-llm.md` L12).
   */
  skipTrivial: boolean;
}

/** Hub Chat prompt budget: what the retrieval layer is allowed to send. */
export interface ChatSettings {
  /**
   * Send the matched excerpt around each citation instead of the first 8 000
   * characters of the whole document.
   *
   * The old behaviour silently dropped anything past the head of a long meeting
   * transcript, so the model answered from text that did not contain the answer.
   */
  focusedSources: boolean;
  /** Prior turns replayed into the prompt (0 = none). */
  historyTurns: number;
}

/** Notetaker (meeting) capture and summary settings. */
export interface MeetingSettings {
  /**
   * Sample rate the meeting WAVs are written at.
   *
   * ASR already consumes 16 kHz (every window is resampled before it is sent), so
   * 16 000 keeps the files 3× smaller with no effect on the transcript. Set
   * 48 000 to keep full-fidelity capture.
   */
  audioSampleRate: 16_000 | 48_000;
  /**
   * Summarise a long transcript chunk-by-chunk and merge the partial summaries.
   *
   * A one-hour meeting does not fit a local model's window in one call; the
   * single-pass path silently truncated the summary to the model's window.
   */
  chunkedSummary: boolean;
}

/**
 * Typed decision layer: non-generative models that return structured answers
 * with probabilities instead of text. Used to gate learned corrections and,
 * later, to apply the dictionary and route intent.
 */
export type DecisionsProviderId = 'openrouter';

/** Audio behavior during dictation. */
export interface AudioSettings {
  /** Mute other applications' audio while dictating (restored on stop). */
  muteWhileDictating: boolean;
  /** Process names to leave unmuted (e.g. a call you're on). */
  excludeApps: string[];
}

export interface DecisionsSettings {
  /** Master switch. Off by default: decisions send text off-device. */
  enabled: boolean;
  provider: DecisionsProviderId;
  /** API root without a trailing `/v1` — the Decisions path lives outside `/v1`. */
  baseUrl: string;
  /** Bearer token; when empty the client falls back to OPENROUTER_API_KEY. */
  apiKey: string;
  /** Decision model slug, e.g. "typesafe/jev-1.13". */
  model: string;
  /** Learn gate: minimum `noul` probability (0..1) to accept a candidate. */
  learnThreshold: number;
  /** Post-paste observation window in ms. */
  observeWindowMs: number;
  /**
   * Watch the focused field after each paste, and learn from the edit.
   *
   * The observation is local: the helper reads the field and reports the
   * difference, and nothing leaves the device. The decision layer above only
   * decides *how* a candidate is judged - with it, a typed model; without it,
   * the conservative local gate. So this is on by default, while the decision
   * layer (which sends text off-device) is not.
   */
  observe: boolean;
}

export interface ShortcutSettings {
  /** Electron accelerator strings (globalShortcut format). */
  pushToTalk: string;
  /** Tap-to-toggle push-on/push-off. */
  toggle: string;
  /**
   * Popo: a locked dictation. Press starts it, release ends it.
   *
   * The trigger is `popo`, so the status bar shows the locked state rather than
   * the hold-to-talk one.
   */
  popo: string;
  /** Open the Scratchpad. */
  scratchpad: string;
  /** Open the Screen Lens over the current context. */
  lens: string;
  /** Command/polish mode. */
  command: string;
  /** Cancel the current dictation. */
  cancel: string;
  /** Start/stop a Notetaker (meeting) recording. */
  meeting: string;
  /** Undo the last paste (sends Ctrl+Z to the focused app). */
  undo: string;
  /** Paste the last dictation again. */
  pasteLast: string;
  /** Copy the last dictation to the clipboard. */
  copyLast: string;
  /** Enter or leave standby (dictation hotkeys are ignored while on). */
  standby: string;
  /** The numbered polish prompts (Ctrl+1, Ctrl+2, …). */
  polishPrompts: PolishPromptBinding[];
}

/** One numbered polish prompt: an accelerator and the instruction it runs. */
export interface PolishPromptBinding {
  /** Electron accelerator string. */
  keys: string;
  /** The quick action the accelerator runs. */
  action: PolishActionId;
}

export interface Settings {
  version: number;
  asr: AsrSettings;
  llm: LlmSettings;
  formatting: FormattingSettings;
  /** Typed decision layer (learn gate, dictionary apply, intent routing). */
  decisions: DecisionsSettings;
  /** Audio behavior during dictation. */
  audio: AudioSettings;
  shortcuts: ShortcutSettings;
  /** Microphone device id or 'auto'. */
  micDeviceId: string;
  /** Save AX/app context alongside history (off by default for privacy). */
  captureContext: boolean;
  /** Play start/stop cues. */
  sounds: boolean;
  /**
   * Standby: ignore every dictation trigger.
   *
   * The standby shortcut and cancel still fire, so the user can always get back
   * out. Persisted so relaunching does not silently re-arm the microphone
   * hotkey.
   */
  standby: boolean;
  /** Launch the app at login. */
  launchAtLogin: boolean;
  /** UI theme preference. */
  theme: 'system' | 'light' | 'dark';
  /**
   * The language the interface is shown in (a BCP-47 tag such as 'en' or 'es').
   *
   * It lives here rather than in the renderer's local storage so that every
   * window - the hub, the status bar, the overlay - shows the same language.
   */
  uiLocale: string;
  /** First-run onboarding has been dismissed. */
  onboardingDismissed: boolean;
  /**
   * The guided tours the user has already been shown.
   *
   * The welcome tour is a first-run journey: it must not greet the user on
   * every launch.
   */
  tourSeen: string[];
  /** Mirror dictation into the near-caret overlay instead of the status bar. */
  dictationInPlace: boolean;
  /**
   * When a paste does not land in a text field (the user missed the box), leave
   * the transcript on the clipboard so it can be pasted anywhere.
   */
  clipboardFallback: boolean;
  /** A read-only calendar subscription. */
  calendar: CalendarSettings;
  /** Hub Chat prompt budget. */
  chat: ChatSettings;
  /** Notetaker capture and summary behaviour. */
  meetings: MeetingSettings;
  /**
   * Delete local rows and meeting audio older than this many days on startup.
   *
   * `0` (the default) keeps everything, which is what the app did before this
   * setting existed. See `docs/perf/findings-data-audio.md` D3.
   */
  retentionDays: number;
  /** AI-generated voice profile, or null until generated. */
  voiceProfile: VoiceProfile | null;
  /** Local restrictions the user sets for themselves. */
  policy: Policy;
  /** The one local limit: a cap on words dictated per rolling week. */
  limits: LocalLimits;
  /** Per-app dictation routing rules. */
  routing: RoutingRule[];
  /**
   * Where the user dragged the status bar, in screen coordinates.
   *
   * Null means the app places the bar itself, which is the default: the
   * bar is docked so it never covers what is being dictated into.
   */
  flowBarPosition: FlowBarPosition | null;
}

/** A status bar position the user chose by dragging the bar. */
export interface FlowBarPosition {
  x: number;
  y: number;
}

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  asr: {
    provider: 'local-whisper-cpp',
    language: 'auto',
    localWhisperCpp: {
      binaryPath: '',
      modelPath: '',
      port: 8178,
      // 0 = auto (use the machine's CPU count); whisper.cpp is CPU-bound.
      threads: 0,
      extraArgs: [],
    },
    localSpeechCpp: {
      binaryPath: '',
      modelPath: '',
      // A second port, so both local servers can be up at once (switching the
      // engine in Settings must not collide with the one still running).
      port: 8179,
      threads: 0,
      extraArgs: [],
    },
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'whisper-1',
      },
      fallback: {
        enabled: false,
        baseUrl: '',
        apiKey: '',
        model: '',
      },
    },
  llm: {
    provider: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    model: 'qwen3.5:0.8b',
    temperature: 0.2,
    maxTokens: 1024,
    // 0 = auto: conservative for loopback servers, generous for remote APIs.
    contextTokens: 0,
    keepWarm: true,
    // Ollama's default 5 min idle unload is shorter than a typical pause; hold
    // the model resident longer so the first request after idle is not cold.
    keepAlive: '30m',
    fallback: {
      enabled: false,
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: '',
      model: 'anthropic/claude-3.5-haiku',
    },
  },
  formatting: {
    enabled: true,
    mode: 'local',
    taggerEnabled: true,
    style: '',
    locale: '',
    removeFillers: true,
    punctuate: true,
    applyDictionary: true,
    applySnippets: true,
    // Local models need headroom for a cold load (Ollama unloads after idle).
    timeoutMs: 8000,
    styleId: null,
    // A 1–2 word clean transcript is formatted locally instead of round-tripping
    // the model; see docs/perf/findings-llm.md L12.
    skipTrivial: true,
  },
  decisions: {
    enabled: false,
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai',
    apiKey: '',
    model: 'typesafe/jev-1.13',
    learnThreshold: 0.8,
    observeWindowMs: 60000,
    observe: true,
  },
  audio: {
    muteWhileDictating: true,
    excludeApps: [],
  },
  shortcuts: {
    // Caps Lock is the push-to-talk: the native helper swallows the lock
    // toggle, so the key can be held to dictate. It needs that helper, so the
    // chord it used to own is the tap-to-toggle default and works everywhere.
    pushToTalk: 'CapsLock',
    toggle: 'CommandOrControl+Shift+Space',
    popo: 'CommandOrControl+Alt+P',
    scratchpad: 'CommandOrControl+Alt+S',
    lens: 'CommandOrControl+Alt+Space',
    command: 'CommandOrControl+Shift+Enter',
    cancel: 'CommandOrControl+Alt+Escape',
    meeting: 'CommandOrControl+Shift+M',
    undo: 'CommandOrControl+Alt+Z',
    pasteLast: 'CommandOrControl+Alt+V',
    copyLast: 'CommandOrControl+Alt+C',
    standby: 'CommandOrControl+Alt+X',
    polishPrompts: [
      { keys: 'CommandOrControl+1', action: 'fixGrammar' },
      { keys: 'CommandOrControl+2', action: 'shorten' },
      { keys: 'CommandOrControl+3', action: 'formal' },
      { keys: 'CommandOrControl+4', action: 'friendly' },
      { keys: 'CommandOrControl+5', action: 'bullets' },
      { keys: 'CommandOrControl+6', action: 'email' },
    ],
  },
  micDeviceId: 'auto',
  captureContext: false,
  sounds: true,
  standby: false,
  launchAtLogin: false,
  theme: 'system',
  uiLocale: 'en',
  onboardingDismissed: false,
  tourSeen: [],
  dictationInPlace: false,
  clipboardFallback: true,
  calendar: {
    enabled: false,
    url: '',
    filePath: '',
    prereadMinutes: 15,
    refreshMinutes: 15,
  },
  chat: {
    focusedSources: true,
    historyTurns: 6,
  },
  meetings: {
    // ASR consumes 16 kHz either way; the WAV is only ever exported.
    audioSampleRate: 16_000,
    chunkedSummary: true,
  },
  // 0 = keep everything (the old behaviour).
  retentionDays: 0,
  voiceProfile: null,
  policy: { ...DEFAULT_POLICY, blockApps: [] },
  limits: { ...DEFAULT_LOCAL_LIMITS },
  routing: [],
  flowBarPosition: null,
};

const SETTINGS_KEY = 'settings';

function deepCloneValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = deepCloneValue(v[i]);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!UNSAFE_MERGE_KEYS.has(k)) out[k] = deepCloneValue(val);
  }
  return out;
}

/** Deep-merge stored settings over defaults so new keys appear automatically. */
export function loadSettings(store: KvStore): Settings {
  const stored = store.get<Partial<Settings> | null>(SETTINGS_KEY, null);
  const merged = stored ? mergeSettings(DEFAULT_SETTINGS, stored) : deepCloneValue(DEFAULT_SETTINGS);
  return sanitizeSettings(merged);
}

export function saveSettings(store: KvStore, settings: Settings): void {
  store.set(SETTINGS_KEY, settings);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keys that could hijack the prototype chain if assigned directly. */
const UNSAFE_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function mergeSettings(base: unknown, override: unknown): any {
  if (!isPlainObject(base) || !isPlainObject(override)) return override ?? base;
  // Clone untouched subtrees once so absent keys never alias the caller's object
  // (e.g. DEFAULT_SETTINGS), without re-cloning merged paths at every depth.
  const out: Record<string, unknown> = {};
  for (const [key, baseVal] of Object.entries(base)) {
    if (UNSAFE_MERGE_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(override, key)) {
      const ov = override[key];
      out[key] = isPlainObject(ov) && isPlainObject(baseVal) ? mergeSettings(baseVal, ov) : ov;
    } else {
      out[key] = deepCloneValue(baseVal);
    }
  }
  for (const [key, val] of Object.entries(override)) {
    if (UNSAFE_MERGE_KEYS.has(key) || Object.prototype.hasOwnProperty.call(base, key)) continue;
    out[key] = val;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sanitization
// ---------------------------------------------------------------------------

const ASR_PROVIDERS: readonly AsrProviderId[] = ['local-whisper-cpp', 'local-speech-cpp', 'openai-compatible'];
const LLM_PROVIDERS: readonly LlmProviderId[] = ['local', 'openrouter', 'openai-compatible'];
const DECISIONS_PROVIDERS: readonly DecisionsProviderId[] = ['openrouter'];
const THEMES: readonly Settings['theme'][] = ['system', 'light', 'dark'];

/**
 * A UI language tag, or the default.
 *
 * The list of languages the app actually ships lives in the UI package; this
 * only keeps the stored value to a plausible tag, so a hand-edited file
 * cannot put something unusable in the settings.
 */
function coerceLocale(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(trimmed)) return fallback;
  return trimmed;
}

function coerceEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * Accept finite numbers and non-empty numeric strings only; every other value
 * (null, '', [], booleans, NaN, Infinity) falls back to the default instead of
 * coercing to 0/1.
 */
function coerceNumber(value: unknown, fallback: number): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
}

/** Truncate to an integer and clamp into [min, max]. */
function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function coerceString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function coerceStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/** Only real booleans are accepted; anything else (including the string
 * "false" or "true") falls back to the default. */
function coerceBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Validate and coerce a (possibly stored/partial) settings object into a fully
 * populated {@link Settings}. Invalid enum values fall back to the default,
 * numeric fields accept finite numbers or non-empty numeric strings (anything
 * else → default), booleans default when not booleans, strings default when not
 * strings, and `version` is pinned to the current schema version. Never returns
 * references shared with the input.
 */
function coerceVoiceProfile(value: unknown): VoiceProfile | null {
  if (!isPlainObject(value)) return null;
  const v = value;
  return {
    headline: coerceString(v.headline, ''),
    persona: coerceString(v.persona, ''),
    superpower: coerceString(v.superpower, ''),
    mostUsedWord: coerceString(v.mostUsedWord, ''),
    mostRemovedWord: coerceString(v.mostRemovedWord, ''),
    peakTime: coerceString(v.peakTime, ''),
    catchPhrase: coerceString(v.catchPhrase, ''),
    milestones: coerceStringArray(v.milestones),
    generatedAt: coerceString(v.generatedAt, ''),
  };
}

function coerceDecisions(value: unknown): DecisionsSettings {
  const d = DEFAULT_SETTINGS.decisions;
  if (!isPlainObject(value)) return { ...d };
  const v = value;
  const threshold = coerceNumber(v.learnThreshold, d.learnThreshold);
  return {
    enabled: coerceBool(v.enabled, d.enabled),
    provider: coerceEnum(v.provider, DECISIONS_PROVIDERS, d.provider),
    baseUrl: coerceString(v.baseUrl, d.baseUrl),
    apiKey: coerceString(v.apiKey, d.apiKey),
    model: coerceString(v.model, d.model),
    learnThreshold: Math.min(1, Math.max(0, threshold)),
    observeWindowMs: Math.max(0, coerceNumber(v.observeWindowMs, d.observeWindowMs)),
    observe: coerceBool(v.observe, d.observe),
  };
}

/** The read-only calendar subscription the user points whispergod at. */
function coerceCalendar(value: unknown): CalendarSettings {
  const d = DEFAULT_SETTINGS.calendar;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...d };
  const v = value as Record<string, unknown>;
  return {
    enabled: coerceBool(v.enabled, d.enabled),
    url: coerceString(v.url, d.url),
    filePath: coerceString(v.filePath, d.filePath),
    prereadMinutes: clampInt(coerceNumber(v.prereadMinutes, d.prereadMinutes), 0, 24 * 60),
    refreshMinutes: clampInt(coerceNumber(v.refreshMinutes, d.refreshMinutes), 5, 24 * 60),
  };
}

/**
 * A keep-alive window for a local server: a number of seconds, minutes, hours
 * or days; `0` turns it off and `-1` keeps the model loaded for ever.
 *
 * Anything else is not a window the server would understand, so it falls back
 * to the default rather than being passed on as junk.
 */
const KEEP_ALIVE = /^(0|-1|\d{1,5}\s*[smhd])$/i;

function coerceKeepAlive(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().replace(/\s+/g, '');
  if (!KEEP_ALIVE.test(trimmed)) return fallback;
  return trimmed;
}

function coercePolicy(value: unknown): Policy {  const d = DEFAULT_POLICY;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...d, blockApps: [] };
  }
  const v = value as Record<string, unknown>;
  return {
    blockAppsEnabled: coerceBool(v.blockAppsEnabled, d.blockAppsEnabled),
    blockApps: coerceStringArray(v.blockApps),
    scratchpadLocked: coerceBool(v.scratchpadLocked, d.scratchpadLocked),
    auditEnabled: coerceBool(v.auditEnabled, d.auditEnabled),
  };
}

/** The numbered polish prompts: an accelerator and the quick action it runs. */
function coercePolishPrompts(value: unknown): PolishPromptBinding[] {
  if (!Array.isArray(value)) {
    return DEFAULT_SETTINGS.shortcuts.polishPrompts.map((p) => ({ ...p }));
  }
  const out: PolishPromptBinding[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const keys = coerceString(r.keys, '').trim();
    const action = POLISH_ACTION_IDS.includes(r.action as PolishActionId)
      ? (r.action as PolishActionId)
      : null;
    if (!keys || !action) continue;
    out.push({ keys, action });
  }
  return out;
}

export function sanitizeSettings(input: Settings): Settings {
  const src = (input ?? {}) as unknown as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;

  const asr = (src.asr ?? {}) as Record<string, unknown>;
  const llm = (src.llm ?? {}) as Record<string, unknown>;
  const formatting = (src.formatting ?? {}) as Record<string, unknown>;
  const audio = (src.audio ?? {}) as Record<string, unknown>;
  const shortcuts = (src.shortcuts ?? {}) as Record<string, unknown>;
  const localWhisperCpp = (asr.localWhisperCpp ?? {}) as Record<string, unknown>;
  const localSpeechCpp = (asr.localSpeechCpp ?? {}) as Record<string, unknown>;
  const asrOpenai = (asr.openai ?? {}) as Record<string, unknown>;
  const asrFallback = (asr.fallback ?? {}) as Record<string, unknown>;
  const llmFallback = (llm.fallback ?? {}) as Record<string, unknown>;

  return {
    version: d.version,
    asr: {
      provider: coerceEnum(asr.provider, ASR_PROVIDERS, d.asr.provider),
      language: coerceString(asr.language, d.asr.language),
      localWhisperCpp: {
        binaryPath: coerceString(localWhisperCpp.binaryPath, d.asr.localWhisperCpp.binaryPath),
        modelPath: coerceString(localWhisperCpp.modelPath, d.asr.localWhisperCpp.modelPath),
        port: clampInt(coerceNumber(localWhisperCpp.port, d.asr.localWhisperCpp.port), 1, 65535),
        threads: clampInt(coerceNumber(localWhisperCpp.threads, d.asr.localWhisperCpp.threads), 0, 1024),
        extraArgs: coerceStringArray(localWhisperCpp.extraArgs),
      },
      localSpeechCpp: {
        binaryPath: coerceString(localSpeechCpp.binaryPath, d.asr.localSpeechCpp.binaryPath),
        modelPath: coerceString(localSpeechCpp.modelPath, d.asr.localSpeechCpp.modelPath),
        port: clampInt(coerceNumber(localSpeechCpp.port, d.asr.localSpeechCpp.port), 1, 65535),
        threads: clampInt(coerceNumber(localSpeechCpp.threads, d.asr.localSpeechCpp.threads), 0, 1024),
        extraArgs: coerceStringArray(localSpeechCpp.extraArgs),
      },
      openai: {
        baseUrl: coerceString(asrOpenai.baseUrl, d.asr.openai.baseUrl),
        apiKey: coerceString(asrOpenai.apiKey, d.asr.openai.apiKey),
        model: coerceString(asrOpenai.model, d.asr.openai.model),
      },
      fallback: {
        enabled: coerceBool(asrFallback.enabled, d.asr.fallback.enabled),
        baseUrl: coerceString(asrFallback.baseUrl, d.asr.fallback.baseUrl),
        apiKey: coerceString(asrFallback.apiKey, d.asr.fallback.apiKey),
        model: coerceString(asrFallback.model, d.asr.fallback.model),
      },
    },
    llm: {
      provider: coerceEnum(llm.provider, LLM_PROVIDERS, d.llm.provider),
      baseUrl: coerceString(llm.baseUrl, d.llm.baseUrl),
      apiKey: coerceString(llm.apiKey, d.llm.apiKey),
      model: coerceString(llm.model, d.llm.model),
      temperature: Math.min(2, Math.max(0, coerceNumber(llm.temperature, d.llm.temperature))),
      maxTokens: clampInt(coerceNumber(llm.maxTokens, d.llm.maxTokens), 1, 200_000),
      // 0 = auto; cap at a plausible window so a hand-edited file cannot make the
      // app build a multi-megatoken prompt.
      contextTokens: clampInt(coerceNumber(llm.contextTokens, d.llm.contextTokens), 0, 2_000_000),
      keepWarm: coerceBool(llm.keepWarm, d.llm.keepWarm),
      keepAlive: coerceKeepAlive(llm.keepAlive, d.llm.keepAlive),
      fallback: {
        enabled: coerceBool(llmFallback.enabled, d.llm.fallback.enabled),
        baseUrl: coerceString(llmFallback.baseUrl, d.llm.fallback.baseUrl),
        apiKey: coerceString(llmFallback.apiKey, d.llm.fallback.apiKey),
        model: coerceString(llmFallback.model, d.llm.fallback.model),
      },
    },
    formatting: {
      enabled: coerceBool(formatting.enabled, d.formatting.enabled),
      mode: coerceEnum(formatting.mode, FORMATTING_MODES, d.formatting.mode),
      taggerEnabled: coerceBool(formatting.taggerEnabled, d.formatting.taggerEnabled),
      style: coerceString(formatting.style, d.formatting.style),
      locale: coerceString(formatting.locale, d.formatting.locale),
      removeFillers: coerceBool(formatting.removeFillers, d.formatting.removeFillers),
      punctuate: coerceBool(formatting.punctuate, d.formatting.punctuate),
      applyDictionary: coerceBool(formatting.applyDictionary, d.formatting.applyDictionary),
      applySnippets: coerceBool(formatting.applySnippets, d.formatting.applySnippets),
      timeoutMs: clampInt(

        coerceNumber(formatting.timeoutMs, d.formatting.timeoutMs),

        MIN_FORMATTING_TIMEOUT_MS,

        MAX_FORMATTING_TIMEOUT_MS,

      ),
      styleId: typeof formatting.styleId === 'string' ? formatting.styleId : null,
      skipTrivial: coerceBool(formatting.skipTrivial, d.formatting.skipTrivial),
    },
    decisions: coerceDecisions(src.decisions),
    audio: {
      muteWhileDictating: coerceBool(audio.muteWhileDictating, d.audio.muteWhileDictating),
      excludeApps: coerceStringArray(audio.excludeApps),
    },
    shortcuts: {
      pushToTalk: coerceString(shortcuts.pushToTalk, d.shortcuts.pushToTalk),
      toggle: coerceString(shortcuts.toggle, d.shortcuts.toggle),
      popo: coerceString(shortcuts.popo, d.shortcuts.popo),
      scratchpad: coerceString(shortcuts.scratchpad, d.shortcuts.scratchpad),
      lens: coerceString(shortcuts.lens, d.shortcuts.lens),
      command: coerceString(shortcuts.command, d.shortcuts.command),
      cancel: coerceString(shortcuts.cancel, d.shortcuts.cancel),
      meeting: coerceString(shortcuts.meeting, d.shortcuts.meeting),
      undo: coerceString(shortcuts.undo, d.shortcuts.undo),
      pasteLast: coerceString(shortcuts.pasteLast, d.shortcuts.pasteLast),
      copyLast: coerceString(shortcuts.copyLast, d.shortcuts.copyLast),
      standby: coerceString(shortcuts.standby, d.shortcuts.standby),
      polishPrompts: coercePolishPrompts(shortcuts.polishPrompts),
    },
    micDeviceId: coerceString(src.micDeviceId, d.micDeviceId),
    captureContext: coerceBool(src.captureContext, d.captureContext),
    sounds: coerceBool(src.sounds, d.sounds),
    standby: coerceBool(src.standby, d.standby),
    launchAtLogin: coerceBool(src.launchAtLogin, d.launchAtLogin),
    theme: coerceEnum(src.theme, THEMES, d.theme),
    uiLocale: coerceLocale(src.uiLocale, d.uiLocale),
    onboardingDismissed: coerceBool(src.onboardingDismissed, d.onboardingDismissed),
    tourSeen: coerceStringArray(src.tourSeen ?? d.tourSeen),
    dictationInPlace: coerceBool(src.dictationInPlace, d.dictationInPlace),
    clipboardFallback: coerceBool(src.clipboardFallback, d.clipboardFallback),
    calendar: coerceCalendar(src.calendar),
    chat: coerceChat(src.chat),
    meetings: coerceMeetings(src.meetings),
    retentionDays: clampInt(coerceNumber(src.retentionDays, d.retentionDays), 0, 3650),
    voiceProfile: coerceVoiceProfile(src.voiceProfile),
    policy: coercePolicy(src.policy),
    limits: coerceLimits(src.limits),
    routing: coerceRouting(src.routing),
    flowBarPosition: coerceFlowBarPosition(src.flowBarPosition),
  };
}

/** Hub Chat prompt budget. */
function coerceChat(value: unknown): ChatSettings {
  const v = (value ?? {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS.chat;
  return {
    focusedSources: coerceBool(v.focusedSources, d.focusedSources),
    historyTurns: clampInt(coerceNumber(v.historyTurns, d.historyTurns), 0, 50),
  };
}

/** Notetaker capture and summary behaviour. */
function coerceMeetings(value: unknown): MeetingSettings {
  const v = (value ?? {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS.meetings;
  const rate = coerceNumber(v.audioSampleRate, d.audioSampleRate);
  return {
    // Only the two rates the capture pipeline can produce are meaningful.
    audioSampleRate: rate === 48_000 ? 48_000 : 16_000,
    chunkedSummary: coerceBool(v.chunkedSummary, d.chunkedSummary),
  };
}

/** A dragged status bar position, or null for the app's own placement. */
function coerceFlowBarPosition(value: unknown): FlowBarPosition | null {  if (typeof value !== 'object' || value === null) return null;
  const src = value as Record<string, unknown>;
  const x = Number(src.x);
  const y = Number(src.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

/** The one local limit: a cap on words dictated per rolling week. */
function coerceLimits(value: unknown): LocalLimits {
  const v = (value ?? {}) as Record<string, unknown>;
  const raw = v.weeklyWords;
  if (raw === null || raw === undefined) return { ...DEFAULT_LOCAL_LIMITS };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { ...DEFAULT_LOCAL_LIMITS };
  return { weeklyWords: Math.floor(n) };
}

function coerceRouting(value: unknown): RoutingRule[] {
  if (!Array.isArray(value)) return [];
  const out: RoutingRule[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const match = coerceString(r.match, '');
    if (!match.trim()) continue;
    out.push({
      id: coerceString(r.id, ''),
      match,
      styleId: typeof r.styleId === 'string' && r.styleId ? r.styleId : null,
      mode: typeof r.mode === 'string' && (ROUTING_MODES as readonly string[]).includes(r.mode) ? (r.mode as DictationMode) : null,
      enabled: coerceBool(r.enabled, true),
    });
  }
  return out;
}

/**
 * The order the shortcut actions are registered in on the Electron fallback
 * path (the native helper registers its own hotkeys).
 *
 * When two actions share an accelerator, only the one registered first is
 * bound, so this order is also the order of the winner.
 */
export const SHORTCUT_REGISTRATION_ORDER: ReadonlyArray<keyof ShortcutSettings> = [
  // Standby is first so a shared accelerator still lets the user get out of
  // standby: the emergency exit wins a conflict.
  'standby',
  'toggle',
  'pushToTalk',
  'command',
  'meeting',
  'undo',
  'pasteLast',
  'copyLast',
  'cancel',
];

/** An accelerator used by more than one shortcut action. */
export interface ShortcutConflict {
  /** The accelerator, as the user typed it. */
  accelerator: string;
  /** The actions that use it, in registration order. */
  actions: string[];
  /** The action that wins on the Electron fallback: the first one registered. */
  winner: string;
}

/**
 * Find the accelerators that are bound to more than one shortcut action.
 *
 * The comparison is case-insensitive, ignores empty strings, and canonicalizes
 * modifier aliases (Ctrl/Control, Cmd/CmdOrCtrl, etc.) so two spellings of the
 * same accelerator are detected as a conflict.
 */
export function describeShortcutConflicts(settings: Settings): ShortcutConflict[] {
  const shortcuts = settings?.shortcuts;
  if (!shortcuts) return [];
  const groups = new Map<string, { value: string; actions: string[] }>();
  const consider = (action: string, raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const value = raw.trim();
    if (!value) return;
    const key = canonicalAccelerator(value);
    const existing = groups.get(key);
    if (existing) {
      if (!existing.actions.includes(action)) existing.actions.push(action);
    } else {
      groups.set(key, { value, actions: [action] });
    }
  };
  for (const [action, raw] of Object.entries(shortcuts)) {
    if (action === 'polishPrompts') continue;
    consider(action, raw);
  }
  // The numbered polish prompts are bound too, so a prompt that collides with
  // an action is reported like any other conflict.
  for (const prompt of shortcuts.polishPrompts ?? []) {
    consider(`polish:${prompt.action}`, prompt.keys);
  }
  const out: ShortcutConflict[] = [];
  for (const { value, actions } of groups.values()) {
    if (actions.length < 2) continue;
    const ordered = [...actions].sort(
      (a, b) => orderOf(a) - orderOf(b),
    );
    out.push({ accelerator: value, actions: ordered, winner: ordered[0] ?? '' });
  }
  return out;
}

/** Where an action sits in the registration order (unknown actions go last). */
function orderOf(action: string): number {
  const index = SHORTCUT_REGISTRATION_ORDER.indexOf(action as keyof ShortcutSettings);
  return index < 0 ? SHORTCUT_REGISTRATION_ORDER.length : index;
}

/**
 * Return accelerator strings (as first assigned) that are bound to more than
 * one shortcut action.
 */
export function findShortcutConflicts(settings: Settings): string[] {
  return describeShortcutConflicts(settings).map((c) => c.accelerator);
}

/** Canonical form of an accelerator for equality: alias-aware, order-insensitive. */
function canonicalAccelerator(value: string): string {
  const parts = value
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .map((p) => MODIFIER_ALIASES[p] ?? p)
    .sort();
  return parts.join('+');
}

const SHORTCUT_MODIFIERS = new Set([
  'command',
  'cmd',
  'control',
  'ctrl',
  'commandorcontrol',
  'cmdorctrl',
  'alt',
  'option',
  'shift',
  'super',
  'meta',
]);

const MODIFIER_ALIASES: Record<string, string> = {
  cmd: 'command',
  command: 'command',
  ctrl: 'control',
  control: 'control',
  cmdorctrl: 'commandorcontrol',
  commandorcontrol: 'commandorcontrol',
  option: 'alt',
  alt: 'alt',
  meta: 'super',
  super: 'super',
  shift: 'shift',
};

/**
 * A global accelerator is only safe to grab when it carries a modifier *and* a
 * real (non-modifier) key, or is a bare function key (F1–F24). Anything else —
 * a lone modifier like `Alt`, or a modifier-only chord like
 * `CommandOrControl+Shift` — would be swallowed OS-wide (or registered
 * wrongly), so callers refuse to register it.
 *
 * Caps Lock is the one exception: it produces no text, so a dedicated lock key
 * is safe to bind on its own (single-key push-to-talk dictation). Callers still gate
 * it to platforms and back-ends that can suppress the lock toggle.
 *
 * Note: `AltGr` is intentionally *not* treated as a modifier. It cannot be
 * expressed by the accelerator grammar and would be matched as plain `Alt`,
 * causing spurious grabs, so chords using it are rejected as unsafe.
 */
export function isSafeAccelerator(accelerator: string): boolean {
  const parts = accelerator.split('+').map((p) => p.trim().toLowerCase());
  if (parts.some((p) => p === '')) return false;
  if (parts.length === 0) return false;
  if (parts.length === 1 && parts[0] === 'capslock') return true;

  const hasModifier = parts.slice(0, -1).some((p) => SHORTCUT_MODIFIERS.has(p));
  const key = parts[parts.length - 1] ?? '';
  if (hasModifier && !SHORTCUT_MODIFIERS.has(key) && key.length > 0) return true;
  return /^f([1-9]|1[0-9]|2[0-4])$/.test(key);
}
