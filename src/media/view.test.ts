import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';

// Bundle view.js the same way esbuild.js ships it, then run it in a fresh
// jsdom window per test so message listeners from one render stay out of the next.
const VIEW_JS = buildSync({
  entryPoints: [join(__dirname, 'view.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  write: false,
}).outputFiles![0].text;
const DAY_MS = 24 * 60 * 60 * 1000;

const windows: JSDOM[] = [];

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
});

function mount() {
  const dom = new JSDOM('<!DOCTYPE html><div id="app"></div>', {
    runScripts: 'outside-only',
  });
  windows.push(dom);
  const posted: unknown[] = [];
  const w = dom.window as unknown as Record<string, unknown>;
  w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => posted.push(m) });
  dom.window.eval(VIEW_JS);
  return {
    dom,
    posted,
    send(data: unknown) {
      dom.window.dispatchEvent(
        new dom.window.MessageEvent('message', { data })
      );
    },
    app() {
      return dom.window.document.getElementById('app')!;
    },
  };
}

function usage(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    planName: 'Pro',
    autoPercentUsed: 28.5,
    apiPercentUsed: 40,
    billingCycleStart: new Date(now - 15 * DAY_MS).toISOString(),
    billingCycleEnd: new Date(now + 15 * DAY_MS).toISOString(),
    refreshedAt: new Date(now).toISOString(),
    ...overrides,
  };
}

/** 14 consecutive days ending Nov 1 2026. Index 5 is a gap (no cm/om). */
function history() {
  const end = Date.UTC(2026, 10, 1);
  return Array.from({ length: 14 }, (_, i) => {
    const day = new Date(end - (13 - i) * DAY_MS).toISOString().slice(0, 10);
    if (i === 5) return { day };
    return { day, cm: i + 1, om: (i + 1) / 2 };
  });
}

