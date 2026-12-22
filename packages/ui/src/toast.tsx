import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * Toast system: a small imperative API (`useToast().push(...)`) plus a host that
 * renders a stacked, animated region. Success/info auto-dismiss; progress stays
 * until updated or dismissed; errors linger longer. Honors reduced motion.
 */

export type ToastKind = 'success' | 'progress' | 'error' | 'info';

export interface ToastOptions {
  kind?: ToastKind;
  title: string;
  detail?: string;
  /** 0 keeps the toast until dismissed. */
  durationMs?: number;
}

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  detail?: string;
}

interface ToastContextValue {
  push(options: ToastOptions | string): string;
  update(id: string, options: ToastOptions): void;
  dismiss(id: string): void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

function defaultDuration(kind: ToastKind): number {
  if (kind === 'progress') return 0;
  if (kind === 'error') return 6500;
  return 3400;
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}

function KindIcon({ kind }: { kind: ToastKind }) {
  if (kind === 'progress') return <span className="wg-toast__spinner" aria-hidden="true" />;
  if (kind === 'error') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
        <path d="M12 9v5M12 17.5v.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

const ToastViewport = memo(function ToastViewport({
  subscribe,
  onDismiss,
}: {
  subscribe: (listener: (items: ToastItem[]) => void) => () => void;
  onDismiss: (id: string) => void;
}) {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => subscribe(setItems), [subscribe]);
  return (
    <div className="wg-toaster" role="region" aria-live="polite" aria-label="Notifications">
      {items.map((t) => (
        <div key={t.id} className={`wg-toast wg-toast--${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
          <span className="wg-toast__icon">
            <KindIcon kind={t.kind} />
          </span>
          <div className="wg-toast__copy">
            <div className="wg-toast__title">{t.title}</div>
            {t.detail ? <div className="wg-toast__detail">{t.detail}</div> : null}
          </div>
          <button className="wg-toast__close" aria-label="Dismiss" onClick={() => onDismiss(t.id)}>
            &#10005;
          </button>
        </div>
      ))}
    </div>
  );
});

export function ToastProvider({ children }: { children: ReactNode }) {
  const itemsRef = useRef<ToastItem[]>([]);
  const listenersRef = useRef(new Set<(items: ToastItem[]) => void>());
  const timers = useRef(new Map<string, number>());

  const setItems = useCallback((updateFn: (prev: ToastItem[]) => ToastItem[]) => {
    const next = updateFn(itemsRef.current);
    if (next === itemsRef.current) return;
    itemsRef.current = next;
    for (const listener of listenersRef.current) listener(next);
  }, []);

  const subscribe = useCallback((listener: (items: ToastItem[]) => void) => {
    listenersRef.current.add(listener);
    if (itemsRef.current.length > 0) listener(itemsRef.current);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const clearTimer = useCallback((id: string) => {
    const t = timers.current.get(id);
    if (t !== undefined) {
      window.clearTimeout(t);
      timers.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      clearTimer(id);
      setItems((prev) => prev.filter((t) => t.id !== id));
    },
    [clearTimer, setItems],
  );

  const push = useCallback(
    (options: ToastOptions | string): string => {
      const opts: ToastOptions = typeof options === 'string' ? { title: options } : options;
      const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const kind = opts.kind ?? 'info';
      const item: ToastItem = { id, kind, title: opts.title, detail: opts.detail };
      setItems((prev) => [...prev, item]);
      const duration = opts.durationMs ?? defaultDuration(kind);
      if (duration > 0) timers.current.set(id, window.setTimeout(() => dismiss(id), duration));
      return id;
    },
    [dismiss, setItems],
  );

  const update = useCallback(
    (id: string, options: ToastOptions) => {
      const kind = options.kind ?? 'info';
      setItems((prev) => prev.map((t) => (t.id === id ? { ...t, kind, title: options.title, detail: options.detail } : t)));
      clearTimer(id);
      const duration = options.durationMs ?? defaultDuration(kind);
      if (duration > 0) timers.current.set(id, window.setTimeout(() => dismiss(id), duration));
    },
    [clearTimer, dismiss, setItems],
  );

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) window.clearTimeout(t);
      map.clear();
    };
  }, []);

  const value = useMemo(() => ({ push, update, dismiss }), [push, update, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastViewport subscribe={subscribe} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}
