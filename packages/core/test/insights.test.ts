import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStreaks, estimateTimeSavedMs } from '../src/insights.js';

test('computeStreaks counts consecutive days ending today', () => {
  const { dayStreak } = computeStreaks(['2026-10-12', '2026-10-11', '2026-10-10'], '2026-10-12');
  assert.equal(dayStreak, 3);
});

test('computeStreaks stops at a gap', () => {
  const { dayStreak } = computeStreaks(['2026-10-12', '2026-10-11', '2026-10-09'], '2026-10-12');
  assert.equal(dayStreak, 2);
});

test('computeStreaks lets the streak start yesterday when today is empty', () => {
  const { dayStreak } = computeStreaks(['2026-10-11', '2026-10-10'], '2026-10-12');
  assert.equal(dayStreak, 2);
});

test('computeStreaks counts consecutive weeks', () => {
  // 2026-10-12 is a Monday.
  const { weekStreak } = computeStreaks(['2026-10-12', '2026-10-07', '2026-09-30'], '2026-10-12');
  assert.equal(weekStreak, 3);
});

test('computeStreaks skips an empty current week but keeps counting prior weeks', () => {
  const { weekStreak } = computeStreaks(['2026-10-11', '2026-10-10'], '2026-10-12');
  assert.equal(weekStreak, 1);
});

test('computeStreaks is zero with no activity', () => {
  assert.deepEqual(computeStreaks([], '2026-10-12'), { dayStreak: 0, weekStreak: 0 });
});

test('computeStreaks returns zeros for an invalid todayIso', () => {
  assert.deepEqual(computeStreaks(['2026-10-12'], ''), { dayStreak: 0, weekStreak: 0 });
  assert.deepEqual(computeStreaks(['2026-10-12'], 'not-a-date'), { dayStreak: 0, weekStreak: 0 });
});

test('estimateTimeSavedMs compares dictation against typing speed', () => {
  assert.equal(estimateTimeSavedMs(400, 60_000, 40), 540_000);
});

test('estimateTimeSavedMs is zero with no words', () => {
  assert.equal(estimateTimeSavedMs(0, 60_000), 0);
});

test('estimateTimeSavedMs returns zero for non-finite inputs', () => {
  assert.equal(estimateTimeSavedMs(NaN, 60_000), 0);
  assert.equal(estimateTimeSavedMs(400, Infinity), 0);
});

test('estimateTimeSavedMs returns zero when typingWpm is not positive', () => {
  assert.equal(estimateTimeSavedMs(400, 60_000, 0), 0);
  assert.equal(estimateTimeSavedMs(400, 60_000, -10), 0);
});
