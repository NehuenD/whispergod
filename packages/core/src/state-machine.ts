import type { DictationStatus, RecordingStatus } from './types.js';

export interface DictationStateSnapshot {
  status: DictationStatus;
  recording: RecordingStatus;
  /** Wall-clock ms when the current session started. */
  startedAt: number | null;
  /** Last error message, if any. */
  error: string | null;
  /** Monotonic session id, bumped on every start(). */
  session: number;
}

type Listener = (s: DictationStateSnapshot) => void;

const VALID_DICTATION_TRANSITIONS: Record<DictationStatus, DictationStatus[]> = {
  idle: ['initializing', 'listening'],
  initializing: ['listening', 'error', 'dismissed', 'idle'],
  listening: ['stopping', 'dismissed', 'error'],
  stopping: ['processing', 'error', 'dismissed', 'idle'],
  processing: ['idle', 'retrying', 'error', 'dismissed'],
  retrying: ['processing', 'error', 'dismissed', 'idle'],
  dismissed: ['idle', 'initializing'],
  error: ['idle', 'initializing', 'dismissed'],
};

/**
 * Small, synchronous state machine for the dictation lifecycle.
 *
 * It intentionally owns no I/O: the orchestrator drives transitions and reacts
 * to snapshots. Keeping this pure makes it trivially unit-testable.
 */
export class DictationStateMachine {
  private snapshot: DictationStateSnapshot = {
    status: 'idle',
    recording: 'idle',
    startedAt: null,
    error: null,
    session: 0,
  };

  private readonly listeners = new Set<Listener>();

  get state(): Readonly<DictationStateSnapshot> {
    return this.snapshot;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** True while audio capture is expected to be active. */
  get isActive(): boolean {
    return this.snapshot.status === 'initializing' || this.snapshot.status === 'listening' || this.snapshot.status === 'stopping';
  }

  /** Begin a new dictation session. Returns the new session id. */
  start(): number {
    this.setStatus('initializing');
    this.snapshot.session += 1;
    this.snapshot.startedAt = Date.now();
    this.snapshot.error = null;
    this.snapshot.recording = 'recording';
    // 'initializing' is a transient sub-state (permissions/mic acquisition);
    // the observable state listeners care about is 'listening'.
    this.setStatus('listening');
    this.emit();
    return this.snapshot.session;
  }

  stop(): void {
    if (this.snapshot.status === 'listening' || this.snapshot.status === 'initializing') {
      this.setStatus('stopping');
      this.snapshot.recording = 'flushing';
      this.emit();
      this.setStatus('processing');
      this.snapshot.recording = 'compressing';
      this.emit();
    }
  }

  cancel(): void {
    // Cancelling an idle session is not a transition: there is nothing to
    // dismiss, and pretending otherwise would be an invalid one.
    if (this.snapshot.status === 'idle') return;
    this.snapshot.recording = 'idle';
    this.setStatus('dismissed');
    this.emit();
  }

  /**
   * Enter `retrying`: the current attempt failed in a way a second attempt may
   * survive (a flaky server, a dropped connection).
   */
  retry(): void {
    this.setStatus('retrying');
    this.emit();
  }

  /** Return to `processing` once the retry attempt is under way. */
  resumeProcessing(): void {
    this.setStatus('processing');
    this.emit();
  }

  succeed(): void {
    this.snapshot.recording = 'idle';
    this.setStatus('idle');
    this.snapshot.startedAt = null;
    this.emit();
  }

  fail(message: string): void {
    this.snapshot.error = message;
    this.snapshot.recording = 'idle';
    this.setStatus('error');
    this.emit();
  }

  reset(): void {
    this.snapshot.status = 'idle';
    this.snapshot.recording = 'idle';
    this.snapshot.startedAt = null;
    this.snapshot.error = null;
    this.emit();
  }

  private setStatus(next: DictationStatus): void {
    const current = this.snapshot.status;
    if (current === next) return;
    if (!VALID_DICTATION_TRANSITIONS[current].includes(next)) {
      // The table is the contract: an unknown transition is a bug, so it is
      // refused loudly instead of quietly putting the machine into a state the
      // rest of the app does not expect.
      // eslint-disable-next-line no-console
      console.warn(`[dictation] invalid transition ${current} -> ${next}`);
      return;
    }
    this.snapshot.status = next;
  }

  private emit(): void {
    for (const listener of this.listeners) listener({ ...this.snapshot });
  }
}
