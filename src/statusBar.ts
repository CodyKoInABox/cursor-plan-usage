import { fmtResetCountdown, parseCycleEndMs } from './billing';
import type { StatusBarMode } from './settings';
import type { UsageSnapshot } from './types';

export interface StatusBarModel {
  key: string;
  text: string;
  tooltip: string;
}

function fmtSinceClock(iso: string, nowMs: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return 'reset';
  }
  const clock = {
    hour: '2-digit' as const,
    minute: '2-digit' as const,
    hour12: false as const,
  };
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(undefined, clock);
  }
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    ...clock,
  });
}

/**
 * Status bar chip for one snapshot. `key` includes the reset countdown so a
 * later poll can refresh the tooltip without a change in the meter values.
 */
export function statusBarModel(
  snapshot: UsageSnapshot,
  mode: StatusBarMode,
  nowMs: number
): StatusBarModel {
  const cm = Math.round(snapshot.autoPercentUsed);
  const om = Math.round(snapshot.apiPercentUsed);
  const soFar = snapshot.usageSoFar;
  const sinceCommit = snapshot.sinceLastCommit;
  const thisBranch = snapshot.thisBranch;
  const reset =
    fmtResetCountdown(parseCycleEndMs(snapshot.billingCycleEnd), nowMs) ?? '';
  const tooltip = (lines: string[]): string =>
    [...lines, ...(reset ? [reset] : [])].join('\n');

  if (mode === 'thisBranch' && thisBranch) {
    return {
      key: [
        'thisBranch',
        snapshot.planName,
        thisBranch.autoPercentDelta,
        thisBranch.apiPercentDelta,
        thisBranch.since,
        snapshot.git?.branch ?? '',
        reset,
      ].join('|'),
      text: `$(git-branch) CM +${thisBranch.autoPercentDelta}% · OM +${thisBranch.apiPercentDelta}%`,
      tooltip: tooltip([
        `Cursor Plan Usage (Grok Build) — ${snapshot.planName}`,
        `This branch${snapshot.git?.branch ? ` (${snapshot.git.branch})` : ''} since ${fmtSinceClock(thisBranch.since, nowMs)}`,
        `Cursor Models +${thisBranch.autoPercentDelta}%`,
        `Other Models +${thisBranch.apiPercentDelta}%`,
        `Cycle total — CM ${cm}% · OM ${om}%`,
      ]),
    };
  }

  if (mode === 'sinceLastCommit' && sinceCommit) {
    return {
      key: [
        'sinceCommit',
        snapshot.planName,
        sinceCommit.autoPercentDelta,
        sinceCommit.apiPercentDelta,
        sinceCommit.since,
        reset,
      ].join('|'),
      text: `$(git-commit) CM +${sinceCommit.autoPercentDelta}% · OM +${sinceCommit.apiPercentDelta}%`,
      tooltip: tooltip([
        `Cursor Plan Usage (Grok Build) — ${snapshot.planName}`,
        `Since last commit (since ${fmtSinceClock(sinceCommit.since, nowMs)})`,
        `Cursor Models +${sinceCommit.autoPercentDelta}%`,
        `Other Models +${sinceCommit.apiPercentDelta}%`,
        `Cycle total — CM ${cm}% · OM ${om}%`,
      ]),
    };
  }

  if (mode === 'usageSoFar' && soFar) {
    return {
      key: [
        'soFar',
        snapshot.planName,
        soFar.autoPercentDelta,
        soFar.apiPercentDelta,
        soFar.since,
        reset,
      ].join('|'),
      text: `$(history) CM +${soFar.autoPercentDelta}% · OM +${soFar.apiPercentDelta}%`,
      tooltip: tooltip([
        `Cursor Plan Usage (Grok Build) — ${snapshot.planName}`,
        `Usage so far (since ${fmtSinceClock(soFar.since, nowMs)})`,
        `Cursor Models +${soFar.autoPercentDelta}%`,
        `Other Models +${soFar.apiPercentDelta}%`,
        `Cycle total — CM ${cm}% · OM ${om}%`,
      ]),
    };
  }

  return {
    key: ['absolute', snapshot.planName, cm, om, reset].join('|'),
    text: `$(dashboard) CM ${cm}% · OM ${om}%`,
    tooltip: tooltip([
      `Cursor Plan Usage (Grok Build) — ${snapshot.planName}`,
      `Cursor Models ${cm}%`,
      `Other Models ${om}%`,
    ]),
  };
}
