import * as vscode from 'vscode';
import { resolveApiBaseUrl } from './apiBaseUrl';
import { debugLog } from './log';
import { tokenInfoFor } from './tokenInfo';
import { parseOnDemand } from './onDemand';
import { assertUsageShape } from './usageShape';
import type { AuthResult, PlanInfoResponse, UsageSnapshot } from './types';

function apiBaseUrl(): string {
  return resolveApiBaseUrl(
    vscode.workspace.getConfiguration('cursorPlanUsage').inspect('apiBaseUrl')
  );
}

export class CursorApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'CursorApiError';
  }
}

/**
 * Bound for one dashboard POST. Long enough for a slow Cursor response,
 * short enough that a socket which accepts and never replies cannot hold
 * `refreshing` and block later polls. Not a user setting.
 */
export const USAGE_FETCH_TIMEOUT_MS = 15_000;

const USAGE_FETCH_TIMEOUT_MESSAGE = 'Cursor did not respond in time. Try Refresh again.';

function isUsageFetchTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

async function postJson<T>(
  path: string,
  accessToken: string,
  body: unknown = {}
): Promise<T> {
  const url = `${apiBaseUrl()}${path}`;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    if (isUsageFetchTimeout(err)) {
      debugLog(`POST ${path} timed out after ${USAGE_FETCH_TIMEOUT_MS}ms`);
      throw new CursorApiError(USAGE_FETCH_TIMEOUT_MESSAGE, 0);
    }
    throw err;
  }
  debugLog(`POST ${path} -> ${res.status} in ${Date.now() - started}ms`);

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      // ignore
    }
    throw new CursorApiError(
      `Cursor API ${path} failed (${res.status}${detail ? `: ${detail}` : ''})`,
      res.status
    );
  }

  return (await res.json()) as T;
}

/**
 * Debug probe only (see the probe command): per-day aggregated usage for
 * [startMs, endMs). Not used by the sidebar yet.
 */
export async function fetchAggregatedUsage(
  auth: AuthResult,
  startMs: number,
  endMs: number
): Promise<unknown> {
  return postJson<unknown>(
    '/aiserver.v1.DashboardService/GetAggregatedUsageEvents',
    auth.accessToken,
    { startDate: String(startMs), endDate: String(endMs) }
  );
}

function titleCasePlan(membershipType?: string): string {
  if (!membershipType) {
    return 'Pro';
  }
  const lower = membershipType.toLowerCase();
  if (lower === 'pro' || lower === 'pro_plus' || lower === 'proplus') {
    return lower.includes('plus') ? 'Pro+' : 'Pro';
  }
  if (lower === 'business' || lower === 'team') {
    return 'Business';
  }
  if (lower === 'free' || lower === 'free_trial') {
    return 'Free';
  }
  return membershipType.charAt(0).toUpperCase() + membershipType.slice(1);
}

function pickPercent(...values: Array<number | undefined>): number {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.max(0, Math.min(100, v));
    }
  }
  return 0;
}

/**
 * How long a cached plan name is reused. The sidebar and status bar read
 * `planName` on every refresh; GetPlanInfo runs again on a membership
 * change and after this age, not on every poll.
 */
export const PLAN_INFO_MAX_AGE_MS = 60 * 60 * 1000;

interface CachedPlanName {
  /** Trimmed GetPlanInfo name, or undefined when that fetch failed or was blank. */
  planName?: string;
  fetchedAt: number;
}

const planNameByMembership = new Map<string, CachedPlanName>();
let planNameCacheToken: string | undefined;

/** Drop cached plan names. */
export function clearPlanNameCache(): void {
  planNameByMembership.clear();
  planNameCacheToken = undefined;
}

function membershipKey(membership?: string): string {
  return membership?.trim().toLowerCase() ?? '';
}

function notePlanCacheToken(accessToken: string): void {
  if (planNameCacheToken === accessToken) {
    return;
  }
  planNameByMembership.clear();
  planNameCacheToken = accessToken;
}

function freshPlanName(key: string, now: number): CachedPlanName | undefined {
  const entry = planNameByMembership.get(key);
  if (!entry || now - entry.fetchedAt >= PLAN_INFO_MAX_AGE_MS) {
    return undefined;
  }
  return entry;
}

/**
 * Fetch current-period usage and map it to a UI snapshot.
 * Plan name comes from GetPlanInfo, cached by membership type so a refresh
 * does not wait on it when the name is already known. Endpoints are
 * unofficial Connect-RPC dashboard APIs and may change.
 */
export async function fetchUsageSnapshot(auth: AuthResult): Promise<UsageSnapshot> {
  const usage = await postJson<unknown>(
    '/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
    auth.accessToken,
    {}
  );
  assertUsageShape(usage);

  const membership = usage.membershipType ?? auth.membershipType;
  notePlanCacheToken(auth.accessToken);
  const key = membershipKey(membership);
  const now = Date.now();
  const cached = freshPlanName(key, now);

  let planName: string | undefined;
  if (cached) {
    planName = cached.planName;
    debugLog('GetPlanInfo cached; skipping');
  } else {
    try {
      const plan = await postJson<PlanInfoResponse>(
        '/aiserver.v1.DashboardService/GetPlanInfo',
        auth.accessToken,
        {}
      );
      const fetched = plan.planInfo?.planName?.trim();
      planName = fetched || undefined;
    } catch {
      // GetPlanInfo is best-effort; membership type / defaults still work.
      // Keep a previous name if this refresh of a stale entry failed.
      planName = planNameByMembership.get(key)?.planName;
    }
    planNameByMembership.set(key, { planName, fetchedAt: now });
  }

  const displayPlan =
    planName || (membership ? titleCasePlan(membership) : 'Pro');

  const plan = usage.planUsage;
  const includedSpend =
    typeof plan?.includedSpend === 'number' && Number.isFinite(plan.includedSpend)
      ? plan.includedSpend
      : undefined;
  const includedLimit =
    typeof plan?.limit === 'number' && Number.isFinite(plan.limit)
      ? plan.limit
      : undefined;

  return {
    tokenInfo: tokenInfoFor(auth),
    planName: displayPlan,
    membershipType: membership,
    autoPercentUsed: pickPercent(plan?.autoPercentUsed),
    apiPercentUsed: pickPercent(plan?.apiPercentUsed),
    includedSpendCents: includedSpend,
    includedLimitCents: includedLimit,
    onDemand: parseOnDemand(usage),
    billingCycleStart: usage.billingCycleStart,
    billingCycleEnd: usage.billingCycleEnd,
    refreshedAt: new Date().toISOString(),
  };
}
