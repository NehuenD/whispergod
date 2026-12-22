/**
 * Read-only calendar subscriptions.
 *
 * whispergod is local-first (see `docs/DECISIONS.md`): there is no Google or
 * Microsoft account, no OAuth, and no vendor endpoint to resync from. A
 * calendar is an `.ics` feed the user points at - a URL or a local file - and
 * it is parsed here.
 */

/** One event from an `.ics` feed. */
export interface CalendarEvent {
  /** Stable id from the feed. */
  uid: string;
  title: string;
  /** ISO-8601 start. */
  start: string;
  /** ISO-8601 end, or null when the feed has no end. */
  end: string | null;
  location: string | null;
  /** A conferencing link, when the event carries one. */
  conferenceUrl: string | null;
  organizer: string | null;
  /** The time zone the feed declared, if any. */
  timeZone: string | null;
}

/** The pre-read produced for an event before it starts. */
export interface CalendarPreread {
  /** A short briefing title. */
  title: string;
  /** One or two sentences. */
  summary: string;
  /** A short markdown briefing. */
  content: string;
  /** When the brief was produced. */
  dispatchedAt: string | null;
}

interface IcsProperty {
  name: string;
  value: string;
  /** The `TZID` parameter, when the property declared one. */
  tzid: string | null;
}

/**
 * Parse an `.ics` feed into events.
 *
 * Only the properties a read-only subscription needs are read. Unknown
 * properties are ignored, and a malformed event is skipped rather than
 * failing the whole feed - a feed is usually a mix of vendors.
 */
export function parseIcs(text: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  let current: IcsProperty[] | null = null;

  for (const line of unfold(text)) {
    if (line === 'BEGIN:VEVENT') {
      current = [];
      continue;
    }
    if (line === 'END:VEVENT') {
      if (current) {
        const event = toEvent(current);
        if (event) events.push(event);
      }
      current = null;
      continue;
    }
    if (!current) continue;
    const property = parseProperty(line);
    if (property) current.push(property);
  }

  return events;
}

/** Events that start within `windowMs` of `nowIso`, soonest first. */
export function upcomingEvents(
  events: CalendarEvent[],
  nowIso: string,
  windowMs = 24 * 60 * 60 * 1000,
): CalendarEvent[] {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now)) return [];
  const timed: Array<{ event: CalendarEvent; startMs: number }> = [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const startMs = Date.parse(event.start);
    if (Number.isFinite(startMs) && startMs >= now && startMs - now <= windowMs) {
      timed.push({ event, startMs });
    }
  }
  timed.sort((a, b) => a.startMs - b.startMs);
  return timed.map((t) => t.event);
}

/** The soonest upcoming event, or null. */
export function nextEvent(
  events: CalendarEvent[],
  nowIso: string,
  windowMs = 24 * 60 * 60 * 1000,
): CalendarEvent | null {
  return upcomingEvents(events, nowIso, windowMs)[0] ?? null;
}

/**
 * Fold continuation lines.
 *
 * RFC 5545 wraps long lines at 75 octets and marks the continuation with a
 * leading space or tab, which is not part of the value.
 */
function unfold(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += raw.slice(1);
      continue;
    }
    out.push(raw);
  }
  return out;
}

function parseProperty(line: string): IcsProperty | null {
  const separator = line.indexOf(':');
  if (separator <= 0) return null;
  const rawName = line.slice(0, separator);
  const value = line.slice(separator + 1);
  const [name, ...params] = rawName.split(';');
  const paramText = params.join(';');
  const tzid = /TZID=([^:;]+)/i.exec(paramText)?.[1]?.trim() ?? null;
  return { name: (name ?? '').trim().toUpperCase(), value, tzid };
}

