import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import {
  FLOW_BAR_STATES,
  applyFlowBarDictation,
  applyFlowBarEvent,
  computeFlowBarView,
  initialFlowBarModel,
  toFlowBarDictation,
  upcomingEvents,
  type CalendarEvent,
  type FlowBarEvent,
  type FlowBarModel,
  type FlowBarState,
  type FlowBarView,
  type Settings,
} from '@whispergod/core';
import type { AppNoticeAction, FlowBarHostEvent } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import { createSoundPlayer } from './sounds.js';
import './styles.css';

/** CSS custom properties passed through React `style`. */
type CSSVars = CSSProperties & Record<`--${string}`, string | number>;

/** Symmetric bar envelope + staggered delays for the waveform. */
const BAR_SCALES = [0.578, 0.745, 0.87, 0.953, 0.995, 0.995, 0.953, 0.87, 0.745, 0.578];
const BAR_DELAYS = ['0s', '0.1s', '0.2s', '0.3s', '0.4s', '-0.5s', '-0.4s', '-0.3s', '-0.2s', '-0.1s'];

/**
 * Map a host event onto the bar model.
 *
 * The host can push events the bar does not model; those are ignored rather
 * than guessed at, so the bar only ever shows a state it can explain.
 */
function toFlowBarEvent(event: FlowBarHostEvent): FlowBarEvent | null {
  switch (event.type) {
    case 'polish':
      return { type: 'polish', phase: event.phase };
    case 'auto-cleanup-completed':
      return { type: 'auto-cleanup-completed' };
    default:
      return null;
  }
}

const Waveform = memo(function Waveform({ mode, level }: { mode: FlowBarView['waveform']; level: number }) {
  return (
    <div
      className={`fb-wave fb-wave--${mode}`}
      style={{ '--audio-scale': level } as CSSVars}
      data-testid="fb-waveform"
      aria-hidden="true"
    >
      {BAR_SCALES.map((scale, i) => (
        <span
          key={i}
          className="fb-wave__bar"
          style={{ '--bar-height-scale': scale, animationDelay: BAR_DELAYS[i] } as CSSVars}
        />
      ))}
    </div>
  );
});

/**
 * Owns the high-frequency audio level subscription (~30 Hz) so live RMS
 * level updates never re-render the rest of the status bar shell.
 */
const LiveWaveform = memo(function LiveWaveform({
  mode,
  listening,
}: {
  mode: FlowBarView['waveform'];
  listening: boolean;
}) {
  const [level, setLevel] = useState(0.12);

  useEffect(() => {
    if (!listening) setLevel(0.12);
  }, [listening]);

  useEffect(
    () =>
      window.whispergod.onFlowBarEvent((event) => {
        if (event.type === 'level') setLevel(levelScale(event.rms));
      }),
    [],
  );

  return <Waveform mode={mode} level={level} />;
});

/**
 * The live capture level, mapped onto the height of the waveform.
 *
 * A silent room still shows a small movement; speech fills the bars.
 */
function levelScale(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0.12;
  return Math.min(1, Math.max(0.12, rms * 6));
}

function CalendarIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}

function LensIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function ChevronUp() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m18 15-6-6-6 6" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

/** The padlock that pins a running dictation. */
function LockIcon({ locked }: { locked: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      {locked ? <path d="M8 11V7a4 4 0 0 1 8 0v4" /> : <path d="M8 11V7a4 4 0 0 1 7.6-1.7" />}
    </svg>
  );
}

/** The grip the user drags the status bar by. */
function DragIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="9" cy="6" r="1.6" />
      <circle cx="15" cy="6" r="1.6" />
      <circle cx="9" cy="12" r="1.6" />
      <circle cx="15" cy="12" r="1.6" />
      <circle cx="9" cy="18" r="1.6" />
      <circle cx="15" cy="18" r="1.6" />
    </svg>
  );
}

type HoverCard = 'notetaker' | 'calendar';

