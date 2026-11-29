export interface GitUsageRefreshInput {
  /** A usage refresh is inside runRefresh, past the gap check. */
  refreshing: boolean;
  /** That refresh has already recorded its snapshot. */
  inFlightSnapshotRecorded: boolean;
  /** A commit or branch key is still waiting for a sample. */
  baselineNeedsSample: boolean;
  /** First git event after activation. */
  startup: boolean;
  /** The tracker has a recorded usage sample. */
  hasSample: boolean;
  /** Activation has called its own refresh. */
  initialRefreshStarted: boolean;
}

export type GitUsageRefreshPlan =
  | { action: 'fetch' }
  | { action: 'skip' }
  | { action: 'defer'; followUp: boolean };

/**
 * Decide whether a git-context change needs its own usage fetch.
 * The real policy lands with the startup double-fetch fix; this stub
 * preserves today's always-fetch behavior so the tests can name the gap.
 */
export function planGitUsageRefresh(input: GitUsageRefreshInput): GitUsageRefreshPlan {
  void input;
  return { action: 'fetch' };
}

/**
 * A git event deferred to the in-flight refresh. Fetch again when that
 * refresh never recorded a snapshot, or the baseline is still waiting.
 */
export function shouldRetryDeferredGitRefresh(input: {
  followUp: boolean;
  snapshotRecorded: boolean;
}): boolean {
  void input;
  return false;
}
