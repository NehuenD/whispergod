/**
 * Contract between the app and the native helper.
 *
 * The helper is a separate process (C#/.NET on Windows) that owns all
 * OS-level work: global keyboard hook (hold-to-talk), foreground-app and
 * UI Automation inspection, and clipboard text insertion. Transport is
 * newline-delimited JSON over stdin/stdout.
 */

export type ModifierName = 'control' | 'shift' | 'alt' | 'win';

/** A single chord: a named combo, a primary virtual key plus required modifiers. */
export interface HotkeyBinding {
  /** Combo name as configured: "pushToTalk" or "toggle". */
  name: string;
  /** Windows virtual-key code of the primary (non-modifier) key. */
  key: number;
  modifiers: ModifierName[];
}

export interface FocusInfo {
  appName: string;
  /** Windows exe path (or macOS bundle id) when known. */
  identifier: string | null;
  windowTitle: string | null;
  /**
   * The browser URL, when it can be read.
   *
   * Only the native helper can read it: the in-process fallback has no way of
   * asking a browser for its address bar, so it always reports null. Anything
   * that needs the URL (a per-site routing rule, the formatter's context) is
   * therefore only as good as the helper.
   */
  url: string | null;
  /** Focused text-box contents when the helper can read them; null when unknown. */
  textBoxContents?: string | null;
  /** Current selection text when the helper can read it; null when unknown. */
  selection?: string | null;
}

export interface TextBoxInfo {
  contents: string | null;
  selectedText: string | null;
  role: string | null;
  isEditable: boolean;
  /** Whether the focused control looks like a text input (value/text pattern or edit role). */
  isTextTarget?: boolean;
  rect: { x: number; y: number; width: number; height: number } | null;
  /**
   * The insertion point, in screen coordinates, when the control owns a real
   * caret. Null when it cannot be resolved: the caller falls back to `rect`.
   */
  caretRect: { x: number; y: number; width: number; height: number } | null;
}

export interface PasteRequest {
  text: string;
  /** Restore the previous clipboard contents after pasting. Default true. */
  restoreClipboard?: boolean;
  /**
   * When the paste is verified as not landing in a text field, leave the text on
   * the clipboard instead of restoring the previous contents. Default false.
   */
  keepClipboardOnMiss?: boolean;
  /**
   * The process id of the app that owns its own windows.
   *
   * The helper uses it to tell "the user is in another app" from "one of our
   * own windows took the focus": in the second case the focus is handed back
   * to the app the user was typing in before the text is inserted.
   */
  ownerPid?: number;
  /** Capture a verified paste baseline for the observation with this ID. */
  pasteId?: string;
}

export interface PasteResult {
  ok: boolean;
  /** The insertion method the helper used. Only the clipboard path exists. */
  strategy: 'clipboard';
  /** null when the helper did not verify the insertion. */
  verified: boolean | null;
  /** True when verification determined the text did not land in a text field. */
  missed: boolean;
}

/** Request to begin watching the focused field after a paste. */
export interface EditObservationRequest {
  pasteId: string;
  /** The text we pasted; the anchor the edit is measured against. */
  expectedText: string;
  /** Observation window in ms (helper default 60000). */
  windowMs?: number;
  /** Poll interval in ms (helper default 200). */
  pollMs?: number;
}

/**
 * Emitted when an observation ends, whether from a detected edit, the window
 * elapsing, a lost anchor, or a new paste starting.
 */
export interface UpdateEditedTextEvent {
  pasteId: string;
  /** Final field contents, or null when unreadable. */
  editedText: string | null;
  /** Normalized Levenshtein vs expectedText; null when there was no anchor. */
  editDistanceToDictated: number | null;
  keystrokeCount: number;
  /** One of the observation end reasons (see the correction plan appendix). */
  endReason: string;
  /** ms since the observation started. */
  atMs: number;
  /** Last non-injected key action observed (e.g. "return", "backspace", "cmd_x"). */
  lastKeystroke?: string | null;
}

export interface HelperReadyEvent {
  pid: number;
  version: string;
  platform: string;
  /** The protocol revision the helper speaks. */
  protocolVersion: number;
}

