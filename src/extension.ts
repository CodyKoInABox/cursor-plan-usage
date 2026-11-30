import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  clearAuthCache,
  clearSessionTokenSecret,
  migrateSessionTokenSetting,
  resolveAuth,
  setSessionTokenSecret,
  watchStateDbForAuth,
} from './auth';
import { runClearSessionToken } from './clearSessionToken';
import {
  CursorApiError,
  fetchAggregatedUsage,
  fetchUsageSnapshot,
} from './api';
import {
  alertMessage,
  budgetReadings,
  cycleKeyFor,
  DEFAULT_ALERT_THRESHOLDS,
  decideAlerts,
  type MeterReading,
  normalizeBudget,
  normalizeThresholds,
  parseAlertState,
} from './alerts';
import { parseCycleEndMs } from './billing';
import { withBurnEstimates } from './burnRate';
import { onDemandReading } from './onDemand';
import { cycleProgressPct, projectCyclePct } from './projection';
import { shouldWarnTokenExpiry, tokenExpiryMessage } from './tokenExpiry';
import {
  type DailyRecord,
  dailyUsage,
  localDayKey,
  parseDailyRecords,
  recordDay,
} from './history';
import { describeError } from './errors';
import {
  debugChannelDisposable,
  debugEnabled,
  debugLog,
  recentDebugLines,
  showDebugChannel,
} from './log';
import { MIN_REFRESH_GAP_MS, pollDelayMs } from './poll';
import {
  configurationNeedsAlertRecheck,
  configurationNeedsUsageRefresh,
  type StatusBarMode,
} from './settings';
import { probeDays, summarizeAggregation } from './usageProbe';
import { buildDiagnostics } from './diagnostics';
import { toUsageCsv } from './exportCsv';
import { type GitContext, watchGitContext } from './git';
import { planGitUsageRefresh, shouldRetryDeferredGitRefresh } from './gitRefresh';
import { statusBarModel } from './statusBar';
import { UsageViewProvider } from './usageViewProvider';
import type { UsageSnapshot } from './types';
import {
  parseAnchoredBaseline,
  parseBranchBaselinesState,
  parseUsageSamples,
  parseUsageSoFarState,
  SINCE_LAST_COMMIT_BASELINE_KEY,
  THIS_BRANCH_BASELINES_KEY,
  USAGE_SAMPLES_KEY,
  USAGE_SO_FAR_BASELINE_KEY,
  UsageWindowTracker,
} from './usageWindows';

/** Days the debug-only daily usage probe asks about (one request each). */
const PROBE_DAYS = 14;
/** Refetch on focus/panel if older than this. */
const STALE_ON_FOCUS_MS = 15_000;
/** Debounce after ai-tracking.db writes before hitting the API. */
const ACTIVITY_DEBOUNCE_MS = 3_000;
/** After AI activity, poll fast for this long. */
const BURST_WINDOW_MS = 2 * 60 * 1000;
/** globalState key: which alert thresholds already fired this billing cycle. */
const ALERT_STATE_KEY = 'cursorPlanUsage.alertState';
/** globalState key: the token expiry (epoch ms) we already warned about. */
const TOKEN_EXPIRY_WARNED_KEY = 'cursorPlanUsage.tokenExpiryWarnedFor';
/** globalState key: one peak record per local day for the history chart. */
const DAILY_RECORDS_KEY = 'cursorPlanUsage.dailyRecords';
let dailyRecords: DailyRecord[] = [];

type RefreshReason = 'manual' | 'poll' | 'focus' | 'activity' | 'config' | 'git';

