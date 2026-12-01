import * as vscode from 'vscode';
import { clearSessionTokenError, failedClearMessage } from './clearSessionToken';
import type { ErrorInfo } from './errors';
import {
  planSettingsAction,
  readSettings,
  sameSettingValue,
  settingOverrideMessage,
  SETTINGS_KEYS,
  type PlanUsageSettings,
  type SettingsAction,
  type SettingsKey,
  type SettingValue,
} from './settings';
import type { BurnEstimate, OnDemandUsage, UsageSnapshot } from './types';

type HostToWebview =
  | { type: 'usageData'; data: UsageSnapshot }
  | { type: 'error'; error: ErrorInfo }
  | { type: 'loading' }
  | { type: 'refreshDone' }
  | { type: 'refreshedAt'; refreshedAt: string }
  | { type: 'openSettings' }
  | { type: 'settingsData'; requestId?: number; settings: PlanUsageSettings }
  | { type: 'settingSaved'; requestId?: number; key: SettingsKey; value: SettingValue }
  | { type: 'settingError'; requestId?: number; key?: string; message: string };

export class UsageViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'cursorPlanUsage.panel';

  private view?: vscode.WebviewView;
  private lastSnapshot?: UsageSnapshot;
  private lastError?: ErrorInfo;
  private refreshHandler?: (opts?: { silent?: boolean }) => Promise<void>;
  private resetUsageSoFarHandler?: () => Promise<void>;
  private visibilityHandler?: (visible: boolean) => void;
  /** False until the webview script posts ready. Earlier postMessage calls are dropped. */
  private webviewReady = false;
  private pendingOpenSettings = false;

  constructor(private readonly extensionUri: vscode.Uri) {}

  setRefreshHandler(
    handler: (opts?: { silent?: boolean }) => Promise<void>
  ): void {
    this.refreshHandler = handler;
  }

  setResetUsageSoFarHandler(handler: () => Promise<void>): void {
    this.resetUsageSoFarHandler = handler;
  }

  setVisibilityHandler(handler: (visible: boolean) => void): void {
    this.visibilityHandler = handler;
  }

  /**
   * Show Settings in this sidebar. If the script has not posted ready yet,
   * the open is sent on that message so it is not dropped.
   */
  openSettings(): void {
    this.pendingOpenSettings = true;
    void vscode.commands.executeCommand(`${UsageViewProvider.viewId}.focus`);
    this.flushOpenSettings();
  }

  get visible(): boolean {
    return this.view?.visible === true;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;
    this.webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'out', 'media'),
      ],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg: unknown) => {
      const action = planSettingsAction(msg);
      if (action.type !== 'ignore') {
        await this.handleSettingsAction(action);
        return;
      }
      if (!msg || typeof msg !== 'object') {
        return;
      }
      const legacy = msg as { type?: unknown };
      if (legacy.type === 'ready') {
        this.webviewReady = true;
        // Settings first, so a following usage replay is cached and not painted.
        this.flushOpenSettings();
        this.replayLastState();
        return;
      }
      if (legacy.type === 'refresh' && this.refreshHandler) {
        await this.refreshHandler({ silent: false });
        return;
      }
      if (legacy.type === 'resetUsageSoFar' && this.resetUsageSoFarHandler) {
        await this.resetUsageSoFarHandler();
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.replayLastState();
      }
      this.visibilityHandler?.(webviewView.visible);
    });
  }

  showLoading(): void {
    // Don't wipe the UI on background refreshes if we already have content.
    if (this.lastSnapshot || this.lastError) {
      return;
    }
    this.post({ type: 'loading' });
  }

  /** Returns false when usage metrics are unchanged (UI not rewritten). */
  showUsage(data: UsageSnapshot, opts?: { force?: boolean }): boolean {
    if (!opts?.force && sameUsage(this.lastSnapshot, data)) {
      this.patchRefreshedAt(data.refreshedAt);
      return false;
    }
    this.lastSnapshot = data;
    this.lastError = undefined;
    this.post({ type: 'usageData', data });
    return true;
  }

  /** A new fetch time is worth showing even when the meters did not move. */
  private patchRefreshedAt(refreshedAt: string): void {
    if (!this.lastSnapshot || this.lastSnapshot.refreshedAt === refreshedAt) {
      return;
    }
    this.lastSnapshot = { ...this.lastSnapshot, refreshedAt };
    this.post({ type: 'refreshedAt', refreshedAt });
  }

  showError(error: ErrorInfo): void {
    const prev = this.lastError;
    if (prev && prev.kind === error.kind && prev.message === error.message) {
      return;
    }
    // Keep lastSnapshot for optional future "stale data" UI, but lastError wins on replay.
    this.lastError = error;
    this.post({ type: 'error', error });
  }

  /**
   * The error screen disables Refresh on click and is not rebuilt when the
   * same failure is skipped. Tell it the in-flight refresh has settled.
   */
  refreshSettled(): void {
    this.post({ type: 'refreshDone' });
  }

  private replayLastState(): void {
    if (this.lastError) {
      this.post({ type: 'error', error: this.lastError });
    } else if (this.lastSnapshot) {
      this.post({ type: 'usageData', data: this.lastSnapshot });
    } else {
      this.post({ type: 'loading' });
    }
  }

  private flushOpenSettings(): void {
    if (!this.pendingOpenSettings || !this.view || !this.webviewReady) {
      return;
    }
    this.pendingOpenSettings = false;
    this.post({ type: 'openSettings' });
  }

  private async handleSettingsAction(
    action: Exclude<SettingsAction, { type: 'ignore' }>
  ): Promise<void> {
    switch (action.type) {
      case 'read':
        this.postSettings(action.requestId);
        return;
      case 'write':
        await this.writeSetting(action);
        return;
      case 'reject':
        this.post({
          type: 'settingError',
          ...(action.key !== undefined ? { key: action.key } : {}),
          message: action.message,
          ...(action.requestId !== undefined ? { requestId: action.requestId } : {}),
        });
        return;
      case 'setSessionToken':
        await vscode.commands.executeCommand('cursorPlanUsage.setSessionToken');
        return;
      case 'clearSessionToken':
        try {
          const result = await vscode.commands.executeCommand(
            'cursorPlanUsage.clearSessionToken'
          );
          const failure = failedClearMessage(result);
          if (failure) {
            this.post({ type: 'settingError', message: failure });
          }
        } catch (err) {
          this.post({ type: 'settingError', message: clearSessionTokenError(err) });
        }
        return;
      default: {
        const unexpected: never = action;
        void unexpected;
      }
    }
  }

  private postSettings(requestId: number | undefined): void {
    const cfg = vscode.workspace.getConfiguration('cursorPlanUsage');
    const raw: Partial<Record<SettingsKey, unknown>> = {};
    for (const key of SETTINGS_KEYS) {
      raw[key] = cfg.get(key);
    }
    this.post({
      type: 'settingsData',
      settings: readSettings(raw),
      ...(requestId !== undefined ? { requestId } : {}),
    });
  }

  private async writeSetting(
    action: Extract<SettingsAction, { type: 'write' }>
  ): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('cursorPlanUsage');
    if (sameSettingValue(cfg.get(action.key), action.value)) {
      this.postSaved(action);
      return;
    }
    const blocked = settingOverrideMessage(cfg.inspect(action.key));
    if (blocked) {
      this.post({
        type: 'settingError',
        key: action.key,
        message: blocked,
        ...(action.requestId !== undefined ? { requestId: action.requestId } : {}),
      });
      return;
    }
    try {
      await cfg.update(action.key, action.value, vscode.ConfigurationTarget.Global);
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : 'Could not save this setting.';
      this.post({
        type: 'settingError',
        key: action.key,
        message,
        ...(action.requestId !== undefined ? { requestId: action.requestId } : {}),
      });
      return;
    }
    this.postSaved(action);
  }

  private postSaved(action: Extract<SettingsAction, { type: 'write' }>): void {
    this.post({
      type: 'settingSaved',
      key: action.key,
      value: action.value,
      ...(action.requestId !== undefined ? { requestId: action.requestId } : {}),
    });
  }

  private post(message: HostToWebview): void {
    void this.view?.webview.postMessage(message);
  }

  private getHtml(webview: vscode.Webview): string {
    const mediaRoot = vscode.Uri.joinPath(this.extensionUri, 'out', 'media');
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(mediaRoot, 'view.css')
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(mediaRoot, 'view.js')
    );
    const nonce = getNonce();
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Plan Usage</title>
</head>
<body>
  <div id="live-status" class="live-status" role="status" aria-live="polite" aria-atomic="true">Loading plan usage…</div>
  <div id="app">
    <div class="state state-loading">Loading plan usage…</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function sameWindow(
  a: UsageSnapshot['lastHour'],
  b: UsageSnapshot['lastHour']
): boolean {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.autoPercentDelta === b.autoPercentDelta &&
    a.apiPercentDelta === b.apiPercentDelta &&
    a.partial === b.partial &&
    a.outdated === b.outdated &&
    a.since === b.since
  );
}

