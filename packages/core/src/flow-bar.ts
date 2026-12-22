/**
 * Status bar view-state machine.
 *
 * Pure, dependency-free projection from our dictation model plus transient UI
 * events onto one of the states we support, and from a state onto everything
 * the pill needs to render (copy, tone, waveform, buttons, timer, sound).
 *
 * Every state in the union is entered by a real event. The `preview` event
 * still renders any state in the union for design review.
 *
 * Keeping it in `core` means it is unit-testable with the rest of the domain
 * logic and shared by the `status` renderer without pulling Electron or React in.
 */

import type { DictationOutcome, DictationStatus, DictationTrigger, RecordingStatus } from './types.js';

/** The status bar states our pipeline can enter. */
export type FlowBarState =
  | 'resting'
  | 'initializing'
  | 'active_ptt'
  | 'active_popo'
  | 'processing'
  | 'polish_processing'
  | 'polish_completed_action'
  | 'polish_completed_na'
  | 'polish_failed'
  | 'auto_cleanup_completed'
  | 'error';

export const FLOW_BAR_STATES: readonly FlowBarState[] = [
  'resting',
  'initializing',
  'active_ptt',
  'active_popo',
  'processing',
  'polish_processing',
  'polish_completed_action',
  'polish_completed_na',
  'polish_failed',
  'auto_cleanup_completed',
  'error',
];

/** Visual accent of the status dot / waveform. */
export type FlowBarTone = 'neutral' | 'recording' | 'processing' | 'success' | 'warning' | 'error';

/** Sound effects the status bar may play on a state change. */
export type FlowBarSound =
  | 'dictation-start'
  | 'dictation-stop'
  | 'paste'
  | 'popo-lock'
  | 'success'
  | 'error'
  | 'alert';

/** An optional inline action button attached to the pill. */
export interface FlowBarAction {
  id: 'undo' | 'retry' | 'retry-polish' | 'finish';
  label: string;
}

/** Everything the pill needs to render for one state. */
export interface FlowBarView {
  state: FlowBarState;
  /** Primary pill copy. */
  label: string;
  /** Secondary text: the transcript, or the error. There is no live partial. */
  /**
   * The translation key for {@link label}.
   *
   * The pill is the most-glimpsed surface in the app, so its copy has to
   * follow the app's language; the English label stays as the fallback.
   */
  labelKey: string;
  /** Secondary/streaming text (transcript or error). */
  detail: string | null;
  tone: FlowBarTone;
  showWaveform: boolean;
  waveform: 'idle' | 'live' | 'processing';
  showCancel: boolean;
  /**
   * Whether the "keep listening" lock is offered.
   *
   * The lock pins the dictation: the mic stays open after the key is released
   * until the user stops it.
   */
  showLock: boolean;
  /** Whether the lock is currently engaged. */
  locked: boolean;
  /** Whether the ⋯ options button is offered. */
  showOptions: boolean;
  action: FlowBarAction | null;
  /** Advisory auto-dismiss delay in ms, or null when the bar stays put. */
  autoDismissMs: number | null;
  sound: FlowBarSound | null;
}

/** The subset of a dictation update the status bar cares about. */
export interface FlowBarDictation {
  status: DictationStatus;
  recording: RecordingStatus;
  outcome?: DictationOutcome;
  trigger?: DictationTrigger;
  error?: string;
  text?: string;
  /** The transcript did not land in a text field and was copied to the clipboard. */
  copiedToClipboard?: boolean;
}

/** A dictation update, as far as the status bar is concerned. */
export interface FlowBarDictationUpdate {
  status: DictationStatus;
  recording: RecordingStatus;
  outcome?: DictationOutcome;
  trigger?: DictationTrigger;
  error?: string;
  text?: string;
  copiedToClipboard?: boolean;
}

/**
 * The status bar's view of a dictation update.
 *
 * The overlay and the status bar project the same dictation, so the mapping
 * lives here rather than in each renderer.
 */
export function toFlowBarDictation(update: FlowBarDictationUpdate): FlowBarDictation {
  return {
    status: update.status,
    recording: update.recording,
    outcome: update.outcome,
    trigger: update.trigger,
    error: update.error,
    text: update.text,
    copiedToClipboard: update.copiedToClipboard,
  };
}

/** Transient events that override the dictation-derived state until dismissed. */
export type FlowBarEvent =
  | { type: 'polish'; phase: 'start' | 'applied' | 'none' | 'failed' }
  | { type: 'auto-cleanup-completed' }
  | { type: 'dismiss' }
  /** A contextual hint the host pushes (e.g. after a refused paste). */
  | { type: 'nudge'; text: string }
  | { type: 'preview'; state: FlowBarState };

