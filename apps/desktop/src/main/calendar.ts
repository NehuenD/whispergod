import { readFile } from 'node:fs/promises';
import {
  nextEvent,
  parseIcs,
  upcomingEvents,
  type CalendarEvent,
  type CalendarPreread,
  type CalendarSettings,
  type Logger,
} from '@whispergod/core';
import { buildPrereadMessages, localPreread, parsePreread } from '@whispergod/prompt';
import { withTimeout } from './dictation.js';
import type { LlmProvider } from '@whispergod/providers';
import type { Db } from './db.js';

export interface CalendarDeps {
  db: Db;
  getSettings: () => CalendarSettings;
  getLlm: () => LlmProvider;
  log: Logger;
  /** Called when a pre-read is produced, so the UI can surface it. */
  onPreread?: (event: CalendarEvent, preread: CalendarPreread) => void;
}

export interface CalendarRefreshResult {
  /** How many events the feed contained. */
  events: number;
  /** Set when the feed could not be read. */
  error?: string;
}

/**
 * A read-only calendar subscription.
 *
 * whispergod is local-first (see `docs/DECISIONS.md`): there is no Google or
 * Microsoft account, no OAuth, and no vendor endpoint to resync from. The
 * feed is an `.ics` file the user points at, read on a timer, and the events
 * are stored locally.
 */
export class CalendarService {
  private timer: NodeJS.Timeout | null = null;
  private refreshing = false;

  constructor(private readonly deps: CalendarDeps) {}

  /**
   * Read the feed and store its events.
   *
   * `source` overrides the stored subscription, so a caller that has just
   * edited the feed does not have to wait for the settings to be persisted
   * before reading it.
   */
  async refresh(source?: CalendarSettings): Promise<CalendarRefreshResult> {
    const settings = source ?? this.deps.getSettings();
    if (!settings.enabled) return { events: 0 };
    if (this.refreshing) return { events: 0 };
    this.refreshing = true;
    try {
      const text = await this.readFeed(settings);
      const events = parseIcs(text);
      const fetchedAt = new Date().toISOString();
      const origin = settings.url.trim() ? 'url' : 'file';
      const uids: string[] = [];
      this.deps.db.withTransaction(() => {
        for (const event of events) {
          this.deps.db.upsertCalendarEvent({ ...event, source: origin, fetchedAt });
          uids.push(event.uid);
        }
        // Events that left the feed are gone from it.
        this.deps.db.pruneCalendarEvents(uids);
      });
      this.deps.log.info('calendar refreshed', { events: events.length, source: origin });
      return { events: events.length };
    } catch (err) {
      const message = (err as Error).message;
      this.deps.log.warn('calendar refresh failed', { message });
      return { events: 0, error: message };
    } finally {
      this.refreshing = false;
    }
  }

  /** The events the feed contained, soonest first. */
  events(): CalendarEvent[] {
    return this.deps.db.listCalendarEvents();
  }

  /** The soonest upcoming event, or null. */
  next(): CalendarEvent | null {
    return nextEvent(this.events(), new Date().toISOString());
  }

  /** Events starting within the window, soonest first. */
  upcoming(windowMs = 24 * 60 * 60 * 1000): CalendarEvent[] {
    return upcomingEvents(this.events(), new Date().toISOString(), windowMs);
  }

  /**
   * Produce a pre-read for every event that is about to start and does not
   * have one yet.
   */
  async dispatchPrereads(): Promise<number> {
    const settings = this.deps.getSettings();
    if (!settings.enabled) return 0;
    const now = Date.now();
    const lead = Math.max(0, settings.prereadMinutes) * 60_000;
    // Dispatch only needs to know *whether* an event already has a pre-read, not
    // what it says: the brief body is the expensive part of the row, and this
    // runs on the refresh timer.
    const dispatched = new Set(this.deps.db.calendarPrereadMeta().map((meta) => meta.uid));
    const due = this.events().filter((event) => {
      const start = Date.parse(event.start);
      if (!Number.isFinite(start)) return false;
      if (start <= now) return false;
      if (start - now > lead) return false;
      return !dispatched.has(event.uid);
    });

    let count = 0;
    for (const event of due) {
      const preread = await this.buildPreread(event);
      this.deps.db.setCalendarPreread(event.uid, preread);
      this.deps.onPreread?.(event, preread);
      count += 1;
    }
    if (count > 0) this.deps.log.info('calendar prereads produced', { count });
    return count;
  }

  /** Start the refresh and pre-read timers. */
  start(): void {
    this.stop();
    const settings = this.deps.getSettings();
    if (!settings.enabled) return;
    const refreshMs = Math.max(5, settings.refreshMinutes) * 60_000;
    this.timer = setInterval(() => {
      // The pre-reads are dispatched after the refresh: they are chosen from
      // the events the refresh just read.
      void this.refresh().then(() => this.dispatchPrereads());
    }, refreshMs);
    // The first read should not wait for the timer.
    void this.refresh().then(() => this.dispatchPrereads());
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * The brief for an event: the configured language model when there is one,
   * and the plain facts of the event when there is not.
   */
  private async buildPreread(event: CalendarEvent): Promise<CalendarPreread> {
    const dispatchedAt = new Date().toISOString();
    try {
      const llm = this.deps.getLlm();
      const raw = await withTimeout(
        llm.complete(buildPrereadMessages(event), { temperature: 0.3, maxTokens: 400 }),
        30_000,
      );
      return { ...parsePreread(raw, event), dispatchedAt };
    } catch (err) {
      this.deps.log.debug('preread model call failed; using the plain brief', {
        message: (err as Error).message,
      });
      return { ...localPreread(event), dispatchedAt };
    }
  }

  /** Read the feed from its URL or its file. */
  private async readFeed(settings: CalendarSettings): Promise<string> {
    const url = settings.url.trim();
    if (url) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('Calendar feed fetch timed out')), 15_000);
      try {
        const response = await fetch(url, { signal: ac.signal });
        if (!response.ok) {
          throw new Error(`The calendar feed returned ${response.status} ${response.statusText}.`);
        }
        return await response.text();
      } finally {
        clearTimeout(timer);
      }
    }
    const filePath = settings.filePath.trim();
    if (!filePath) throw new Error('No calendar feed is configured.');
    return await readFile(filePath, 'utf8');
  }
}
