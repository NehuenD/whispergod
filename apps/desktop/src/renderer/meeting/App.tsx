import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Meeting, MeetingSegment } from '@whispergod/core';
import { meetingStatusLabel } from '@whispergod/core';
import { useT } from '@whispergod/ui';
import { onCaptureState, type CaptureState } from './capture.js';

function formatMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Isolates the 1 Hz elapsed timer so ticking does not re-render the transcript. */
const RecordingTimer = memo(function RecordingTimer({ createdAt }: { createdAt: string | null }) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!createdAt) return;
    const startedAt = Date.parse(createdAt);
    if (!Number.isFinite(startedAt)) return;
    const tick = () => setElapsedMs(Date.now() - startedAt);
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [createdAt]);

  return <span className="meet-timer">{formatMs(elapsedMs)}</span>;
});

/** Dedupe by id and order by start time so live + fetched segments merge. */
function mergeSegments(prev: MeetingSegment[], incoming: MeetingSegment[]): MeetingSegment[] {
  const byId = new Map<string, MeetingSegment>();
  for (const s of prev) byId.set(s.id, s);
  for (const s of incoming) byId.set(s.id, s);
  return [...byId.values()].sort((a, b) => a.startMs - b.startMs);
}

const NEAR_BOTTOM_PX = 48;

