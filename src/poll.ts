/** Hard floor between API calls (except force). Idle polls are not scheduled tighter than this. */
export const MIN_REFRESH_GAP_MS = 12_000;

/** setTimeout stores the delay in a signed 32-bit int. Larger values fire in 1 ms. */
export const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

/** Largest whole-second poll interval whose millisecond delay still fits. */
export const MAX_POLL_INTERVAL_SECONDS = Math.floor(MAX_TIMEOUT_DELAY_MS / 1000);

/** Fast poll for the two minutes after AI activity. */
export const BURST_POLL_MS = 30_000;

/** Adaptive idle poll once the burst window has passed. */
export const IDLE_POLL_MS = 3 * 60 * 1000;

/** Configured idle intervals below the API refresh gap are raised to it. */
const MIN_CONFIGURED_IDLE_SECONDS = MIN_REFRESH_GAP_MS / 1000;

/**
 * Poll interval the settings page shows and the poller schedules.
 * Negative and non-finite values are the adaptive default, 0.
 */
export function appliedPollIntervalSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return value === 0 ? 0 : value;
}

/**
 * Milliseconds until the next poll, or undefined when the timer should stay disarmed.
 * A configured value of 0, and any negative or non-finite value, keeps the adaptive schedule.
 * Any other positive value overrides the idle interval, but not below the refresh gap.
 * Delays above the signed 32-bit limit are capped so setTimeout waits instead of firing in 1 ms.
 */
export function pollDelayMs(input: {
  configuredSeconds: unknown;
  windowFocused: boolean;
  inBurst: boolean;
}): number | undefined {
  const configured = appliedPollIntervalSeconds(input.configuredSeconds);
  if (!input.windowFocused) {
    return undefined;
  }
  if (input.inBurst) {
    return BURST_POLL_MS;
  }
  const delay =
    configured > 0
      ? Math.max(MIN_CONFIGURED_IDLE_SECONDS, configured) * 1000
      : IDLE_POLL_MS;
  return clampTimeoutDelay(delay);
}

function clampTimeoutDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms > MAX_TIMEOUT_DELAY_MS) {
    return MAX_TIMEOUT_DELAY_MS;
  }
  return ms;
}