/**
 * The contextual hints the bubble rotates through.
 *
 * They are the things a new user does not know: the Caps Lock gesture, the
 * Lens, the Scratchpad. The host can push its own hint (a refused paste, a
 * failed formatting) and that one wins.
 */
const ROTATING_HINTS: Record<string, string[]> = {
  resting: [
    'Hold Caps Lock to dictate.',
    'Ctrl+Alt+Space asks the Lens about your screen.',
    'Ctrl+Alt+S opens the Scratchpad.',
  ],
  active: ['Speak now. Press Finish when you are done.'],
  processing: ['Transcribing…'],
};

const HINT_ROTATION_MS = 12_000;

/** How far ahead the status bar looks for calendar events. */
const CALENDAR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How many events the hover card lists. */
const CALENDAR_CARD_LIMIT = 3;

/** How often the status bar re-reads the calendar state.
 *
 * Five minutes, not one: the host refreshes the feed on its own timer and a
 * hidden bar has nobody reading the result, so the faster poll was pure wakeups.
 * Coming back into view re-reads immediately (below), which is what freshness
 * actually needs.
 */
const CALENDAR_POLL_MS = 5 * 60_000;

/**
 * The host API, with the navigation target `openHub` accepts.
 *
 * The host opens the hub at a navigation target when one is given, so a
 * renderer can ask for a specific surface: `settings:s-calendar` opens the
 * hub's Settings at the Calendar section.
 */
type HubNavigator = { openHub: (target?: string) => Promise<void> };

/** Open the hub's Calendar settings section. */
function openCalendarSettings(): Promise<void> {
  const hub: HubNavigator = window.whispergod;
  return hub.openHub('settings:s-calendar');
}

/** What the status bar knows about the calendar subscription. */
interface CalendarState {
  /** The calendar is switched on in Settings. */
  enabled: boolean;
  /** A feed is configured: a URL or a local file. */
  configured: boolean;
  /** How many events are coming up. */
  upcoming: number;
  /** The soonest upcoming event. */
  next: CalendarEvent | null;
  /** The next few events, so the card can list what is coming up. */
  events: CalendarEvent[];
}

