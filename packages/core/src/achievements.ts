/**
 * Achievements / milestones derived from local usage insights.
 *
 * Pure and data-driven: the hub shows the unlocked achievements and progress
 * toward the next milestone, and raises a toast when a new one is crossed. No
 * data leaves the device.
 */

import type { Insights } from './insights.js';

export type AchievementMetric = 'words' | 'dictations' | 'dayStreak' | 'weekStreak' | 'wpm';

export interface Achievement {
  id: string;
  title: string;
  description: string;
  metric: AchievementMetric;
  threshold: number;
  /** The user's current value for this metric. */
  progress: number;
  unlocked: boolean;
}

interface Milestone {
  id: string;
  title: string;
  description: string;
  metric: AchievementMetric;
  threshold: number;
}

/** Ordered by metric, then ascending threshold. */
export const MILESTONES: readonly Milestone[] = [
  { id: 'words.first', title: 'First words', description: 'Dictate your first 100 words.', metric: 'words', threshold: 100 },
  { id: 'words.1k', title: 'Getting going', description: 'Dictate 1,000 words.', metric: 'words', threshold: 1_000 },
  { id: 'words.10k', title: 'Ten thousand', description: 'Dictate 10,000 words.', metric: 'words', threshold: 10_000 },
  { id: 'words.50k', title: 'Fifty thousand', description: 'Dictate 50,000 words.', metric: 'words', threshold: 50_000 },
  { id: 'dictations.10', title: 'Warmed up', description: 'Complete 10 dictations.', metric: 'dictations', threshold: 10 },
  { id: 'dictations.100', title: 'Regular', description: 'Complete 100 dictations.', metric: 'dictations', threshold: 100 },
  { id: 'dictations.500', title: 'Veteran', description: 'Complete 500 dictations.', metric: 'dictations', threshold: 500 },
  { id: 'streak.day.3', title: 'Three in a row', description: 'Dictate three days running.', metric: 'dayStreak', threshold: 3 },
  { id: 'streak.day.7', title: 'Week-long habit', description: 'Dictate seven days running.', metric: 'dayStreak', threshold: 7 },
  { id: 'streak.day.30', title: 'A month strong', description: 'Dictate thirty days running.', metric: 'dayStreak', threshold: 30 },
  { id: 'streak.week.4', title: 'A month of weeks', description: 'Dictate in four consecutive weeks.', metric: 'weekStreak', threshold: 4 },
  { id: 'streak.week.12', title: 'A quarter of weeks', description: 'Dictate in twelve consecutive weeks.', metric: 'weekStreak', threshold: 12 },
  { id: 'wpm.100', title: 'Fast talker', description: 'Reach an average pace of 100 wpm.', metric: 'wpm', threshold: 100 },
  { id: 'wpm.140', title: 'Blazing', description: 'Reach an average pace of 140 wpm.', metric: 'wpm', threshold: 140 },
];

/** Read the metric value from an Insights snapshot. */
export function achievementMetricValue(insights: Insights, metric: AchievementMetric): number {
  switch (metric) {
    case 'words':
      return insights.totalWords;
    case 'dictations':
      return insights.total;
    case 'dayStreak':
      return insights.dayStreak;
    case 'weekStreak':
      return insights.weekStreak;
    case 'wpm':
      return insights.avgWpm;
    default:
      return 0;
  }
}

/** Every milestone with the user's progress and unlocked flag. */
export function computeAchievements(insights: Insights): Achievement[] {
  return MILESTONES.map((m) => {
    const progress = achievementMetricValue(insights, m.metric);
    return {
      id: m.id,
      title: m.title,
      description: m.description,
      metric: m.metric,
      threshold: m.threshold,
      progress,
      unlocked: progress >= m.threshold,
    };
  });
}

/** Achievements that are now unlocked but were not in `knownIds`. */
export function newlyUnlocked(knownIds: readonly string[], achievements: Achievement[]): Achievement[] {
  const known = new Set(knownIds);
  return achievements.filter((a) => a.unlocked && !known.has(a.id));
}

/** The next locked milestone per metric (for a "X to go" hint), or null. */
export function nextMilestones(achievements: Achievement[]): Achievement[] {
  const byMetric = new Map<AchievementMetric, Achievement>();
  for (const a of achievements) {
    if (a.unlocked) continue;
    const current = byMetric.get(a.metric);
    if (!current || a.threshold < current.threshold) byMetric.set(a.metric, a);
  }
  return [...byMetric.values()];
}