function toEvent(properties: IcsProperty[]): CalendarEvent | null {
  const first = (name: string): IcsProperty | undefined => properties.find((p) => p.name === name);
  const startProp = first('DTSTART');
  if (!startProp) return null;
  const start = parseIcsDate(startProp.value, startProp.tzid);
  if (!start) return null;

  const endProp = first('DTEND');
  const end = endProp ? parseIcsDate(endProp.value, endProp.tzid) : null;
  const location = first('LOCATION');
  const organizer = first('ORGANIZER');
  const url = first('URL');
  const description = first('DESCRIPTION');

  const uid = first('UID')?.value.trim() || `${start}:${first('SUMMARY')?.value.trim() ?? ''}`;
  const title = unescapeText(first('SUMMARY')?.value ?? '').trim() || '(no title)';

  return {
    uid,
    title,
    start,
    end,
    location: location ? unescapeText(location.value).trim() || null : null,
    conferenceUrl: findConferenceLink(url?.value, description?.value, location?.value),
    organizer: organizer ? unescapeText(organizer.value).trim() || null : null,
    timeZone: startProp.tzid,
  };
}

/** The first `http(s)` conferencing link in the event. */
function findConferenceLink(...candidates: Array<string | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = /https?:\/\/[^\s,;"<>]+/i.exec(candidate);
    if (match) return match[0];
  }
  return null;
}

/** RFC 5545 text escaping. */
function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_match, char: string) => {
    if (char === 'n' || char === 'N') return '\n';
    return char;
  });
}

/**
 * Parse an iCalendar date-time.
 *
 * Three shapes appear in the wild: `20260101T090000Z` (UTC), a floating local
 * time (optionally with a `TZID`), and a date-only `20260101` (an all-day
 * event). A `TZID` is resolved through the platform's time zone database.
 */
function parseIcsDate(value: string, tzid: string | null): string | null {
  const raw = value.trim();

  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw);
  if (utc) {
    const [, year, month, day, hour, minute, second] = utc;
    return new Date(
      Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)),
    ).toISOString();
  }

  const floating = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(raw);
  if (floating) {
    const [, year, month, day, hour, minute, second] = floating;
    const wall = {
      year: Number(year),
      month: Number(month),
      day: Number(day),
      hour: Number(hour),
      minute: Number(minute),
      second: Number(second),
    };
    if (tzid) {
      const zoned = zonedWallTimeToUtc(wall, tzid);
      if (zoned) return zoned.toISOString();
    }
    return new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second).toISOString();
  }

  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    return new Date(Number(year), Number(month) - 1, Number(day)).toISOString();
  }

  return null;
}

/**
 * Resolve a wall-clock time in a named time zone to a UTC instant.
 *
 * The offset depends on the instant, so it is refined twice: guess with the
 * offset at the naive instant, then correct with the offset at that guess.
 * Returns null when the platform does not know the zone.
 */
function zonedWallTimeToUtc(
  wall: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string,
): Date | null {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  let guess = naive;
  for (let i = 0; i < 2; i++) {
    const offset = zoneOffsetMs(new Date(guess), timeZone);
    if (offset === null) return null;
    guess = naive - offset;
  }
  return new Date(guess);
}

const ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONE_FORMATTERS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    if (ZONE_FORMATTERS.size >= 32) {
      const oldest = ZONE_FORMATTERS.keys().next().value;
      if (oldest !== undefined) ZONE_FORMATTERS.delete(oldest);
    }
    ZONE_FORMATTERS.set(timeZone, fmt);
  }
  return fmt;
}

/** The offset of `timeZone` at `instant`, in milliseconds. Null if unknown. */
function zoneOffsetMs(instant: Date, timeZone: string): number | null {
  try {
    const parts = getZoneFormatter(timeZone).formatToParts(instant);
    let year = 0;
    let month = 1;
    let day = 1;
    let hour = 0;
    let minute = 0;
    let second = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const n = Number(p.value);
      if (p.type === 'year') year = n;
      else if (p.type === 'month') month = n;
      else if (p.type === 'day') day = n;
      else if (p.type === 'hour') hour = n % 24;
      else if (p.type === 'minute') minute = n;
      else if (p.type === 'second') second = n;
    }
    const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    return asUtc - instant.getTime();
  } catch {
    return null;
  }
}