/** A short label for an event title, so the bubble stays narrow. */
function shortTitle(title: string, max = 24): string {
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

/** A compact time for an event start ("14:30", "Tue 09:00"). */
function eventTime(iso: string): string {
  const start = new Date(iso);
  if (Number.isNaN(start.getTime())) return '';
  const time = start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  if (start.toDateString() === now.toDateString()) return time;
  return `${start.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
}

/** 118ms / 6.4s */
function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function App(): JSX.Element {
  const [model, setModel] = useState<FlowBarModel>(() => initialFlowBarModel());
  const [soundsEnabled, setSoundsEnabled] = useState(true);
  const [hoverBar, setHoverBar] = useState(false);
  /** True while the keyboard focus is inside the bar. */
  const [focusInBar, setFocusInBar] = useState(false);
  const [card, setCard] = useState<HoverCard | null>(null);
  /** A notice raised by the status bar or main process (errors, silent confirmations). */
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeAction, setNoticeAction] = useState<AppNoticeAction | null>(null);
  const noticeTimer = useRef<number | null>(null);
  /** The configured microphone, so a Notetaker start uses the same device. */
  const [micDeviceId, setMicDeviceId] = useState<string | null>(null);
  /** Per-stage timings for the last dictation, shown briefly on completion. */
  const [timing, setTiming] = useState<{ asrMs: number; formatMs: number; totalMs: number } | null>(null);
  /** The calendar subscription: what is configured and what is next. */
  const [calendar, setCalendar] = useState<CalendarState | null>(null);
  /** The rotating contextual hint in the bubble. */
  const [hintIndex, setHintIndex] = useState(0);
  const player = useMemo(() => createSoundPlayer(), []);
  const lastSoundRef = useRef('');
  const cardCloseTimer = useRef<number | null>(null);
  /** The bar's root, so the keyboard focus can be tracked inside it. */
  const rootRef = useRef<HTMLDivElement | null>(null);

  const view = useMemo(() => computeFlowBarView(model), [model]);
  // A notice raised here wins over the transcript the bar would otherwise show.
  const detail = notice ?? view.detail;
  // The pill's copy follows the app's language; the English label is the
  // fallback when the key is not in the catalog.
  const t = useT();
  const label = view.labelKey ? t(view.labelKey) : view.label;

  // The rotating hint: the bubble cycles through the hints for the current
  // state, and a hint the host pushed wins over them.
  const hintGroup = view.state.startsWith('active')
    ? ROTATING_HINTS.active!
    : view.state === 'processing'
      ? ROTATING_HINTS.processing!
      : ROTATING_HINTS.resting!;
  useEffect(() => {
    const timer = window.setInterval(() => {
      // A hidden window has nobody reading the hint; advancing it only re-renders
      // the hidden bar. The rotation resumes on the next visible tick.
      if (document.visibilityState !== 'visible') return;
      setHintIndex((i) => (i + 1) % Math.max(1, hintGroup.length));
    }, HINT_ROTATION_MS);
    return () => window.clearInterval(timer);
  }, [hintGroup.length]);
  const rotatingHint = hintGroup[hintIndex % hintGroup.length] ?? '';
  const nudge = model.nudge ?? rotatingHint;

  // Respect the user's sound preference and remember the configured microphone.
  useEffect(() => {
    const apply = (s: Settings): void => {
      setSoundsEnabled(s.sounds);
      setMicDeviceId(s.micDeviceId);
    };
    void window.whispergod.getSettings().then(apply).catch(() => undefined);
    return window.whispergod.onSettingsChanged(apply);
  }, []);

  // The calendar subscription. The host re-reads the feed on its own timer, so
  // this only re-reads what the host already knows.
  const loadCalendar = useCallback((): void => {
    void window.whispergod
      .getSettings()
      .then((settings) => window.whispergod.listCalendarEvents().then((all) => ({ settings, all })))
      .then(({ settings, all }) => {
        const upcoming = upcomingEvents(all, new Date().toISOString(), CALENDAR_WINDOW_MS);
        setCalendar({
          enabled: settings.calendar.enabled,
          configured: Boolean(settings.calendar.url.trim() || settings.calendar.filePath.trim()),
          upcoming: upcoming.length,
          next: upcoming[0] ?? null,
          events: upcoming.slice(0, CALENDAR_CARD_LIMIT),
        });
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadCalendar();
    const timer = window.setInterval(() => {
      // The bar lives in the tray for hours: a hidden tick is a settings read and
      // an events read nobody sees. Showing the bar re-reads immediately instead.
      if (document.visibilityState !== 'visible') return;
      loadCalendar();
    }, CALENDAR_POLL_MS);
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') loadCalendar();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [loadCalendar]);

  // Dictation pipeline → view model. A new capture clears transient overlays.
  useEffect(
    () =>
      window.whispergod.onDictationUpdate((u) => {
        setModel((m) => {
          const next = applyFlowBarDictation(m, toFlowBarDictation(u));
          // The automatic cleanup (the formatting pass) ran and produced the
          // text: confirm it in the bar instead of only showing the paste.
          if (u.status === 'idle' && u.outcome === 'formatted') {
            return applyFlowBarEvent(next, { type: 'auto-cleanup-completed' });
          }
          return next;
        });
        // Show the stage breakdown once the dictation completes; clear it as soon
        // as a new session starts.
        if (u.status === 'idle' && (u.asrMs != null || u.formatMs != null)) {
          setTiming({ asrMs: u.asrMs ?? 0, formatMs: u.formatMs ?? 0, totalMs: u.latencyMs ?? 0 });
        } else if (u.status !== 'idle') {
          setTiming(null);
          if (noticeTimer.current) {
            window.clearTimeout(noticeTimer.current);
            noticeTimer.current = null;
          }
          setNotice(null);
          setNoticeAction(null);
        }
      }),
    [],
  );

  // Host-pushed transient events (polish phases, completions). Live capture
  // levels are handled directly by <LiveWaveform />.
  useEffect(
    () =>
      window.whispergod.onFlowBarEvent((event) => {
        if (event.type === 'level') return;
        const barEvent = toFlowBarEvent(event);
        if (!barEvent) return;
        setModel((m) => applyFlowBarEvent(m, barEvent));
      }),
    [],
  );

  // Design/review affordance: pin any state with `?state=<state>`.
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('state');
    if (requested && (FLOW_BAR_STATES as readonly string[]).includes(requested)) {
      setModel((m) => applyFlowBarEvent(m, { type: 'preview', state: requested as FlowBarState }));
    }
  }, []);

  // Play a cue only when the (state, sound) pair actually changes.
  useEffect(() => {
    const key = `${view.state}:${view.sound ?? ''}`;
    if (key === lastSoundRef.current) return;
    lastSoundRef.current = key;
    if (soundsEnabled && view.sound) player.play(view.sound);
  }, [view.state, view.sound, soundsEnabled, player]);

  // Expire transient overlays after the state's documented delay.
  useEffect(() => {
    const delay = view.autoDismissMs;
    if (delay == null || !model.overlay || hoverBar || card !== null) return;
    const t = window.setTimeout(() => {
      setNotice(null);
      setNoticeAction(null);
      setModel((m) => applyFlowBarEvent(m, { type: 'dismiss' }));
    }, delay);
    return () => window.clearTimeout(t);
  }, [view.state, view.autoDismissMs, model.overlay, hoverBar, card]);

  // Notices raised by the main process (errors/refusals or silent auto-learn toasts).
  useEffect(() => {
    return window.whispergod.onAppNotice((incoming) => {
      if (noticeTimer.current) {
        window.clearTimeout(noticeTimer.current);
        noticeTimer.current = null;
      }
      const text = incoming.detail ? `${incoming.title} ${incoming.detail}` : incoming.title;
      setNotice(text);
      if (incoming.silent) {
        setNoticeAction(incoming.action ?? null);
        const ttl = incoming.ttlMs ?? 6000;
        noticeTimer.current = window.setTimeout(() => {
          noticeTimer.current = null;
          setNotice(null);
          setNoticeAction(null);
        }, ttl);
        return;
      }
      setNoticeAction(null);
      setModel((m) =>
        applyFlowBarEvent(applyFlowBarEvent(m, { type: 'preview', state: 'error' }), {
          type: 'nudge',
          text,
        }),
      );
    });
  }, []);
  useEffect(
    () => () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  // Opt the transparent panel into pointer input only while the user is on the
  // pill or a hover card, so the big panel never blocks the app behind it.
  // The keyboard counts too: a user who tabs into the bar has to be able to
  // press its buttons.
  const interactive = hoverBar || card !== null || focusInBar;
  useEffect(() => {
    window.whispergod.setFlowBarInteractive(interactive);
  }, [interactive]);
  useEffect(
    () => () => {
      window.whispergod.setFlowBarInteractive(false);
    },
    [],
  );

  // Release the audio context when the status window unmounts.
  useEffect(
    () => () => {
      player.dispose();
    },
    [player],
  );

  /**
   * The pointer is over the bar or one of its popovers.
   *
   * The pill and the bubble are separate elements with a gap between them, so
   * the interaction is released a moment after the pointer leaves: otherwise
   * the panel turns click-through while the pointer crosses the gap and the
   * bubble cannot be clicked.
   */
  const hoverTimer = useRef<number | null>(null);
  const enterBar = (): void => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHoverBar(true);
  };
  const leaveBar = (): void => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      setHoverBar(false);
    }, 250);
  };
  useEffect(
    () => () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    },
    [],
  );

  // The keyboard focus inside the bar keeps the panel interactive too.
  useEffect(() => {
    const onFocusIn = (e: FocusEvent): void => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) setFocusInBar(true);
    };
    const onFocusOut = (e: FocusEvent): void => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) setFocusInBar(false);
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  const openCard = (kind: HoverCard): void => {
    if (cardCloseTimer.current) {
      window.clearTimeout(cardCloseTimer.current);
      cardCloseTimer.current = null;
    }
    // The calendar card shows live state, so it is re-read when it opens.
    if (kind === 'calendar') loadCalendar();
    setCard(kind);
  };

  const scheduleCloseCard = (): void => {
    cardCloseTimer.current = window.setTimeout(() => setCard(null), 180);
  };

  useEffect(
    () => () => {
      if (cardCloseTimer.current) {
        window.clearTimeout(cardCloseTimer.current);
        cardCloseTimer.current = null;
      }
    },
    [],
  );

  // The Notetaker can refuse to start (e.g. the microphone is unavailable), and
  // that rejection used to be swallowed, so the click looked like a no-op.
  // The refusal is shown in the bar's error state, which auto-dismisses.
  const startNotetaker = (): void => {
    setNotice(null);
    void window.whispergod.startMeeting(micDeviceId ?? undefined).catch((err: unknown) => {
      setNotice((err as Error).message);
      setModel((m) => applyFlowBarEvent(m, { type: 'preview', state: 'error' }));
    });
    setCard(null);
  };

  // The Screen Lens captures the screen context when it opens, so the answer is
  // about the app the user was in, not the bar they clicked.
  const openLens = (): void => {
    setNotice(null);
    void window.whispergod.openLens().catch((err: unknown) => {
      setNotice((err as Error).message);
      setModel((m) => applyFlowBarEvent(m, { type: 'preview', state: 'error' }));
    });
  };

  const onAction = (id: string): void => {
    if (id === 'undo') void window.whispergod.undoPaste();
    else if (id === 'undo-learned') {
      const opId = noticeAction?.id === 'undo-learned' ? noticeAction.operationId : '';
      if (!opId) return;
      if (noticeTimer.current) {
        window.clearTimeout(noticeTimer.current);
        noticeTimer.current = null;
      }
      setNoticeAction(null);
      void window.whispergod
        .undoLearnedDictionary(opId)
        .then((deleted) => {
          setNotice(deleted > 0 ? 'Removed from Dictionary' : 'Already edited or kept');
          noticeTimer.current = window.setTimeout(() => {
            noticeTimer.current = null;
            setNotice(null);
          }, 2200);
        })
        .catch(() => setNotice(null));
    }
    else if (id === 'start-notetaker') startNotetaker();
    else if (id === 'connect-calendar') void openCalendarSettings();
    else if (id === 'settings') void window.whispergod.openHub();
    // A failed polish is retried with the same instruction: a new dictation
    // would not polish anything.
    else if (id === 'retry-polish') void window.whispergod.retryPolish();
    else if (id === 'finish') void window.whispergod.finishDictation();
    // A visible notice means the last failure was the Notetaker start, so
    // "Try again" retries that instead of starting a dictation.
    else if (id === 'retry') {
      if (notice) startNotetaker();
      else void window.whispergod.toggleDictation();
    }
  };

  const nextEvent = calendar?.next ?? null;
  /** The events the card lists: what is actually coming up. */
  const upcomingMeetings = calendar?.events ?? [];

  /** What the calendar card says: the real state of the subscription. */
  const calendarBody = ((): string => {
    if (!calendar) return 'Checking your calendar…';
    if (!calendar.configured) {
      return 'No calendar feed yet. Point whispergod at an .ics URL or a local file — no account, no OAuth.';
    }
    if (!calendar.enabled) return 'Your feed is set, but the calendar is switched off.';
    if (calendar.upcoming === 0) return 'Your calendar is connected. Nothing is coming up in the next few days.';
    return `${calendar.upcoming} event${calendar.upcoming === 1 ? '' : 's'} coming up.`;
  })();

  return (
    <div className="fb-root" ref={rootRef} data-bar-position="left" data-state={view.state}>
      <div className="fb-stage">
        <div
          className="fb-layer"
          data-visible={card !== null}
          onPointerEnter={() => {
            if (cardCloseTimer.current) {
              window.clearTimeout(cardCloseTimer.current);
              cardCloseTimer.current = null;
            }
          }}
        >
          {card === 'notetaker' ? (
            <div className="fb-card" data-testid="notetaker-hover-card" onPointerLeave={() => setCard(null)}>
              <div className="fb-card__head">
                <span className="fb-card__title">
                  Notetaker <span className="fb-card__badge">New</span>
                </span>
                <button
                  className="fb-card__close"
                  data-testid="notetaker-hover-card-close"
                  aria-label="Close"
                  onClick={() => setCard(null)}
                >
                  <CloseIcon />
                </button>
              </div>
              <p className="fb-card__body">Transcribe meetings with Notetaker. Get a full transcript with accurate notes and action items, all without typing.</p>
              <div className="fb-card__actions">
                <button className="fb-btn fb-btn--ghost" data-testid="notetaker-hover-card-learn" onClick={() => void window.whispergod.openHub()}>
                  See how it works
                </button>
                <button className="fb-btn fb-btn--primary" data-testid="notetaker-hover-card-start" onClick={startNotetaker}>
                  Start Notetaker
                </button>
              </div>
            </div>
          ) : null}
          {card === 'calendar' ? (
            <div className="fb-card" data-testid="calendar-connect-hover-card" onPointerLeave={() => setCard(null)}>
              <div className="fb-card__head">
                <span className="fb-card__title">
                  {calendar?.configured ? 'Upcoming meetings' : 'Connect your calendar'}
                </span>
              </div>
              {upcomingMeetings.length > 0 ? (
                <p className="fb-card__body" data-testid="calendar-upcoming-list">
                  {upcomingMeetings.map((event, index) => (
                    <span key={event.uid} data-testid={index === 0 ? 'calendar-next-event' : undefined}>
                      {index > 0 ? <br /> : null}
                      {shortTitle(event.title, 28)} · {eventTime(event.start)}
                    </span>
                  ))}
                </p>
              ) : (
                <p className="fb-card__body">{calendarBody}</p>
              )}
              <div className="fb-card__actions">
                <button className="fb-btn fb-btn--ghost" data-testid="calendar-connect-hover-card-not-now" onClick={() => setCard(null)}>
                  Not now
                </button>
                <button className="fb-btn fb-btn--primary" data-testid="calendar-connect-hover-card-connect" onClick={() => void openCalendarSettings()}>
                  {calendar?.configured ? 'Calendar settings' : 'Connect calendar'}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <div
          className="fb-pill"
          data-testid="status-indicator"
          data-indicator-state={view.state}
          style={{ anchorName: '--status-bubble' } as CSSVars}
          onPointerEnter={enterBar}
          onPointerLeave={leaveBar}
        >
          {/* The grip: the user drags the bar to where they want it. */}
          <span
            className="fb-drag"
            data-testid="flowbar-drag-handle"
            title="Drag to move the status bar"
            aria-label="Drag to move the status bar"
            style={
              {
                WebkitAppRegion: 'drag',
                display: 'inline-flex',
                alignItems: 'center',
                opacity: 0.45,
                cursor: 'grab',
                pointerEvents: 'auto',
              } as CSSProperties
            }
          >
            <DragIcon />
          </span>
          {view.showCancel ? (
            <button
              className="fb-icon"
              data-testid="status-cancel-button"
              aria-label="Cancel dictation"
              onClick={() => void window.whispergod.cancelDictation()}
            >
              <CloseIcon />
            </button>
          ) : null}

          {view.showWaveform ? (
            <LiveWaveform mode={view.waveform} listening={model.dictation.status === 'listening'} />
          ) : (
            <span className={`fb-dot fb-dot--${view.tone}`} />
          )}

          <div className="fb-copy">
            {/* The status region: the bar's state changes are announced here,
                because the bar is often the only thing on screen. */}
            <span className="fb-label" role="status" aria-live="polite">
              {label}
            </span>
            {detail && view.state !== 'active_ptt' && view.state !== 'active_popo' ? (
              <span className="fb-detail" title={detail}>
                {detail}
              </span>
            ) : null}
            {timing ? (
              <span
                className="fb-timing"
                data-testid="status-timing"
                title="Time from key release to inserted text, by stage"
              >
                asr {fmtMs(timing.asrMs)} &middot; fmt {fmtMs(timing.formatMs)} &middot; total {fmtMs(timing.totalMs)}
              </span>
            ) : null}
          </div>

          {noticeAction ? (
            <button
              className="fb-action"
              data-testid={`status-action-${noticeAction.id}`}
              onClick={() => onAction(noticeAction.id)}
            >
              {noticeAction.label}
            </button>
          ) : view.action ? (
            <button className="fb-action" data-testid={`status-action-${view.action.id}`} onClick={() => onAction(view.action!.id)}>
              {view.action.label}
            </button>
          ) : null}

          {view.showOptions ? (
            <button className="fb-icon" title="Options" aria-label="Options" onClick={() => void window.whispergod.openFlowBarMenu()}>
              &#8943;
            </button>
          ) : null}

          {view.showLock ? (
            <button
              className={`fb-icon${view.locked ? ' fb-icon--on' : ''}`}
              data-testid="status-lock-button"
              aria-label={view.locked ? 'Stop listening' : 'Keep listening after you release the key'}
              aria-pressed={view.locked}
              title={view.locked ? 'Stop listening' : 'Keep listening after you release the key'}
              onClick={() => void window.whispergod.setDictationLocked(!view.locked)}
            >
              <LockIcon locked={view.locked} />
            </button>
          ) : null}

        </div>

        <div className="fb-bubble" data-testid="status-bubble" onPointerEnter={enterBar} onPointerLeave={leaveBar}>
        </div>

        {nudge ? (
          <div className="fb-nudge" data-testid="status-nudge">
            {nudge}
          </div>
        ) : null}
        <div className="fb-bubble" data-testid="status-bubble">
          <button
            className="fb-bubble__btn"
            data-testid="meeting-drawer-button"
            aria-label={upcomingMeetings.length > 0 ? 'Upcoming meetings' : 'Calendar'}
            aria-haspopup="menu"
            onPointerEnter={() => openCard('calendar')}
            onPointerLeave={scheduleCloseCard}
            onClick={() => {
              // With a calendar the button leads to the list of what is coming
              // up; without one it leads to the subscription, because there is
              // nothing to show yet.
              if (calendar?.configured) void window.whispergod.openHub('history');
              else void openCalendarSettings();
            }}
          >
            <CalendarIcon />
            {nextEvent ? (
              <>
                <span data-testid="calendar-next-title">{shortTitle(nextEvent.title)}</span>
                <span className="fb-detail">{eventTime(nextEvent.start)}</span>
              </>
            ) : (
              <ChevronUp />
            )}
          </button>
          <button
            className="fb-bubble__btn fb-bubble__btn--wide"
            data-testid="notetaker-button"
            onPointerEnter={() => openCard('notetaker')}
            onPointerLeave={scheduleCloseCard}
            onClick={startNotetaker}
          >
            Start Notetaker
          </button>
          <button
            className="fb-bubble__btn"
            data-testid="lens-button"
            title="Ask about what is on the screen"
            onClick={openLens}
          >
            <LensIcon />
          </button>
        </div>
      </div>
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <AppLocaleProvider>
      <App />
    </AppLocaleProvider>,
  );
}

export { App as FlowBarApp };
