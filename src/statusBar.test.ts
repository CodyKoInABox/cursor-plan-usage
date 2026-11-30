import { describe, expect, it } from 'vitest';
import { statusBarModel } from './statusBar';
import type { UsageSnapshot } from './types';

const END = Date.UTC(2026, 10, 1, 13, 0, 0);

function snapshot(): UsageSnapshot {
  return {
    planName: 'Pro',
    autoPercentUsed: 10,
    apiPercentUsed: 20,
    billingCycleEnd: END,
    refreshedAt: '2026-11-01T12:00:00.000Z',
  };
}

describe('statusBarModel', () => {
  it('keeps the chip text and moves the reset countdown as time passes', () => {
    const atNoon = statusBarModel(snapshot(), 'absolute', Date.UTC(2026, 10, 1, 12, 0, 0));
    const halfHour = statusBarModel(snapshot(), 'absolute', Date.UTC(2026, 10, 1, 12, 30, 0));

    expect(atNoon.text).toBe('$(dashboard) CM 10% · OM 20%');
    expect(halfHour.text).toBe(atNoon.text);
    expect(atNoon.tooltip).toContain('resets in 1h 0m');
    expect(halfHour.tooltip).toContain('resets in 30m');
    expect(atNoon.key).not.toBe(halfHour.key);
  });

  it('uses the same key while the countdown label is unchanged', () => {
    const a = statusBarModel(snapshot(), 'absolute', Date.UTC(2026, 10, 1, 12, 0, 10));
    const b = statusBarModel(snapshot(), 'absolute', Date.UTC(2026, 10, 1, 12, 0, 40));

    expect(a.tooltip).toContain('resets in 59m');
    expect(a.key).toBe(b.key);
  });
});
