import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextEvent, parseIcs, upcomingEvents } from '../src/calendar.js';

const FEED = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//test//EN',
  'BEGIN:VEVENT',
  'UID:evt-1@example.com',
  'SUMMARY:Quarterly review',
  'DTSTART:20260101T090000Z',
  'DTEND:20260101T093000Z',
  'LOCATION:Room 3\\, Building B',
  'ORGANIZER:mailto:someone@example.com',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

test('parseIcs reads the properties a read-only subscription needs', () => {
  const events = parseIcs(FEED);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.equal(event.uid, 'evt-1@example.com');
  assert.equal(event.title, 'Quarterly review');
  assert.equal(event.start, '2026-01-01T09:00:00.000Z');
  assert.equal(event.end, '2026-01-01T09:30:00.000Z');
  assert.equal(event.location, 'Room 3, Building B');
  assert.equal(event.organizer, 'mailto:someone@example.com');
});

test('parseIcs unfolds a folded line', () => {
  // RFC 5545 folds by inserting CRLF + one whitespace, and unfolding removes
  // both, so a fold is only unambiguous when it breaks inside a word.
  const feed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:e2',
    'SUMMARY:A very long title that exists on a lo',
    ' ng line.',
    'DTSTART:20260101T090000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const events = parseIcs(feed);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.title, 'A very long title that exists on a long line.');
});

test('parseIcs reads a local time and a date-only all-day event', () => {
  const feed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:floating',
    'SUMMARY:No timezone',
    'DTSTART:20260615T140000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:allday',
    'SUMMARY:Holiday',
    'DTSTART;VALUE=DATE:20260701',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const events = parseIcs(feed);
  assert.equal(events.length, 2);
  // A floating time is local time, so the instant depends on the machine's
  // zone: compare it with the same wall time built locally.
  assert.equal(events[0]!.start, new Date(2026, 5, 15, 14, 0, 0).toISOString());
  // A date-only event is an all-day event: local midnight.
  assert.equal(events[1]!.start, new Date(2026, 6, 1, 0, 0, 0).toISOString());
});

test('parseIcs resolves a TZID through the platform time zone database', () => {
  const feed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:tz',
    'SUMMARY:Madrid',
    'DTSTART;TZID=Europe/Madrid:20260101T090000',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const event = parseIcs(feed)[0]!;
  assert.equal(event.timeZone, 'Europe/Madrid');
  // Madrid is UTC+1 in January, so 09:00 local is 08:00 UTC.
  assert.equal(event.start, '2026-01-01T08:00:00.000Z');
});

test('parseIcs finds a conferencing link and unescapes text', () => {
  const feed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:link',
    'SUMMARY:Call\\, with notes',
    'DTSTART:20260101T090000Z',
    'DESCRIPTION:Join at https://meet.example.com/abc-def',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const event = parseIcs(feed)[0]!;
  assert.equal(event.title, 'Call, with notes');
  assert.equal(event.conferenceUrl, 'https://meet.example.com/abc-def');
});

test('parseIcs skips a malformed event instead of failing the feed', () => {
  const feed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:broken',
    'SUMMARY:No start date',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:good',
    'SUMMARY:Usable',
    'DTSTART:20260101T090000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const events = parseIcs(feed);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.uid, 'good');
});

test('parseIcs returns nothing for an empty or non-calendar input', () => {
  assert.deepEqual(parseIcs(''), []);
  assert.deepEqual(parseIcs('BEGIN:VCALENDAR\r\nEND:VCALENDAR'), []);
});

test('upcomingEvents keeps only events inside the window, soonest first', () => {
  const events = parseIcs(
    [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:later',
      'SUMMARY:Later',
      'DTSTART:20260101T120000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:sooner',
      'SUMMARY:Sooner',
      'DTSTART:20260101T100000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:past',
      'SUMMARY:Past',
      'DTSTART:20251231T100000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  );
  const now = '2026-01-01T09:00:00.000Z';
  const upcoming = upcomingEvents(events, now, 4 * 60 * 60 * 1000);
  assert.deepEqual(
    upcoming.map((e) => e.uid),
    ['sooner', 'later'],
  );
  assert.equal(nextEvent(events, now, 4 * 60 * 60 * 1000)?.uid, 'sooner');
  assert.equal(nextEvent(events, now, 60 * 60 * 1000)?.uid, 'sooner');
  assert.equal(nextEvent(events, now, 30 * 60 * 1000), null);
});
