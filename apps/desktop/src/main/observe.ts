import {
  candidatePairKey,
  editDistanceToDictated,
  editVector,
  extractLearnCandidates,
  learn,
  newId,
  selectDictionary,
  type DecisionProvider,
  type DictionaryEntry,
  type EditLabel,
  type Logger,
  type Settings,
} from '@whispergod/core';
import type { HelperClient, UpdateEditedTextEvent } from '@whispergod/helper-protocol';
import type { Db, HistoryObservationPatch } from './db.js';
import { bumpExistingDictionaryUsage, persistLearnedPairs } from './learned.js';

export interface ObservationPayload {
  pasteId: string;
  historyId: string;
  /** The text we pasted: the anchor and the "dictated" baseline. */
  expectedText: string;
  app: string | null;
  url: string | null;
}

export interface LearnedBatchEvent {
  operationId: string;
  created: DictionaryEntry[];
  updated: DictionaryEntry[];
}

export interface ObservationDeps {
  helper: Pick<HelperClient, 'isAvailable' | 'startEditObservation' | 'stopEditObservation' | 'flushEditObservation' | 'onEditedText'>;
  db: Db;
  getSettings: () => Settings;
  getProvider: () => DecisionProvider | undefined;
  audit: (detail: string, metadata?: Record<string, unknown>) => void;
  log: Logger;
  /** Invoked when auto-learning persists new entries or updates existing usage/scope. */
  onDictionaryLearned?: (batch: LearnedBatchEvent) => void;
  /** Invoked when a content-addressed Undo batch finishes deleting rows. */
  onDictionaryChanged?: () => void;
  /** Learn-gate call budget in ms. Default 10000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_UNDO_BATCHES = 50;
const MAX_REPEAT_PAIRS = 100;

/**
 * End reasons where the final helper snapshot cannot be trusted as an edit
 * to the pasted dictation. Recoverable ends (`observation_window_elapsed`,
 * `next_paste_started`, `next_dictation_started`, `listener_stopped`, `textbox_emptied`, `focus_changed`,
 * `trailing_newline_added`, `anchor_mismatch_transcript_intact`) remain trusted.
 */
export const UNTRUSTED_END_REASONS: ReadonlySet<string> = new Set([
  'anchor_mismatch',
  'transcript_region_removed',
  'dictated_text_not_found',
  'textbox_too_long',
  'edit_distance_exceeded',
  'clipboard_paste',
  'internal_error',
]);

interface PendingObservation {
  payload: ObservationPayload;
  settingsEpoch: number;
}

interface UndoBatch {
  records: Array<{ id: string; modifiedAt: string }>;
  storeEpoch: number;
}

/**
 * Routes post-paste observation results into the learn pipeline, bumps usage on
 * existing dictionary terms, manages content-addressed Undo batches, and records
 * outcome telemetry on the History row.
 */
export class ObservationCoordinator {
  private readonly pending = new Map<string, PendingObservation>();
  private readonly finishing = new Set<Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly undoBatches = new Map<string, UndoBatch>();
  private readonly repeatPairs = new Set<string>();
  private readonly unsubscribe: () => void;
  private settingsEpoch = 0;
  private lastObserveSetting: boolean | null = null;

  constructor(private readonly deps: ObservationDeps) {
    this.lastObserveSetting = deps.getSettings().decisions.observe;
    this.unsubscribe = deps.helper.onEditedText((event) => {
      const done = this.onEditedText(event);
      this.finishing.add(done);
      void done.finally(() => this.finishing.delete(done));
    });
  }

  /**
   * Call when settings change so toggling `decisions.observe` invalidates any
   * observation session that started under a prior epoch.
   */
  onSettingsChanged(settings: Settings): void {
    const enabled = Boolean(settings.decisions.observe);
    if (this.lastObserveSetting !== enabled) {
      this.lastObserveSetting = enabled;
      this.settingsEpoch += 1;
      if (!enabled) {
        for (const pasteId of [...this.pending.keys()]) this.clear(pasteId);
        void this.deps.helper.stopEditObservation().catch(() => undefined);
      }
    }
  }

