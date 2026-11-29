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
 *
 * Activation already refreshes, and the git watcher's first event lands
 * while that request is in flight or just before it starts. Keys set before
 * the snapshot is recorded are stored on that sample, so a second forced
 * fetch only duplicates the dashboard call. A follow-up is required when
 * the snapshot was recorded before the key existed and the baseline is
 * still waiting on a sample. Later git changes, once startup is over and
 * nothing is in flight, still fetch.
 */
export function planGitUsageRefresh(input: GitUsageRefreshInput): GitUsageRefreshPlan {
  if (input.refreshing) {
    return {
      action: 'defer',
      followUp: input.inFlightSnapshotRecorded && input.baselineNeedsSample,
    };
  }
  if (input.startup && !input.initialRefreshStarted) {
    return { action: 'skip' };
  }
  if (input.startup && input.hasSample && !input.baselineNeedsSample) {
    return { action: 'skip' };
  }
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
  if (!input.snapshotRecorded) {
    return true;
  }
  return input.followUp;
}
