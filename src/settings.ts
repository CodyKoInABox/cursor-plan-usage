import { normalizeThresholds } from './alerts';
import { appliedPollIntervalSeconds, MAX_POLL_INTERVAL_SECONDS } from './poll';

export const STATUS_BAR_MODES = [
  'absolute',
  'usageSoFar',
  'sinceLastCommit',
  'thisBranch',
] as const;

export type StatusBarMode = (typeof STATUS_BAR_MODES)[number];

/** Settings the sidebar page can read and write. `apiBaseUrl` is intentionally absent. */
export const SETTINGS_KEYS = [
  'pollIntervalSeconds',
  'refreshOnAiActivity',
  'statusBarMode',
  'alerts',
  'alertThresholds',
  'monthlyBudgetPercent',
  'debug',
] as const;

export type SettingsKey = (typeof SETTINGS_KEYS)[number];

export type SettingValue = number | boolean | StatusBarMode | number[];

export interface PlanUsageSettings {
  pollIntervalSeconds: number;
  refreshOnAiActivity: boolean;
  statusBarMode: StatusBarMode;
  alerts: boolean;
  alertThresholds: number[];
  monthlyBudgetPercent: number;
  debug: boolean;
}

export type SettingsAction =
  | { type: 'read'; requestId?: number }
  | { type: 'write'; requestId?: number; key: SettingsKey; value: SettingValue }
  | { type: 'reject'; requestId?: number; key?: string; message: string }
  | { type: 'setSessionToken' }
  | { type: 'clearSessionToken' }
  | { type: 'ignore' };

type SettingValidation =
  | { ok: true; key: SettingsKey; value: SettingValue }
  | { ok: false; key?: string; message: string };

const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;
const WHOLE_NUMBER_TEXT = /^\d+$/;

function isSettingsKey(key: unknown): key is SettingsKey {
  return typeof key === 'string' && (SETTINGS_KEYS as readonly string[]).includes(key);
}

function readRequestId(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function readAction(requestId: number | undefined): SettingsAction {
  return requestId === undefined ? { type: 'read' } : { type: 'read', requestId };
}

function rejectAction(
  requestId: number | undefined,
  message: string,
  key?: string
): SettingsAction {
  const base =
    key === undefined
      ? { type: 'reject' as const, message }
      : { type: 'reject' as const, key, message };
  return requestId === undefined ? base : { ...base, requestId };
}

function writeAction(
  requestId: number | undefined,
  key: SettingsKey,
  value: SettingValue
): SettingsAction {
  const base = { type: 'write' as const, key, value };
  return requestId === undefined ? base : { ...base, requestId };
}

/** Values the extension actually applies, so the form shows the effective setting. */
export function readSettings(
  raw: Partial<Record<SettingsKey, unknown>> | null | undefined
): PlanUsageSettings {
  const src = raw ?? {};
  return {
    pollIntervalSeconds: appliedPollIntervalSeconds(src.pollIntervalSeconds),
    refreshOnAiActivity: readBool(src.refreshOnAiActivity, true),
    statusBarMode: readMode(src.statusBarMode),
    alerts: readBool(src.alerts, true),
    alertThresholds: normalizeThresholds(src.alertThresholds),
    monthlyBudgetPercent: readInRange(src.monthlyBudgetPercent, 0, 1000, 0),
    debug: readBool(src.debug, false),
  };
}

function readInRange(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return fallback;
  }
  return value === 0 ? 0 : value;
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readMode(value: unknown): StatusBarMode {
  if (typeof value === 'string' && (STATUS_BAR_MODES as readonly string[]).includes(value)) {
    return value as StatusBarMode;
  }
  return 'absolute';
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== 'string' || !NUMBER_TEXT.test(value.trim())) {
    return undefined;
  }
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : undefined;
}

function validateNumber(
  key: SettingsKey,
  value: unknown,
  min: number,
  max: number,
  message: string
): SettingValidation {
  const n = parseFiniteNumber(value);
  if (n === undefined || n < min || n > max) {
    return { ok: false, key, message };
  }
  return { ok: true, key, value: n === 0 ? 0 : n };
}

function validateBool(key: SettingsKey, value: unknown): SettingValidation {
  if (typeof value !== 'boolean') {
    return { ok: false, key, message: 'Expected on or off.' };
  }
  return { ok: true, key, value };
}

function validateMode(value: unknown): SettingValidation {
  if (typeof value !== 'string' || !(STATUS_BAR_MODES as readonly string[]).includes(value)) {
    return { ok: false, key: 'statusBarMode', message: 'Choose a status bar mode.' };
  }
  return { ok: true, key: 'statusBarMode', value: value as StatusBarMode };
}

function thresholdToken(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return undefined;
}

function thresholdTokens(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') {
      return [];
    }
    return trimmed.split(/[,\s]+/).filter((part) => part.length > 0);
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const tokens: string[] = [];
  for (const part of value) {
    const token = thresholdToken(part);
    if (token === undefined) {
      return undefined;
    }
    tokens.push(token);
  }
  return tokens;
}

