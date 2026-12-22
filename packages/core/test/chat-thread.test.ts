import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectCitedSources } from '../src/chat-thread.js';
import type { Citation } from '../src/chat-thread.js';

function citation(n: number): Citation {
  return { meetingId: null, noteId: `note-${n}`, title: `Note ${n}`, snippet: `snippet ${n}` };
}

test('only the sources the answer cites are marked as used', () => {
  const { citations } = selectCitedSources('The answer is in [2].', [citation(1), citation(2), citation(3)]);
  assert.equal(citations.length, 3);
  assert.equal(citations[0]?.title, 'Note 2');
  assert.equal(citations[0]?.referenced, true);
  assert.equal(citations[1]?.referenced, false);
  assert.equal(citations[1]?.title, 'Note 1');
  assert.equal(citations[2]?.title, 'Note 3');
});

test('the markers are renumbered to the sources that were used', () => {
  const { answer } = selectCitedSources('First [3], then [1], then [3] again.', [citation(1), citation(2), citation(3)]);
  assert.equal(answer, 'First [1], then [2], then [1] again.');
});

test('an answer that cites nothing has no used sources', () => {
  const { answer, citations } = selectCitedSources('I did not find anything.', [citation(1)]);
  assert.equal(answer, 'I did not find anything.');
  assert.equal(citations[0]?.referenced, false);
});

test('a marker that points at nothing is left alone', () => {
  const { answer, citations } = selectCitedSources('See [9].', [citation(1)]);
  assert.equal(answer, 'See [9].');
  assert.equal(citations[0]?.referenced, false);
});

test('the used sources come first, in the order the answer used them', () => {
  const { citations } = selectCitedSources('See [2] and [1].', [citation(1), citation(2)]);
  assert.deepEqual(
    citations.filter((c) => c.referenced).map((c) => c.title),
    ['Note 2', 'Note 1'],
  );
});
