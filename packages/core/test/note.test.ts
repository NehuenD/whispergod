import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noteFolderQueryId, notePreview, type Note } from '../src/note.js';

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    title: 'A note',
    content: '- first\n- second',
    pinned: false,
    folderId: null,
    createdAt: '2026-04-05T10:00:00.000Z',
    modifiedAt: '2026-04-05T10:00:00.000Z',
    ...overrides,
  };
}

test('noteFolderQueryId resolves the three folder states', () => {
  assert.equal(noteFolderQueryId('all'), undefined);
  assert.equal(noteFolderQueryId('none'), null);
  assert.equal(noteFolderQueryId('folder-1'), 'folder-1');
});

test('a note carries the folder it is filed in', () => {
  assert.equal(note().folderId, null);
  assert.equal(note({ folderId: 'folder-1' }).folderId, 'folder-1');
});

test('notePreview reads the first non-empty line', () => {
  assert.equal(notePreview('# Title\nbody'), 'Title');
  assert.equal(notePreview('\n\n  a task'), 'a task');
  assert.equal(notePreview(''), '');
});

test('notePreview cuts a long line and marks the cut', () => {
  const preview = notePreview('x'.repeat(200), 10);
  assert.equal(preview, `${'x'.repeat(10)}…`);
});