  /** Called after a successful paste (fire-and-forget). */
  observe(payload: ObservationPayload): void {
    const settings = this.deps.getSettings();
    if (!settings.decisions.observe) return;
    if (!this.deps.helper.isAvailable()) {
      this.deps.log.debug('helper unavailable; skipping edit observation', { pasteId: payload.pasteId });
      return;
    }
    this.pending.set(payload.pasteId, { payload, settingsEpoch: this.settingsEpoch });
    const stale = this.timers.get(payload.pasteId);
    if (stale) clearTimeout(stale);
    const windowMs = settings.decisions.observeWindowMs;
    this.timers.set(
      payload.pasteId,
      setTimeout(() => this.clear(payload.pasteId), windowMs + 5000),
    );
    void this.deps.helper
      .startEditObservation({
        pasteId: payload.pasteId,
        expectedText: payload.expectedText,
        windowMs,
      })
      .catch((err: unknown) => {
        this.clear(payload.pasteId);
        this.deps.log.debug('startEditObservation failed', { message: (err as Error).message });
      });
  }

  async flushBeforeDictation(): Promise<void> {
    if (!this.deps.getSettings().decisions.observe) return;
    if (this.pending.size > 0 && this.deps.helper.isAvailable()) {
      try {
        await this.deps.helper.flushEditObservation();
      } catch (err) {
        this.deps.log.debug('flushEditObservation failed', { message: (err as Error).message });
      }
    }
    // The helper queues the terminal event before the reply. A natural end can
    // also have emitted already while the learn decision is still in flight.
    await Promise.all(this.finishing);
  }

  /**
   * Undo an auto-learned batch by `operationId` using guarded content-addressed
   * deletion (returns how many rows were actually deleted).
   */
  undoBatch(operationId: string): number {
    const batch = this.undoBatches.get(operationId);
    if (!batch) return 0;
    this.undoBatches.delete(operationId);
    const deleted = this.deps.db.deleteLearnedIfUntouched(batch.records, batch.storeEpoch);
    if (deleted > 0) {
      this.deps.log.info('undid auto-learned dictionary batch', { operationId, deleted });
      this.deps.onDictionaryChanged?.();
    }
    return deleted;
  }

  dispose(): void {
    this.unsubscribe();
    this.settingsEpoch += 1;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.undoBatches.clear();
    this.repeatPairs.clear();
    void this.deps.helper.stopEditObservation().catch(() => undefined);
  }

  private clear(pasteId: string): void {
    const timer = this.timers.get(pasteId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(pasteId);
    }
    this.pending.delete(pasteId);
  }

  private recordUndoBatch(created: DictionaryEntry[]): string | null {
    if (created.length === 0) return null;
    const operationId = newId();
    this.undoBatches.set(operationId, {
      records: created.map((e) => ({ id: e.id, modifiedAt: e.modifiedAt })),
      storeEpoch: this.deps.db.getStoreEpoch(),
    });
    while (this.undoBatches.size > MAX_UNDO_BATCHES) {
      const oldest = this.undoBatches.keys().next();
      if (oldest.done) break;
      this.undoBatches.delete(oldest.value);
    }
    return operationId;
  }

  private rememberRepeatCandidates(keys: string[]): void {
    for (const k of keys) {
      if (!k) continue;
      if (this.repeatPairs.has(k)) this.repeatPairs.delete(k);
      this.repeatPairs.add(k);
    }
    while (this.repeatPairs.size > MAX_REPEAT_PAIRS) {
      const oldest = this.repeatPairs.values().next();
      if (oldest.done) break;
      this.repeatPairs.delete(oldest.value);
    }
  }

  private async onEditedText(event: UpdateEditedTextEvent): Promise<void> {
    const entry = this.pending.get(event.pasteId);
    if (!entry) return; // stale / unknown paste
    this.clear(event.pasteId);
    try {
      await this.finish(
        entry.payload,
        entry.settingsEpoch,
        event.editedText,
        event.editDistanceToDictated,
        event.endReason,
        event.lastKeystroke ?? null,
      );
    } catch (err) {
      this.deps.log.warn('observation handling failed', { message: (err as Error).message });
    }
  }