function sameUsage(a: UsageSnapshot | undefined, b: UsageSnapshot): boolean {
  if (!a) {
    return false;
  }
  return (
    a.autoPercentUsed === b.autoPercentUsed &&
    a.apiPercentUsed === b.apiPercentUsed &&
    a.planName === b.planName &&
    a.billingCycleStart === b.billingCycleStart &&
    a.billingCycleEnd === b.billingCycleEnd &&
    sameWindow(a.lastHour, b.lastHour) &&
    sameWindow(a.session, b.session) &&
    sameWindow(a.usageSoFar, b.usageSoFar) &&
    sameWindow(a.sinceLastCommit, b.sinceLastCommit) &&
    sameWindow(a.thisBranch, b.thisBranch) &&
    a.git?.dirtyFiles === b.git?.dirtyFiles &&
    a.git?.branch === b.git?.branch &&
    a.git?.repoName === b.git?.repoName &&
    a.git?.isDefaultBranch === b.git?.isDefaultBranch &&
    a.tokenInfo?.source === b.tokenInfo?.source &&
    a.tokenInfo?.sealed === b.tokenInfo?.sealed &&
    a.tokenInfo?.expiresAt === b.tokenInfo?.expiresAt &&
    sameBurn(a.burn?.auto, b.burn?.auto) &&
    sameBurn(a.burn?.api, b.burn?.api) &&
    sameOnDemand(a.onDemand, b.onDemand) &&
    JSON.stringify(a.history ?? []) === JSON.stringify(b.history ?? [])
  );
}

/** On-demand spend changes on its own, so it must count as a change or the sidebar goes stale. */
function sameOnDemand(a: OnDemandUsage | undefined, b: OnDemandUsage | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Burn estimates drift with the clock, so only presence, the afterReset flag,
 * and the rate (to 0.1%/h) count as a change.
 */
function sameBurn(a: BurnEstimate | undefined, b: BurnEstimate | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return (
    a.afterReset === b.afterReset &&
    Math.round(a.ratePerHour * 10) === Math.round(b.ratePerHour * 10)
  );
}

function getNonce(): string {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
