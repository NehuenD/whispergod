import {
  buildLensContext,
  isEmptyContext,
  newId,
  type LensContext,
  type LensEntry,
  type Logger,
} from '@whispergod/core';
import { buildLensMessages } from '@whispergod/prompt';
import { withTimeout } from './dictation.js';
import type { LlmProvider } from '@whispergod/providers';
import type { Db } from './db.js';

export interface LensDeps {
  db: Db;
  getLlm: () => LlmProvider;
  /** The focused app, as the helper sees it. */
  captureFocus: () => Promise<{
    appName?: string | null;
    windowTitle?: string | null;
    textBoxContents?: string | null;
    selection?: string | null;
    url?: string | null;
  }>;
  /** The last app that was not whispergod itself. */
  lastForeignFocus: () => {
    appName?: string | null;
    windowTitle?: string | null;
    textBoxContents?: string | null;
    selection?: string | null;
    url?: string | null;
  } | null;
  log: Logger;
}

/**
 * The Screen Lens.
 *
 * A question about what is on the screen, answered by the configured language
 * model from the context the helper captured. There is no screenshot and no
 * accessibility-tree dump: whispergod is local-first and does not go looking
 * for the user's screen.
 */
export class LensService {
  /** The context captured when the Lens was opened. */
  private context: LensContext = buildLensContext(null);

  constructor(private readonly deps: LensDeps) {}

  /** Capture what the user is looking at right now. */
  async capture(): Promise<LensContext> {
    try {
      const focus = await this.deps.captureFocus();
      // The Lens is opened from whispergod's own windows, so the foreground
      // app at that moment is often us. What the user wants to ask about is
      // the app they were in, so fall back to the last one that was not us.
      if (isOwnApp(focus.appName)) {
        this.context = buildLensContext(this.deps.lastForeignFocus());
      } else {
        this.context = buildLensContext(focus);
      }
    } catch (err) {
      this.deps.log.debug('lens context capture failed', { message: (err as Error).message });
      this.context = buildLensContext(null);
    }
    return this.context;
  }

  /** The context captured when the Lens was opened. */
  current(): LensContext {
    return this.context;
  }

  /** The exchanges so far, newest first. */
  history(limit = 50): LensEntry[] {
    return this.deps.db.listLensEntries(limit);
  }

  /**
   * Answer a question about the captured context.
   *
   * When no context was captured there is nothing to answer from, and the
   * question is refused rather than answered from the model's imagination.
   */
  async ask(question: string): Promise<LensEntry> {
    const trimmed = question.trim().slice(0, 2000);
    if (!trimmed) throw new Error('The question cannot be empty.');
    if (isEmptyContext(this.context)) {
      throw new Error('The Lens has no screen context to answer from.');
    }

    let answer = '';
    try {
      const llm = this.deps.getLlm();
      answer = await withTimeout(
        llm.complete(buildLensMessages(trimmed, this.context), { temperature: 0.3, maxTokens: 600 }),
        45_000,
      );
    } catch (err) {
      this.deps.log.warn('lens answer failed', { message: (err as Error).message });
      throw new Error('The Lens could not reach the language model.');
    }

    const entry: LensEntry = {
      id: newId(),
      question: trimmed,
      answer: answer.trim(),
      createdAt: new Date().toISOString(),
      context: this.context,
    };
    this.deps.db.insertLensEntry(entry);
    return entry;
  }
}

/**
 * True when the focused app is whispergod itself.
 *
 * The Lens is opened from our own windows, so the app that has the focus at
 * that moment is usually us — and the helper does not exclude our windows.
 */
function isOwnApp(appName: string | null | undefined): boolean {
  const name = (appName ?? '').trim().toLowerCase();
  if (!name) return false;
  return name === 'whispergod' || name === 'electron';
}
