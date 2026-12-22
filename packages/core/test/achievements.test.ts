import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MILESTONES,
  achievementMetricValue,
  computeAchievements,
  newlyUnlocked,
  nextMilestones,
} from '../src/achievements.js';
import type { Insights } from '../src/insights.js';

function insights(patch: Partial<Insights>): Insights {
  return {
    total: 0,
    totalWords: 0,
    totalMs: 0,
    avgWpm: 0,
    wordsToday: 0,
    wordsThisWeek: 0,
    dayStreak: 0,
    weekStreak: 0,
    apps: [],
    daily: [],
    ...patch,
  };
}

test('a fresh account has no unlocked achievements', () => {
  const list = computeAchievements(insights({}));
  assert.equal(list.length, MILESTONES.length);
  assert.equal(list.filter((a) => a.unlocked).length, 0);
});

test('crossing a threshold unlocks the milestone and reports progress', () => {
  const list = computeAchievements(insights({ totalWords: 1_500, total: 12, dayStreak: 3 }));
  const byId = new Map(list.map((a) => [a.id, a]));
  assert.equal(byId.get('words.first')?.unlocked, true);
  assert.equal(byId.get('words.1k')?.unlocked, true);
  assert.equal(byId.get('words.10k')?.unlocked, false);
  assert.equal(byId.get('words.10k')?.progress, 1_500);
  assert.equal(byId.get('dictations.10')?.unlocked, true);
  assert.equal(byId.get('streak.day.3')?.unlocked, true);
  assert.equal(byId.get('streak.day.7')?.unlocked, false);
});

test('metric values map from insights', () => {
  const i = insights({ totalWords: 42, total: 7, dayStreak: 2, weekStreak: 1, avgWpm: 90 });
  assert.equal(achievementMetricValue(i, 'words'), 42);
  assert.equal(achievementMetricValue(i, 'dictations'), 7);
  assert.equal(achievementMetricValue(i, 'dayStreak'), 2);
  assert.equal(achievementMetricValue(i, 'weekStreak'), 1);
  assert.equal(achievementMetricValue(i, 'wpm'), 90);
});

test('newlyUnlocked only returns ids not already known', () => {
  const list = computeAchievements(insights({ totalWords: 1_500, total: 12 }));
  const fresh = newlyUnlocked(['words.first'], list);
  const ids = fresh.map((a) => a.id).sort();
  assert.deepEqual(ids, ['dictations.10', 'words.1k']);
});

test('nextMilestones returns the lowest locked threshold per metric', () => {
  const list = computeAchievements(insights({ totalWords: 1_500, dayStreak: 3 }));
  const next = nextMilestones(list).map((a) => a.id);
  assert.ok(next.includes('words.10k'));
  assert.ok(next.includes('streak.day.7'));
  assert.ok(!next.includes('words.1k')); // already unlocked
  assert.ok(!next.includes('streak.day.3'));
});
