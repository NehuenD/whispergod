import { matchesPattern } from './policy.js';
import type { DictationMode } from './types.js';

/** App-name substrings that indicate a coding agent / editor. */
const CODING_AGENTS = [
  'cursor',
  'windsurf',
  'visual studio code',
  'vscode',
  'code',
  'zed',
  'neovim',
  'vim',
  'terminal',
  'claude',
  'aider',
  'chatgpt',
  'copilot',
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whole-word (non-alphanumeric-delimited) matchers so a short pattern like `code`
 * matches "Visual Studio Code" but not "Barcode Scanner"/"encoder".
 */
const CODING_AGENT_PATTERNS = CODING_AGENTS.map(
  (pattern) => new RegExp(`(^|[^a-z0-9])${escapeRegex(pattern)}([^a-z0-9]|$)`, 'i'),
);

export function isCodingAgent(app: string | null | undefined): boolean {
  if (!app) return false;
  return CODING_AGENT_PATTERNS.some((pattern) => pattern.test(app));
}

/**
 * The match value that stands for "every coding agent".
 *
 * A routing rule with this match applies to any app the detector recognises
 * as an editor or a coding agent, so one rule covers Cursor, VS Code and a
 * terminal instead of one rule per app.
 */
export const CODING_AGENT_MATCH = '@coding-agent';

export interface RoutingRule {
  id: string;
  /** App name substring or glob (same semantics as the policy deny-list). */
  match: string;
  /** Style to apply in this app, or null to use the global default. */
  styleId: string | null;
  /** Optional mode override for this app. */
  mode: DictationMode | null;
  enabled: boolean;
}

/** First enabled rule whose pattern matches the app wins. */
export function resolveRoutingRule(rules: RoutingRule[], app: string | null | undefined): RoutingRule | null {
  if (!app) return null;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.match.trim().toLowerCase() === CODING_AGENT_MATCH) {
      if (isCodingAgent(app)) return rule;
      continue;
    }
    if (matchesPattern(rule.match, app)) return rule;
  }
  return null;
}