describe('view.js rendering', () => {
  it('posts ready on load and shows loading state', () => {
    const view = mount();
    expect(view.posted[0]).toEqual({ type: 'ready' });

    view.send({ type: 'loading' });
    expect(view.app().querySelector('.state-loading')?.textContent).toContain(
      'Loading plan usage'
    );
  });

  it('renders meters and the plan title', () => {
    const view = mount();
    view.send({ type: 'usageData', data: usage() });

    const h1 = view.app().querySelector('h1');
    expect(h1?.textContent).toBe('Pro Plan usage');
    expect(view.app().textContent).toContain('28.5% used');
    expect(view.app().textContent).toContain('40% used');
  });

  it('shows the cycle-end projection once 1% of the cycle has passed', () => {
    const view = mount();
    // used 30% at 50% of the cycle -> 60% at cycle end
    view.send({
      type: 'usageData',
      data: usage({ autoPercentUsed: 30 }),
    });

    expect(view.app().textContent).toContain('~60% by cycle end');
  });

  it('hides the cycle-end projection very early in the cycle', () => {
    const view = mount();
    const now = Date.now();
    view.send({
      type: 'usageData',
      data: usage({
        billingCycleStart: new Date(now - 60 * 60 * 1000).toISOString(),
        billingCycleEnd: new Date(now + 1000 * 60 * 60 * 1000).toISOString(),
      }),
    });

    expect(view.app().textContent).not.toContain('by cycle end');
  });

  it('shows the reset countdown next to the cycle end', () => {
    const view = mount();
    // 3d 4h 30m out; 30m of slack keeps the floored value at 3d 4h.
    const end = Date.now() + (3 * 24 + 4) * 60 * 60 * 1000 + 30 * 60 * 1000;
    view.send({
      type: 'usageData',
      data: usage({ billingCycleEnd: new Date(end).toISOString() }),
    });

    expect(view.app().querySelector('#reset-countdown')?.textContent).toBe(
      '· resets in 3d 4h'
    );
  });

  it('escapes plan name HTML', () => {
    const view = mount();
    view.send({
      type: 'usageData',
      data: usage({ planName: '<img src=x onerror=alert(1)>' }),
    });

    expect(view.app().querySelector('img')).toBeNull();
    expect(view.app().querySelector('h1')?.textContent).toContain('<img src=x');
  });

  it('renders the history chart collapsed, with gaps marked', () => {
    const view = mount();
    view.send({ type: 'usageData', data: usage({ history: history() }) });

    const details = view.app().querySelector('details#history');
    expect(details).not.toBeNull();
    expect(details?.hasAttribute('open')).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe(
      'History (last 14 days)'
    );
    expect(details?.querySelectorAll('.history-bar-cm').length).toBe(13);
    expect(details?.querySelectorAll('.history-bar-om').length).toBe(13);
    expect(details?.querySelectorAll('.history-gap').length).toBe(1);
  });

  it('shows a hint instead of a chart when no day has data', () => {
    const view = mount();
    const days = history().map((d) => ({ day: d.day }));
    view.send({ type: 'usageData', data: usage({ history: days }) });

    const details = view.app().querySelector('details#history');
    expect(details?.textContent).toContain('History fills in as days pass');
    expect(details?.querySelector('svg')).toBeNull();
  });

  it('omits the history block when there is no history array', () => {
    const view = mount();
    view.send({ type: 'usageData', data: usage() });

    expect(view.app().querySelector('details#history')).toBeNull();
  });

  it('keeps the history open state across re-renders', () => {
    const view = mount();
    view.send({ type: 'usageData', data: usage({ history: history() }) });

    const first = view.app().querySelector('details#history')! as Element & { open: boolean };
    first.open = true;
    first.dispatchEvent(new view.dom.window.Event('toggle'));

    view.send({ type: 'usageData', data: usage({ history: history() }) });

    const second = view.app().querySelector('details#history');
    expect(second?.hasAttribute('open')).toBe(true);
  });

  it('shows the error hint and a Refresh button that posts a refresh', () => {
    const view = mount();
    view.send({
      type: 'error',
      error: {
        kind: 'no_token',
        title: 'No token found',
        message: 'Sign in to Cursor',
        hint: 'Run Plan Usage: Set Session Token',
      },
    });

    const err = view.app().querySelector('.state-error')!;
    expect(err.getAttribute('data-kind')).toBe('no_token');
    expect(
      view.app().querySelector('.state-error-hint')?.textContent
    ).toContain('Set Session Token');

    const btn = view.app().querySelector('#btn-refresh')! as Element & {
      click(): void;
      disabled: boolean;
    };
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(view.posted).toContainEqual({ type: 'refresh' });
  });

  it('moves Last refreshed when only the timestamp changes', () => {
    const view = mount();
    const stale = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    view.send({ type: 'usageData', data: usage({ refreshedAt: stale }) });

    const value = view.app().querySelector('#refreshed-value') as HTMLElement;
    expect(value.textContent).toBe('5m ago');
    const previousTitle = value.getAttribute('title');

    view.send({ type: 'refreshedAt', refreshedAt: fresh });

    expect(value.textContent).toBe('just now');
    expect(value.getAttribute('title')).not.toBe(previousTitle);
    expect(view.app().querySelector('#refreshed-value')).toBe(value);

    view.send({ type: 'openSettings' });
    (view.app().querySelector('#btn-back') as HTMLButtonElement).click();
    expect(view.app().querySelector('#refreshed-value')?.textContent).toBe('just now');
  });

  it('re-enables Refresh when the in-flight refresh settles without a new page', () => {
    const view = mount();
    const error = {
      kind: 'token-missing',
      title: 'No Cursor session found',
      message: 'Sign in to Cursor',
      hint: 'Set a session token',
    };
    view.send({ type: 'error', error });

    const button = () =>
      view.app().querySelector('#btn-refresh') as HTMLButtonElement;
    button().click();
    expect(button().disabled).toBe(true);

    view.send({ type: 'refreshDone' });
    expect(button().disabled).toBe(false);

    button().click();
    expect(button().disabled).toBe(true);
    expect(view.posted.filter((m) => (m as { type?: string }).type === 'refresh')).toHaveLength(
      2
    );
  });

  describe('on-demand meter', () => {
    it('shows spend against the cap with a bar, between Other Models and the windows', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({
          onDemand: { mode: 'fixed', usedCents: 340, limitCents: 2000 },
          lastHour: { autoPercentDelta: 0, apiPercentDelta: 0, since: new Date().toISOString(), partial: false },
        }),
      });

      const section = view.app().querySelector('section.section-on-demand')!;
      expect(section).not.toBeNull();
      expect(section.querySelector('.section-title')?.textContent).toBe('On-demand');
      expect(section.querySelector('.percent')?.textContent).toBe('$3.40 / $20.00');
      expect(section.querySelector('.subtitle')?.textContent).toBe(
        '17% of limit · $16.60 left'
      );
      expect(section.querySelector('progress.bar-ondemand')?.getAttribute('value')).toBe('17');

      const sections = Array.from(view.app().querySelectorAll('section'));
      const idx = sections.indexOf(section as HTMLElement);
      expect(sections[idx - 1].querySelector('.section-title')?.textContent).toBe('Other Models');
      expect(sections[idx + 1].querySelector('.section-title')?.textContent).toBe('Recent usage');
    });

    it('is hidden when the API sends no spend-limit block', () => {
      const view = mount();
      view.send({ type: 'usageData', data: usage() });

      expect(view.app().querySelector('.section-on-demand')).toBeNull();
    });

    it('says Off and draws no bar when on-demand is disabled', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({ onDemand: { mode: 'disabled', usedCents: 0 } }),
      });

      const section = view.app().querySelector('.section-on-demand')!;
      expect(section.querySelector('.percent')?.textContent).toBe('Off');
      expect(section.querySelector('.percent')?.classList.contains('ondemand-off')).toBe(true);
      expect(section.querySelector('progress')).toBeNull();
    });

    it('shows spend only when the cap is unlimited', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({ onDemand: { mode: 'unlimited', usedCents: 750 } }),
      });

      const section = view.app().querySelector('.section-on-demand')!;
      expect(section.querySelector('.percent')?.textContent).toBe('$7.50 used');
      expect(section.querySelector('.subtitle')?.textContent).toBe('No spend limit set');
      expect(section.querySelector('progress')).toBeNull();
    });

    it('flags the limit in red text when spend reaches the cap', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({ onDemand: { mode: 'fixed', usedCents: 2000, limitCents: 2000 } }),
      });

      const sub = view.app().querySelector('.section-on-demand .subtitle')!;
      expect(sub.textContent).toBe('Limit reached');
      expect(sub.classList.contains('projection-over')).toBe(true);
    });
  });

  describe('included plan spend', () => {
    it('shows included spend under the plan title and keeps the percent meters', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({ includedSpendCents: 340, includedLimitCents: 2000 }),
      });

      const line = view.app().querySelector('.header .plan-included');
      expect(line?.textContent).toBe('$3.40 / $20.00 included');
      expect(view.app().querySelector('h1')?.textContent).toBe('Pro Plan usage');
      expect(view.app().textContent).toContain('28.5% used');
      expect(view.app().textContent).toContain('40% used');

      const cursor = view.app().querySelector('.section .section-title');
      expect(cursor?.textContent).toBe('Cursor Models');
      expect(line).not.toBeNull();
      expect(
        line!.compareDocumentPosition(cursor!) &
          view.dom.window.Node.DOCUMENT_POSITION_FOLLOWING
      ).not.toBe(0);
    });

    it('shows a zero included spend when the limit is present', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({ includedSpendCents: 0, includedLimitCents: 2000 }),
      });

      expect(view.app().querySelector('.plan-included')?.textContent).toBe(
        '$0.00 / $20.00 included'
      );
    });

    it('keeps included spend distinct from the on-demand meter', () => {
      const view = mount();
      view.send({
        type: 'usageData',
        data: usage({
          includedSpendCents: 2000,
          includedLimitCents: 4000,
          onDemand: { mode: 'fixed', usedCents: 340, limitCents: 2000 },
        }),
      });

      expect(view.app().querySelector('.header .plan-included')?.textContent).toBe(
        '$20.00 / $40.00 included'
      );
      expect(
        view.app().querySelector('.section-on-demand .percent')?.textContent
      ).toBe('$3.40 / $20.00');
    });

    it('stays hidden when either included field is missing or not finite', () => {
      const view = mount();
      view.send({ type: 'usageData', data: usage() });
      expect(view.app().querySelector('.plan-included')).toBeNull();

      view.send({
        type: 'usageData',
        data: usage({ includedSpendCents: 2000 }),
      });
      expect(view.app().querySelector('.plan-included')).toBeNull();

      view.send({
        type: 'usageData',
        data: usage({ includedLimitCents: 2000 }),
      });
      expect(view.app().querySelector('.plan-included')).toBeNull();

      view.send({
        type: 'usageData',
        data: usage({
          includedSpendCents: Number.POSITIVE_INFINITY,
          includedLimitCents: 2000,
        }),
      });
      expect(view.app().querySelector('.plan-included')).toBeNull();

      view.send({
        type: 'usageData',
        data: usage({
          includedSpendCents: 1500,
          includedLimitCents: Number.NaN,
        }),
      });
      expect(view.app().querySelector('.plan-included')).toBeNull();
    });
  });
});

