import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useFocusTrap } from './components.js';

/**
 * Themed confirmation dialog for destructive/irreversible actions.
 *
 * `confirmDialog()` is an imperative promise-based API (mirrors the toast
 * system's ergonomics) so call sites can `await` a decision. Requires a
 * `<ConfirmProvider>` ancestor; without one it degrades to `window.confirm`.
 */

export interface ConfirmOptions {
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

type Resolver = (confirmed: boolean) => void;
type Opener = (options: ConfirmOptions) => Promise<boolean>;

let opener: Opener | null = null;

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  if (!opener) {
    const message = options.body ? `${options.title} ${options.body}` : options.title;
    return Promise.resolve(typeof window === 'undefined' ? true : window.confirm(message));
  }
  return opener(options);
}

export function ConfirmDialog({
  options,
  onConfirm,
  onCancel,
}: {
  options: ConfirmOptions;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { title, body, confirmLabel = 'Delete', cancelLabel = 'Cancel', destructive } = options;
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Trap Tab within the dialog and close on Escape (aria-modal promises this).
  const trapRef = useFocusTrap<HTMLDivElement>(true, onCancel);

  useEffect(() => {
    // For destructive actions, default focus to the safe choice.
    (destructive ? cancelRef : confirmRef).current?.focus();
  }, [destructive]);

  return (
    <div className="wg-confirm-backdrop" onPointerDown={onCancel}>
      <div
        ref={trapRef}
        className="wg-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <h3>{title}</h3>
        {body ? <p>{body}</p> : null}
        <div className="wg-confirm__actions">
          <button ref={cancelRef} className="wg-btn wg-btn--ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            className={`wg-btn${destructive ? ' wg-btn--danger' : ''}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<{ options: ConfirmOptions; resolve: Resolver } | null>(null);

  useEffect(() => {
    opener = (options) => new Promise<boolean>((resolve) => setRequest({ options, resolve }));
    return () => {
      opener = null;
    };
  }, []);

  const settle = useCallback((confirmed: boolean) => {
    setRequest((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const requestOpen = Boolean(request);
  useEffect(() => {
    if (!requestOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') settle(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestOpen, settle]);

  const handleCancel = useCallback(() => settle(false), [settle]);
  const handleConfirm = useCallback(() => settle(true), [settle]);

  return (
    <>
      {children}
      {request ? (
        <ConfirmDialog
          options={request.options}
          onCancel={handleCancel}
          onConfirm={handleConfirm}
        />
      ) : null}
    </>
  );
}
