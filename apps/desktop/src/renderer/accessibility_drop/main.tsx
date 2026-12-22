import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@whispergod/ui/surfaces.css';
import type { A11yPayload, SurfaceEvent } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import './styles.css';

const HIDDEN: A11yPayload = { show: false };

function HandIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
}

function App(): JSX.Element {
  const [payload, setPayload] = useState<A11yPayload>(HIDDEN);
  const t = useT();

  useEffect(
    () =>
      window.whispergod.onSurfaceEvent((event: SurfaceEvent) => {
        if (event.target === 'a11y') setPayload(event.payload);
      }),
    [],
  );

  return (
    <div className="wg-a11y" data-visible={payload.show}>
      <span className="wg-a11y__icon">
        <HandIcon />
      </span>
      <div className="wg-a11y__text">
        <div className="wg-a11y__title">
          {payload.titleKey ? t(payload.titleKey) : (payload.title ?? t('a11y.title'))}
        </div>
        <div className="wg-a11y__body">
          {payload.body ?? t('a11y.body')}
        </div>
      </div>
      <div className="wg-a11y__actions">
        <button
          className="wg-sbtn wg-sbtn--ghost"
          data-testid="a11y-dismiss"
          onClick={() => window.whispergod.sendSurfaceAction({ target: 'a11y', action: 'dismiss' })}
        >
          {t('a11y.notNow')}
        </button>
        <button
          className="wg-sbtn wg-sbtn--primary"
          data-testid="a11y-open-settings"
          title="Open the Shortcuts section of the Settings"
          onClick={() => window.whispergod.sendSurfaceAction({ target: 'a11y', action: 'open-settings' })}
        >
          {t('a11y.settings')}
        </button>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <AppLocaleProvider>
    <App />
  </AppLocaleProvider>,
);