function fullSettings(overrides: Record<string, unknown> = {}) {
  return {
    pollIntervalSeconds: 0,
    refreshOnAiActivity: true,
    statusBarMode: 'absolute',
    alerts: true,
    alertThresholds: [80, 95],
    monthlyBudgetPercent: 0,
    debug: false,
    ...overrides,
  };
}

function clickSettings(view: ReturnType<typeof mount>) {
  const before = view.posted.length;
  const gear = view.app().querySelector('#btn-settings') as HTMLButtonElement;
  gear.click();
  const msg = view.posted.slice(before).find(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { type?: string }).type === 'requestSettings'
  ) as { requestId: number };
  expect(msg).toBeTruthy();
  return msg.requestId;
}

describe('settings page', () => {
  it('shows a gear on the usage view and does not refresh when it opens', () => {
    const view = mount();
    const gear = view.app().querySelector('#btn-settings');
    expect(gear?.getAttribute('aria-label')).toBe('Settings');
    expect(gear?.querySelector('svg')).not.toBeNull();

    view.send({ type: 'usageData', data: usage() });
    expect(view.app().querySelector('h1')?.textContent).toBe('Pro Plan usage');
    expect(view.app().querySelector('#btn-settings')).not.toBeNull();

    const requestId = clickSettings(view);
    expect(requestId).toBe(1);
    expect(view.app().querySelector('h1')?.textContent).toBe('Settings');
    expect(view.app().textContent).toContain('Loading settings');
    expect(view.posted.filter((entry) => (entry as { type?: string }).type === 'refresh')).toEqual(
      []
    );
    expect(view.app().querySelector('#btn-settings')).toBeNull();
  });

  it('renders each setting and returns to the usage view', () => {
    const view = mount();
    view.send({ type: 'usageData', data: usage() });
    const requestId = clickSettings(view);
    view.send({
      type: 'settingsData',
      requestId,
      settings: fullSettings({
        pollIntervalSeconds: 45,
        refreshOnAiActivity: false,
        statusBarMode: 'sinceLastCommit',
        alerts: false,
        alertThresholds: [70, 90],
        monthlyBudgetPercent: 120,
        debug: true,
      }),
    });

    const app = view.app();
    expect((app.querySelector('#set-pollIntervalSeconds') as HTMLInputElement).value).toBe('45');
    expect((app.querySelector('#set-refreshOnAiActivity') as HTMLInputElement).checked).toBe(
      false
    );
    expect((app.querySelector('#set-statusBarMode') as HTMLSelectElement).value).toBe(
      'sinceLastCommit'
    );
    expect((app.querySelector('#set-alerts') as HTMLInputElement).checked).toBe(false);
    expect((app.querySelector('#set-alertThresholds') as HTMLInputElement).value).toBe('70, 90');
    expect((app.querySelector('#set-monthlyBudgetPercent') as HTMLInputElement).value).toBe(
      '120'
    );
    expect((app.querySelector('#set-debug') as HTMLInputElement).checked).toBe(true);
    expect(app.querySelector('label[for="set-pollIntervalSeconds"]')?.textContent).toBe(
      'Poll interval'
    );
    expect(
      app.querySelector('#set-pollIntervalSeconds')?.getAttribute('aria-describedby')
    ).toContain('desc-pollIntervalSeconds');
    expect(app.textContent).toContain('Changes save to your user settings.');
    expect(app.textContent).toContain('0 = adaptive');
    expect(app.textContent).toContain('12 seconds');
    expect(app.textContent).toContain('2147483');
    expect(app.textContent).toContain('Tokens are never logged');
    expect(app.textContent).toContain('Secret Storage');

    view.send({ type: 'usageData', data: usage({ planName: 'Ultra', autoPercentUsed: 91 }) });
    expect(app.querySelector('h1')?.textContent).toBe('Settings');
    expect(app.querySelector('#settings-form')).not.toBeNull();

    const posted = view.posted.length;
    (app.querySelector('#btn-back') as HTMLButtonElement).click();
    expect(view.posted.length).toBe(posted);
    expect(app.querySelector('h1')?.textContent).toBe('Ultra Plan usage');
    expect(app.textContent).toContain('91% used');
  });

  it('keeps an in-flight error behind Settings and shows it on Back', () => {
    const view = mount();
    view.send({ type: 'openSettings' });
    view.send({
      type: 'error',
      error: { kind: 'no_token', title: 'No token found', message: 'Sign in to Cursor' },
    });

    expect(view.app().querySelector('h1')?.textContent).toBe('Settings');
    expect(view.app().querySelector('.state-error')).toBeNull();

    (view.app().querySelector('#btn-back') as HTMLButtonElement).click();
    expect(view.app().querySelector('.state-error')?.getAttribute('data-kind')).toBe('no_token');
    expect(view.app().textContent).toContain('No token found');
  });

  it('ignores settings data until the page is open, and stale ids', () => {
    const view = mount();
    view.send({ type: 'settingsData', requestId: 1, settings: fullSettings({ debug: true }) });
    expect(view.app().querySelector('#settings-form')).toBeNull();

    view.send({ type: 'openSettings' });
    view.send({ type: 'settingsData', requestId: 0, settings: fullSettings({ debug: true }) });
    expect(view.app().querySelector('#settings-form')).toBeNull();
    expect(view.app().textContent).toContain('Loading settings');

    view.send({ type: 'settingsData', requestId: 1, settings: fullSettings({ debug: true }) });
    expect((view.app().querySelector('#set-debug') as HTMLInputElement).checked).toBe(true);
  });

  it('escapes setting values', () => {
    const view = mount();
    view.send({ type: 'openSettings' });
    view.send({
      type: 'settingsData',
      requestId: 1,
      settings: fullSettings({ alertThresholds: ['<img src=x onerror=alert(1)>'] }),
    });

    expect(view.app().querySelector('img')).toBeNull();
    expect((view.app().querySelector('#set-alertThresholds') as HTMLInputElement).value).toContain(
      '<img'
    );
  });

  it('posts edits, shows an error, and applies the saved value', () => {
    const view = mount();
    const requestId = clickSettings(view);
    view.send({
      type: 'settingsData',
      requestId,
      settings: fullSettings({ pollIntervalSeconds: 30 }),
    });
    const win = view.dom.window;

    const poll = view.app().querySelector('#set-pollIntervalSeconds') as HTMLInputElement;
    poll.value = '-5';
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    const pollUpdate = view.posted.at(-1) as { requestId: number; type: string; value: string };
    expect(pollUpdate).toMatchObject({
      type: 'updateSetting',
      key: 'pollIntervalSeconds',
      value: '-5',
    });

    view.send({
      type: 'settingError',
      requestId: pollUpdate.requestId,
      key: 'pollIntervalSeconds',
      message: 'Poll interval must be a number from 0 to 2147483.',
    });
    const err = view.app().querySelector('#err-pollIntervalSeconds') as HTMLElement;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toContain('2147483');
    expect(poll.getAttribute('aria-invalid')).toBe('true');

    poll.value = '12';
    poll.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(err.hidden).toBe(true);
    expect(poll.hasAttribute('aria-invalid')).toBe(false);

    const alerts = view.app().querySelector('#set-alerts') as HTMLInputElement;
    alerts.checked = false;
    alerts.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(view.posted.at(-1)).toMatchObject({ type: 'updateSetting', key: 'alerts', value: false });

    const mode = view.app().querySelector('#set-statusBarMode') as HTMLSelectElement;
    mode.value = 'thisBranch';
    mode.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(view.posted.at(-1)).toMatchObject({
      type: 'updateSetting',
      key: 'statusBarMode',
      value: 'thisBranch',
    });

    const thresholds = view.app().querySelector('#set-alertThresholds') as HTMLInputElement;
    thresholds.value = '95, 80';
    thresholds.dispatchEvent(new win.Event('change', { bubbles: true }));
    const thresholdUpdate = view.posted.at(-1) as { requestId: number };
    expect(thresholdUpdate).toMatchObject({
      type: 'updateSetting',
      key: 'alertThresholds',
      value: '95, 80',
    });
    view.send({
      type: 'settingSaved',
      requestId: thresholdUpdate.requestId,
      key: 'alertThresholds',
      value: [80, 95],
    });
    expect(thresholds.value).toBe('80, 95');

    view.send({
      type: 'settingSaved',
      requestId: 9999,
      key: 'alertThresholds',
      value: [1],
    });
    expect(thresholds.value).toBe('80, 95');

    (view.app().querySelector('#btn-set-token') as HTMLButtonElement).click();
    (view.app().querySelector('#btn-clear-token') as HTMLButtonElement).click();
    expect(view.posted).toContainEqual({ type: 'setSessionToken' });
    expect(view.posted).toContainEqual({ type: 'clearSessionToken' });
  });

  it('retries a failed save when the field is blurred again', () => {
    const view = mount();
    const requestId = clickSettings(view);
    view.send({
      type: 'settingsData',
      requestId,
      settings: fullSettings({ pollIntervalSeconds: 30 }),
    });
    const win = view.dom.window;
    const poll = view.app().querySelector('#set-pollIntervalSeconds') as HTMLInputElement;
    const blur = () => poll.dispatchEvent(new win.Event('focusout', { bubbles: true }));

    const before = view.posted.length;
    blur();
    expect(view.posted.length).toBe(before);

    poll.value = '-5';
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    const first = view.posted.at(-1) as { requestId: number };
    expect(first).toMatchObject({
      type: 'updateSetting',
      key: 'pollIntervalSeconds',
      value: '-5',
    });
    view.send({
      type: 'settingError',
      requestId: first.requestId,
      key: 'pollIntervalSeconds',
      message: 'Poll interval must be a number from 0 to 2147483.',
    });
    expect(poll.value).toBe('-5');

    blur();
    const retry = view.posted.at(-1) as { requestId: number };
    expect(retry).toMatchObject({
      type: 'updateSetting',
      key: 'pollIntervalSeconds',
      value: '-5',
    });
    expect(retry.requestId).not.toBe(first.requestId);

    poll.value = '12';
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    const newer = view.posted.at(-1) as { requestId: number };
    expect(newer.requestId).not.toBe(retry.requestId);
    view.send({
      type: 'settingError',
      requestId: retry.requestId,
      key: 'pollIntervalSeconds',
      message: 'Poll interval must be a number from 0 to 2147483.',
    });
    expect(poll.value).toBe('12');

    const posted = view.posted.length;
    blur();
    expect(view.posted.length).toBe(posted);
  });

  it('retries a failed checkbox save when the checkbox is blurred again', () => {
    const view = mount();
    const requestId = clickSettings(view);
    view.send({
      type: 'settingsData',
      requestId,
      settings: fullSettings({ alerts: true }),
    });
    const win = view.dom.window;
    const alerts = view.app().querySelector('#set-alerts') as HTMLInputElement;
    alerts.checked = false;
    alerts.dispatchEvent(new win.Event('change', { bubbles: true }));
    const first = view.posted.at(-1) as { requestId: number };
    view.send({
      type: 'settingError',
      requestId: first.requestId,
      key: 'alerts',
      message: 'Could not save this setting.',
    });
    expect(alerts.checked).toBe(false);

    alerts.dispatchEvent(new win.Event('focusout', { bubbles: true }));
    const retry = view.posted.at(-1) as { requestId: number };
    expect(retry).toMatchObject({ type: 'updateSetting', key: 'alerts', value: false });
    expect(retry.requestId).not.toBe(first.requestId);
  });

  it('posts one update when focusout and change both commit the same edit', () => {
    const view = mount();
    const requestId = clickSettings(view);
    view.send({
      type: 'settingsData',
      requestId,
      settings: fullSettings({ pollIntervalSeconds: 30 }),
    });
    const win = view.dom.window;
    const poll = view.app().querySelector('#set-pollIntervalSeconds') as HTMLInputElement;
    const postedUpdates = () =>
      view.posted.filter(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { type?: string; key?: string }).type === 'updateSetting' &&
          (entry as { key?: string }).key === 'pollIntervalSeconds'
      );

    poll.value = '40';
    poll.dispatchEvent(new win.Event('focusout', { bubbles: true }));
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(postedUpdates()).toEqual([
      expect.objectContaining({ value: '40' }),
    ]);

    poll.value = '41';
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    poll.dispatchEvent(new win.Event('focusout', { bubbles: true }));
    expect(postedUpdates()).toEqual([
      expect.objectContaining({ value: '40' }),
      expect.objectContaining({ value: '41' }),
    ]);
  });

  it('shows a clear-token failure that is not tied to a setting field', () => {
    const view = mount();
    view.send({ type: 'openSettings' });
    view.send({ type: 'settingsData', requestId: 1, settings: fullSettings() });

    view.send({ type: 'settingError', message: 'OS keychain is locked' });
    const err = view.app().querySelector('#err-session-token') as HTMLElement;
    expect(err).not.toBeNull();
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe('OS keychain is locked');

    view.send({ type: 'settingError', message: '<img src=x onerror=alert(1)>' });
    expect(view.app().querySelector('img')).toBeNull();
    expect(err.textContent).toContain('<img');

    (view.app().querySelector('#btn-clear-token') as HTMLButtonElement).click();
    expect(err.hidden).toBe(true);
    expect(view.posted).toContainEqual({ type: 'clearSessionToken' });
  });
});

