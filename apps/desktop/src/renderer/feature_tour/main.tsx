import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@whispergod/ui/surfaces.css';
import type { SurfaceEvent, TourAction, TourPayload } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import './styles.css';

const PAD = 8;

/** The elements the coach can hold the focus. */
const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function App(): JSX.Element {
  const [tour, setTour] = useState<TourPayload | null>(null);
  const [index, setIndex] = useState(0);
  const t = useT();
  const coachRef = useRef<HTMLDivElement | null>(null);
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  /** The step the tour is on, kept in a ref so key presses cannot outrun it. */
  const indexRef = useRef(0);
  const [coachH, setCoachH] = useState(0);

  useLayoutEffect(() => {
    setCoachH(coachRef.current?.offsetHeight ?? 0);
  }, [tour, index]);

  useEffect(
    () =>
      window.whispergod.onSurfaceEvent((event: SurfaceEvent) => {
        if (event.target !== 'tour') return;
        indexRef.current = 0;
        setTour(event.payload);
        setIndex(0);
        // The host shows the window only once the payload is on screen: a
        // message that arrives before the renderer listens used to leave an
        // invisible full-screen window with no way to dismiss it.
        if (event.payload) {
          window.whispergod.sendSurfaceAction({ target: 'tour', action: 'ready', tourId: event.payload.tourId });
        }
      }),
    [],
  );

  // Progress (next/back) is reported to the host so it knows the tour is
  // still running; only a finished or dismissed tour closes the surface.
  const send = (action: 'next' | 'back' | 'done' | 'dismiss', stepAction?: TourAction): void => {
    if (tour) window.whispergod.sendSurfaceAction({ target: 'tour', action, tourId: tour.tourId, stepAction });
  };

  const finish = (action: 'done' | 'dismiss'): void => {
    send(action);
    setTour(null);
  };

  const step = tour ? (tour.steps[Math.min(index, tour.steps.length - 1)] ?? null) : null;
  const isLast = !!tour && index >= tour.steps.length - 1;

  /** The next step, or the end of the tour on the last one. */
  const goNext = (): void => {
    if (!tour || !step) return;
    const last = tour.steps.length - 1;
    // The index is kept in a ref as well, so two key presses that arrive
    // before a re-render still move one step each.
    const from = Math.min(indexRef.current, last);
    const to = Math.min(from + 1, last);
    if (to === from) {
      // The last step: finish, carrying whatever action it has.
      send('done', step.action);
      setTour(null);
      return;
    }
    indexRef.current = to;
    send('next');
    setIndex(to);
  };

  const goBack = (): void => {
    const to = Math.max(indexRef.current - 1, 0);
    indexRef.current = to;
    send('back');
    setIndex(to);
  };

  useEffect(() => {
    if (!tour) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        finish('dismiss');
        return;
      }
      // The arrow keys move through the tour, and the right one finishes it
      // on the last step, so the whole tour can be done from the keyboard.
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (indexRef.current > 0) goBack();
        return;
      }
      if (e.key !== 'Tab') return;
      // The coach is a dialog: the focus stays inside it.
      const items = coachRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (!items || items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = !!active && !!coachRef.current?.contains(active);
      if (e.shiftKey && (!inside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tour, index]);

  // Put the focus on the primary action when the step changes, so a keyboard
  // user is not left on the document body.
  useEffect(() => {
    if (!tour) return;
    primaryRef.current?.focus();
  }, [tour, index]);

  if (!tour || tour.steps.length === 0) return <div className="wg-tour-root" />;
  if (!step) return <div className="wg-tour-root" />;
  const anchor = step.anchor ?? null;

  // The anchors are in screen coordinates; the tour window may not start at
  // the screen's origin (a second monitor), so the offset is removed.
  const originX = window.screenX;
  const originY = window.screenY;
  const anchorRect = anchor
    ? { x: anchor.x - originX, y: anchor.y - originY, width: anchor.width, height: anchor.height }
    : null;

  // Callout: sit under the spotlight when there is room, else above it.
  const coachHeight = coachH || 220;
  const rawTop = anchorRect
    ? anchorRect.y + anchorRect.height + 12 + coachHeight < window.innerHeight
      ? anchorRect.y + anchorRect.height + 12
      : anchorRect.y - coachHeight - 12
    : (window.innerHeight - 200) / 2;
  const rawLeft = anchorRect ? anchorRect.x + anchorRect.width / 2 - 160 : (window.innerWidth - 320) / 2;
  const calloutStyle = {
    left: Math.min(Math.max(rawLeft, PAD), Math.max(PAD, window.innerWidth - 320 - PAD)),
    top: Math.min(Math.max(rawTop, PAD), Math.max(PAD, window.innerHeight - coachHeight - PAD)),
  };

  return (
    <div className="wg-tour-root" data-testid="feature-tour">
      {anchorRect ? (
        <div
          className="wg-tour-ring"
          style={{
            left: anchorRect.x - PAD,
            top: anchorRect.y - PAD,
            width: anchorRect.width + PAD * 2,
            height: anchorRect.height + PAD * 2,
          }}
        />
      ) : (
        <div className="wg-tour-dim" />
      )}

      <div
        ref={coachRef}
        className="wg-coach"
        style={calloutStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wg-tour-title"
        aria-describedby="wg-tour-body"
        data-testid={`tour-step-${step.id}`}
        // The tour window covers the screen, so it is click-through; the
        // callout takes the clicks while the pointer is on it.
        onPointerEnter={() => window.whispergod.setSurfaceInteractive('tour', true)}
        onPointerLeave={() => window.whispergod.setSurfaceInteractive('tour', false)}
      >
        <div className="wg-coach__title" id="wg-tour-title">
          {step.title}
        </div>
        <div className="wg-coach__body" id="wg-tour-body">
          {step.body}
        </div>
        <div className="wg-coach__keys">{t('tour.keys')}</div>
        <div className="wg-coach__foot">
          <div className="wg-coach__dots" aria-hidden="true">
            {tour.steps.map((s, i) => (
              <span key={s.id} className={`wg-coach__dot${i === index ? ' wg-coach__dot--on' : ''}`} />
            ))}
          </div>
          <div className="wg-coach__actions">
            <button className="wg-sbtn wg-sbtn--ghost" onClick={() => finish('dismiss')}>
              {t('tour.skip')}
            </button>
            {index > 0 ? (
              <button
                className="wg-sbtn wg-sbtn--ghost"
                onClick={() => {
                  goBack();
                }}
              >
                {t('tour.back')}
              </button>
            ) : null}
            <button
              ref={primaryRef}
              className="wg-sbtn wg-sbtn--primary"
              data-testid="tour-next"
              onClick={() => {
                goNext();
              }}
            >
              {isLast ? step.cta ?? t('tour.done') : t('tour.next')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <AppLocaleProvider>
    <App />
  </AppLocaleProvider>,
);
