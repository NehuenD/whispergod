import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODO_PRIORITIES, isIsoDate, isTodoPriority, normalizeTodoPriority, parseActionItems, todoPriorityRank } from '../src/todo.js';

test('parseActionItems skips checked items', () => {
  const md = ['- [x] Done already', '- [X] Also done', '- [ ] Open task', '1. [x] Numbered done'].join('\n');
  assert.deepEqual(parseActionItems(md), ['Open task']);
});

test('parseActionItems strips inline markdown from titles', () => {
  const md = ['- **Bold** task', '- *Italic* task', '- _Under_ task', '- `Code` task', '- Bracket [ ] task'].join('\n');
  assert.deepEqual(parseActionItems(md), ['Bold task', 'Italic task', 'Under task', 'Code task', 'Bracket task']);
});

test('parseActionItems drops none-like placeholders', () => {
  const md = [
    '- None',
    '- no action items',
    '- N/A',
    '- Nothing',
    '- None were identified.',
    '- No action items were identified',
    '- []',
  ].join('\n');
  assert.deepEqual(parseActionItems(md), []);
});

test('parseActionItems skips lines that are empty after stripping', () => {
  const md = ['- [ ]', '- []', '- plain task'].join('\n');
  assert.deepEqual(parseActionItems(md), ['plain task']);
});

test('parseActionItems keeps real action items untouched', () => {
  const md = ['- Send the deck to Sam', '2) Book the room'].join('\n');
  assert.deepEqual(parseActionItems(md), ['Send the deck to Sam', 'Book the room']);
});

test('TODO_PRIORITIES runs from the least to the most urgent', () => {
  assert.deepEqual(TODO_PRIORITIES, ['none', 'low', 'normal', 'high']);
});

test('todoPriorityRank ranks the priorities and treats an unset one as normal', () => {
  assert.ok(todoPriorityRank('high') > todoPriorityRank('normal'));
  assert.ok(todoPriorityRank('normal') > todoPriorityRank('low'));
  assert.ok(todoPriorityRank('low') > todoPriorityRank('none'));
  assert.equal(todoPriorityRank(undefined), todoPriorityRank('normal'));
  assert.equal(todoPriorityRank(null), todoPriorityRank('normal'));
});

test('isTodoPriority accepts only the known priorities', () => {
  assert.equal(isTodoPriority('high'), true);
  assert.equal(isTodoPriority('urgent'), false);
  assert.equal(isTodoPriority(undefined), false);
  assert.equal(isTodoPriority(3), false);
});

test('normalizeTodoPriority falls back to normal', () => {
  assert.equal(normalizeTodoPriority('low'), 'low');
  assert.equal(normalizeTodoPriority('urgent'), 'normal');
  assert.equal(normalizeTodoPriority(undefined), 'normal');
});

test('isIsoDate accepts only YYYY-MM-DD dates', () => {
  assert.equal(isIsoDate('2026-04-05'), true);
  assert.equal(isIsoDate('2026-4-5'), false);
  assert.equal(isIsoDate('2026-04-05T00:00:00Z'), false);
  assert.equal(isIsoDate(null), false);
});
