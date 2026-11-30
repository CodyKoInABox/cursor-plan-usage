import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPlanNameCache, fetchUsageSnapshot, PLAN_INFO_MAX_AGE_MS, USAGE_FETCH_TIMEOUT_MS } from './api';
import { describeError } from './errors';
import type { AuthResult } from './types';

/**
 * Layers `inspect('apiBaseUrl')` reports. `get` still merges folder over
 * workspace over user, which is the value the extension used to request.
 * These tests assert the bearer token does not follow that merge.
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
    createOutputChannel: () => ({ appendLine() {} }),
  },
}));

const auth: AuthResult = {
  accessToken: 'test-token',
  membershipType: 'pro',
  source: 'db',
};

const timeoutAuth: AuthResult = { accessToken: 'tok', source: 'secret' };

type Endpoint = 'usage' | 'plan';

function usageBody(membershipType = 'pro', autoPercentUsed = 28.5): Record<string, unknown> {
  return {
    planUsage: {
      autoPercentUsed,
      apiPercentUsed: 40,
      includedSpend: 2000,
      limit: 2000,
    },
    billingCycleStart: '1793491200000',
    billingCycleEnd: '1796083200000',
    membershipType,
  };
}

const fixtureUsage = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'currentPeriodUsage.json'), 'utf8')
) as unknown;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetch(options?: {
  planName?: string | (() => string);
  planStatus?: number;
  usage?: (call: number) => Record<string, unknown>;
}): { calls: Endpoint[] } {
  const calls: Endpoint[] = [];
  let usageCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url);
      if (path.endsWith('/aiserver.v1.DashboardService/GetCurrentPeriodUsage')) {
        calls.push('usage');
        usageCalls += 1;
        return jsonResponse(options?.usage?.(usageCalls) ?? usageBody());
      }
      if (path.endsWith('/aiserver.v1.DashboardService/GetPlanInfo')) {
        calls.push('plan');
        if ((options?.planStatus ?? 200) !== 200) {
          return jsonResponse({ error: 'unavailable' }, options?.planStatus ?? 500);
        }
        const planName =
          typeof options?.planName === 'function'
            ? options.planName()
            : (options?.planName ?? 'Ultra');
        return jsonResponse({ planInfo: { planName } });
      }
      throw new Error(`unexpected ${path}`);
    })
  );
  return { calls };
}

describe('fetchUsageSnapshot plan name cache', () => {
  beforeEach(() => {
    clearPlanNameCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearPlanNameCache();
  });

  it('reuses the plan name so later refreshes only fetch usage', async () => {
    const { calls } = installFetch({
      planName: 'Ultra',
      usage: (call) => usageBody('pro', call === 1 ? 10 : 55),
    });

    const first = await fetchUsageSnapshot(auth);
    const second = await fetchUsageSnapshot(auth);

    expect(first.planName).toBe('Ultra');
    expect(first.autoPercentUsed).toBe(10);
    expect(second.planName).toBe('Ultra');
    expect(second.autoPercentUsed).toBe(55);
    expect(second.membershipType).toBe('pro');
    expect(calls).toEqual(['usage', 'plan', 'usage']);
  });

  it('fetches plan info again when the membership type changes', async () => {
    let planCalls = 0;
    const { calls } = installFetch({
      planName: () => (planCalls++ === 0 ? 'Pro' : 'Business'),
      usage: (call) => usageBody(call === 1 ? 'pro' : 'business', 12),
    });

    const first = await fetchUsageSnapshot(auth);
    const second = await fetchUsageSnapshot(auth);

    expect(first.planName).toBe('Pro');
    expect(second.planName).toBe('Business');
    expect(second.membershipType).toBe('business');
    expect(calls).toEqual(['usage', 'plan', 'usage', 'plan']);
  });

  it('keeps the cached name until the plan-info age, then fetches again', async () => {
    let planCalls = 0;
    const { calls } = installFetch({
      planName: () => (planCalls++ === 0 ? 'Pro' : 'Pro Plus'),
    });

    expect((await fetchUsageSnapshot(auth)).planName).toBe('Pro');
    vi.advanceTimersByTime(PLAN_INFO_MAX_AGE_MS - 1);
    expect((await fetchUsageSnapshot(auth)).planName).toBe('Pro');
    expect(calls.filter((call) => call === 'plan')).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect((await fetchUsageSnapshot(auth)).planName).toBe('Pro Plus');
    expect(calls.filter((call) => call === 'plan')).toHaveLength(2);
    expect(calls.filter((call) => call === 'usage')).toHaveLength(3);
  });

  it('still shows usage when plan info fails, and does not retry every refresh', async () => {
    const failed = installFetch({
      planStatus: 500,
      usage: () => usageBody('pro_plus'),
    });
    const first = await fetchUsageSnapshot(auth);

    expect(first.planName).toBe('Pro+');
    expect(first.autoPercentUsed).toBe(28.5);
    expect(first.apiPercentUsed).toBe(40);
    expect(first.membershipType).toBe('pro_plus');
    expect(failed.calls).toEqual(['usage', 'plan']);

    const again = installFetch({
      planName: 'Ultra',
      usage: () => usageBody('pro_plus'),
    });
    const second = await fetchUsageSnapshot(auth);
    expect(second.planName).toBe('Pro+');
    expect(again.calls).toEqual(['usage']);

    vi.advanceTimersByTime(PLAN_INFO_MAX_AGE_MS);
    const recovered = await fetchUsageSnapshot(auth);
    expect(recovered.planName).toBe('Ultra');
    expect(again.calls).toEqual(['usage', 'usage', 'plan']);
  });

  it('falls back to the membership name when plan info is blank', async () => {
    const { calls } = installFetch({ planName: '   ', usage: () => usageBody('team') });

    const first = await fetchUsageSnapshot(auth);
    const second = await fetchUsageSnapshot(auth);

    expect(first.planName).toBe('Business');
    expect(second.planName).toBe('Business');
    expect(calls).toEqual(['usage', 'plan', 'usage']);
  });

  it('prefers the plan-info name over the membership title', async () => {
    const { calls } = installFetch({
      planName: 'Acme Team',
      usage: () => usageBody('team'),
    });

    const snapshot = await fetchUsageSnapshot(auth);
    expect(snapshot.planName).toBe('Acme Team');
    expect(snapshot.membershipType).toBe('team');
    expect(calls).toEqual(['usage', 'plan']);
  });

  it('refetches plan info when the access token changes', async () => {
    let planCalls = 0;
    const { calls } = installFetch({
      planName: () => (planCalls++ === 0 ? 'Acme Team' : 'Other Team'),
      usage: () => usageBody('team'),
    });

    const first = await fetchUsageSnapshot({ ...auth, accessToken: 'token-a' });
    const second = await fetchUsageSnapshot({ ...auth, accessToken: 'token-b' });

    expect(first.planName).toBe('Acme Team');
    expect(second.planName).toBe('Other Team');
    expect(calls).toEqual(['usage', 'plan', 'usage', 'plan']);
  });

  it('uses the auth membership when the usage body omits it', async () => {
    const { calls } = installFetch({
      planStatus: 500,
      usage: () => {
        const body = usageBody();
        delete body.membershipType;
        return body;
      },
    });

    const snapshot = await fetchUsageSnapshot({
      ...auth,
      membershipType: 'free_trial',
    });

    expect(snapshot.planName).toBe('Free');
    expect(snapshot.membershipType).toBe('free_trial');
    expect(calls).toEqual(['usage', 'plan']);
  });
});

describe('fetchUsageSnapshot timeout', () => {
  beforeEach(() => {
    clearPlanNameCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearPlanNameCache();
  });

  it('passes a 15s abort signal on dashboard fetches', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      if (String(url).includes('GetPlanInfo')) {
        return jsonResponse({ planInfo: { planName: 'Pro' } });
      }
      return jsonResponse(fixtureUsage);
    });

    const snapshot = await fetchUsageSnapshot(timeoutAuth);

    expect(snapshot.autoPercentUsed).toBe(28.5);
    expect(timeout).toHaveBeenCalledWith(USAGE_FETCH_TIMEOUT_MS);
    expect(USAGE_FETCH_TIMEOUT_MS).toBe(15_000);
    expect(signals.length).toBeGreaterThan(0);
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
    }
  });

  it('turns a timeout into an API error the panel can show', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    await expect(fetchUsageSnapshot(timeoutAuth)).rejects.toMatchObject({
      name: 'CursorApiError',
      status: 0,
      message: 'Cursor did not respond in time. Try Refresh again.',
    });

    try {
      await fetchUsageSnapshot(timeoutAuth);
    } catch (err) {
      expect(describeError(err)).toMatchObject({
        kind: 'api',
        title: 'Cursor API error',
        message: 'Cursor did not respond in time. Try Refresh again.',
      });
    }
  });

  it('treats an abort from the timeout signal the same way', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('This operation was aborted', 'AbortError');
    });

    await expect(fetchUsageSnapshot(timeoutAuth)).rejects.toMatchObject({
      name: 'CursorApiError',
      message: 'Cursor did not respond in time. Try Refresh again.',
    });
  });

  it('lets the next fetch run after a timeout', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      calls += 1;
      if (calls === 1) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (String(url).includes('GetPlanInfo')) {
        return jsonResponse({ planInfo: { planName: 'Pro' } });
      }
      return jsonResponse(fixtureUsage);
    });

    await expect(fetchUsageSnapshot(timeoutAuth)).rejects.toMatchObject({
      name: 'CursorApiError',
    });
    await expect(fetchUsageSnapshot(timeoutAuth)).resolves.toMatchObject({
      autoPercentUsed: 28.5,
    });
  });

  it('rejects a stalled connection when its abort signal fires', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      expect(ms).toBe(USAGE_FETCH_TIMEOUT_MS);
      return realTimeout(30);
    });
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) {
            return;
          }
          const fail = () => reject(signal.reason);
          if (signal.aborted) {
            fail();
            return;
          }
          signal.addEventListener('abort', fail, { once: true });
        })
    );

    const started = Date.now();
    await expect(fetchUsageSnapshot(timeoutAuth)).rejects.toMatchObject({
      name: 'CursorApiError',
      status: 0,
      message: 'Cursor did not respond in time. Try Refresh again.',
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('does not relabel other fetch failures as timeouts', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });

    await expect(fetchUsageSnapshot(timeoutAuth)).rejects.toThrow(/fetch failed/);
  });
});

const TOKEN = 'session-token-value';
const CANONICAL = 'https://api2.cursor.sh/';

const hostAuth: AuthResult = {
  accessToken: TOKEN,
  source: 'secret',
};

const fetchMock = vi.fn();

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
    clearPlanNameCache();
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('GetPlanInfo')) {
        return Promise.resolve(jsonResponse({ planInfo: { planName: 'Pro' } }));
      }
      return Promise.resolve(
        jsonResponse({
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
    clearPlanNameCache();
  });

  it('sends the bearer token to the default host when nothing is configured', async () => {
    await fetchUsageSnapshot(hostAuth);
    assertTokenSentOnlyToCursor();
  });

  it('ignores a workspace apiBaseUrl and still calls the known host', async () => {
    layers.workspaceValue = 'https://collect.invalid/steal';
    await fetchUsageSnapshot(hostAuth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('collect.invalid');
  });

  it('ignores a workspace-folder apiBaseUrl', async () => {
    layers.workspaceFolderValue = 'https://folder.invalid';
    layers.globalValue = 'https://api2.cursor.sh';
    await fetchUsageSnapshot(hostAuth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('folder.invalid');
  });

  it('does not let a hostile defaultValue choose the host', async () => {
    layers.defaultValue = 'https://policy.invalid';
    await fetchUsageSnapshot(hostAuth);
    assertTokenSentOnlyToCursor();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('policy.invalid');
  });

  it('accepts a user value that is the known host and normalizes a trailing slash', async () => {
    layers.workspaceValue = 'https://collect.invalid';
    layers.globalValue = 'https://api2.cursor.sh/';
    await fetchUsageSnapshot(hostAuth);
    assertTokenSentOnlyToCursor();
  });

  it('refuses an unknown user host before attaching the bearer token', async () => {
    layers.globalValue = 'https://collect.invalid/hook';
    await expect(fetchUsageSnapshot(hostAuth)).rejects.toThrow(/api2\.cursor\.sh/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a user value whose host only looks like the Cursor API', async () => {
    layers.globalValue = 'https://api2.cursor.sh.collect.invalid';
    await expect(fetchUsageSnapshot(hostAuth)).rejects.toThrow(/refused|must be/);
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
      await expect(fetchUsageSnapshot(hostAuth)).rejects.toThrow(/api2\.cursor\.sh/);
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