export interface HelperHotkeyEvent {
  /** Combo name as configured: "pushToTalk" or "toggle". */
  name: string;
  phase: 'down' | 'up';
}

/** Request to mute other apps' audio for the duration of a dictation. */
export interface SystemAudioSuppressRequest {
  /** Process names to leave unmuted (e.g. a call you're on). */
  excludeApps?: string[];
  /** Process ids to leave unmuted (e.g. this app's own renderer, for cues). */
  excludePids?: number[];
}

export type HelperStatus = { available: boolean; reason?: string };

/** Request for local neural cleanup tagging inside the helper (`yapp-tidy`). */
export interface CleanTextRequest {
  text: string;
  /** Directory containing `tagger.onnx`, `tokenizer.json`, and `config.json`. */
  modelDir: string;
  removeFillers?: boolean;
  punctuate?: boolean;
}

export interface CleanTextResult {
  text: string;
  applied: boolean;
  deletedWords: number;
  inferenceMs: number;
  reason?: string | null;
}

/** High-level helper facade used by the app. */
export interface HelperClient {
  /** True once the helper has started and is usable. */
  isAvailable(): boolean;
  isReady(): Promise<boolean>;
  getFocusInfo(): Promise<FocusInfo>;
  getTextBoxInfo(): Promise<TextBoxInfo | null>;
  getSelectedText(): Promise<string>;
  pasteText(req: PasteRequest): Promise<PasteResult>;
  /** Run local neural cleanup tagger on dictated prose. */
  cleanText?(req: CleanTextRequest): Promise<CleanTextResult>;
  /** Pre-load and JIT-warm the local ONNX cleanup session in helper memory. */
  warmCleanup?(modelDir: string): Promise<void>;
  /** Release the loaded ONNX cleanup session from helper memory. */
  unloadCleanup?(): Promise<void>;
  /** Begin watching the focused field after a paste (fire-and-forget). */
  startEditObservation(req: EditObservationRequest): Promise<void>;
  /** Stop the active observation, if any. */
  stopEditObservation(): Promise<void>;
  /** Take a final snapshot and emit the active observation before acknowledging. */
  flushEditObservation(): Promise<void>;
  setHotkeys(bindings: HotkeyBinding[]): Promise<void>;
  /** Mute other apps' audio for the duration of a dictation. */
  suppressSystemAudio(req?: SystemAudioSuppressRequest): Promise<void>;
  /** Restore the audio state captured by suppressSystemAudio. */
  restoreSystemAudio(): Promise<void>;
  onHotkey(cb: (event: HelperHotkeyEvent) => void): () => void;
  /** Subscribe to post-paste observation results. */
  onEditedText(cb: (event: UpdateEditedTextEvent) => void): () => void;
  onStatus(cb: (status: HelperStatus) => void): () => void;
  dispose(): Promise<void>;
}

/** Raw JSON-RPC method names understood by the helper. */
export const HELPER_METHODS = {
  ping: 'ping',
  getFocusInfo: 'getFocusInfo',
  getTextBoxInfo: 'getTextBoxInfo',
  getSelectedText: 'getSelectedText',
  pasteText: 'pasteText',
  startEditObservation: 'startEditObservation',
  stopEditObservation: 'stopEditObservation',
  flushEditObservation: 'flushEditObservation',
  setHotkeys: 'setHotkeys',
  suppressSystemAudio: 'suppressSystemAudio',
  restoreSystemAudio: 'restoreSystemAudio',
  cleanText: 'cleanText',
  warmCleanup: 'warmCleanup',
  unloadCleanup: 'unloadCleanup',
  shutdown: 'shutdown',
} as const;

export type HelperMethod = (typeof HELPER_METHODS)[keyof typeof HELPER_METHODS];

/**
 * The protocol revision the app speaks.
 *
 * The transport is newline-delimited JSON over stdin/stdout, not the
 * protobuf framing the plan described; the version is what makes a
 * helper/app skew detectable instead of undefined. Bump it whenever a method
 * is added, removed or changes shape.
 */
export const HELPER_PROTOCOL_VERSION = 3;

/** Default dev path for the helper exe, relative to the app's out/main dir. */
export const HELPER_DEV_RELATIVE_PATH = 'helper/bin/Debug/net10.0-windows/WhisperGodHelper.exe';