export interface FlowBarModel {
  dictation: FlowBarDictation;
  /** A transient state (polish/completion) that wins over `dictation`. */
  overlay: FlowBarState | null;
  /** The hint the host pushed, or null. */
  nudge: string | null;
}

export function initialFlowBarModel(): FlowBarModel {
  return { dictation: { status: 'idle', recording: 'idle' }, overlay: null, nudge: null };
}

/** Apply a dictation update: a new capture always clears any transient overlay. */
export function applyFlowBarDictation(model: FlowBarModel, dictation: FlowBarDictation): FlowBarModel {
  return { ...model, dictation, overlay: null, nudge: null };
}

/** Apply a transient status bar event. */
export function applyFlowBarEvent(model: FlowBarModel, event: FlowBarEvent): FlowBarModel {
  switch (event.type) {
    case 'dismiss':
      return { ...model, overlay: null, nudge: null };
    case 'nudge':
      return { ...model, nudge: event.text.trim() || null };
    case 'polish':
      return {
        ...model,
        overlay:
          event.phase === 'start'
            ? 'polish_processing'
            : event.phase === 'applied'
              ? 'polish_completed_action'
              : event.phase === 'none'
                ? 'polish_completed_na'
                : 'polish_failed',
      };
    case 'auto-cleanup-completed':
      return { ...model, overlay: 'auto_cleanup_completed' };
    case 'preview':
      return { ...model, overlay: event.state };
  }
}

/** The effective state, preferring a transient overlay over the dictation path. */
export function flowBarState(model: FlowBarModel): FlowBarState {
  if (model.overlay) return model.overlay;
  return stateFromDictation(model.dictation);
}

function stateFromDictation(d: FlowBarDictation): FlowBarState {
  switch (d.status) {
    case 'initializing':
      return 'initializing';
    case 'listening':
      return d.trigger === 'popo' ? 'active_popo' : 'active_ptt';
    case 'stopping':
    case 'processing':
    case 'retrying':
      return 'processing';
    case 'error':
      return 'error';
    case 'dismissed':
      return 'resting';
    case 'idle':
    default:
      return 'resting';
  }
}

/**
 * The auto-dismiss delay for a state. `null` means the state persists until
 * something else changes it. The host still owns the *window* hide timer; this
 * value is used to expire overlays so both layers agree.
 */
export function flowBarAutoDismissMs(state: FlowBarState): number | null {
  switch (state) {
    case 'resting':
      return null;
    case 'initializing':
      return null;
    case 'active_ptt':
    case 'active_popo':
      return null;
    case 'processing':
      return null;
    case 'polish_processing':
      return null;
    case 'polish_completed_action':
      return 8000;
    case 'polish_completed_na':
    case 'auto_cleanup_completed':
      return 4000;
    case 'polish_failed':
      return 6000;
    case 'error':
      return 8000;
  }
}

const PASTED_LABELS: Partial<Record<DictationOutcome, string>> = {
  formatted: 'Pasted',
  raw_transcript: 'Pasted',
  fallback: 'Pasted',
  empty: 'No speech detected',
  no_audio: 'No audio',
  timeout: 'Timed out',
  processing: 'Transcribing…',
  dismissed: 'Cancelled',
};

/** The translation key for each outcome's resting label. */
const PASTED_LABEL_KEYS: Partial<Record<DictationOutcome, string>> = {
  formatted: 'flowBar.pasted',
  raw_transcript: 'flowBar.pasted',
  fallback: 'flowBar.pasted',
  empty: 'history.outcomeNoAudio',
  no_audio: 'flowBar.noAudio',
  timeout: 'history.outcomeTimeout',
  processing: 'flowBar.transcribing',
  dismissed: 'flowBar.cancelled',
};

