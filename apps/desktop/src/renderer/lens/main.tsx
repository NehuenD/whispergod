import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { isEmptyContext, type LensContext, type LensEntry } from '@whispergod/core';
import '@whispergod/ui/surfaces.css';
import './styles.css';

/**
 * How long to wait for the main process to finish capturing the context.
 *
 * The host creates the window and captures in the same breath, so the first
 * read can land before the capture does. A short poll settles it.
 */
const CONTEXT_POLL_MS = 80;
const CONTEXT_POLL_ATTEMPTS = 10;

/**
 * How often the recorded exchanges are re-read.
 *
 * A question can be answered by the host rather than by this window — a
 * routing rule sends the dictated words to the Lens — so the transcript
 * follows what the host has recorded.
 */
const HISTORY_POLL_MS = 2000;

/** One turn of the conversation: answered, in flight, or refused. */
type Turn =
  | { kind: 'answer'; entry: LensEntry }
  | { kind: 'pending'; question: string }
  | { kind: 'failed'; question: string; message: string };

/** Wait a moment, so the context poll does not spin. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Replace the turn in flight with its outcome. */
function settle(turns: Turn[], next: Turn): Turn[] {
  const last = turns[turns.length - 1];
  if (last && last.kind === 'pending') return [...turns.slice(0, -1), next];
  return [...turns, next];
}

/** True when two contexts say the same thing. */
function sameContext(a: LensContext | null, b: LensContext): boolean {
  if (!a) return false;
  return (
    a.app === b.app &&
    a.windowTitle === b.windowTitle &&
    a.textBoxContents === b.textBoxContents &&
    a.selection === b.selection &&
    a.url === b.url
  );
}

/** One labelled row of the captured context. */
function ContextRow({ label, value, text = false }: { label: string; value: string | null; text?: boolean }) {
  if (!value) return null;
  return (
    <div className="ln-ctx__row">
      <dt className="ln-ctx__label">{label}</dt>
      <dd className={`ln-ctx__value${text ? ' ln-ctx__value--text' : ''}`}>{value}</dd>
    </div>
  );
}

/**
 * What the Lens knows about the screen.
 *
 * The Lens is local-first: there is no screenshot and no accessibility-tree
 * dump, only what the helper already captured. So the panel says plainly when
 * there is nothing — without context the Lens has nothing to answer from.
 */
/** True when two history snapshots have the same entries in order. */
function sameHistory(a: LensEntry[], b: LensEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id || a[i]?.answer !== b[i]?.answer) return false;
  }
  return true;
}

const ContextPanel = memo(function ContextPanel({ context }: { context: LensContext | null }) {
  if (!context) {
    return <p className="ln-ctx__none">Reading the screen context…</p>;
  }
  if (isEmptyContext(context)) {
    return (
      <div className="ln-ctx__none" data-testid="lens-no-context">
        <strong>No screen context.</strong>
        <span>
          The Lens answers from the focused app, its window and the text you had selected. Nothing was
          captured, so there is nothing to answer from — switch to the app you want to ask about and
          capture again.
        </span>
      </div>
    );
  }
  return (
    <dl className="ln-ctx" data-testid="lens-context">
      <ContextRow label="App" value={context.app} />
      <ContextRow label="Window" value={context.windowTitle} />
      <ContextRow label="URL" value={context.url} />
      <ContextRow label="Selected text" value={context.selection} text />
      <ContextRow label="Focused text box" value={context.textBoxContents} text />
    </dl>
  );
});

/** One question and what came back. */
const TurnView = memo(function TurnView({ turn, app }: { turn: Turn; app: string | null }) {
  if (turn.kind === 'pending') {
    return (
      <article className="ln-turn">
        <p className="ln-turn__question">{turn.question}</p>
        <p className="ln-turn__answer ln-turn__answer--pending" data-testid="lens-pending">
          <span className="ln-spinner" aria-hidden="true" />
          Thinking…
        </p>
      </article>
    );
  }
  if (turn.kind === 'failed') {
    return (
      <article className="ln-turn ln-turn--failed">
        <p className="ln-turn__question">{turn.question}</p>
        <p className="ln-turn__error" data-testid="lens-error">
          {turn.message}
        </p>
      </article>
    );
  }
  // An answer taken against an earlier context says so, rather than letting it
  // look like an answer about whatever is on the screen now.
  const asked = turn.entry.context.app;
  const elsewhere = asked && app && asked !== app ? ` · asked about ${asked}` : '';
  return (
    <article className="ln-turn">
      <p className="ln-turn__question">
        {turn.entry.question}
        {elsewhere}
      </p>
      <p className="ln-turn__answer">{turn.entry.answer || 'The Lens had no answer.'}</p>
    </article>
  );
});

