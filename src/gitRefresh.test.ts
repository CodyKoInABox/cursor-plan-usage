import { describe, expect, it } from 'vitest';
import {
  planGitUsageRefresh,
  shouldRetryDeferredGitRefresh,
  type GitUsageRefreshInput,
} from './gitRefresh';
import type { UsageSnapshot } from './types';
import { UsageWindowTracker } from './usageWindows';

function input(overrides: Partial<GitUsageRefreshInput> = {}): GitUsageRefreshInput {
  return {
    refreshing: false,
    inFlightSnapshotRecorded: false,
    baselineNeedsSample: false,
    startup: false,
    hasSample: false,
    initialRefreshStarted: false,
    ...overrides,
  };
}

function snapshot(): UsageSnapshot {
  return {
    planName: 'Pro',
    autoPercentUsed: 10,
    apiPercentUsed: 4,
    refreshedAt: new Date(0).toISOString(),
  };
}

describe('planGitUsageRefresh', () => {
  it('does not fetch when the first git event arrives before activation refreshes', () => {
    expect(
      planGitUsageRefresh(
        input({
          startup: true,
          baselineNeedsSample: true,
        })
      )
    ).toEqual({ action: 'skip' });
  });

  it('lets an in-flight refresh store git keys that are still pending', () => {
    expect(
      planGitUsageRefresh(
        input({
          refreshing: true,
          startup: true,
          initialRefreshStarted: true,
          baselineNeedsSample: true,
        })
      )
    ).toEqual({ action: 'defer', followUp: false });
  });

  it('does not follow up when the in-flight snapshot already holds the baseline', () => {
    expect(
      planGitUsageRefresh(
        input({
          refreshing: true,
          inFlightSnapshotRecorded: true,
          startup: true,
          initialRefreshStarted: true,
          hasSample: true,
        })
      )
    ).toEqual({ action: 'defer', followUp: false });
  });

  it('follows up only when the recorded snapshot left a baseline without a sample', () => {
    expect(
      planGitUsageRefresh(
        input({
          refreshing: true,
          inFlightSnapshotRecorded: true,
          baselineNeedsSample: true,
          startup: true,
          initialRefreshStarted: true,
          hasSample: true,
        })
      )
    ).toEqual({ action: 'defer', followUp: true });

    expect(
      planGitUsageRefresh(
        input({
          startup: true,
          initialRefreshStarted: true,
          hasSample: true,
          baselineNeedsSample: true,
        })
      )
    ).toEqual({ action: 'fetch' });
  });

  it('skips a second startup fetch when the recorded sample already anchors git', () => {
    expect(
      planGitUsageRefresh(
        input({
          startup: true,
          initialRefreshStarted: true,
          hasSample: true,
        })
      )
    ).toEqual({ action: 'skip' });
  });

  it('fetches when the initial refresh finished without a sample', () => {
    expect(
      planGitUsageRefresh(
        input({
          startup: true,
          initialRefreshStarted: true,
          baselineNeedsSample: true,
        })
      )
    ).toEqual({ action: 'fetch' });
  });

  it('still fetches a git change after startup when nothing is in flight', () => {
    expect(
      planGitUsageRefresh(
        input({
          initialRefreshStarted: true,
          hasSample: true,
        })
      )
    ).toEqual({ action: 'fetch' });
  });

  it('applies startup keys to the in-flight sample instead of fetching again', () => {
    const tracker = new UsageWindowTracker();
    tracker.setAnchor('/repo@abc');
    tracker.setThisBranchKey('/repo@feat');

    expect(tracker.hasPendingGitBaseline()).toBe(true);
    expect(
      planGitUsageRefresh(
        input({
          refreshing: true,
          startup: true,
          initialRefreshStarted: true,
          baselineNeedsSample: tracker.hasPendingGitBaseline(),
          hasSample: tracker.hasUsageSample(),
        })
      )
    ).toEqual({ action: 'defer', followUp: false });

    const recorded = tracker.attachWindows(snapshot(), 1_000);
    expect(tracker.hasPendingGitBaseline()).toBe(false);
    expect(tracker.hasUsageSample()).toBe(true);
    expect(recorded.sinceLastCommit?.autoPercentDelta).toBe(0);
    expect(recorded.thisBranch?.autoPercentDelta).toBe(0);

    expect(
      planGitUsageRefresh(
        input({
          startup: true,
          initialRefreshStarted: true,
          baselineNeedsSample: tracker.hasPendingGitBaseline(),
          hasSample: tracker.hasUsageSample(),
        })
      )
    ).toEqual({ action: 'skip' });
  });
});

describe('shouldRetryDeferredGitRefresh', () => {
  it('retries when the refresh a git event waited on never recorded', () => {
    expect(
      shouldRetryDeferredGitRefresh({
        followUp: false,
        snapshotRecorded: false,
      })
    ).toBe(true);
  });

  it('retries when the recorded snapshot left a baseline without a sample', () => {
    expect(
      shouldRetryDeferredGitRefresh({
        followUp: true,
        snapshotRecorded: true,
      })
    ).toBe(true);
  });

  it('does not retry when the in-flight snapshot stored the git baseline', () => {
    expect(
      shouldRetryDeferredGitRefresh({
        followUp: false,
        snapshotRecorded: true,
      })
    ).toBe(false);
  });
});