  private async finish(
    payload: ObservationPayload,
    startEpoch: number,
    editedText: string | null,
    distance: number | null,
    endReason: string,
    lastKeystroke: string | null,
  ): Promise<void> {
    const settings = this.deps.getSettings();
    // Discard if the user toggled observation off (or toggled off and back on)
    // while this session was in flight.
    if (!settings.decisions.observe || startEpoch !== this.settingsEpoch) return;

    const anchored = !UNTRUSTED_END_REASONS.has(endReason);
    const edited = anchored && typeof editedText === 'string' && editedText.length > 0 ? editedText : null;

    let numWordsCorrected = 0;
    let meta: string | null = null;
    if (edited) {
      const vector = editVector(payload.expectedText, edited);
      const unchanged: EditLabel = 'M';
      numWordsCorrected = vector.word_edits.filter((label) => label !== unchanged).length;
      meta = JSON.stringify({
        word_edits: vector.word_edits,
        punctuation_edits: vector.punctuation_edits,
        ...(lastKeystroke && lastKeystroke !== 'none' ? { endLastKeystroke: lastKeystroke } : {}),
      });
    }

    const distanceToDictated =
      distance ?? (edited ? editDistanceToDictated(payload.expectedText, edited) : null);

    const row = this.deps.db.getHistory(payload.historyId);
    const canWriteEdited = (row?.editedText ?? null) == null;

    const patch: HistoryObservationPatch = {
      contentObservationEndReason: endReason,
      pasteId: payload.pasteId,
      editDistanceToDictated: distanceToDictated,
    };
    if (canWriteEdited) {
      patch.editedText = edited;
      patch.numWordsCorrected = numWordsCorrected;
      patch.userEditMetaData = meta;
    }
    try {
      this.deps.db.updateHistoryObservation(payload.historyId, patch);
    } catch (err) {
      this.deps.log.warn('failed to persist observation', { message: (err as Error).message });
    }

    if (!anchored || !edited) return;

    // Bump usage on already-known dictionary words present in the final text.
    // Even if nothing new was edited, seeing the term again raises its prompt rank.
    const existingIdsJustBumped = new Set<string>();
    const activeDictionary = selectDictionary(this.deps.db.listDictionary());
    const language = row?.language ?? settings.asr.language;

    if (edited === payload.expectedText) {
      bumpExistingDictionaryUsage(this.deps.db, edited);
      return;
    }

    try {
      const filteredCandidates = extractLearnCandidates({
        dictated: payload.expectedText,
        edited,
        dictionary: activeDictionary,
        language,
      });

      const result = await learn({
        dictated: payload.expectedText,
        edited,
        dictionary: activeDictionary,
        provider: settings.decisions.enabled ? this.deps.getProvider() : undefined,
        threshold: settings.decisions.learnThreshold,
        app: payload.app ?? undefined,
        language,
        repeatPairs: this.repeatPairs,
        timeoutMs: this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });

      if (!this.deps.getSettings().decisions.observe || startEpoch !== this.settingsEpoch) return;

      this.rememberRepeatCandidates(
        filteredCandidates.map((c) => candidatePairKey(c.phrase, c.observedSource)),
      );

      if (result.source === 'gate-fallback') {
        this.deps.log.warn('observation learn gate failed; used heuristic fallback', {
          learned: result.pairs.length,
        });
      }

      const persisted = persistLearnedPairs(this.deps.db, result.pairs, this.deps.audit, {
        app: payload.app,
        language,
      });
      for (const e of persisted.created) existingIdsJustBumped.add(e.id);
      for (const e of persisted.updated) existingIdsJustBumped.add(e.id);

      bumpExistingDictionaryUsage(this.deps.db, edited, existingIdsJustBumped);

      if (persisted.created.length > 0 || persisted.updated.length > 0) {
        const operationId = this.recordUndoBatch(persisted.created) ?? '';
        this.deps.onDictionaryLearned?.({
          operationId,
          created: persisted.created,
          updated: persisted.updated,
        });
        this.deps.onDictionaryChanged?.();
      }
    } catch (err) {
      this.deps.log.warn('learn from observation failed', { message: (err as Error).message });
    }
  }
}
