/**
 * Core domain types for whispergod.
 */

// ---------------------------------------------------------------------------
// Dictation lifecycle
// ---------------------------------------------------------------------------

/** Dictation lifecycle status. */
export type DictationStatus =
  | 'idle'
  | 'initializing'
  | 'listening'
  | 'stopping'
  | 'processing'
  | 'retrying'
  | 'dismissed'
  | 'error';

/** Audio capture sub-state. */
export type RecordingStatus = 'idle' | 'recording' | 'flushing' | 'compressing';

/** Terminal result of one dictation. */
export type DictationOutcome =
  | 'empty'
  | 'error'
  | 'raw_transcript'
  | 'formatted'
  | 'fallback'
  | 'no_audio'
  | 'dismissed'
  | 'blocked'
  | 'quota'
  | 'processing'
  | 'timeout';

/** How a dictation was triggered. */
export type DictationTrigger =
  | 'hotkey'
  | 'ptt'
  | 'popo'
  | 'flow_bar'
  | 'flow_bar_hover'
  | 'onboarding'
  | 'api';

/** Which mode the dictation is running in. */
export type DictationMode = 'dictation' | 'command' | 'lens';

/**
 * The one-shot polish instructions that can be bound to a shortcut.
 *
 * The ids live here, in `core`, because both the settings model and the prompt
 * package need the same vocabulary and `core` cannot import from `prompt`.
 */
export const POLISH_ACTION_IDS = [
  'fixGrammar',
  'shorten',
  'formal',
  'friendly',
  'bullets',
  'email',
] as const;

export type PolishActionId = (typeof POLISH_ACTION_IDS)[number];

// ---------------------------------------------------------------------------
// Transcript + history
// ---------------------------------------------------------------------------

/** A single streaming ASR chunk result. */
export interface TranscriptChunk {
  /** Stable id for the dictation session. */
  sessionId: string;
  text: string;
  /** True when this is a finalized segment (not a partial preview). */
  isFinal: boolean;
  /** ms since recording start, if known. */
  atMs?: number;
  language?: string;
  /** Average log-probability / confidence if the provider reports it. */
  avgLogProb?: number;
}

/** Fully resolved transcript returned by an ASR provider for a buffer. */
export interface Transcript {
  text: string;
  language?: string;
  durationMs?: number;
  avgLogProb?: number;
  segments?: TranscriptSegment[];
  provider: string;
  model?: string;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
}

/** One row of the local History table. */
export interface HistoryRecord {
  id: string;
  createdAt: string;
  asrText: string;
  formattedText: string;
  editedText: string | null;
  /** Final field contents when the edit exceeded the in-budget read. */
  editedTextUnbounded?: string | null;
  /** Normalized Levenshtein distance at the last observation read. */
  editDistanceToDictated?: number | null;
  /** JSON `{ word_edits, punctuation_edits }` from the edit vector. */
  userEditMetaData?: string | null;
  /** Why post-paste observation ended (see the observation end reasons). */
  contentObservationEndReason?: string | null;
  /** Links a paste to its observation. */
  pasteId?: string | null;
  app: string | null;
  url: string | null;
  title: string | null;
  durationMs: number;
  speechDurationMs: number;
  numWords: number;
  numWordsCorrected: number;
  numDictionaryReplacements: number;
  e2eLatencyMs: number;
  status: DictationOutcome;
  language: string | null;
  /**
   * The language the ASR reported for this dictation.
   *
   * `language` is the *resolved* language (what the pipeline used); this is
   * what was actually heard, so an `auto` configuration keeps its audit trail.
   */
  detectedLanguage: string | null;
  /**
   * Why the dictation was cancelled, when it was.
   *
   * Null for every other outcome: a cancelled dictation used to leave no
   * trace of why it stopped.
   */
  cancelReason: string | null;
  micDevice: string | null;
  trigger: DictationTrigger;
  mode: DictationMode;
  provider: string;
  model: string | null;
  /** JSON string of extra context (AX text, etc.) when capture is enabled. */
  context: string | null;
  /** Alias of asrText for display convenience. */
  rawText: string;
}

// ---------------------------------------------------------------------------
// Dictionary / snippets
// ---------------------------------------------------------------------------

export interface DictionaryEntry {
  id: string;
  /** Spoken form (e.g. "btw"). */
  phrase: string;
  /** Written form. Null means "always correct to this spelled phrase". */
  replacement: string | null;
  /** Snippet = expansion is inserted verbatim (rich/plain text). */
  isSnippet: boolean;
  isStarred: boolean;
  manualEntry: boolean;
  source: 'manual' | 'default' | 'learned' | 'team';
  /**
   * For learned vocabulary entries, the misheard source that produced this
   * term (e.g. "perro" for "PR"). Null for manual/default entries.
   */
  observedSource?: string | null;
  frequencyUsed: number;
  /** ISO timestamp of when this entry was last observed or rewritten. */
  lastUsed?: string | null;
  /**
   * Rewriting guard for auto-learned entries whose `observedSource` is a
   * common everyday word:
   * - `'global'` (or omitted): rewrite `observedSource -> phrase` everywhere.
   * - `'scoped'`: rewrite only when `rewriteApp` / `rewriteLanguage` match.
   * - `'off'`: vocabulary bias only; never auto-rewrite `observedSource`.
   */
  rewriteMode?: 'global' | 'scoped' | 'off' | null;
  rewriteApp?: string | null;
  rewriteLanguage?: string | null;
  createdAt: string;
  modifiedAt: string;
}

// ---------------------------------------------------------------------------
// Focused-app context (what the native helper reports)
// ---------------------------------------------------------------------------

export interface AppContext {
  appName: string;
  bundleIdOrExePath: string | null;
  windowTitle: string | null;
  url: string | null;
  /** App/URL is on the deny list (admin policy or user setting). */
  blocked: boolean;
}

export interface FocusedElement {
  /** Best-effort text around the caret (may be empty). */
  contents: string | null;
  /** Selected text, if any. */
  selectedText: string | null;
  role: string | null;
  isEditable: boolean;
  /** Screen rect of the element, if known. */
  rect: { x: number; y: number; width: number; height: number } | null;
}
