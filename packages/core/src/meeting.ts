export type MeetingStatus = 'idle' | 'recording' | 'finalizing' | 'done' | 'error';

/**
 * The user-facing label for a meeting status.
 *
 * The status tokens are database values, not copy: "finalizing" is what the
 * column holds, "Processing" is what the user should read.
 */
export function meetingStatusLabel(status: MeetingStatus): string {
  switch (status) {
    case 'idle':
      return 'Not started';
    case 'recording':
      return 'Recording';
    case 'finalizing':
      return 'Processing';
    case 'done':
      return 'Done';
    case 'error':
      return 'Failed';
  }
}

/** One finalized chunk of the live meeting transcript. */
/** The device names that mean a virtual input (a loopback, and the like). */
const VIRTUAL_INPUT_PATTERNS = [
  'stereo mix',
  'wave out',
  'cable output',
  'virtual',
  'loopback',
  'vb-audio',
  'vb-cable',
  'voice meeter',
  'voicemeeter',
  'obs virtual',
  'obsstudio',
  'sine wave',
  'system loopback',
  'monitor loopback',
];

/** True when the device name names a loopback or other virtual input. */
export function isVirtualInputDevice(label: string): boolean {
  const name = (label ?? '').trim().toLowerCase();
  if (!name) return false;
  return VIRTUAL_INPUT_PATTERNS.some((pattern) => name.includes(pattern));
}

/** One enumerated input device, with the reason it may be a poor choice. */
export interface ClassifiedInputDevice {
  id: string;
  label: string;
  /** True when the device is a loopback or other virtual input. */
  isVirtual: boolean;
}

/**
 * Classify the enumerated input devices.
 *
 * The devices are not hidden: a virtual one is flagged, so the user can see
 * that the device they are about to pick is the one that will feed the
 * meeting back into itself.
 */
export function classifyInputDevices(
  devices: Array<{ id: string; label: string }>,
): ClassifiedInputDevice[] {
  return devices.map((device) => ({
    id: device.id,
    label: device.label,
    isVirtual: isVirtualInputDevice(device.label),
  }));
}

export interface MeetingSegment {
  id: string;
  meetingId: string;
  startMs: number;
  endMs: number;
  text: string;
  isFinal: boolean;
  /** Attributed speaker: "You", "Others", or null when unknown/mixed. */
  speaker: string | null;
  /**
   * The language the ASR reported for this segment.
   *
   * Null when the provider does not report one. It is what the refine and
   * summary passes use to speak the meeting's language, instead of assuming
   * the configured one.
   */
  language: string | null;
}

export interface Meeting {
  id: string;
  title: string;
  createdAt: string;
  endedAt: string | null;
  status: MeetingStatus;
  durationMs: number;
  /**
   * The names the user gave the detected speakers, keyed by their label
   * ("Speaker 1" → "Ana"). Empty until a speaker is renamed.
   */
  speakerMap: Record<string, string>;
  /** ASR provider/model used for the final pass. */
  provider: string;
  model: string | null;
  /** Absolute path to the recorded WAV, when capture produced audio. */
  audioPath: string | null;
  /** Cleaned-up full transcript (set at finalize). */
  transcript: string;
  summary: string | null;
  actionItems: string | null;
  /** User-editable meeting notes (markdown). */
  notes: string | null;
  /** Folder this meeting is filed under, or null. */
  folderId: string | null;
  error: string | null;
}

const VALID: Record<MeetingStatus, MeetingStatus[]> = {
  idle: ['recording', 'error'],
  recording: ['finalizing', 'error'],
  finalizing: ['done', 'error'],
  done: ['recording', 'idle'],
  error: ['recording', 'idle'],
};

/**
 * Small synchronous state machine mirroring the dictation one. The controller
 * drives it; keeping it pure makes meeting lifecycle testable.
 */
export class MeetingStateMachine {
  private snapshot: { status: MeetingStatus; error: string | null; startedAt: number | null };
  private readonly listeners = new Set<(s: { status: MeetingStatus; error: string | null; startedAt: number | null }) => void>();

  constructor() {
    this.snapshot = { status: 'idle', error: null, startedAt: null };
  }

  get state(): Readonly<{ status: MeetingStatus; error: string | null; startedAt: number | null }> {
    return this.snapshot;
  }

  subscribe(listener: (s: { status: MeetingStatus; error: string | null; startedAt: number | null }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    this.transition('recording');
    this.snapshot.startedAt = Date.now();
    this.snapshot.error = null;
    this.emit();
  }

  finalize(): void {
    this.transition('finalizing');
    this.emit();
  }

  complete(): void {
    this.transition('done');
    this.snapshot.startedAt = null;
    this.emit();
  }

  fail(message: string): void {
    this.snapshot.error = message;
    this.snapshot.status = 'error';
    this.snapshot.startedAt = null;
    this.emit();
  }

  reset(): void {
    this.snapshot = { status: 'idle', error: null, startedAt: null };
    this.emit();
  }

  private transition(next: MeetingStatus): void {
    const current = this.snapshot.status;
    if (!VALID[current].includes(next)) {
      // eslint-disable-next-line no-console
      console.warn(`[meeting] invalid transition ${current} -> ${next}`);
    }
    this.snapshot.status = next;
  }

  private emit(): void {
    for (const l of this.listeners) l({ ...this.snapshot });
  }
}

/**
 * The meeting transcript as one block of text: final segments in time order,
 * each prefixed with its speaker when one is known.
 */
export function transcriptText(segments: MeetingSegment[]): string {
  return segments
    .filter((s) => s.isFinal)
    .slice()
    .sort((a, b) => a.startMs - b.startMs)
    .map((s) => ({ speaker: s.speaker, text: s.text.trim() }))
    .filter((s) => s.text.length > 0)
    .map((s) => (s.speaker ? `${s.speaker}: ${s.text}` : s.text))
    .join('\n')
    .trim();
}

/**
 * Split a transcript into parts that fit one cleaning call.
 *
 * A line is kept whole where possible, so a speaker turn is never cut in the
 * middle; a line longer than the budget becomes a part of its own. The parts
 * are read in order and joined back together.
 */
export function chunkTranscript(text: string, maxChars: number): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.trim()) chunks.push(current);
    current = '';
  };
  for (const rawLine of text.split('\n')) {
    let line = rawLine;
    while (line.length > limit) {
      flush();
      chunks.push(line.slice(0, limit));
      line = line.slice(limit);
    }
    if (!line.trim()) continue;
    if (current && current.length + 1 + line.length > limit) flush();
    current = current ? `${current}\n${line}` : line;
  }
  flush();
  return chunks;
}
