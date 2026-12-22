export interface AppStat {
  app: string;
  words: number;
  count: number;
}

export interface DayStat {
  /** ISO date (YYYY-MM-DD). */
  day: string;
  words: number;
}

/**
 * Device-local counters for this installation.
 *
 * There is no server and no account, so every number here is about this
 * device: nothing is scoped to an organisation, a team or a seat.
 */
export interface Insights {
  total: number;
  totalWords: number;
  totalMs: number;
  avgWpm: number;
  wordsToday: number;
  wordsThisWeek: number;
  dayStreak: number;
  weekStreak: number;
  apps: AppStat[];
  daily: DayStat[];
}

export interface VoiceProfile {
  headline: string;
  persona: string;
  superpower: string;
  mostUsedWord: string;
  mostRemovedWord: string;
  /** The time of day they dictate most ("around 9am"), or '' when unknown. */
  peakTime: string;
  /** The phrase they say most often, or '' when unknown. */
  catchPhrase: string;
  /** Milestones in their dictation history, newest first. */
  milestones: string[];
  generatedAt: string;
}

/** Device-local counters for the local dataset: nothing is org-scoped. */
export interface LocalStats {
  meetings: number;
  meetingMinutes: number;
  notes: number;
  todos: number;
  openTodos: number;
  dictations: number;
  totalWords: number;
  dictionaryEntries: number;
  auditEvents: number;
}

const MS_PER_DAY = 86_400_000;

function formatUtcDay(scratch: Date, ms: number): string {
  scratch.setTime(ms);
  return scratch.toISOString().slice(0, 10);
}

/** Consecutive-day and consecutive-week streaks ending today, from ISO dates. */
export function computeStreaks(activeDays: string[], todayIso: string): { dayStreak: number; weekStreak: number } {
  const days = new Set(activeDays);
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
  if (!Number.isFinite(todayMs)) return { dayStreak: 0, weekStreak: 0 };

  const scratch = new Date(todayMs);

  let dayStreak = 0;
  for (let i = 0; i < 400; i++) {
    const key = formatUtcDay(scratch, todayMs - i * MS_PER_DAY);
    if (days.has(key)) dayStreak += 1;
    else if (i === 0) continue; // today may be empty; allow the streak to run from yesterday
    else break;
  }

  scratch.setTime(todayMs);
  const dow = (scratch.getUTCDay() + 6) % 7; // Monday = 0
  let weekStartMs = todayMs - dow * MS_PER_DAY;
  let weekStreak = 0;
  for (let i = 0; i < 60; i++) {
    let active = false;
    for (let j = 0; j < 7; j++) {
      if (days.has(formatUtcDay(scratch, weekStartMs + j * MS_PER_DAY))) {
        active = true;
        break;
      }
    }
    weekStartMs -= 7 * MS_PER_DAY;
    if (active) weekStreak += 1;
    else if (i === 0) continue;
    else break;
  }

  return { dayStreak, weekStreak };
}

/** Rough "time saved" estimate: words dictated vs typing at ~40 wpm. */
export function estimateTimeSavedMs(totalWords: number, spokenMs: number, typingWpm = 40): number {
  if (!Number.isFinite(totalWords) || !Number.isFinite(spokenMs) || !Number.isFinite(typingWpm)) return 0;
  if (totalWords <= 0 || typingWpm <= 0) return 0;
  const typingMs = (totalWords / typingWpm) * 60_000;
  return Math.max(0, Math.round(typingMs - spokenMs));
}
