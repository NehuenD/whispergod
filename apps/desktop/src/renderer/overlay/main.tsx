import { memo, useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import '@whispergod/ui/surfaces.css';
import type { OverlayPayload, SurfaceEvent } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import './styles.css';

type CSSVars = CSSProperties & Record<`--${string}`, string | number>;

const BAR_SCALES = [0.578, 0.745, 0.87, 0.953, 0.995, 0.995, 0.953, 0.87, 0.745, 0.578];
const BAR_DELAYS = ['0s', '0.1s', '0.2s', '0.3s', '0.4s', '-0.5s', '-0.4s', '-0.3s', '-0.2s', '-0.1s'];

const HIDDEN: OverlayPayload = {
  visible: false,
  state: 'resting',
  label: 'Ready',
  text: null,
  popo: false,
  anchor: null,
};

const Waveform = memo(function Waveform({ live, level }: { live: boolean; level: number }) {
  // The bars are scaled by the real input level, so a silent microphone looks
  // silent instead of pretending to hear something.
  const gain = live ? Math.max(0.08, Math.min(1, level)) : 0.35;
  return (
    <div className={`ov-wave${live ? ' ov-wave--live' : ''}`} aria-hidden="true">
      {BAR_SCALES.map((scale, i) => (
        <span
          key={i}
          className="ov-wave__bar"
          style={
            {
              '--bar-height-scale': scale * gain,
              animationDelay: BAR_DELAYS[i],
            } as CSSVars
          }
        />
      ))}
    </div>
  );
});

const LockIcon = memo(function LockIcon({ locked }: { locked: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      {locked ? <path d="M8 11V7a4 4 0 0 1 8 0v4" /> : <path d="M8 11V7a4 4 0 0 1 7.6-1.7" />}
    </svg>
  );
});

const CloseIcon = memo(function CloseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
});

function App(): JSX.Element {
  const t = useT();
  const [payload, setPayload] = useState<OverlayPayload>(HIDDEN);

  useEffect(
    () =>
      window.whispergod.onSurfaceEvent((event: SurfaceEvent) => {
        if (event.target === 'overlay') setPayload(event.payload);
      }),
    [],
  );

  const { visible, state, label, text, popo, level = 0 } = payload;
  // The state is the core's status bar state; the dot and the waveform are
  // driven from it, so the overlay and the status bar agree.
  const listening = state === 'active_ptt' || state === 'active_popo';
  const processing = state === 'processing' || state === 'initializing';
  const dotClass = state === 'error' ? 'error' : listening ? 'listening' : processing ? 'processing' : 'done';

  return (
    <div className="ov-root" data-visible={visible} data-state={state} data-popo={popo}>
      <div className="ov-panel">
        <div className="ov-head">
          <span className={`ov-dot ov-dot--${dotClass}`} />
          <span className="ov-label" role="status" aria-live="polite">
              {label}
            </span>
          <button
            className={`ov-icon${popo ? ' ov-icon--on' : ''}`}
            aria-label={popo ? 'Stop listening' : 'Keep listening after you release the key'}
            aria-pressed={popo}
            onClick={() => window.whispergod.sendSurfaceAction({ target: 'overlay', action: 'popo', popo: !popo })}
          >
            <LockIcon locked={popo} />
          </button>
          <button
            className="ov-icon"
            aria-label={t('overlay.dismiss')}
            onClick={() => window.whispergod.sendSurfaceAction({ target: 'overlay', action: 'dismiss' })}
          >
            <CloseIcon />
          </button>
        </div>

        {(listening || processing) && <Waveform live={listening} level={level} />}

        {text ? (
          <div className="ov-text" title={text}>
            {text}
          </div>
        ) : (
          <div className="ov-text ov-text--hint">
            {listening ? 'Speak now — release to insert.' : processing ? 'Cleaning up your words…' : ''}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <AppLocaleProvider>
    <App />
  </AppLocaleProvider>,
);