export function App() {
  const t = useT();
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [segments, setSegments] = useState<MeetingSegment[]>([]);
  const [tab, setTab] = useState<'transcript' | 'summary' | 'notes'>('transcript');
  const [notesDraft, setNotesDraft] = useState('');
  const notesTimer = useRef<number | null>(null);
  const pendingNote = useRef<{ id: string; value: string } | null>(null);

  /** Cancel the debounce and immediately persist any pending notes edit. */
  const flushNotes = useCallback(() => {
    if (notesTimer.current !== null) {
      window.clearTimeout(notesTimer.current);
      notesTimer.current = null;
    }
    const pending = pendingNote.current;
    pendingNote.current = null;
    if (pending) void window.whispergod.setMeetingNotes(pending.id, pending.value);
  }, []);
  const [busy, setBusy] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');

  /**
   * Name a detected speaker. The rename is applied to the whole transcript by
   * the main process, which then emits one state update carrying the new
   * speaker map (it used to emit one update per affected segment, which made
   * the Hub reload the meeting list hundreds of times for a rename).
   */
  const renameSpeaker = useCallback((label: string, name: string): void => {
    void window.whispergod.renameMeetingSpeaker(label, name).catch((e: unknown) => {
      setError((e as Error).message);
    });
  }, []);
  const [mics, setMics] = useState<Array<{ id: string; label: string }>>([]);
  /** The microphone configured in Settings; it is a choice of its own. */
  const [settingsMicId, setSettingsMicId] = useState<string | null>(null);
  /** The microphone picked in this window; null until the user picks one. */
  const [micChoice, setMicChoice] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [celebrate, setCelebrate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const meetingRef = useRef<Meeting | null>(null);
  const nearBottomRef = useRef(true);

  const status = meeting?.status ?? 'idle';
  const recording = status === 'recording';
  const createdAt = meeting?.createdAt ?? null;

  /** The microphone this recording will use: the pick, else Settings, else the system default. */
  const selectedMicId = micChoice ?? settingsMicId ?? 'auto';
  /** The Settings microphone, named once its label is known. */
  const settingsMic = useMemo(
    () => mics.find((m) => m.id === settingsMicId) ?? null,
    [mics, settingsMicId],
  );
  /** The other microphones; 'default' is the system default, which is listed on its own. */
  const otherMics = useMemo(
    () => mics.filter((m) => m.id !== settingsMicId && m.id !== 'default'),
    [mics, settingsMicId],
  );

  const setCurrentMeeting = useCallback((m: Meeting | null) => {
    meetingRef.current = m;
    setMeeting(m);
  }, []);

  useEffect(() => {
    void window.whispergod.activeMeeting().then((m) => {
      if (m) {
        setCurrentMeeting(m);
        // Merge (don't overwrite) in case live segments already arrived.
        void window.whispergod.getMeeting(m.id).then((r) => {
          if (r) setSegments((prev) => mergeSegments(prev, r.segments));
        });
      }
    });

    const offUpdate = window.whispergod.onMeetingUpdate((u) => {
      const current = meetingRef.current;
      if (u.meetingId !== current?.id) {
        // Never switch away from a meeting that is recording, and never let a
        // Hub rename/folder/notes change for another meeting hijack this view.
        if (current?.status === 'recording') return;
        // Adopt a recording started elsewhere (hotkey, Status bar, Hub): this
        // window is created hidden at boot, so it has no active meeting yet.
        if (u.kind === 'state' && u.meeting?.status === 'recording') {
          setCurrentMeeting(u.meeting);
          setSegments([]);
          setTab('transcript');
        }
        return;
      }
      if (u.kind === 'segment' && u.segment) {
        const seg = u.segment;
        // Insert in start-time order (not plain append) so late chunks land right.
        setSegments((prev) => (prev.some((s) => s.id === seg.id) ? prev : mergeSegments(prev, [seg])));
      } else if (u.kind === 'done' && u.meeting) {
        setCurrentMeeting(u.meeting);
        setTab('summary');
      } else if (u.meeting) {
        setCurrentMeeting(u.meeting);
      }
      if (u.kind === 'error' && u.error) {
        setMeeting((m) => {
          const next = m ? { ...m, status: 'error' as const, error: u.error ?? m.error } : m;
          meetingRef.current = next;
          return next;
        });
      }
    });

    const offCommand = window.whispergodMeeting.onCommand((command) => {
      if (command.type === 'load') {
        // Ignore a load while a capture is running; never switch meetings mid-recording.
        if (meetingRef.current?.status === 'recording') return;
        void window.whispergod.getMeeting(command.meetingId).then((r) => {
          if (r) {
            setCurrentMeeting(r.meeting);
            setSegments(r.segments);
            setTab('transcript');
          }
        });
      }
    });

    return () => {
      offUpdate();
      offCommand();
    };
  }, [setCurrentMeeting]);

  useEffect(() => {
    if (tab !== 'transcript') return;
    const el = scrollRef.current;
    if (el && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [segments, tab]);

  useEffect(() => {
    setTitleDraft(meeting?.title ?? '');
  }, [meeting?.id, meeting?.title]);

  // Reset the mute UI whenever a new meeting becomes active.
  useEffect(() => {
    setMuted(false);
  }, [meeting?.id]);

  // Reset the celebration state when a new meeting starts.
  useEffect(() => {
    setCelebrate(false);
  }, [meeting?.id]);

  // Enumerate microphones for the header switcher (labels need mic permission,
  // which the first recording grants).
  const enumerateMics = useCallback(async (): Promise<void> => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMics(
        devices
          .filter((d) => d.kind === 'audioinput')
          .map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' })),
      );
    } catch {
      /* enumeration is best-effort */
    }
  }, []);

  useEffect(() => {
    void enumerateMics();
    try {
      navigator.mediaDevices.addEventListener('devicechange', enumerateMics);
      return () => navigator.mediaDevices.removeEventListener('devicechange', enumerateMics);
    } catch {
      /* ignore */
    }
  }, [enumerateMics]);

  // Re-enumerate once recording starts, since labels only appear after the
  // first recording grants microphone permission.
  useEffect(() => {
    if (recording) void enumerateMics();
  }, [recording, enumerateMics]);

  // The Settings microphone is a choice of its own: it is listed separately so
  // "System default" really means the system default.
  useEffect(() => {
    void window.whispergod
      .getSettings()
      .then((s) => setSettingsMicId(s.micDeviceId || null))
      .catch(() => undefined);
  }, []);

  // Celebrate the very first finished summary once per install.
  useEffect(() => {
    if (status !== 'done' || !meeting?.summary) return;
    let seen = false;
    try {
      seen = window.localStorage.getItem('wg.notetaker.celebrated') === '1';
    } catch {
      seen = true;
    }
    if (!seen) {
      setCelebrate(true);
      // Record the flag immediately so the celebration shows once per install
      // even if the user never dismisses it.
      try {
        window.localStorage.setItem('wg.notetaker.celebrated', '1');
      } catch {
        /* ignore */
      }
    }
  }, [status, meeting?.summary, meeting?.id]);

  const dismissCelebration = (): void => {
    setCelebrate(false);
    try {
      window.localStorage.setItem('wg.notetaker.celebrated', '1');
    } catch {
      /* ignore */
    }
  };

  function commitTitle(): void {
    const current = meetingRef.current;
    if (!current || titleDraft === current.title) return;
    void window.whispergod.renameMeeting(current.id, titleDraft);
  }

  useEffect(() => {
    setNotesDraft(meeting?.notes ?? '');
    // Flush the outgoing meeting's pending notes when switching (or unmounting)
    // so edits are never lost.
    return flushNotes;
  }, [meeting?.id, flushNotes]);

  function onNotesChange(value: string): void {
    setNotesDraft(value);
    const id = meetingRef.current?.id;
    if (!id) return;
    pendingNote.current = { id, value };
    if (notesTimer.current) window.clearTimeout(notesTimer.current);
    notesTimer.current = window.setTimeout(flushNotes, 500);
  }

  function onTranscriptScroll(): void {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
  }

  async function start(): Promise<void> {
    setBusy(true);
    try {
      // 'auto' reaches the capture as the system default; a device id is used
      // as given. The Settings microphone is passed explicitly, so the label
      // in the switcher always matches what is recorded.
      const m = await window.whispergod.startMeeting(selectedMicId);
      setCurrentMeeting(m);
      setSegments([]);
      setMuted(false);
      nearBottomRef.current = true;
      setTab('transcript');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleMute(): Promise<void> {
    if (!recording) return;
    const next = !muted;
    setMuted(next);
    try {
      await window.whispergod.setMeetingMute(next);
    } catch {
      setMuted(!next);
    }
  }

  async function stop(): Promise<void> {
    setBusy(true);
    try {
      await window.whispergod.stopMeeting();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const transcript = useMemo(() => segments.map((s) => s.text).join('\n'), [segments]);

  return (
    <div className="meet">
      <header className="meet-header">
        <div className="meet-title">
          <span className={`meet-dot ${recording ? 'rec' : status === 'finalizing' ? 'work' : ''}`} />
          {meeting ? (
            <input
              className="meet-title-input"
              value={titleDraft}
              placeholder="Untitled meeting"
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
            ) : (
              <span>{t('meeting.untitled')}</span>
            )}
        </div>
        <div className="meet-meta">
          {recording ? <RecordingTimer createdAt={createdAt} /> : null}
          <span className={`meet-status ${status}`}>{meetingStatusLabel(status)}</span>
          <select
            className="meet-mic"
            value={selectedMicId}
            disabled={recording}
            title={t('meeting.microphone')}
            data-testid="meet-mic"
            onChange={(e) => setMicChoice(e.target.value)}
          >
            <option value="auto">{t('meeting.systemDefault')}</option>
            {settingsMicId ? (
              <option value={settingsMicId}>
                {settingsMic ? `Settings mic — ${settingsMic.label}` : 'Settings mic'}
              </option>
            ) : null}
            {otherMics.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          {recording ? (
            <button
              className={`meet-btn ${muted ? 'mute-on' : 'ghost'}`}
              data-testid="meet-mute"
              aria-pressed={muted}
              title="Mutes your microphone. The system audio keeps recording."
              onClick={() => void toggleMute()}
            >
              {muted ? 'Unmute mic' : 'Mute mic'}
              {muted ? t('meeting.unmute') : t('meeting.mute')}
            </button>
          ) : null}
          {meeting && !recording ? (
            <>
              <button className="meet-btn ghost" onClick={() => void window.whispergod.copyMeeting(meeting.id)}>
                {t('meeting.copy')}
              </button>
              <button className="meet-btn ghost" onClick={() => void window.whispergod.exportMeeting(meeting.id)}>
                {t('meeting.export')}
              </button>
            </>
          ) : null}
          {recording ? (
            <button className="meet-btn stop" disabled={busy} onClick={stop}>
              {t('meeting.stop')}
            </button>
          ) : (
            <button className="meet-btn" disabled={busy || status === 'finalizing'} onClick={start}>
              {status === 'finalizing' ? t('meeting.finishing') : t('meeting.startRecording')}
            </button>
          )}
        </div>
      </header>

      {recording ? <CaptureMeter mics={mics} /> : null}

      <nav className="meet-tabs">
        <button className={tab === 'transcript' ? 'on' : ''} onClick={() => setTab('transcript')}>
          {t('meeting.transcript')}
        </button>
        <button className={tab === 'summary' ? 'on' : ''} onClick={() => setTab('summary')}>
          {t('meeting.summary')}
        </button>
        <button className={tab === 'notes' ? 'on' : ''} onClick={() => setTab('notes')}>
          {t('meeting.notes')}
        </button>
      </nav>

      <main className="meet-body">
        {meeting?.error ? <div className="meet-error">{meeting.error}</div> : null}
        {error ? <div className="meet-error">{error}</div> : null}

        {tab === 'transcript' ? (
          <div className="meet-scroll" ref={scrollRef} onScroll={onTranscriptScroll}>
            {segments.length === 0 ? (
              <div className="meet-empty">
                {recording ? t('meeting.listening') : t('meeting.noTranscript')}
              </div>
            ) : (
              segments.map((s) => (
                <TranscriptSegmentRow key={s.id} segment={s} onRename={renameSpeaker} />
              ))
            )}
          </div>
        ) : tab === 'summary' ? (
          <div className="meet-scroll">
            <section className="meet-panel">
              <h3>{t('meeting.summary')}</h3>
              <div className="meet-pre">{meeting?.summary || (status === 'finalizing' ? 'Generating summary…' : t('meeting.noSummary'))}</div>
            </section>
            <section className="meet-panel">
              <h3>{t('meeting.actionItems')}</h3>
              <div className="meet-pre">{meeting?.actionItems || '—'}</div>
            </section>
            <section className="meet-panel">
              <h3>{t('meeting.fullTranscript')}</h3>
              <div className="meet-pre">{meeting?.transcript || transcript || '—'}</div>
            </section>
          </div>
        ) : (
          <div className="meet-notes">
            {meeting ? (
              <textarea
                className="meet-notes-input"
                value={notesDraft}
                placeholder={t('meeting.notesPlaceholder')}
                onChange={(e) => onNotesChange(e.target.value)}
                onBlur={flushNotes}
              />
            ) : (
              <div className="meet-empty">{t('meeting.noMeeting')}</div>
            )}
          </div>
        )}
      </main>

      {celebrate ? (
        <div className="meet-celebrate" role="dialog" aria-label="First summary ready">
          <div className="meet-celebrate-card">
            <div className="meet-celebrate-art" aria-hidden="true">
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v3M12 18v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M3 12h3M18 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
                <circle cx="12" cy="12" r="3.2" />
              </svg>
            </div>
            <h2>Your first summary is ready</h2>
            <p>whispergod turned this meeting into a summary and action items — all on this device.</p>
            <button className="meet-btn" data-testid="meet-celebrate-dismiss" onClick={dismissCelebration}>
              Nice
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The live capture strip: the microphone level and the device in use.
 *
 * The level comes from the capture itself, so the user can see that the
 * microphone is live before the first transcript segment lands.
 */
const TranscriptSegmentRow = memo(function TranscriptSegmentRow({
  segment,
  onRename,
}: {
  segment: MeetingSegment;
  onRename: (label: string, name: string) => void;
}) {
  return (
    <p className="meet-seg">
      <span className="meet-ts">{formatMs(segment.startMs)}</span>
      {segment.speaker ? <SpeakerChip speaker={segment.speaker} onRename={onRename} /> : null}
      {segment.text}
    </p>
  );
});

const CaptureMeter = memo(function CaptureMeter({ mics }: { mics: Array<{ id: string; label: string; isVirtual?: boolean }> }) {
  const [state, setState] = useState<CaptureState>({ level: 0, deviceId: null, systemAudio: false });
  const t = useT();

  useEffect(() => onCaptureState(setState), []);

  const device = state.deviceId ? mics.find((m) => m.id === state.deviceId) : null;
  const deviceLabel = device?.label ?? (state.deviceId === 'default' ? 'System default microphone' : null);
  const percent = Math.round(state.level * 100);

  return (
    <div className="meet-capture">
      <span
        className="meet-meter"
        role="meter"
        aria-label={t('meeting.micLevel')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        data-testid="meet-level-meter"
      >
        <span className="meet-meter__fill" style={{ width: `${percent}%` }} />
      </span>
      {deviceLabel ? (
        <span className="meet-capture__mic" data-testid="meet-active-mic" title={deviceLabel}>
          {t('meeting.recordingFrom', { device: deviceLabel })}
        </span>
      ) : null}
      {!state.systemAudio ? (
        // The other people in the room are not recorded at all: say so rather
        // than handing back a transcript that is missing half the meeting.
        <span className="meet-capture__warn" data-testid="meet-system-audio-warning">
          System audio is not available on this platform — only the microphone is being recorded.
        </span>
      ) : null}
      {/* The system-audio loopback is a second, independent source: the window
          says whether it is being captured, because the mute button does not
          touch it. */}
      <span className="meet-capture__mic" data-testid="meet-system-audio">
        {state.systemAudio ? 'System audio on' : 'No system audio'}
      </span>
    </div>
  );
});

/**
 * A speaker's name.
 *
 * The local user is always "You". A detected speaker can be renamed, so the
 * transcript can say who actually spoke; the rename applies to every segment
 * that already carries that label.
 */
const SpeakerChip = memo(function SpeakerChip({
  speaker,
  onRename,
}: {
  speaker: string;
  onRename: (label: string, name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(speaker);
  const isYou = speaker === 'You';

  if (!editing) {
    return (
      <button
        type="button"
        className={`meet-spk ${isYou ? 'you' : 'them'}`}
        data-testid={`meet-speaker-${speaker}`}
        title={isYou ? 'You' : 'Rename this speaker'}
        onClick={() => {
          if (isYou) return;
          setDraft(speaker);
          setEditing(true);
        }}
      >
        {speaker}
      </button>
    );
  }

  return (
    <input
      className="meet-spk-edit"
      autoFocus
      value={draft}
      size={Math.max(8, draft.length + 1)}
      data-testid="meet-speaker-rename"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        onRename(speaker, draft);
        setEditing(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          onRename(speaker, draft);
          setEditing(false);
        } else if (e.key === 'Escape') {
          setDraft(speaker);
          setEditing(false);
        }
      }}
    />
  );
});
