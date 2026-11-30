import { describe, expect, it } from 'vitest';
import { MAX_POLL_INTERVAL_SECONDS } from './poll';
import {
  configurationNeedsAlertRecheck,
  configurationNeedsUsageRefresh,
  planSettingsAction,
  readSettings,
  sameSettingValue,
  SETTINGS_KEYS,
  settingOverrideMessage,
} from './settings';

describe('readSettings', () => {
  it('uses package defaults when nothing is stored', () => {
    expect(readSettings(undefined)).toEqual({
      pollIntervalSeconds: 0,
      refreshOnAiActivity: true,
      statusBarMode: 'absolute',
      alerts: true,
      alertThresholds: [80, 95],
      monthlyBudgetPercent: 0,
      debug: false,
    });
  });

  it('keeps valid values and falls back when a value is unusable', () => {
    expect(
      readSettings({
        pollIntervalSeconds: -3,
        refreshOnAiActivity: 'yes',
        statusBarMode: 'nope',
        alerts: false,
        alertThresholds: [95, 80.4, 0, 50],
        monthlyBudgetPercent: 1001,
        debug: true,
      })
    ).toEqual({
      pollIntervalSeconds: 0,
      refreshOnAiActivity: true,
      statusBarMode: 'absolute',
      alerts: false,
      alertThresholds: [50, 80, 95],
      monthlyBudgetPercent: 0,
      debug: true,
    });
  });

  it('shows an in-range budget and an empty threshold list as stored', () => {
    expect(
      readSettings({
        pollIntervalSeconds: 12.5,
        monthlyBudgetPercent: 10.5,
        alertThresholds: [],
        statusBarMode: 'thisBranch',
      })
    ).toEqual({
      pollIntervalSeconds: 12.5,
      refreshOnAiActivity: true,
      statusBarMode: 'thisBranch',
      alerts: true,
      alertThresholds: [],
      monthlyBudgetPercent: 10.5,
      debug: false,
    });
  });
});

