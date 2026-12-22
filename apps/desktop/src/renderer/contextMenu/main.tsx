import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@whispergod/ui/surfaces.css';
import type { MenuPayload, SurfaceEvent } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import './styles.css';

function App(): JSX.Element {
  const [menu, setMenu] = useState<MenuPayload | null>(null);
  const t = useT();

  useEffect(
    () =>
      window.whispergod.onSurfaceEvent((event: SurfaceEvent) => {
        if (event.target === 'menu') setMenu(event.payload);
      }),
    [],
  );

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        window.whispergod.sendSurfaceAction({ target: 'menu', action: 'close' });
        setMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);

  // The menu window covers the whole display, so it must be click-through:
  // the user has to be able to keep working in the app the menu came from.
  // It only takes the clicks while the pointer is over the menu itself.
  useEffect(() => {
    window.whispergod.setSurfaceInteractive('menu', false);
    return () => {
      window.whispergod.setSurfaceInteractive('menu', false);
    };
  }, [menu]);

  if (!menu) return <div className="cm-root" />;

  const close = (): void => {
    window.whispergod.sendSurfaceAction({ target: 'menu', action: 'close' });
    setMenu(null);
  };

  const run = (id: string): void => {
    window.whispergod.sendSurfaceAction({ target: 'menu', action: 'run', id });
    setMenu(null);
  };

  const maxH = Math.max(80, window.innerHeight - menu.y - 8);
  const maxW = Math.max(120, window.innerWidth - menu.x - 8);

  return (
    <div className="cm-root" onPointerDown={close}>
      <div
        className="wg-menu"
        data-testid="flow-context-menu"
        style={{ left: menu.x, top: menu.y, maxHeight: maxH, maxWidth: maxW }}
        onPointerEnter={() => window.whispergod.setSurfaceInteractive('menu', true)}
        onPointerLeave={() => window.whispergod.setSurfaceInteractive('menu', false)}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {menu.items.map((item, i) => {
          if (item.kind === 'separator') return <div key={item.id || `sep-${i}`} className="wg-menu__sep" />;
          const label = item.labelKey ? t(item.labelKey) : item.label;
          if (item.kind === 'header') {
            return (
              <div key={item.id || `head-${i}`} className="wg-menu__label">
                {label}
              </div>
            );
          }
          return (
            <button
              key={item.id}
              className="wg-menu__item"
              data-testid={`context-menu-item-${item.id}`}
              disabled={item.disabled}
              onClick={() => run(item.id)}
            >
              <span>{item.label}</span>
              <span>{label}</span>
              {item.hint ? <span className="wg-menu__hint">{item.hint}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <AppLocaleProvider>
    <App />
  </AppLocaleProvider>,
);
