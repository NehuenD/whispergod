export type AutomationTrigger = 'dictation_completed' | 'meeting_completed';
export type AutomationAction = 'append_to_note' | 'create_todo';

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  action: AutomationAction;
  /** Target note id for append_to_note; null otherwise. */
  targetId: string | null;
  /**
   * Text the event must contain for the rule to fire. Empty means no
   * condition, so the rule fires on every event of its trigger.
   */
  condition: string;
  /** Template supporting {{text}}, {{app}}, {{title}} and {{date}}. */
  template: string;
  createdAt: string;
  modifiedAt: string;
}

/** One recorded run of an automation, read back from the audit log. */
export interface AutomationRun {
  /** The audit event that recorded the run. */
  id: string;
  /** The automation that fired. */
  automationId: string;
  /** ISO timestamp of the run. */
  at: string;
  /** The rule's name (or action) at the time of the run. */
  detail: string;
}

/** How often one automation ran, and when it last did. */
export interface AutomationRunCount {
  /** The automation that ran. */
  automationId: string;
  /** How many times it ran. */
  count: number;
  /** When it last ran (ISO timestamp). */
  lastRunAt: string;
}

/** The recorded runs of the automations: the recent ones and the totals. */
export interface AutomationRuns {
  /** The most recent runs, newest first. */
  runs: AutomationRun[];
  /** How often each automation ran, over the whole log. */
  counts: AutomationRunCount[];
}

export interface AutomationEvent {
  trigger: AutomationTrigger;
  text: string;
  app?: string | null;
  meetingId?: string | null;
  title?: string | null;
}

export const AUTOMATION_TRIGGERS: AutomationTrigger[] = ['dictation_completed', 'meeting_completed'];
export const AUTOMATION_ACTIONS: AutomationAction[] = ['append_to_note', 'create_todo'];

/** A human label for each trigger: what the user sees, not the machine name. */
export const AUTOMATION_TRIGGER_LABELS: Record<AutomationTrigger, string> = {
  dictation_completed: 'A dictation finishes',
  meeting_completed: 'A meeting finishes',
};

/** A human label for each action. */
export const AUTOMATION_ACTION_LABELS: Record<AutomationAction, string> = {
  append_to_note: 'Append to a note',
  create_todo: 'Create a task',
};

/** Max length of an automation condition accepted from the renderer. */
export const MAX_AUTOMATION_CONDITION_LENGTH = 200;

/**
 * Coerce an untrusted condition into the string the matcher reads.
 *
 * Anything that is not a string becomes "no condition", so a malformed payload
 * can never widen a rule's match, and a long one is trimmed to the limit.
 */
export function sanitizeAutomationCondition(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_AUTOMATION_CONDITION_LENGTH);
}

/**
 * Does the event satisfy the rule's condition?
 *
 * The condition is a piece of text the event's text has to contain, compared
 * case-insensitively. An empty condition matches every event.
 */
export function automationConditionMatches(condition: string, event: AutomationEvent): boolean {
  const needle = condition.trim().toLowerCase();
  if (!needle) return true;
  return event.text.toLowerCase().includes(needle);
}

export function automationMatches(automation: Automation, event: AutomationEvent): boolean {
  if (!automation.enabled || automation.trigger !== event.trigger) return false;
  return automationConditionMatches(automation.condition, event);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local (not UTC) calendar date, zero-padded as YYYY-MM-DD. */
function localDate(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Expand an automation template against an event. */
export function renderTemplate(template: string, event: AutomationEvent, now: Date = new Date()): string {
  const values: Record<string, string> = {
    text: event.text,
    app: event.app ?? '',
    title: event.title ?? '',
    date: localDate(now),
  };
  // Single pass with a function replacement: inserted values are never re-scanned
  // and `$&`/`$$`/`` $` ``/`$'` in event text stay literal.
  return template.replace(/\{\{(text|app|title|date)\}\}/g, (_match, key: string) => values[key] ?? '');
}
