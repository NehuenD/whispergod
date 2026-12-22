/**
 * Local limits the user sets for themselves.
 *
 * whispergod is local-first and single-user (see `docs/DECISIONS.md`): there is
 * no plan, no seat, no billing and no server to ask. The only limit is one the
 * user chooses — a cap on the words dictated per calendar week — and it exists
 * so a stuck hotkey cannot burn hours of local compute unnoticed.
 */

/** Local limits the user sets for themselves. `null` means unlimited. */
export interface LocalLimits {
  /** Max dictated words per calendar week (Monday to Sunday). `null` means unlimited. */
  weeklyWords: number | null;
}

/** The default: no self-imposed cap. */
export const DEFAULT_LOCAL_LIMITS: LocalLimits = Object.freeze({ weeklyWords: null });

/** A metered quota's state: usage, the limit, and whether it is exceeded. */
export interface QuotaStatus {
  limit: number | null;
  used: number;
  remaining: number | null;
  exceeded: boolean;
}

function quota(limit: number | null, used: number): QuotaStatus {
  const safeUsed = Number.isFinite(used) ? Math.max(0, Math.floor(used)) : used > 0 ? Number.MAX_SAFE_INTEGER : 0;
  if (limit === null) return { limit: null, used: safeUsed, remaining: null, exceeded: false };
  const remaining = Math.max(0, limit - safeUsed);
  return { limit, used: safeUsed, remaining, exceeded: safeUsed >= limit };
}

/** Weekly dictated-words quota against the user's own limit. */
export function weeklyWordQuota(limits: LocalLimits, wordsThisWeek: number): QuotaStatus {
  return quota(limits.weeklyWords, wordsThisWeek);
}
