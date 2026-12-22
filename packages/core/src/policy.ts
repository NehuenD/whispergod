/**
 * Local restrictions the user sets for themselves.
 *
 * These are the user's own choices, not an organisation's: whispergod is
 * local-first and single-user (see `docs/DECISIONS.md`), so there is no
 * admin, no deny-list to enforce on other people, and no seats.
 */
export interface Policy {
  /** Enforce the app deny-list. */
  blockAppsEnabled: boolean;
  /** App names or glob patterns to block (e.g. "slack", "game*"). */
  blockApps: string[];
  /** Disable the scratchpad. */
  scratchpadLocked: boolean;
  /** Record policy-relevant events in the audit log. */
  auditEnabled: boolean;
}

export const DEFAULT_POLICY: Policy = {
  blockAppsEnabled: false,
  blockApps: [],
  scratchpadLocked: false,
  auditEnabled: true,
};

/**
 * Case-insensitive match. Without `*` this is a substring match (so "twitter.com"
 * blocks any URL containing it, and "slack" blocks the Slack app); with `*` it is
 * a glob anchored at both ends.
 */
export function matchesPattern(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  const v = value.trim().toLowerCase();
  if (!p || !v) return false;
  if (!p.includes('*')) return v === p || v.includes(p);
  return globMatch(p, v);
}

/**
 * Anchored `*` glob match in O(n*m) worst case using a single backtracking
 * index. Deliberately avoids a `.*`-joined RegExp, which is vulnerable to
 * catastrophic backtracking (ReDoS) on patterns with many wildcards.
 */
function globMatch(pattern: string, value: string): boolean {
  let pi = 0;
  let vi = 0;
  let star = -1;
  let mark = 0;
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi++;
      vi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      star = pi;
      mark = vi;
      pi++;
    } else if (star !== -1) {
      pi = star + 1;
      mark++;
      vi = mark;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

export function isAppBlocked(policy: Policy, app: string | null | undefined): boolean {
  if (!policy.blockAppsEnabled || !app) return false;
  return policy.blockApps.some((p) => matchesPattern(p, app));
}

export interface BlockVerdict {
  blocked: boolean;
  reason: string | null;
}

/** The app deny-list as a single verdict. */
export function checkBlocked(
  policy: Policy,
  app: string | null | undefined,
  _url: string | null | undefined,
): BlockVerdict {
  if (isAppBlocked(policy, app)) return { blocked: true, reason: `Blocked app: ${app}` };
  return { blocked: false, reason: null };
}
