import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  executeCommand: vi.fn(),
}));

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { fsPath?: string }, ...rest: string[]) => ({
      fsPath: [base?.fsPath ?? '', ...rest].join('/'),
      scheme: 'file',
    }),
  },
  commands: {
    executeCommand: (...args: unknown[]) => vscodeMock.executeCommand(...args),
  },
  workspace: {
    getConfiguration: () => ({
      get: () => undefined,
      inspect: () => undefined,
      update: async () => undefined,
    }),
  },
  ConfigurationTarget: { Global: 1 },
}));

import type { UsageSnapshot } from './types';
import { UsageViewProvider } from './usageViewProvider';

function mountProvider() {
  const posted: unknown[] = [];
  let onMessage: (msg: unknown) => Promise<unknown> = async () => undefined;
  const provider = new UsageViewProvider({ fsPath: '/ext' } as never);
  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      cspSource: 'https://csp.example',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: (message: unknown) => {
        posted.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (cb: (msg: unknown) => Promise<unknown>) => {
        onMessage = cb;
        return { dispose() {} };
      },
    },
    onDidChangeVisibility: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view as never, {} as never, {} as never);
  return {
    provider,
    posted,
    send: (msg: unknown) => onMessage(msg),
  };
}

describe('clear session token from the settings page', () => {
  beforeEach(() => {
    vscodeMock.executeCommand.mockReset();
  });

  it('posts a setting error when clearing the token rejects', async () => {
    vscodeMock.executeCommand.mockRejectedValue(new Error('OS keychain is locked'));
    const view = mountProvider();

    await view.send({ type: 'clearSessionToken' });

    expect(vscodeMock.executeCommand).toHaveBeenCalledWith(
      'cursorPlanUsage.clearSessionToken'
    );
    expect(view.posted).toContainEqual({
      type: 'settingError',
      message: 'OS keychain is locked',
    });
  });

  it('posts a setting error when the command reports a failed delete', async () => {
    vscodeMock.executeCommand.mockResolvedValue({
      ok: false,
      message: 'Secret storage is unavailable',
    });
    const view = mountProvider();

    await view.send({ type: 'clearSessionToken' });

    expect(view.posted).toContainEqual({
      type: 'settingError',
      message: 'Secret storage is unavailable',
    });
  });

  it('does not post a setting error when the token is cleared', async () => {
    vscodeMock.executeCommand.mockResolvedValue({ ok: true });
    const view = mountProvider();

    await view.send({ type: 'clearSessionToken' });

    expect(view.posted.filter((m) => (m as { type?: string }).type === 'settingError')).toEqual(
      []
    );
  });
});

describe('error screen refresh', () => {
  const error = {
    kind: 'token-missing' as const,
    title: 'No Cursor session found',
    message: 'Sign in to Cursor',
  };

  it('does not repost an error when the kind and message are unchanged', () => {
    const view = mountProvider();
    view.provider.showError(error);
    view.posted.length = 0;

    view.provider.showError(error);

    expect(view.posted).toEqual([]);
  });

  it('posts refreshDone so a skipped duplicate can re-enable Refresh', () => {
    const view = mountProvider();
    view.posted.length = 0;

    view.provider.refreshSettled();

    expect(view.posted).toEqual([{ type: 'refreshDone' }]);
  });
});

function usageSnapshot(refreshedAt: string): UsageSnapshot {
  return {
    planName: 'Pro',
    autoPercentUsed: 10,
    apiPercentUsed: 20,
    billingCycleEnd: '2026-12-01T00:00:00.000Z',
    refreshedAt,
  };
}

describe('unchanged usage timestamps', () => {
  it('posts the new timestamp without rewriting the panel', () => {
    const view = mountProvider();
    view.provider.showUsage(usageSnapshot('2026-11-01T00:00:00.000Z'));
    view.posted.length = 0;

    const changed = view.provider.showUsage(usageSnapshot('2026-11-01T00:03:00.000Z'));

    expect(changed).toBe(false);
    expect(view.posted).toEqual([
      { type: 'refreshedAt', refreshedAt: '2026-11-01T00:03:00.000Z' },
    ]);
  });

  it('skips the patch when the timestamp is unchanged', () => {
    const view = mountProvider();
    const data = usageSnapshot('2026-11-01T00:00:00.000Z');
    view.provider.showUsage(data);
    view.posted.length = 0;

    expect(view.provider.showUsage({ ...data })).toBe(false);
    expect(view.posted).toEqual([]);
  });

  it('still rewrites the panel when the refresh is forced', () => {
    const view = mountProvider();
    view.provider.showUsage(usageSnapshot('2026-11-01T00:00:00.000Z'));
    view.posted.length = 0;

    expect(
      view.provider.showUsage(usageSnapshot('2026-11-01T00:03:00.000Z'), { force: true })
    ).toBe(true);
    expect(view.posted[0]).toMatchObject({ type: 'usageData' });
  });
});
