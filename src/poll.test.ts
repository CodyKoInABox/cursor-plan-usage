import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BURST_POLL_MS,
  IDLE_POLL_MS,
  MAX_POLL_INTERVAL_SECONDS,
  MAX_TIMEOUT_DELAY_MS,
  pollDelayMs,
} from './poll';

function delay(
  configuredSeconds: number,
  extra: Partial<Parameters<typeof pollDelayMs>[0]> = {}
) {
  return pollDelayMs({
    configuredSeconds,
    windowFocused: true,
    inBurst: false,
    ...extra,
  });
}

describe('pollDelayMs', () => {
  it('uses the adaptive idle interval when the setting is 0', () => {
    expect(delay(0)).toBe(IDLE_POLL_MS);
  });

  it('keeps the 30 second burst even when an idle interval is configured', () => {
    expect(delay(0, { inBurst: true })).toBe(BURST_POLL_MS);
    expect(delay(120, { inBurst: true })).toBe(BURST_POLL_MS);
  });

  it('does not schedule a poll while the window is unfocused or the interval is negative', () => {
    expect(delay(60, { windowFocused: false })).toBeUndefined();
    expect(delay(-1)).toBeUndefined();
    expect(delay(-1, { inBurst: true })).toBeUndefined();
  });

  it('uses a configured idle interval of 30 seconds or more', () => {
    expect(delay(30)).toBe(30_000);
    expect(delay(45)).toBe(45_000);
  });

  it('raises a shorter configured idle interval to 30 seconds', () => {
    expect(delay(1)).toBe(30_000);
    expect(delay(12.5)).toBe(30_000);
    expect(delay(29)).toBe(30_000);
  });

  it('caps a delay that does not fit in a signed 32-bit timer', () => {
    expect(MAX_POLL_INTERVAL_SECONDS * 1000).toBeLessThanOrEqual(MAX_TIMEOUT_DELAY_MS);
    expect(delay(MAX_POLL_INTERVAL_SECONDS)).toBe(MAX_POLL_INTERVAL_SECONDS * 1000);
    expect(delay(MAX_POLL_INTERVAL_SECONDS + 1)).toBe(MAX_TIMEOUT_DELAY_MS);
    expect(delay(2147483.9)).toBe(MAX_TIMEOUT_DELAY_MS);
    expect(delay(Number.MAX_VALUE)).toBe(MAX_TIMEOUT_DELAY_MS);
    expect(delay(Number.POSITIVE_INFINITY)).toBe(MAX_TIMEOUT_DELAY_MS);
  });

  it('declares the same poll interval maximum as package.json', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as {
      contributes: {
        configuration: {
          properties: {
            'cursorPlanUsage.pollIntervalSeconds': {
              minimum: number;
              maximum: number;
              description: string;
            };
          };
        };
      };
    };
    const prop = pkg.contributes.configuration.properties['cursorPlanUsage.pollIntervalSeconds'];
    expect(prop.minimum).toBe(0);
    expect(prop.maximum).toBe(MAX_POLL_INTERVAL_SECONDS);
    expect(prop.description).toContain(String(MAX_POLL_INTERVAL_SECONDS));
  });
});