function App(): JSX.Element {
  const [context, setContext] = useState<LensContext | null>(null);
  /** The exchanges the host has recorded, oldest first. */
  const [history, setHistory] = useState<LensEntry[]>([]);
  /** The exchanges of this session, including the ones still in flight. */
  const [turns, setTurns] = useState<Turn[]>([]);
  const [question, setQuestion] = useState('');
  /** A failure that is not part of the conversation, e.g. a failed re-capture. */
  const [notice, setNotice] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const askingRef = useRef(false);

  // The transcript: what the host has recorded, plus this session's turns.
  // An answer this window asked for is shown once, in place; the rest come
  // from the history the host keeps. A turn still in flight hides the entry
  // the host may already have recorded for it.
  const transcript = useMemo<Turn[]>(() => {
    const answered = new Set(turns.filter((t) => t.kind === 'answer').map((t) => t.entry.id));
    const inFlight = new Set(turns.filter((t) => t.kind === 'pending').map((t) => t.question));
    return [
      ...history
        .filter((entry) => !answered.has(entry.id) && !inFlight.has(entry.question))
        .map((entry): Turn => ({ kind: 'answer', entry })),
      ...turns,
    ];
  }, [history, turns]);

  // The context the host captured when it opened this window.
  //
  // The window is hidden rather than closed, so it comes back with the context
  // of the last time it was open: the host captures again before it shows the
  // window, so a read taken once the window is up is the fresh one.
  const readContext = useCallback((): void => {
    void window.whispergod
      .getLensContext()
      .then((next) => setContext((prev) => (sameContext(prev, next) ? prev : next)))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const read = async (): Promise<void> => {
      let next = await window.whispergod.getLensContext();
      for (let attempt = 0; attempt < CONTEXT_POLL_ATTEMPTS && isEmptyContext(next); attempt += 1) {
        await wait(CONTEXT_POLL_MS);
        next = await window.whispergod.getLensContext();
      }
      if (!cancelled) setContext(next);
    };
    void read();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onFocus = (): void => readContext();
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') return;
      readContext();
      // The window is reused, so it comes back without its focus.
      inputRef.current?.focus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [readContext]);

  // The exchanges the host has recorded. The host keeps them newest first; a
  // transcript reads oldest first.
  const readHistory = useCallback((): void => {
    void window.whispergod
      .lensHistory(50)
      .then((entries) => {
        const reversed = [...entries].reverse();
        setHistory((prev) => (sameHistory(prev, reversed) ? prev : reversed));
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    readHistory();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') readHistory();
    }, HISTORY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [readHistory]);

  // Escape closes the window, like the other small surfaces.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') window.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keep the newest turn in view, but leave the transcript alone while the
  // user reads back through it.
  const shown = useRef(0);
  useEffect(() => {
    if (transcript.length === shown.current) return;
    shown.current = transcript.length;
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [transcript]);

  const ask = useCallback(async (text: string): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || askingRef.current) return;
    askingRef.current = true;
    setNotice(null);
    setQuestion('');
    setTurns((prev) => [...prev, { kind: 'pending', question: trimmed }]);
    try {
      const entry = await window.whispergod.askLens(trimmed);
      setTurns((prev) => settle(prev, { kind: 'answer', entry }));
    } catch (err) {
      // A refusal — no context, or the model could not be reached — is shown in
      // full rather than swallowed.
      setTurns((prev) => settle(prev, { kind: 'failed', question: trimmed, message: (err as Error).message }));
    } finally {
      askingRef.current = false;
    }
  }, []);

  // Open the Lens again, which captures the screen context afresh.
  const recapture = useCallback(async (): Promise<void> => {
    setNotice(null);
    setCapturing(true);
    try {
      setContext(await window.whispergod.openLens());
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setCapturing(false);
    }
  }, []);

  const busy = turns.some((t) => t.kind === 'pending');

  return (
    <div className="ln-root">
      <header className="ln-titlebar">
        <span className="ln-title">Screen Lens</span>
        <div className="ln-titlebar__actions">
          <button
            className="wg-sbtn wg-sbtn--ghost ln-recapture"
            data-testid="lens-recapture"
            disabled={capturing}
            onClick={() => void recapture()}
          >
            {capturing ? 'Capturing…' : 'Capture again'}
          </button>
          <button className="ln-close" aria-label="Close" onClick={() => window.close()}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </header>

      <section className="ln-context" aria-label="Screen context">
        <ContextPanel context={context} />
        {notice ? (
          <p className="ln-notice" data-testid="lens-notice">
            {notice}
          </p>
        ) : null}
      </section>

      <div className="ln-transcript" ref={transcriptRef} data-testid="lens-transcript">
        {transcript.length === 0 ? (
          <p className="ln-hint">Ask a question about what is on the screen.</p>
        ) : null}
        {transcript.map((turn, i) => (
          <TurnView
            key={turn.kind === 'answer' ? turn.entry.id : `${turn.kind}-${i}`}
            turn={turn}
            app={context?.app ?? null}
          />
        ))}
      </div>

      <form
        className="ln-ask"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
      >
        <textarea
          ref={inputRef}
          className="ln-input"
          data-testid="lens-input"
          autoFocus
          rows={1}
          value={question}
          placeholder="Ask about what is on the screen…"
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void ask(question);
            }
          }}
        />
        <button
          className="wg-sbtn wg-sbtn--primary ln-send"
          type="submit"
          data-testid="lens-ask"
          disabled={busy || !question.trim()}
        >
          {busy ? '…' : 'Ask'}
        </button>
      </form>
    </div>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<App />);