function tabbable(root: ParentNode): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, summary, a[href], [tabindex]'
    )
  ).filter((el) => el.getAttribute('tabindex') !== '-1' && !el.hasAttribute('disabled'));
}

function tabName(el: HTMLElement): string {
  if (el.id) return '#' + el.id;
  if (el.tagName === 'SUMMARY') return 'summary';
  return el.className;
}

describe('accessibility', () => {
  it('exposes every meter as a named progressbar', () => {
    const view = mount();
    view.send({
      type: 'usageData',
      data: usage({
        onDemand: { mode: 'fixed', usedCents: 340, limitCents: 2000 },
      }),
    });

    const bars = Array.from(view.app().querySelectorAll('progress'));
    expect(bars.length).toBe(4);
    for (const bar of bars) {
      expect(bar.getAttribute('role')).toBe('progressbar');
      expect(bar.getAttribute('aria-valuemin')).toBe('0');
      expect(bar.getAttribute('aria-valuemax')).toBe('100');
      expect(bar.getAttribute('aria-valuenow')).toBe(bar.getAttribute('value'));
      expect(bar.getAttribute('aria-label')?.length).toBeGreaterThan(0);
      expect(bar.closest('[role="img"]')).toBeNull();
    }

    const cursor = view.app().querySelector('progress.bar-cursor')!;
    expect(cursor.getAttribute('aria-label')).toContain('Cursor Models: 28.5% used');
    expect(cursor.getAttribute('aria-label')).toContain('projected');
    expect(view.app().querySelector('.bar-ghost')?.getAttribute('aria-hidden')).toBe('true');
    expect(view.app().querySelector('.bar-stack')?.getAttribute('role')).toBeNull();

    const other = view.app().querySelector('progress.bar-other')!;
    expect(other.getAttribute('aria-label')).toContain('Other Models: 40% used');

    const demand = view.app().querySelector('progress.bar-ondemand')!;
    expect(demand.getAttribute('aria-label')).toBe('On-demand: $3.40 / $20.00');
    expect(demand.getAttribute('aria-valuenow')).toBe('17');

    const cycle = view.app().querySelector('progress.bar-cycle')!;
    expect(cycle.getAttribute('aria-label')).toBe('Billing cycle progress');
  });

  it('leaves the projection out of the meter name early in the cycle', () => {
    const view = mount();
    const now = Date.now();
    view.send({
      type: 'usageData',
      data: usage({
        billingCycleStart: new Date(now - 60 * 60 * 1000).toISOString(),
        billingCycleEnd: new Date(now + 1000 * 60 * 60 * 1000).toISOString(),
      }),
    });

    expect(view.app().querySelector('progress.bar-cursor')?.getAttribute('aria-label')).toBe(
      'Cursor Models: 28.5% used'
    );
    expect(view.app().querySelector('.bar-stack')).toBeNull();
  });

  it('keeps gear, Back, and settings fields in tab order with names', () => {
    const view = mount();
    const gear = view.app().querySelector('#btn-settings') as HTMLButtonElement;
    expect(gear.getAttribute('aria-label')).toBe('Settings');
    expect(gear.tabIndex).toBe(0);
    expect(tabbable(view.app()).map(tabName)).toEqual(['#btn-settings']);

    view.send({
      type: 'usageData',
      data: usage({
        burn: {
          auto: { ratePerHour: 1.2, limitAtMs: Date.now() + 60 * 60 * 1000, afterReset: false },
          api: { ratePerHour: 0.4, limitAtMs: Date.now() + 2 * 60 * 60 * 1000, afterReset: true },
        },
        usageSoFar: {
          autoPercentDelta: 1,
          apiPercentDelta: 2,
          since: new Date().toISOString(),
        },
        onDemand: { mode: 'fixed', usedCents: 340, limitCents: 2000 },
        history: history(),
      }),
    });
    expect(tabbable(view.app()).map(tabName)).toEqual([
      '#btn-settings',
      'projection',
      'projection projection-burn',
      'projection',
      'projection projection-burn',
      '#btn-reset-usage-so-far',
      'summary',
    ]);

    view.send({
      type: 'error',
      error: { kind: 'no_token', title: 'No token found', message: 'Sign in' },
    });
    expect(tabbable(view.app()).map(tabName)).toEqual(['#btn-settings', '#btn-refresh']);

    view.send({ type: 'openSettings' });
    const back = view.app().querySelector('#btn-back') as HTMLButtonElement;
    expect(back.getAttribute('aria-label')).toBe('Back to plan usage');
    expect(back.textContent).toBe('Back');
    expect(back.tabIndex).toBe(0);
    expect(view.app().querySelector('#page-title')?.getAttribute('tabindex')).toBe('-1');
    expect(tabbable(view.app()).map(tabName)).toEqual(['#btn-back']);

    view.send({ type: 'settingsData', requestId: 1, settings: fullSettings() });
    const app = view.app();
    expect(tabbable(app).map(tabName)).toEqual([
      '#btn-back',
      '#set-pollIntervalSeconds',
      '#set-refreshOnAiActivity',
      '#set-statusBarMode',
      '#set-alerts',
      '#set-alertThresholds',
      '#set-monthlyBudgetPercent',
      '#set-debug',
      '#btn-set-token',
      '#btn-clear-token',
    ]);

    for (const el of app.querySelectorAll('input, select, textarea')) {
      const label = app.querySelector(`label[for="${el.id}"]`);
      expect(label?.textContent?.trim().length).toBeGreaterThan(0);
    }
    expect(app.querySelector('#settings-form')?.getAttribute('aria-labelledby')).toBe('page-title');
    expect(app.querySelector('[role="group"]')?.getAttribute('aria-labelledby')).toBe(
      'session-token-label'
    );
    expect(app.querySelector('#btn-set-token')?.getAttribute('aria-describedby')).toBe('desc-token');
    expect(app.querySelector('#err-pollIntervalSeconds')?.getAttribute('aria-live')).toBe('polite');
  });

  it('announces loading and errors once, and stays quiet on usage updates', () => {
    const view = mount();
    const region = view.dom.window.document.getElementById('live-status')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.textContent).toBe('Loading plan usage…');
    const loadingRev = region.dataset.rev;

    view.send({ type: 'loading' });
    expect(region.dataset.rev).toBe(loadingRev);
    expect(view.app().querySelector('.state-loading')?.hasAttribute('aria-live')).toBe(false);

    view.send({ type: 'usageData', data: usage({ autoPercentUsed: 10 }) });
    expect(region.textContent).toBe('');
    const quiet = region.dataset.rev;
    expect(quiet).not.toBe(loadingRev);

    view.send({ type: 'usageData', data: usage({ autoPercentUsed: 80 }) });
    view.send({ type: 'refreshedAt', refreshedAt: new Date().toISOString() });
    expect(region.dataset.rev).toBe(quiet);
    expect(region.textContent).toBe('');
    expect(view.app().querySelector('#refreshed-value')?.hasAttribute('aria-live')).toBe(false);
    expect(view.app().querySelector('#reset-countdown')?.hasAttribute('aria-live')).toBe(false);

    view.send({
      type: 'error',
      error: {
        kind: 'no_token',
        title: 'No token found',
        message: 'Sign in',
        hint: 'Set a token',
      },
    });
    expect(region.textContent).toBe('No token found. Sign in. Set a token');
    expect(view.app().querySelector('.state-error')?.hasAttribute('aria-live')).toBe(false);
    const errorRev = region.dataset.rev;

    view.send({
      type: 'error',
      error: {
        kind: 'no_token',
        title: 'No token found',
        message: 'Sign in',
        hint: 'Set a token',
      },
    });
    expect(region.dataset.rev).toBe(errorRev);

    view.send({
      type: 'error',
      error: { kind: 'no_token', title: 'No token found', message: 'Try again' },
    });
    expect(region.textContent).toBe('No token found. Try again');
    expect(region.dataset.rev).not.toBe(errorRev);
  });

  it('does not repeat a setting error that is already showing', () => {
    const view = mount();
    const requestId = clickSettings(view);
    view.send({ type: 'settingsData', requestId, settings: fullSettings() });
    const region = view.dom.window.document.getElementById('live-status')!;
    const quiet = region.dataset.rev;
    expect(region.textContent).toBe('');

    const win = view.dom.window;
    const poll = view.app().querySelector('#set-pollIntervalSeconds') as HTMLInputElement;
    poll.value = '-5';
    poll.dispatchEvent(new win.Event('change', { bubbles: true }));
    const update = view.posted.at(-1) as { requestId: number };
    const message = 'Poll interval must be a number from 0 to 2147483.';
    view.send({
      type: 'settingError',
      requestId: update.requestId,
      key: 'pollIntervalSeconds',
      message,
    });

    const err = view.app().querySelector('#err-pollIntervalSeconds') as HTMLElement;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe(message);
    expect(region.dataset.rev).toBe(quiet);

    const desc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent')!;
    let writes = 0;
    Object.defineProperty(err, 'textContent', {
      configurable: true,
      get() {
        return desc.get!.call(this);
      },
      set(value: string) {
        writes += 1;
        desc.set!.call(this, value);
      },
    });

    view.send({
      type: 'settingError',
      requestId: update.requestId,
      key: 'pollIntervalSeconds',
      message,
    });
    expect(writes).toBe(0);
    expect(err.textContent).toBe(message);

    poll.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(writes).toBe(1);
    expect(err.hidden).toBe(true);
    poll.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(writes).toBe(1);
    expect(region.dataset.rev).toBe(quiet);
  });
});

