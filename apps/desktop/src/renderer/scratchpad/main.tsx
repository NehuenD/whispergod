import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  MAX_SCRATCHPAD_IMAGE_BYTES,
  MAX_SCRATCHPAD_LENGTH,
  activeScratchpadTab,
  createScratchpadDoc,
  joinScratchpadImages,
  parseScratchpadDoc,
  serializeScratchpadDoc,
  splitScratchpadImages,
  type ScratchpadDoc,
  type ScratchpadImage,
  type ScratchpadTab,
} from '@whispergod/core';
import type { ScratchpadAction } from '../../shared/ipc.js';
import { useT } from '@whispergod/ui';
import { AppLocaleProvider } from '../locale.js';
import '@whispergod/ui/surfaces.css';
import './styles.css';

const MAX_IMAGE_BYTES = MAX_SCRATCHPAD_IMAGE_BYTES;
const SUGGESTIONS: Array<{ action: ScratchpadAction; label: string }> = [
  { action: 'cleanup', label: 'Clean up' },
  { action: 'summarize', label: 'Summarize' },
  { action: 'todos', label: 'To-dos' },
  { action: 'bullets', label: 'Bullets' },
];

/** The translation key for each suggestion pill. */
const SUGGESTION_KEYS: Record<ScratchpadAction, string> = {
  cleanup: 'scratchpad.cleanUp',
  summarize: 'scratchpad.summarize',
  todos: 'scratchpad.todos',
  bullets: 'scratchpad.bullets',
};

/** A destructive action that waits for the user to confirm it. */
type PendingAction =
  | { kind: 'clear'; title: string }
  | { kind: 'close'; id: string; title: string };

const ScratchpadTabItem = memo(function ScratchpadTabItem({
  id,
  title,
  active,
  editing,
  closeTabLabel,
  onSelect,
  onStartEdit,
  onRename,
  onCancelEdit,
  onRequestClose,
}: {
  id: string;
  title: string;
  active: boolean;
  editing: boolean;
  closeTabLabel: string;
  onSelect: (id: string) => void;
  onStartEdit: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onCancelEdit: () => void;
  onRequestClose: (id: string) => void;
}) {
  return (
    <div className={`sp-tab${active ? ' on' : ''}`}>
      {editing ? (
        <input
          className="sp-tab-input"
          autoFocus
          defaultValue={title}
          onBlur={(e) => onRename(id, e.target.value.trim() || title)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') onCancelEdit();
          }}
        />
      ) : (
        <button
          className="sp-tab-label"
          onClick={() => onSelect(id)}
          onDoubleClick={() => onStartEdit(id)}
          title={title}
        >
          {title}
        </button>
      )}
      <button className="sp-tab-close" aria-label={closeTabLabel} onClick={() => onRequestClose(id)}>
        ×
      </button>
    </div>
  );
});

function newTab(title: string): ScratchpadTab {
  return { id: crypto.randomUUID(), title, content: '', updatedAt: new Date().toISOString() };
}

