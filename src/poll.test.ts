import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BURST_POLL_MS,
  IDLE_POLL_MS,
  MAX_POLL_INTERVAL_SECONDS,
  MAX_TIMEOUT_DELAY_MS,
  MIN_REFRESH_GAP_MS,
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

  it('uses a configured idle interval down to the 12 second refresh gap', () => {
    expect(delay(0.5)).toBe(MIN_REFRESH_GAP_MS);
    expect(delay(1)).toBe(MIN_REFRESH_GAP_MS);
    expect(delay(11)).toBe(MIN_REFRESH_GAP_MS);
    expect(delay(11.9)).toBe(MIN_REFRESH_GAP_MS);
    expect(delay(12)).toBe(MIN_REFRESH_GAP_MS);
    expect(delay(12.5)).toBe(12_500);
    expect(delay(29)).toBe(29_000);
    expect(delay(30)).toBe(30_000);
    expect(delay(45)).toBe(45_000);
    expect(delay(10, { inBurst: true })).toBe(BURST_POLL_MS);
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
    expect(prop.description).toContain('12 seconds');
  });

  it('documents the 12 second idle floor in the README', () => {
    const readme = readFileSync(join(__dirname, '../README.md'), 'utf8');
    expect(readme).toContain('pollIntervalSeconds');
    expect(readme).toContain('12 seconds');
  });
});
