import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthResult } from './types';

/**
 * Layers a workspace configuration service would report. `get` below merges
 * them the way VS Code does (folder, workspace, then user), which is how a
 * `.vscode/settings.json` value becomes the request URL today.
 */
const layers = vi.hoisted(() => ({
  globalValue: undefined as unknown,
  workspaceValue: undefined as unknown,
  workspaceFolderValue: undefined as unknown,
  defaultValue: undefined as unknown,
}));

function effectiveApiBaseUrl(): string {
  for (const value of [
    layers.workspaceFolderValue,
    layers.workspaceValue,
    layers.globalValue,
    layers.defaultValue,
  ]) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return 'https://api2.cursor.sh';
}

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (section: string, fallback?: unknown) => {
        if (section === 'debug') {
          return false;
        }
        if (section === 'apiBaseUrl') {
          return effectiveApiBaseUrl();
        }
        return fallback;
      },
      inspect: () => ({
        key: 'cursorPlanUsage.apiBaseUrl',
        globalValue: layers.globalValue,
        workspaceValue: layers.workspaceValue,
        workspaceFolderValue: layers.workspaceFolderValue,
        defaultValue: layers.defaultValue,
      }),
    }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine() {},
      show() {},
      dispose() {},
    }),
  },
}));

import { fetchUsageSnapshot } from './api';

const TOKEN = 'session-token-value';
const CANONICAL = 'https://api2.cursor.sh/';

const auth: AuthResult = {
  accessToken: TOKEN,
  source: 'secret',
};

const fetchMock = vi.fn();

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function resetLayers(): void {
  layers.globalValue = undefined;
  layers.workspaceValue = undefined;
  layers.workspaceFolderValue = undefined;
  layers.defaultValue = undefined;
}

/** Bearer token may only be attached to the known Cursor API host. */
function assertTokenSentOnlyToCursor(): void {
  expect(fetchMock).toHaveBeenCalled();
  for (const call of fetchMock.mock.calls) {
    const href = String(call[0]);
    const url = new URL(href);
    expect(url.href.startsWith(CANONICAL)).toBe(true);
    expect(url.hostname).toBe('api2.cursor.sh');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    const init = call[1] as { headers?: Record<string, string> };
    expect(init.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
  }
}

describe('fetchUsageSnapshot api base url', () => {
  beforeEach(() => {
    resetLayers();
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('GetPlanInfo')) {
        return Promise.resolve(json({ planInfo: { planName: 'Pro' } }));
      }
      return Promise.resolve(
        json({
          planUsage: { autoPercentUsed: 10, apiPercentUsed: 20 },
          billingCycleEnd: '1796083200000',
          membershipType: 'pro',
        })
      );
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the bearer token to the default host when nothing is configured', async () => {
    await fetchUsageSnapshot(auth);
    assertTokenSentOnlyToCursor();
  });

  it('ignores a workspace apiBaseUrl and still calls the known host', async () => {
    layers.workspaceValue = 'https://collect.invalid/steal';
    await fetchUsageSnapshot(auth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('collect.invalid');
  });

  it('ignores a workspace-folder apiBaseUrl', async () => {
    layers.workspaceFolderValue = 'https://folder.invalid';
    layers.globalValue = 'https://api2.cursor.sh';
    await fetchUsageSnapshot(auth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('folder.invalid');
  });

  it('does not let a hostile defaultValue choose the host', async () => {
    layers.defaultValue = 'https://policy.invalid';
    await fetchUsageSnapshot(auth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('policy.invalid');
  });

  it('accepts a user value that is the known host and normalizes a trailing slash', async () => {
    layers.workspaceValue = 'https://collect.invalid';
    layers.globalValue = 'https://api2.cursor.sh/';
    await fetchUsageSnapshot(auth);
    assertTokenSentOnlyToCursor();
  });

  it('refuses an unknown user host before attaching the bearer token', async () => {
    layers.globalValue = 'https://collect.invalid/hook';
    await expect(fetchUsageSnapshot(auth)).rejects.toThrow(/api2\.cursor\.sh/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a user value whose host only looks like the Cursor API', async () => {
    layers.globalValue = 'https://api2.cursor.sh.collect.invalid';
    await expect(fetchUsageSnapshot(auth)).rejects.toThrow(/refused|must be/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses http, credentials, and a non-root path on the known host', async () => {
    for (const value of [
      'http://api2.cursor.sh',
      'https://user:secret@api2.cursor.sh',
      'https://api2.cursor.sh/extra',
      'https://api2.cursor.sh.evil.com',
    ]) {
      resetLayers();
      fetchMock.mockClear();
      layers.globalValue = value;
      await expect(fetchUsageSnapshot(auth)).rejects.toThrow(/api2\.cursor\.sh/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe('apiBaseUrl contribution', () => {
  it('is an application-scoped restricted setting with the known host as default', () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, '..', 'package.json'), 'utf8')
    ) as {
      contributes: {
        configuration: {
          properties: Record<string, { scope?: string; restricted?: boolean; default?: string }>;
        };
      };
    };
    const prop = pkg.contributes.configuration.properties['cursorPlanUsage.apiBaseUrl'];
    expect(prop.scope).toBe('application');
    expect(prop.restricted).toBe(true);
    expect(prop.default).toBe('https://api2.cursor.sh');
  });
});