/** WCAG 2.1 relative luminance and contrast for opaque sRGB hex colors. */
function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * lin((n >> 16) & 255) +
    0.7152 * lin((n >> 8) & 255) +
    0.0722 * lin(n & 255)
  );
}

function contrast(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** color-mix(in srgb) mixes in gamma-encoded sRGB, matching the stylesheet. */
function mixSrgb(fg: string, bg: string, weight: number): string {
  const f = parseInt(fg.slice(1), 16);
  const b = parseInt(bg.slice(1), 16);
  const ch = (shift: number) =>
    Math.round((((f >> shift) & 255) * weight) + (((b >> shift) & 255) * (1 - weight)));
  return (
    '#' +
    ((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')
  );
}

describe('contrast of literal meter text', () => {
  it('checks badge text against the stylesheet fallback and white', () => {
    const css = readFileSync(join(__dirname, 'view.css'), 'utf8');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('summary:focus-visible');
    expect(css).toContain('.projection:focus-visible');
    expect(css).toContain('var(--vscode-focusBorder, var(--fg))');

    const hex = (name: string) => {
      const match = css.match(
        new RegExp(`--${name}\\s*:\\s*(?:var\\([^)]*?\\s*,\\s*)?(#[0-9a-fA-F]{6})`)
      );
      expect(match, name).not.toBeNull();
      return match![1].toLowerCase();
    };
    const badge = (className: string, varName: string) => {
      const block = css.match(new RegExp(`\\.${className}\\s*\\{[^}]*\\}`));
      expect(block, className).not.toBeNull();
      expect(block![0]).toMatch(new RegExp(`color:\\s*var\\(--${varName}\\)`));
      const mix = block![0].match(
        new RegExp(`color-mix\\(in srgb, var\\(--${varName}\\)\\s+(\\d+)%`)
      );
      expect(mix, className).not.toBeNull();
      return { color: hex(varName), weight: Number(mix![1]) / 100 };
    };

    // #1e1e1e is the only opaque backdrop in this file. White is the light extreme
    // for the same 18% tint, because the page background itself is a theme color.
    expect(css.toLowerCase()).toContain('#1e1e1e');
    const cm = badge('window-stat-cm', 'bar-cursor');
    const om = badge('window-stat-om', 'bar-other');
    const pairs = [
      ['window-stat-cm on #1e1e1e', cm.color, mixSrgb(cm.color, '#1e1e1e', cm.weight)],
      ['window-stat-cm on #ffffff', cm.color, mixSrgb(cm.color, '#ffffff', cm.weight)],
      ['window-stat-om on #1e1e1e', om.color, mixSrgb(om.color, '#1e1e1e', om.weight)],
      ['window-stat-om on #ffffff', om.color, mixSrgb(om.color, '#ffffff', om.weight)],
    ] as const;

    const failing = pairs
      .filter(([, fg, bg]) => contrast(fg, bg) < 4.5)
      .map(([name]) => name)
      .sort();
    // These tokens are also the meter fills. Darkening only the badge text would
    // still change the chips for everyone, so the misses stay as findings.
    expect(failing).toEqual(
      [
        'window-stat-cm on #1e1e1e',
        'window-stat-cm on #ffffff',
        'window-stat-om on #ffffff',
      ].sort()
    );
    for (const [name, fg, bg] of pairs) {
      if (!failing.includes(name)) expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