describe('planSettingsAction', () => {
  it('reads settings only for requestSettings and keeps the request id', () => {
    expect(planSettingsAction({ type: 'requestSettings', requestId: 4 })).toEqual({
      type: 'read',
      requestId: 4,
    });
    expect(planSettingsAction({ type: 'requestSettings' })).toEqual({ type: 'read' });
    expect(planSettingsAction({ type: 'requestSettings', requestId: Number.POSITIVE_INFINITY })).toEqual({
      type: 'read',
    });
  });

  it('accepts poll interval and monthly budget inside the package.json ranges', () => {
    expect(
      planSettingsAction({
        type: 'updateSetting',
        requestId: 3,
        key: 'pollIntervalSeconds',
        value: ' 12 ',
      })
    ).toEqual({
      type: 'write',
      requestId: 3,
      key: 'pollIntervalSeconds',
      value: 12,
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'pollIntervalSeconds', value: 0 })
    ).toEqual({ type: 'write', key: 'pollIntervalSeconds', value: 0 });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'monthlyBudgetPercent', value: '1000' })
    ).toEqual({ type: 'write', key: 'monthlyBudgetPercent', value: 1000 });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'monthlyBudgetPercent', value: 10.5 })
    ).toEqual({ type: 'write', key: 'monthlyBudgetPercent', value: 10.5 });
  });

  it('rejects poll interval and budget outside those ranges', () => {
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'pollIntervalSeconds', value: '-1' })
    ).toEqual({
      type: 'reject',
      key: 'pollIntervalSeconds',
      message: `Poll interval must be a number from 0 to ${MAX_POLL_INTERVAL_SECONDS}.`,
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'pollIntervalSeconds', value: '' })
    ).toMatchObject({ type: 'reject', key: 'pollIntervalSeconds' });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'pollIntervalSeconds', value: '1e2' })
    ).toMatchObject({ type: 'reject', key: 'pollIntervalSeconds' });
    expect(
      planSettingsAction({
        type: 'updateSetting',
        key: 'pollIntervalSeconds',
        value: MAX_POLL_INTERVAL_SECONDS,
      })
    ).toEqual({
      type: 'write',
      key: 'pollIntervalSeconds',
      value: MAX_POLL_INTERVAL_SECONDS,
    });
    expect(
      planSettingsAction({
        type: 'updateSetting',
        key: 'pollIntervalSeconds',
        value: MAX_POLL_INTERVAL_SECONDS + 1,
      })
    ).toEqual({
      type: 'reject',
      key: 'pollIntervalSeconds',
      message: `Poll interval must be a number from 0 to ${MAX_POLL_INTERVAL_SECONDS}.`,
    });
    expect(
      planSettingsAction({
        type: 'updateSetting',
        key: 'pollIntervalSeconds',
        value: Number.MAX_VALUE,
      })
    ).toMatchObject({ type: 'reject', key: 'pollIntervalSeconds' });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'monthlyBudgetPercent', value: 1001 })
    ).toEqual({
      type: 'reject',
      key: 'monthlyBudgetPercent',
      message: 'Monthly budget must be a number from 0 to 1000.',
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'monthlyBudgetPercent', value: -0.1 })
    ).toMatchObject({ type: 'reject', key: 'monthlyBudgetPercent' });
  });

  it('accepts booleans and status bar modes, and rejects lookalikes', () => {
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alerts', value: false })
    ).toEqual({ type: 'write', key: 'alerts', value: false });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'debug', value: 'true' })
    ).toEqual({
      type: 'reject',
      key: 'debug',
      message: 'Expected on or off.',
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'statusBarMode', value: 'usageSoFar' })
    ).toEqual({ type: 'write', key: 'statusBarMode', value: 'usageSoFar' });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'statusBarMode', value: 'Absolute' })
    ).toEqual({
      type: 'reject',
      key: 'statusBarMode',
      message: 'Choose a status bar mode.',
    });
  });

  it('parses unique whole-number thresholds from 1 to 100', () => {
    expect(
      planSettingsAction({
        type: 'updateSetting',
        key: 'alertThresholds',
        value: '100, 1, 50',
      })
    ).toEqual({ type: 'write', key: 'alertThresholds', value: [1, 50, 100] });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: [95, 80] })
    ).toEqual({ type: 'write', key: 'alertThresholds', value: [80, 95] });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: '' })
    ).toEqual({ type: 'write', key: 'alertThresholds', value: [] });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: ' , ' })
    ).toEqual({ type: 'write', key: 'alertThresholds', value: [] });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: '80, 80' })
    ).toEqual({
      type: 'reject',
      key: 'alertThresholds',
      message: '80 is listed more than once.',
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: '0, 80' })
    ).toEqual({
      type: 'reject',
      key: 'alertThresholds',
      message: '0 must be from 1 to 100.',
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: '101' })
    ).toEqual({
      type: 'reject',
      key: 'alertThresholds',
      message: '101 must be from 1 to 100.',
    });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: '80.5' })
    ).toMatchObject({ type: 'reject', key: 'alertThresholds' });
    expect(
      planSettingsAction({ type: 'updateSetting', key: 'alertThresholds', value: 80 })
    ).toMatchObject({ type: 'reject', key: 'alertThresholds' });
  });

  it('does not write apiBaseUrl or other unknown keys', () => {
    expect(SETTINGS_KEYS).not.toContain('apiBaseUrl');
    expect(
      planSettingsAction({
        type: 'updateSetting',
        key: 'apiBaseUrl',
        value: 'https://example.invalid',
      })
    ).toEqual({
      type: 'reject',
      key: 'apiBaseUrl',
      message: 'Unknown setting.',
    });
    expect(planSettingsAction({ type: 'updateSetting', key: 1, value: true })).toEqual({
      type: 'reject',
      message: 'Unknown setting.',
    });
  });

  it('routes token buttons and ignores usage messages', () => {
    expect(planSettingsAction({ type: 'setSessionToken' })).toEqual({ type: 'setSessionToken' });
    expect(planSettingsAction({ type: 'clearSessionToken' })).toEqual({
      type: 'clearSessionToken',
    });
    expect(planSettingsAction({ type: 'refresh' })).toEqual({ type: 'ignore' });
    expect(planSettingsAction({ type: 'ready' })).toEqual({ type: 'ignore' });
    expect(planSettingsAction({ type: 'resetUsageSoFar' })).toEqual({ type: 'ignore' });
    expect(planSettingsAction(null)).toEqual({ type: 'ignore' });
    expect(planSettingsAction([])).toEqual({ type: 'ignore' });
    expect(planSettingsAction('refresh')).toEqual({ type: 'ignore' });
  });
});