let pollTimer: ReturnType<typeof setTimeout> | undefined;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;
/** True after the in-flight refresh has recorded its usage sample. */
let refreshSnapshotRecorded = false;
/** A git event deferred to the in-flight refresh instead of starting its own. */
let deferredGitRefresh = false;
/** That deferred event still needs a sample the in-flight snapshot missed. */
let deferredGitFollowUp = false;
/** True once activation has started its own usage refresh. */
let initialRefreshStarted = false;
let pending: { silent: boolean; force: boolean } | undefined;
let lastRefreshAt = 0;
let lastSuccessAt = 0;
/** ErrorKind of the last failed refresh, cleared on success. For Copy Diagnostics. */
let lastErrorKind: string | undefined;
let lastActivityAt = 0;
let lastStatusKey = '';
let windowFocused = true;
let lastSnapshot: UsageSnapshot | undefined;
let lastGitContext: GitContext | undefined;
/** False until watchGitContext emits once — avoids flashing stale git windows. */
let gitReady = false;
const windowTracker = new UsageWindowTracker();

/**
 * Final pass on every snapshot before it becomes `lastSnapshot` (refresh, reset,
 * git change). Burn estimates are derived here so they never go stale.
 */
function stampGit(input: UsageSnapshot): UsageSnapshot {
  const snapshot: UsageSnapshot = {
    ...withBurnEstimates(input),
    history: dailyUsage(dailyRecords, localDayKey(new Date())),
  };
  if (!gitReady || !lastGitContext) {
    const { git: _g, sinceLastCommit: _s, thisBranch: _t, ...rest } = snapshot;
    return rest;
  }
  const next: UsageSnapshot = {
    ...snapshot,
    git: {
      repoName: lastGitContext.repoName,
      branch: lastGitContext.branchName,
      dirtyFiles: lastGitContext.dirtyFiles,
      isDefaultBranch: lastGitContext.isDefaultBranch,
    },
  };
  if (!lastGitContext.sinceLastCommitKey) {
    delete next.sinceLastCommit;
  }
  if (!lastGitContext.thisBranchKey) {
    delete next.thisBranch;
  }
  return next;
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new UsageViewProvider(context.extensionUri);
  dailyRecords = parseDailyRecords(context.globalState.get(DAILY_RECORDS_KEY));
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBar.command = 'cursorPlanUsage.focus';
  statusBar.tooltip = 'Cursor Plan Usage';
  statusBar.text = '$(pulse) Plan…';
  statusBar.show();

  windowFocused = vscode.window.state.focused;

  const storedBaseline = parseUsageSoFarState(
    context.globalState.get(USAGE_SO_FAR_BASELINE_KEY)
  );
  if (storedBaseline) {
    windowTracker.loadCustomBaseline(storedBaseline);
  }

  const storedSamples = parseUsageSamples(
    context.globalState.get(USAGE_SAMPLES_KEY)
  );
  if (storedSamples.length) {
    windowTracker.loadSamples(storedSamples);
  }

  // Defer loading git-derived baselines until git has spoken once.
  let pendingStoredAnchor = parseAnchoredBaseline(
    context.workspaceState.get(SINCE_LAST_COMMIT_BASELINE_KEY)
  );
  let pendingStoredBranches = parseBranchBaselinesState(
    context.workspaceState.get(THIS_BRANCH_BASELINES_KEY)
  );

  const persistWindowsIfNeeded = async (): Promise<void> => {
    const toSave = windowTracker.takeCustomBaselineIfNeedsPersist();
    if (toSave) {
      await context.globalState.update(USAGE_SO_FAR_BASELINE_KEY, toSave);
    }
    const samples = windowTracker.takeSamplesIfNeedsPersist();
    if (samples) {
      await context.globalState.update(USAGE_SAMPLES_KEY, samples);
    }
    const anchor = windowTracker.takeAnchorIfNeedsPersist();
    if (anchor !== undefined) {
      await context.workspaceState.update(
        SINCE_LAST_COMMIT_BASELINE_KEY,
        anchor === null ? undefined : anchor
      );
    }
    const branches = windowTracker.takeBranchBaselinesIfNeedsPersist();
    if (branches !== undefined) {
      await context.workspaceState.update(
        THIS_BRANCH_BASELINES_KEY,
        branches === null ? undefined : branches
      );
    }
  };

  /**
   * Warn once per threshold per billing cycle. State is tracked even when
   * alerts are off, so turning them back on does not re-announce old crossings.
   */
  const checkAlerts = async (snapshot: UsageSnapshot): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration('cursorPlanUsage');
    const thresholds = normalizeThresholds(
      cfg.get<unknown>('alertThresholds', [...DEFAULT_ALERT_THRESHOLDS])
    );
    const budget = normalizeBudget(cfg.get<unknown>('monthlyBudgetPercent', 0));
    const progress = cycleProgressPct(
      parseCycleEndMs(snapshot.billingCycleStart),
      parseCycleEndMs(snapshot.billingCycleEnd),
      Date.now()
    );
    const onDemand = onDemandReading(snapshot.onDemand);
    const readings: MeterReading[] = [
      { id: 'auto', label: 'Cursor Models', percent: snapshot.autoPercentUsed },
      { id: 'api', label: 'Other Models', percent: snapshot.apiPercentUsed },
      ...(onDemand ? [onDemand] : []),
      ...budgetReadings(budget, {
        auto: projectCyclePct(snapshot.autoPercentUsed, progress),
        api: projectCyclePct(snapshot.apiPercentUsed, progress),
      }),
    ];
    const decision = decideAlerts(
      parseAlertState(context.globalState.get(ALERT_STATE_KEY)),
      cycleKeyFor(snapshot),
      readings,
      thresholds
    );
    if (decision.changed) {
      await context.globalState.update(ALERT_STATE_KEY, decision.state);
    }
    if (!cfg.get<boolean>('alerts', true)) {
      return;
    }
    for (const alert of decision.alerts) {
      void vscode.window.showWarningMessage(alertMessage(alert));
    }
  };

  /** Keep today's peak for the history chart. Writes only when a value changes. */
  const recordHistory = async (snapshot: UsageSnapshot): Promise<void> => {
    const next = recordDay(
      dailyRecords,
      localDayKey(new Date()),
      cycleKeyFor(snapshot),
      snapshot.autoPercentUsed,
      snapshot.apiPercentUsed
    );
    if (JSON.stringify(next) === JSON.stringify(dailyRecords)) {
      return;
    }
    dailyRecords = next;
    await context.globalState.update(DAILY_RECORDS_KEY, next);
  };

  /** One warning per token expiry, inside the 24h window. Follows cursorPlanUsage.alerts. */
  const checkTokenExpiry = async (snapshot: UsageSnapshot): Promise<void> => {
    const expiresAt = snapshot.tokenInfo?.expiresAt;
    const now = Date.now();
    const warnedFor = context.globalState.get<number>(TOKEN_EXPIRY_WARNED_KEY);
    if (!shouldWarnTokenExpiry(expiresAt, now, warnedFor) || expiresAt === undefined) {
      return;
    }
    await context.globalState.update(TOKEN_EXPIRY_WARNED_KEY, expiresAt);
    if (!vscode.workspace.getConfiguration('cursorPlanUsage').get<boolean>('alerts', true)) {
      return;
    }
    void vscode.window.showWarningMessage(tokenExpiryMessage(expiresAt, now));
  };

  const applySnapshot = async (
    snapshot: UsageSnapshot,
    opts?: { force?: boolean }
  ): Promise<boolean> => {
    lastErrorKind = undefined;
    await recordHistory(snapshot);
    // Keep the sample even if a later await throws. Git keys can also arrive
    // during those awaits, so the snapshot we show is recomputed afterwards.
    const recorded = stampGit(windowTracker.overlayWindows(snapshot));
    lastSnapshot = recorded;
    await persistWindowsIfNeeded();
    await checkAlerts(recorded);
    await checkTokenExpiry(recorded);
    const stamped = stampGit(windowTracker.overlayWindows(snapshot));
    lastSnapshot = stamped;
    return provider.showUsage(stamped, opts);
  };

  const runRefresh = async (opts: {
    silent: boolean;
    force: boolean;
  }): Promise<void> => {
    const now = Date.now();
    if (refreshing) {
      pending = {
        silent: opts.silent && (pending?.silent ?? true),
        force: opts.force || (pending?.force ?? false),
      };
      return;
    }
    if (!opts.force && now - lastRefreshAt < MIN_REFRESH_GAP_MS) {
      pending = {
        silent: opts.silent && (pending?.silent ?? true),
        force: false,
      };
      const wait = MIN_REFRESH_GAP_MS - (now - lastRefreshAt);
      scheduleDebounced(Math.max(0, wait), () => {
        const p = pending;
        pending = undefined;
        if (p) {
          void runRefresh(p);
        }
      });
      return;
    }

    refreshing = true;
    pending = undefined;
    refreshSnapshotRecorded = false;
    deferredGitRefresh = false;
    deferredGitFollowUp = false;
    lastRefreshAt = now;
    const startedAt = Date.now();
    debugLog(`refresh start (silent=${opts.silent}, force=${opts.force})`);
    if (!opts.silent) {
      provider.showLoading();
    }

    try {
      let auth = await resolveAuth(context);
      try {
        const raw = await fetchUsageSnapshot(auth);
        const snapshot = recordRefreshedSnapshot(raw);
        lastSuccessAt = Date.now();
        debugLog(`refresh ok in ${lastSuccessAt - startedAt}ms`);
        await applySnapshot(snapshot, { force: !opts.silent });
        // Countdown text advances on an unchanged poll. updateStatusBar no-ops
        // when that label, and the rest of the chip, are unchanged.
        updateStatusBar(statusBar, lastSnapshot ?? snapshot);
      } catch (err) {
        if (err instanceof CursorApiError && err.status === 401) {
          debugLog('refresh: 401, re-reading token and retrying once');
          clearAuthCache();
          auth = await resolveAuth(context, { force: true });
          const raw = await fetchUsageSnapshot(auth);
          const snapshot = recordRefreshedSnapshot(raw);
          lastSuccessAt = Date.now();
          await applySnapshot(snapshot, { force: true });
          updateStatusBar(statusBar, lastSnapshot ?? snapshot);
          return;
        }
        throw err;
      }
    } catch (err) {
      const info = describeError(err);
      lastErrorKind = info.kind;
      const status =
        err instanceof CursorApiError ? ` status=${err.status}` : '';
      debugLog(`refresh failed: kind=${info.kind}${status}`);
      if (!opts.silent || !lastSuccessAt) {
        provider.showError(info);
        statusBar.text = '$(warning) Plan';
        statusBar.tooltip = info.message;
      }
    } finally {
      const retryDeferredGit =
        deferredGitRefresh &&
        shouldRetryDeferredGitRefresh({
          followUp: deferredGitFollowUp,
          snapshotRecorded: refreshSnapshotRecorded,
        });
      refreshing = false;
      refreshSnapshotRecorded = false;
      deferredGitRefresh = false;
      deferredGitFollowUp = false;
      if (pending) {
        const p = pending;
        pending = undefined;
        void runRefresh(p);
      } else if (retryDeferredGit) {
        void runRefresh({ silent: true, force: true });
      } else {
        provider.refreshSettled();
        armPoll();
      }
    }
  };

  const recordRefreshedSnapshot = (raw: UsageSnapshot): UsageSnapshot => {
    const snapshot = windowTracker.attachWindows(raw);
    refreshSnapshotRecorded = true;
    return snapshot;
  };

  const resetUsageSoFar = async (): Promise<void> => {
    const state = windowTracker.resetCustomBaseline();
    if (!state) {
      void runRefresh({ silent: false, force: true });
      return;
    }
    await context.globalState.update(USAGE_SO_FAR_BASELINE_KEY, state);
    if (lastSnapshot) {
      const updated = stampGit(windowTracker.overlayWindows(lastSnapshot));
      lastSnapshot = updated;
      provider.showUsage(updated, { force: true });
      updateStatusBar(statusBar, updated);
      return;
    }
    void runRefresh({ silent: false, force: true });
  };

  const requestRefresh = (
    reason: RefreshReason,
    opts?: { silent?: boolean; force?: boolean }
  ): void => {
    const force =
      opts?.force === true ||
      reason === 'manual' ||
      reason === 'config' ||
      reason === 'git';
    const silent = opts?.silent ?? reason !== 'manual';
    void runRefresh({ silent, force });
  };

  const refreshIfStale = (maxAgeMs: number): void => {
    if (Date.now() - lastSuccessAt >= maxAgeMs) {
      requestRefresh('focus', { silent: true });
    }
  };

  /** AI activity → near-real-time refresh after billing settle debounce. */
  const onAiActivity = (): void => {
    const watchAi = vscode.workspace
      .getConfiguration('cursorPlanUsage')
      .get<boolean>('refreshOnAiActivity', true);
    if (!watchAi) {
      return;
    }
    lastActivityAt = Date.now();
    scheduleDebounced(ACTIVITY_DEBOUNCE_MS, () => {
      requestRefresh('activity', { silent: true });
    });
  };

  provider.setRefreshHandler(() => runRefresh({ silent: false, force: true }));
  provider.setResetUsageSoFarHandler(() => resetUsageSoFar());
  provider.setVisibilityHandler((visible) => {
    if (visible) {
      refreshIfStale(STALE_ON_FOCUS_MS);
    }
  });

  const clearPoll = (): void => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const armPoll = (): void => {
    clearPoll();
    const delay = pollDelayMs({
      configuredSeconds: vscode.workspace
        .getConfiguration('cursorPlanUsage')
        .get<number>('pollIntervalSeconds', 0),
      windowFocused,
      inBurst: Date.now() - lastActivityAt < BURST_WINDOW_MS,
    });
    if (delay === undefined) {
      return;
    }

    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      requestRefresh('poll', { silent: true });
    }, delay);
  };

  const activityWatcher = watchAiTrackingDb(onAiActivity);
  const authWatcher = watchStateDbForAuth();

  const publishGitSnapshot = (): void => {
    if (!lastSnapshot) {
      return;
    }
    const updated = stampGit(windowTracker.overlayWindows(lastSnapshot));
    lastSnapshot = updated;
    provider.showUsage(updated, { force: true });
    updateStatusBar(statusBar, updated);
  };

  const refreshForGit = (startup: boolean): void => {
    const decision = planGitUsageRefresh({
      refreshing,
      inFlightSnapshotRecorded: refreshSnapshotRecorded,
      baselineNeedsSample: windowTracker.hasPendingGitBaseline(),
      startup,
      hasSample: windowTracker.hasUsageSample(),
      initialRefreshStarted,
    });
    if (decision.action === 'fetch') {
      requestRefresh('git', { silent: true, force: true });
      return;
    }
    if (decision.action === 'defer') {
      deferredGitRefresh = true;
      if (decision.followUp) {
        deferredGitFollowUp = true;
      }
    }
    debugLog(`git refresh ${decision.action}`);
    publishGitSnapshot();
  };

  const gitWatcher = watchGitContext((ctx) => {
    const firstEmit = !gitReady;
    gitReady = true;

    if (firstEmit) {
      if (pendingStoredBranches) {
        windowTracker.loadBranchBaselines(pendingStoredBranches);
        pendingStoredBranches = undefined;
      }
      if (
        pendingStoredAnchor &&
        ctx?.sinceLastCommitKey === pendingStoredAnchor.key
      ) {
        windowTracker.loadAnchor(pendingStoredAnchor);
      } else if (pendingStoredAnchor) {
        void context.workspaceState.update(
          SINCE_LAST_COMMIT_BASELINE_KEY,
          undefined
        );
      }
      pendingStoredAnchor = undefined;
    }

    const prevCommitKey = lastGitContext?.sinceLastCommitKey;
    const prevBranchKey = lastGitContext?.thisBranchKey;
    lastGitContext = ctx;

    const commitNext = windowTracker.setAnchor(ctx?.sinceLastCommitKey);
    const branchChanged = windowTracker.setThisBranchKey(ctx?.thisBranchKey);

    if (commitNext === null) {
      void context.workspaceState.update(
        SINCE_LAST_COMMIT_BASELINE_KEY,
        undefined
      );
    } else if (commitNext) {
      void context.workspaceState.update(SINCE_LAST_COMMIT_BASELINE_KEY, commitNext);
    }
    if (branchChanged) {
      const branches = windowTracker.takeBranchBaselinesIfNeedsPersist();
      if (branches !== undefined) {
        void context.workspaceState.update(
          THIS_BRANCH_BASELINES_KEY,
          branches === null ? undefined : branches
        );
      }
    }

    const commitKeySame =
      prevCommitKey === (ctx?.sinceLastCommitKey ?? undefined);
    const branchKeySame =
      prevBranchKey === (ctx?.thisBranchKey ?? undefined);
    const metadataOnly =
      !firstEmit &&
      commitNext === undefined &&
      !branchChanged &&
      commitKeySame &&
      branchKeySame;

    if (metadataOnly) {
      publishGitSnapshot();
      return;
    }

    // Activation already refreshes. Reuse that snapshot when this event's
    // keys can be stored on it; fetch only when a baseline still needs one.
    refreshForGit(firstEmit);
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(UsageViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    statusBar,
    vscode.commands.registerCommand('cursorPlanUsage.focus', async () => {
      await vscode.commands.executeCommand(`${UsageViewProvider.viewId}.focus`);
    }),
    vscode.commands.registerCommand('cursorPlanUsage.refresh', () =>
      requestRefresh('manual', { silent: false, force: true })
    ),
    vscode.commands.registerCommand('cursorPlanUsage.openSettings', () => {
      void provider.openSettings();
    }),
    vscode.commands.registerCommand('cursorPlanUsage.setSessionToken', async () => {
      const value = await vscode.window.showInputBox({
        title: 'Plan Usage: Set Session Token',
        prompt:
          'Paste WorkosCursorSessionToken or JWT. Stored in SecretStorage (not settings.json). Overrides the local Cursor DB token while set.',
        password: true,
        ignoreFocusOut: true,
        placeHolder: 'user_…::eyJ… or eyJ…',
      });
      if (value === undefined) {
        return;
      }
      try {
        await setSessionTokenSecret(context.secrets, value);
        void vscode.window.showInformationMessage(
          'Plan Usage session token saved to SecretStorage.'
        );
        requestRefresh('config', { force: true, silent: false });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(message);
      }
    }),
    vscode.commands.registerCommand('cursorPlanUsage.exportUsage', async () => {
      if (dailyRecords.length === 0) {
        void vscode.window.showInformationMessage(
          'Plan Usage: no usage history to export yet.'
        );
        return;
      }
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(
          path.join(os.homedir(), `cursor-plan-usage-${localDayKey(new Date())}.csv`)
        ),
        filters: { CSV: ['csv'] },
        saveLabel: 'Export',
      });
      if (!uri) {
        return;
      }
      await vscode.workspace.fs.writeFile(
        uri,
        Buffer.from(toUsageCsv(dailyRecords), 'utf8')
      );
      void vscode.window.showInformationMessage(
        `Plan Usage: exported ${dailyRecords.length} day${dailyRecords.length === 1 ? '' : 's'} to ${uri.fsPath}.`
      );
    }),
    vscode.commands.registerCommand('cursorPlanUsage.copyDiagnostics', async () => {
      const text = buildDiagnostics({
        extensionVersion: String(
          vscode.extensions.getExtension('CodyKoInABox.cursor-plan-usage')?.packageJSON.version ?? 'unknown'
        ),
        vscodeVersion: vscode.version,
        platform: process.platform,
        arch: process.arch,
        token: lastSnapshot?.tokenInfo,
        lastError: lastErrorKind,
        debugOn: debugEnabled(),
        debugLines: recentDebugLines(),
        nowMs: Date.now(),
      });
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage('Plan Usage diagnostics copied to the clipboard.');
    }),
    vscode.commands.registerCommand('cursorPlanUsage.probeDailyUsage', async () => {
      if (!debugEnabled()) {
        void vscode.window.showInformationMessage(
          'Turn on cursorPlanUsage.debug first. The probe writes to the Plan Usage output channel.'
        );
        return;
      }
      let auth: Awaited<ReturnType<typeof resolveAuth>>;
      try {
        auth = await resolveAuth(context);
      } catch (err) {
        debugLog(`probe: no auth: ${err instanceof Error ? err.message : String(err)}`);
        showDebugChannel();
        return;
      }
      const days = probeDays(localDayKey(new Date()), PROBE_DAYS);
      debugLog(`probe: GetAggregatedUsageEvents for ${days.length} local days, newest first`);
      for (const d of days) {
        try {
          const body = await fetchAggregatedUsage(auth, d.startMs, d.endMs);
          debugLog(`probe ${d.day} [${d.startMs}, ${d.endMs})`);
          for (const line of summarizeAggregation(body)) {
            debugLog(`  ${line}`);
          }
        } catch (err) {
          debugLog(`probe ${d.day} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      showDebugChannel();
    }),
    vscode.commands.registerCommand('cursorPlanUsage.clearSessionToken', async () => {
      const result = await runClearSessionToken(() =>
        clearSessionTokenSecret(context.secrets)
      );
      if (!result.ok) {
        void vscode.window.showErrorMessage(result.message);
        return result;
      }
      void vscode.window.showInformationMessage(
        'Plan Usage session token cleared. Falling back to Cursor local DB.'
      );
      requestRefresh('config', { force: true, silent: false });
      return result;
    }),
    vscode.window.onDidChangeWindowState((state) => {
      windowFocused = state.focused;
      if (state.focused) {
        refreshIfStale(STALE_ON_FOCUS_MS);
        armPoll();
      } else {
        clearPoll();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('cursorPlanUsage')) {
        return;
      }
      const affects = (section: string) => e.affectsConfiguration(section);
      armPoll();
      if (lastSnapshot) {
        updateStatusBar(statusBar, lastSnapshot);
        if (configurationNeedsAlertRecheck(affects)) {
          void checkAlerts(lastSnapshot);
        }
      }
      if (configurationNeedsUsageRefresh(affects)) {
        requestRefresh('config', { force: true });
      }
    }),
    {
      dispose: () => {
        clearPoll();
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
      },
    },
    activityWatcher,
    authWatcher,
    gitWatcher,
    debugChannelDisposable()
  );

  void (async () => {
    try {
      await migrateSessionTokenSetting(context);
    } catch {
      // migration is best-effort
    }
    initialRefreshStarted = true;
    void runRefresh({ silent: false, force: true });
  })();
}

function scheduleDebounced(ms: number, fn: () => void): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    fn();
  }, ms);
}

/**
 * Watch Cursor's AI code-tracking DB — updates while Agent / AI edits run.
 * Single-file fs.watch; no recursive project globs.
 */
function watchAiTrackingDb(onActivity: () => void): vscode.Disposable {
  const trackingDir = path.join(os.homedir(), '.cursor', 'ai-tracking');
  const watchTargets = ['ai-code-tracking.db', 'ai-code-tracking.db-wal'];

  if (!fs.existsSync(trackingDir)) {
    return { dispose: () => undefined };
  }

  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(trackingDir, { persistent: false }, (_event, filename) => {
      if (!filename) {
        onActivity();
        return;
      }
      const name = filename.toString();
      if (watchTargets.some((t) => name === t || name.endsWith(t))) {
        onActivity();
      }
    });
  } catch {
    return { dispose: () => undefined };
  }

  return {
    dispose: () => {
      try {
        watcher?.close();
      } catch {
        // ignore
      }
    },
  };
}

function updateStatusBar(
  item: vscode.StatusBarItem,
  snapshot: UsageSnapshot
): void {
  const mode = vscode.workspace
    .getConfiguration('cursorPlanUsage')
    .get<StatusBarMode>('statusBarMode', 'absolute');
  const next = statusBarModel(snapshot, mode, Date.now());
  if (next.key === lastStatusKey) {
    return;
  }
  lastStatusKey = next.key;
  item.text = next.text;
  item.tooltip = next.tooltip;
}

export function deactivate(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
}