/** Copy + tone for the resting state, which carries the last dictation outcome. */
function restingView(
  d: FlowBarDictation,
  detail: string | null,
): Pick<FlowBarView, 'label' | 'labelKey' | 'tone' | 'sound' | 'detail'> {
  const outcome = d.outcome;
  if (!outcome) {
    return { label: 'Ready', labelKey: 'flowBar.ready', tone: 'neutral', sound: null, detail };
  }
  if (outcome === 'blocked') {
    return {
      label: 'Blocked by policy',
      labelKey: 'history.outcomeBlocked',
      tone: 'error',
      sound: 'error',
      detail: d.error ?? detail,
    };
  }
  if (outcome === 'quota') {
    return {
      label: 'Weekly limit reached',
      labelKey: 'history.outcomeQuota',
      tone: 'warning',
      sound: 'alert',
      detail: d.error ?? detail,
    };
  }
  if (outcome === 'error') {
    return {
      label: 'Something went wrong',
      labelKey: 'flowBar.somethingWentWrong',
      tone: 'error',
      sound: 'error',
      detail: d.error ?? detail,
    };
  }
  if (outcome === 'formatted' || outcome === 'raw_transcript' || outcome === 'fallback') {
    // A miss still produced text; it just went to the clipboard instead of a field.
    if (d.copiedToClipboard) {
      return {
        label: 'Copied to clipboard',
        labelKey: 'flowBar.copiedToClipboard',
        tone: 'success',
        sound: 'paste',
        detail,
      };
    }
    return {
      label: PASTED_LABELS[outcome] ?? 'Pasted',
      labelKey: PASTED_LABEL_KEYS[outcome] ?? 'flowBar.pasted',
      tone: 'success',
      sound: 'paste',
      detail,
    };
  }
  const warning = outcome === 'empty' || outcome === 'no_audio' || outcome === 'timeout';
  return {
    label: PASTED_LABELS[outcome] ?? 'Ready',
    labelKey: PASTED_LABEL_KEYS[outcome] ?? 'flowBar.ready',
    tone: warning ? 'warning' : 'neutral',
    sound: null,
    detail,
  };
}

/** Project the model onto a complete render description. */
export function computeFlowBarView(model: FlowBarModel): FlowBarView {
  const state = flowBarState(model);
  const detail = model.dictation.text ?? null;
  const base = (patch: Partial<FlowBarView>): FlowBarView => ({
    state,
    label: '',
    labelKey: '',
    detail,
    tone: 'neutral',
    showWaveform: false,
    waveform: 'idle',
    showCancel: false,
    showLock: false,
    locked: false,
    showOptions: true,
    action: null,
    autoDismissMs: flowBarAutoDismissMs(state),
    sound: null,
    ...patch,
  });

  switch (state) {
    case 'resting': {
      const resting = restingView(model.dictation, detail);
      const hasOutcome = Boolean(model.dictation.outcome);
      return base({
        ...resting,
        showWaveform: true,
        waveform: 'idle',
        showOptions: true,
        autoDismissMs: hasOutcome ? 4000 : null,
      });
    }
    case 'initializing':
      return base({ label: 'Starting…', labelKey: 'flowBar.starting', tone: 'processing', showWaveform: true, waveform: 'processing', showCancel: true, showOptions: false });
    case 'active_ptt':
      return base({
        label: 'Listening',
        labelKey: 'flowBar.listening',
        tone: 'recording',
        showWaveform: true,
        waveform: 'live',
        showCancel: true,
        showLock: true,
        showOptions: false,
        action: { id: 'finish', label: 'Finish' },
        sound: 'dictation-start',
      });
    case 'active_popo':
      return base({
        label: 'Listening · locked',
        labelKey: 'flowBar.listeningLocked',
        tone: 'recording',
        showWaveform: true,
        waveform: 'live',
        showCancel: true,
        showLock: true,
        locked: true,
        showOptions: false,
        action: { id: 'finish', label: 'Finish' },
        sound: 'popo-lock',
      });
    case 'processing':
      return base({ label: 'Transcribing…', labelKey: 'flowBar.transcribing', tone: 'processing', showWaveform: true, waveform: 'processing', showOptions: false, sound: 'dictation-stop' });
    case 'polish_processing':
      return base({ label: 'Polishing…', labelKey: 'flowBar.polishing', tone: 'processing', showWaveform: true, waveform: 'processing', showOptions: false });
    case 'polish_completed_action':
      return base({ label: 'Polished', labelKey: 'flowBar.polished', tone: 'success', action: { id: 'undo', label: 'Undo' }, showOptions: true, sound: 'success' });
    case 'polish_completed_na':
      return base({ label: 'Polished', labelKey: 'flowBar.polished', tone: 'success', showOptions: true, sound: 'success' });
    case 'polish_failed':
      // A distinct action: the polish is retried, not a new dictation started.
      return base({ label: "Couldn't polish", labelKey: 'flowBar.couldntPolish', tone: 'error', action: { id: 'retry-polish', label: 'Retry' }, showOptions: true, sound: 'error' });
    case 'auto_cleanup_completed':
      return base({ label: 'Cleaned up', labelKey: 'flowBar.cleanedUp', tone: 'success', showOptions: true, sound: 'success' });
    case 'error':
      return base({
        label: 'Something went wrong',
        labelKey: 'flowBar.somethingWentWrong',
        tone: 'error',
        detail: model.dictation.error ?? detail,
        action: { id: 'retry', label: 'Try again' },
        showOptions: true,
        sound: 'error',
      });
  }
}