describe('sameSettingValue', () => {
  it('matches values that would not change settings.json', () => {
    expect(sameSettingValue(30, 30)).toBe(true);
    expect(sameSettingValue([80, 95], [80, 95])).toBe(true);
    expect(sameSettingValue(true, false)).toBe(false);
    expect(sameSettingValue([95, 80], [80, 95])).toBe(false);
  });
});

function affectsSections(sections: readonly string[]) {
  const changed = new Set<string>(sections);
  return (section: string) => changed.has(section);
}

describe('configuration refresh policy', () => {
  it('fetches usage only when apiBaseUrl changes', () => {
    expect(
      configurationNeedsUsageRefresh(affectsSections(['cursorPlanUsage.apiBaseUrl']))
    ).toBe(true);
    expect(
      configurationNeedsUsageRefresh(
        affectsSections([
          'cursorPlanUsage',
          'cursorPlanUsage.apiBaseUrl',
          'cursorPlanUsage.debug',
        ])
      )
    ).toBe(true);
    for (const key of SETTINGS_KEYS) {
      expect(
        configurationNeedsUsageRefresh(affectsSections([`cursorPlanUsage.${key}`]))
      ).toBe(false);
    }
    expect(configurationNeedsUsageRefresh(affectsSections(['editor.fontSize']))).toBe(false);
  });

  it('rechecks stored alerts when alert or budget settings change, without a fetch', () => {
    for (const key of ['alerts', 'alertThresholds', 'monthlyBudgetPercent'] as const) {
      const affects = affectsSections([`cursorPlanUsage.${key}`]);
      expect(configurationNeedsAlertRecheck(affects)).toBe(true);
      expect(configurationNeedsUsageRefresh(affects)).toBe(false);
    }
    for (const key of [
      'debug',
      'statusBarMode',
      'pollIntervalSeconds',
      'refreshOnAiActivity',
    ] as const) {
      expect(
        configurationNeedsAlertRecheck(affectsSections([`cursorPlanUsage.${key}`]))
      ).toBe(false);
    }
    const both = affectsSections([
      'cursorPlanUsage.apiBaseUrl',
      'cursorPlanUsage.monthlyBudgetPercent',
    ]);
    expect(configurationNeedsUsageRefresh(both)).toBe(true);
    expect(configurationNeedsAlertRecheck(both)).toBe(true);
    expect(
      configurationNeedsAlertRecheck(affectsSections(['cursorPlanUsage.apiBaseUrl']))
    ).toBe(false);
  });
});

describe('settingOverrideMessage', () => {
  it('warns only when a workspace value would hide a global write', () => {
    expect(settingOverrideMessage(undefined)).toBeUndefined();
    expect(settingOverrideMessage({})).toBeUndefined();
    expect(settingOverrideMessage({ workspaceValue: undefined })).toBeUndefined();
    expect(settingOverrideMessage({ workspaceValue: 30 })).toMatch(/workspace/i);
    expect(settingOverrideMessage({ workspaceFolderValue: false })).toMatch(/workspace/i);
  });
});
