import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback?: unknown) => fallback,
    }),
  },
  window: {
    createOutputChannel: () => ({ appendLine() {} }),
  },
}));

import { fetchUsageSnapshot, USAGE_FETCH_TIMEOUT_MS } from './api';
import { describeError } from './errors';
import type { AuthResult } from './types';

const auth: AuthResult = { accessToken: 'tok', source: 'secret' };

const usageBody = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'currentPeriodUsage.json'), 'utf8')
) as unknown;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchUsageSnapshot timeout', () => {
  it('passes a 15s abort signal on dashboard fetches', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      if (String(url).includes('GetPlanInfo')) {
        return jsonResponse({ planInfo: { planName: 'Pro' } });
      }
      return jsonResponse(usageBody);
    });

    const snapshot = await fetchUsageSnapshot(auth);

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

    await expect(fetchUsageSnapshot(auth)).rejects.toMatchObject({
      name: 'CursorApiError',
      status: 0,
      message: 'Cursor did not respond in time. Try Refresh again.',
    });

    try {
      await fetchUsageSnapshot(auth);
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

    await expect(fetchUsageSnapshot(auth)).rejects.toMatchObject({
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
      return jsonResponse(usageBody);
    });

    await expect(fetchUsageSnapshot(auth)).rejects.toMatchObject({
      name: 'CursorApiError',
    });
    await expect(fetchUsageSnapshot(auth)).resolves.toMatchObject({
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
    await expect(fetchUsageSnapshot(auth)).rejects.toMatchObject({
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

    await expect(fetchUsageSnapshot(auth)).rejects.toThrow(/fetch failed/);
  });
});