function thresholdPreview(token: string): string {
  return token.length > 24 ? `${token.slice(0, 24)}...` : token;
}

function validateThresholds(value: unknown): SettingValidation {
  const tokens = thresholdTokens(value);
  if (tokens === undefined) {
    return {
      ok: false,
      key: 'alertThresholds',
      message: 'Use whole numbers from 1 to 100, separated by commas. No duplicates.',
    };
  }
  const nums: number[] = [];
  const seen = new Set<number>();
  for (const token of tokens) {
    if (!WHOLE_NUMBER_TEXT.test(token)) {
      const detail =
        token.length > 0 ? `"${thresholdPreview(token)}" is not a whole number from 1 to 100.` : '';
      return {
        ok: false,
        key: 'alertThresholds',
        message:
          detail || 'Use whole numbers from 1 to 100, separated by commas. No duplicates.',
      };
    }
    const n = Number(token);
    if (n < 1 || n > 100) {
      return {
        ok: false,
        key: 'alertThresholds',
        message: `${n} must be from 1 to 100.`,
      };
    }
    if (seen.has(n)) {
      return {
        ok: false,
        key: 'alertThresholds',
        message: `${n} is listed more than once.`,
      };
    }
    seen.add(n);
    nums.push(n);
  }
  nums.sort((a, b) => a - b);
  return { ok: true, key: 'alertThresholds', value: nums };
}

function validateSetting(key: unknown, value: unknown): SettingValidation {
  if (!isSettingsKey(key)) {
    return {
      ok: false,
      ...(typeof key === 'string' && key.length > 0 ? { key } : {}),
      message: 'Unknown setting.',
    };
  }
  switch (key) {
    case 'pollIntervalSeconds':
      return validateNumber(
        key,
        value,
        0,
        MAX_POLL_INTERVAL_SECONDS,
        `Poll interval must be a number from 0 to ${MAX_POLL_INTERVAL_SECONDS}.`
      );
    case 'monthlyBudgetPercent':
      return validateNumber(
        key,
        value,
        0,
        1000,
        'Monthly budget must be a number from 0 to 1000.'
      );
    case 'refreshOnAiActivity':
    case 'alerts':
    case 'debug':
      return validateBool(key, value);
    case 'statusBarMode':
      return validateMode(value);
    case 'alertThresholds':
      return validateThresholds(value);
    default: {
      const unexpected: never = key;
      return { ok: false, key: unexpected, message: 'Unknown setting.' };
    }
  }
}

/**
 * What the extension host should do with one webview message.
 * Anything that is not a settings action is `ignore` so usage messages stay put.
 */
export function planSettingsAction(msg: unknown): SettingsAction {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { type: 'ignore' };
  }
  const record = msg as Record<string, unknown>;
  const requestId = readRequestId(record.requestId);
  switch (record.type) {
    case 'requestSettings':
      return readAction(requestId);
    case 'updateSetting': {
      const key = typeof record.key === 'string' ? record.key : '';
      const validated = validateSetting(key, record.value);
      if (!validated.ok) {
        return rejectAction(requestId, validated.message, validated.key);
      }
      return writeAction(requestId, validated.key, validated.value);
    }
    case 'setSessionToken':
      return { type: 'setSessionToken' };
    case 'clearSessionToken':
      return { type: 'clearSessionToken' };
    default:
      return { type: 'ignore' };
  }
}

/** Skip a settings write when the stored value is already the validated one. */
export function sameSettingValue(stored: unknown, next: unknown): boolean {
  return JSON.stringify(stored) === JSON.stringify(next);
}

/**
 * User and workspace values both come back from getConfiguration().
 * A workspace value would hide a global write, so the page should say so.
 */
export function settingOverrideMessage(inspected: {
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
} | undefined): string | undefined {
  if (!inspected) {
    return undefined;
  }
  if (
    inspected.workspaceFolderValue !== undefined ||
    inspected.workspaceValue !== undefined
  ) {
    return 'A workspace setting overrides this. Edit it in Cursor (Grok Build) Settings.';
  }
  return undefined;
}

/** Only the API base URL changes the dashboard request. Other keys are local. */
const USAGE_REFRESH_SECTIONS = ['cursorPlanUsage.apiBaseUrl'] as const;

const ALERT_RECHECK_SECTIONS = [
  'cursorPlanUsage.alerts',
  'cursorPlanUsage.alertThresholds',
  'cursorPlanUsage.monthlyBudgetPercent',
] as const;

export function configurationNeedsUsageRefresh(
  affects: (section: string) => boolean
): boolean {
  return USAGE_REFRESH_SECTIONS.some((section) => affects(section));
}

/** Alert and budget edits can be re-evaluated from the snapshot already in memory. */
export function configurationNeedsAlertRecheck(
  affects: (section: string) => boolean
): boolean {
  return ALERT_RECHECK_SECTIONS.some((section) => affects(section));
}
