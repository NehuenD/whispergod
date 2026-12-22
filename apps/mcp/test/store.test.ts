import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.js';
import { createTempDatabase } from './helpers.js';

test('the store lists meetings newest first, with and without a summary', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    const meetings = store.listMeetings(10);
    assert.equal(meetings.length, 2);
    assert.equal(meetings[0]?.id, 'm1');
    assert.equal(meetings[0]?.hasSummary, true);
    assert.equal(meetings[0]?.folderId, 'f1');
    assert.equal(meetings[1]?.id, 'm2');
    assert.equal(meetings[1]?.hasSummary, false);
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store returns one meeting with its transcript and segments', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    const meeting = store.getMeeting('m1');
    assert.ok(meeting);
    assert.equal(meeting.transcript, 'we agreed 50k');
    assert.equal(meeting.summary, 'a summary');
    assert.equal(meeting.actionItems, 'an action');
    assert.equal(meeting.notes, 'a note');
    assert.equal(meeting.segments.length, 2);
    assert.equal(meeting.segments[0]?.speaker, 'Sam');
    assert.equal(meeting.segments[1]?.text, 'and 20k for ads');
    assert.equal(store.getMeeting('missing'), null);
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store lists notes, todos and folders', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    const notes = store.listNotes(10);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.pinned, true);
    assert.equal(store.getNote('n1')?.content, 'ship the mcp server');
    assert.equal(store.getNote('missing'), null);

    // Sorted by status, so a finished task comes first.
    const todos = store.listTodos(10);
    assert.equal(todos.length, 2);
    assert.equal(todos[0]?.id, 't2');
    assert.equal(todos[0]?.meetingId, null);
    assert.equal(todos[1]?.id, 't1');
    assert.equal(todos[1]?.meetingId, 'm1');

    assert.deepEqual(store.listFolders(10), [{ id: 'f1', name: 'Work' }]);
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store reads dictations, preferring the edited text', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    const dictations = store.listDictations(10);
    assert.equal(dictations.length, 2);
    assert.equal(dictations[0]?.id, 'h1');
    assert.equal(dictations[0]?.text, 'edited one');
    assert.equal(dictations[0]?.app, 'Slack');
    assert.equal(dictations[0]?.numWords, 3);
    // No edited or formatted text: the raw transcription is used.
    assert.equal(dictations[1]?.id, 'h2');
    assert.equal(dictations[1]?.text, 'asr two');
    assert.equal(dictations[1]?.app, null);
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store searches meetings and notes', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    const meetings = store.search('50k', 10);
    assert.equal(meetings.length, 1);
    assert.equal(meetings[0]?.kind, 'meeting');
    assert.equal(meetings[0]?.id, 'm1');
    assert.match(meetings[0]?.snippet ?? '', /50k/);

    const notes = store.search('ship', 10);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.kind, 'note');
    assert.equal(notes[0]?.id, 'n1');
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store treats LIKE metacharacters as literal text', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    // '%' matches every row in a LIKE pattern; escaped, it matches nothing.
    assert.deepEqual(store.search('%', 10), []);
    assert.deepEqual(store.search('_', 10), []);
    store.close();
  } finally {
    db.cleanup();
  }
});

test('the store counts every collection', () => {
  const db = createTempDatabase();
  try {
    const store = openStore(db.path);
    assert.deepEqual(store.counts(), { meetings: 2, notes: 1, todos: 2, dictations: 2 });
    store.close();
  } finally {
    db.cleanup();
  }
});