function App(): JSX.Element {
  // Named `tr` because the tab map shadows a single-letter `t`.
  const tr = useT();
  const [doc, setDoc] = useState<ScratchpadDoc | null>(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [editingTab, setEditingTab] = useState<string | null>(null);
  const [undoContent, setUndoContent] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const saveTimer = useRef<number | null>(null);
  const savedTimer = useRef<number | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const dirty = useRef(false);
  const docRef = useRef<ScratchpadDoc | null>(null);
  /** What the next save will write: the whole document, or one dirty tab. */
  const pendingSave = useRef<{ kind: 'doc' } | { kind: 'tab'; id: string } | null>(null);
  /** The images the main process already holds, so only new ones are sent. */
  const sentImages = useRef<Set<string>>(new Set());
  /** The last payload written, so an unchanged document is not written again. */
  const lastWritten = useRef<string | null>(null);

  useEffect(() => {
    void window.whispergod
      .getScratchpad()
      .then((s) => {
        const parsed = parseScratchpadDoc(s?.content ?? '');
        const images = s?.images ?? {};
        // The images live in their own store; the text only holds a marker.
        const restored: ScratchpadDoc = {
          ...parsed,
          tabs: parsed.tabs.map((t) => ({ ...t, content: joinScratchpadImages(t.content, images) })),
        };
        docRef.current = restored;
        setDoc(restored);
        sentImages.current = new Set(Object.keys(images));
      })
      .catch((err: unknown) => setError((err as Error).message));
  }, []);

  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  /** Show the "saved" hint for a moment. */
  const markSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current) window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(false), 1200);
  }, []);

  /** The ids of the images the whole document refers to. */
  const referencedImageIds = useCallback((d: ScratchpadDoc): string[] => {
    const ids = new Set<string>();
    for (const tab of d.tabs) {
      for (const image of splitScratchpadImages(tab.content).images) ids.add(image.id);
    }
    return [...ids];
  }, []);

  /**
   * Write the whole document.
   *
   * Used when the shape of the document changes: a tab is added, closed or
   * renamed. The images are not repeated - the main process already has them.
   */
  const persistDoc = useCallback(() => {
    const current = docRef.current;
    if (!current) return;
    const images: ScratchpadImage[] = [];
    const tabs = current.tabs.map((t) => {
      const split = splitScratchpadImages(t.content);
      images.push(...split.images);
      return { ...t, content: split.content };
    });
    const serialised = serializeScratchpadDoc({ ...current, tabs });
    if (serialised === lastWritten.current) return;
    lastWritten.current = serialised;
    const fresh = images.filter((i) => !sentImages.current.has(i.id));
    void window.whispergod
      .setScratchpad(serialised, fresh)
      .then(() => {
        sentImages.current = new Set(referencedImageIds(current));
        markSaved();
      })
      .catch((err: unknown) => {
        // The images may not have reached the main process; send them again.
        sentImages.current = new Set();
        setError((err as Error).message);
      });
  }, [markSaved, referencedImageIds]);

  /**
   * Write one tab.
   *
   * A keystroke ships the tab that changed, not the whole scratchpad, and the
   * images it carries only once.
   */
  const persistTab = useCallback(
    (tabId: string) => {
      const current = docRef.current;
      if (!current) return;
      const tab = current.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const split = splitScratchpadImages(tab.content);
      const key = `${tabId}\n${split.content}`;
      if (key === lastWritten.current) return;
      lastWritten.current = key;
      const fresh = split.images.filter((i) => !sentImages.current.has(i.id));
      void window.whispergod
        .setScratchpadTab(tabId, split.content, fresh)
        .then(() => {
          sentImages.current = new Set(referencedImageIds(current));
          markSaved();
        })
        .catch((err: unknown) => {
          sentImages.current = new Set();
          setError((err as Error).message);
        });
    },
    [markSaved, referencedImageIds],
  );

  /** Queue a save; the last kind wins, so a burst of edits writes once. */
  const scheduleSave = useCallback(
    (next: { kind: 'doc' } | { kind: 'tab'; id: string }) => {
      const queued = pendingSave.current;
      // A structural change has to write every tab, so it wins over a tab edit.
      pendingSave.current = queued?.kind === 'doc' ? queued : next;
      dirty.current = true;
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = null;
        dirty.current = false;
        const queued = pendingSave.current;
        pendingSave.current = null;
        if (!queued) return;
        if (queued.kind === 'doc') persistDoc();
        else persistTab(queued.id);
      }, 600);
    },
    [persistDoc, persistTab],
  );

  /** A change to the shape of the document: every tab is written. */
  const mutate = useCallback(
    (fn: (d: ScratchpadDoc) => ScratchpadDoc) => {
      setDoc((prev) => {
        if (!prev) return prev;
        return fn(prev);
      });
      scheduleSave({ kind: 'doc' });
    },
    [scheduleSave],
  );

  useEffect(
    () => () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      if (savedTimer.current) window.clearTimeout(savedTimer.current);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      if (dirty.current) {
        const queued = pendingSave.current;
        if (queued?.kind === 'doc') persistDoc();
        else if (queued?.kind === 'tab') persistTab(queued.id);
      }
    },
    [persistDoc, persistTab],
  );

  const active = doc ? activeScratchpadTab(doc) : null;

  const setActiveContent = (content: string): void => {
    if (!active) return;
    const tabId = active.id;
    setDoc((prev) =>
      prev
        ? {
            ...prev,
            tabs: prev.tabs.map((t) =>
              t.id === tabId ? { ...t, content, updatedAt: new Date().toISOString() } : t,
            ),
          }
        : prev,
    );
    // Only the tab that changed is written.
    scheduleSave({ kind: 'tab', id: tabId });
  };

  const insertAtCursor = (text: string): void => {
    const ta = taRef.current;
    if (!active) return;
    const start = ta?.selectionStart ?? active.content.length;
    const end = ta?.selectionEnd ?? start;
    const next = active.content.slice(0, start) + text + active.content.slice(end);
    setActiveContent(next);
    requestAnimationFrame(() => {
      if (ta) {
        const pos = start + text.length;
        ta.focus();
        ta.setSelectionRange(pos, pos);
      }
    });
  };

  const onDrop = (e: DragEvent): void => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    void handleFiles(files);
  };

  const handleFiles = async (files: File[]): Promise<void> => {
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      if (file.size > MAX_IMAGE_BYTES) {
        setError(`${file.name} is too large (max ${Math.round(MAX_IMAGE_BYTES / 1_000_000)}MB).`);
        continue;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error('read failed'));
        reader.readAsDataURL(file);
      }).catch((err: unknown) => {
        setError((err as Error).message);
        return null;
      });
      if (!dataUrl) continue;
      // The document is one string with a hard cap, and an inlined image is
      // about a third bigger than the file: check the result before it is
      // inserted, so the note is never lost to a save that cannot fit.
      const snippet = `\n![${file.name}](${dataUrl})\n`;
      const current = docRef.current;
      if (!current) continue;
      const next: ScratchpadDoc = {
        ...current,
        tabs: current.tabs.map((t) =>
          t.id === current.activeId ? { ...t, content: `${t.content}${snippet}`, updatedAt: new Date().toISOString() } : t,
        ),
      };
      if (serializeScratchpadDoc(next).length > MAX_SCRATCHPAD_LENGTH) {
        setError(`${file.name} does not fit in the scratchpad. Remove some text or use a smaller image.`);
        continue;
      }
      insertAtCursor(snippet);
    }
  };

  const onPaste = (e: ClipboardEvent): void => {
    const images = Array.from(e.clipboardData?.items ?? [])
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter((f): f is File => f !== null);
    if (images.length) {
      e.preventDefault();
      void handleFiles(images);
    }
  };

  const runSuggestion = async (action: ScratchpadAction): Promise<void> => {
    if (!active || busy) return;
    const source = active.content.trim();
    if (!source) return;
    setBusy(true);
    setError(null);
    setUndoContent(active.content);
    try {
      const result = await window.whispergod.refineScratchpad(active.content, action);
      if (result) setActiveContent(result);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const undo = (): void => {
    if (undoContent === null) return;
    setActiveContent(undoContent);
    setUndoContent(null);
  };

  /**
   * Copy the active tab's text to the system clipboard.
   *
   * The copy goes through the main process, which owns the clipboard, so it
   * works even when the scratchpad window is not the focused one.
   */
  const copyActive = useCallback(async (): Promise<void> => {
    const current = docRef.current;
    const content = current ? activeScratchpadTab(current).content : '';
    if (!content.trim()) return;
    try {
      await window.whispergod.copyText(content);
      setCopied(true);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && pending) {
        setPending(null);
        return;
      }
      if (e.key !== 'c' || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.target instanceof HTMLInputElement) return;
      const ta = taRef.current;
      // A selection is the browser's own copy; without one the shortcut copies
      // the whole tab, which is what a quick note wants.
      if (ta && ta.selectionStart !== ta.selectionEnd) return;
      e.preventDefault();
      void copyActive();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [copyActive, pending]);

  const addTab = (): void => {
    if (!doc) return;
    const tab = newTab(tr('scratchpad.tabN', { n: doc.tabs.length + 1 }));
    mutate((d) => ({ ...d, tabs: [...d.tabs, tab], activeId: tab.id }));
    setEditingTab(tab.id);
  };

  const docForTabsRef = useRef(doc);
  docForTabsRef.current = doc;

  const selectTab = useCallback(
    (id: string) => mutate((d) => ({ ...d, activeId: id })),
    [mutate],
  );

  const cancelEditTab = useCallback(() => setEditingTab(null), []);

  const closeTab = useCallback(
    (id: string): void => {
      if (!docForTabsRef.current) return;
      mutate((d) => {
        const remaining = d.tabs.filter((t) => t.id !== id);
        if (remaining.length === 0) {
          return createScratchpadDoc();
        }
        const activeId = d.activeId === id ? remaining[remaining.length - 1]!.id : d.activeId;
        return { ...d, tabs: remaining, activeId };
      });
    },
    [mutate],
  );

  /**
   * Close a tab, asking first when it still holds text.
   *
   * Closing the last tab resets the scratchpad to a fresh one, so a stray
   * click on the tab's × would throw the note away.
   */
  const requestCloseTab = useCallback(
    (id: string): void => {
      const tab = docForTabsRef.current?.tabs.find((t) => t.id === id);
      if (tab?.content.trim()) {
        setPending({ kind: 'close', id, title: tab.title });
        return;
      }
      closeTab(id);
    },
    [closeTab],
  );

  /** Empty the active tab, keeping the tab itself. */
  const clearActiveTab = (): void => {
    if (!active) return;
    setActiveContent('');
    setUndoContent(active.content);
  };

  const renameTab = useCallback(
    (id: string, title: string): void => {
      mutate((d) => ({ ...d, tabs: d.tabs.map((t) => (t.id === id ? { ...t, title } : t)) }));
      setEditingTab(null);
    },
    [mutate],
  );

  return (
    <div className="sp-root" onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)} onDrop={onDrop}>
      <header className="sp-titlebar">
        <span className="sp-title">
          {tr('scratchpad.title')}
          {saved ? <span className="sp-saved">{tr('scratchpad.saved')}</span> : null}
        </span>
        <button className="sp-close" aria-label={tr('scratchpad.close')} onClick={() => window.close()}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </header>

      <nav className="sp-tabs" data-testid="scratchpad-tabs">
        {doc?.tabs.map((t) => (
          <ScratchpadTabItem
            key={t.id}
            id={t.id}
            title={t.title}
            active={doc.activeId === t.id}
            editing={editingTab === t.id}
            closeTabLabel={tr('scratchpad.closeTab')}
            onSelect={selectTab}
            onStartEdit={setEditingTab}
            onRename={renameTab}
            onCancelEdit={cancelEditTab}
            onRequestClose={requestCloseTab}
          />
        ))}
        <button className="sp-tab-add" aria-label={tr('scratchpad.newTab')} data-testid="scratchpad-add-tab" onClick={addTab}>
          +
        </button>
      </nav>

      <main className="sp-editor">
        {doc && active ? (
          <textarea
            ref={taRef}
            className="sp-body"
            data-testid="scratchpad-editor"
            value={active.content}
            placeholder={tr('scratchpad.placeholder')}
            onChange={(e) => setActiveContent(e.target.value)}
            onPaste={onPaste}
          />
        ) : error ? (
          <div className="sp-error">{error}</div>
        ) : (
          <div className="sp-empty">{tr('scratchpad.loading')}</div>
        )}
      </main>

      <footer className="sp-foot">
        {error && doc ? <span className="sp-error">{error}</span> : null}
        {pending ? (
          <div className="sp-confirm" data-testid="scratchpad-confirm">
            <span className="sp-confirm__text">
              {pending.kind === 'clear'
                ? tr('scratchpad.clearConfirm', { title: pending.title })
                : tr('scratchpad.closeConfirm', { title: pending.title })}
            </span>
            <button
              className="sp-pill sp-pill--danger"
              data-testid="scratchpad-confirm-yes"
              onClick={() => {
                if (pending.kind === 'close') closeTab(pending.id);
                else clearActiveTab();
                setPending(null);
              }}
            >
              {pending.kind === 'clear' ? tr('scratchpad.clearTab') : tr('scratchpad.closeTabAction')}
            </button>
            <button className="sp-pill" data-testid="scratchpad-confirm-no" onClick={() => setPending(null)}>
              {tr('scratchpad.cancel')}
            </button>
          </div>
        ) : (
          <div className="sp-actions">
            <button
              className={`sp-pill${copied ? ' sp-pill--ok' : ''}`}
              data-testid="scratchpad-copy"
              disabled={!active?.content.trim()}
              title="Copy this tab's text (Ctrl+C copies it when nothing is selected)"
              onClick={() => void copyActive()}
            >
              {copied ? tr('scratchpad.copied') : tr('scratchpad.copy')}
            </button>
            <button
              className="sp-pill sp-pill--danger"
              data-testid="scratchpad-clear"
              disabled={!active?.content.trim()}
              onClick={() => setPending({ kind: 'clear', title: active?.title ?? '' })}
            >
              {tr('scratchpad.clear')}
            </button>
          </div>
        )}
        <div className="sp-suggest" data-testid="scratchpad-suggestions">
          {undoContent !== null ? (
            <button className="sp-pill sp-pill--undo" onClick={undo}>
              {tr('scratchpad.undo')}
            </button>
          ) : null}
          {SUGGESTIONS.map((s) => (
            <button
              key={s.action}
              className="sp-pill"
              data-testid={`scratchpad-suggest-${s.action}`}
              disabled={busy || !active?.content.trim()}
              onClick={() => void runSuggestion(s.action)}
            >
              {busy ? '…' : tr(SUGGESTION_KEYS[s.action])}
            </button>
          ))}
        </div>
      </footer>

      {dragOver ? <div className="sp-drop">{tr('scratchpad.dropImage')}</div> : null}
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

export { App as ScratchpadApp };
