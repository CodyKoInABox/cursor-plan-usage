/** Fast poll for the two minutes after AI activity. */
export const BURST_POLL_MS = 30_000;

/** Adaptive idle poll once the burst window has passed. */
export const IDLE_POLL_MS = 3 * 60 * 1000;

/** Configured idle intervals below this many seconds are raised to it. */
const MIN_CONFIGURED_IDLE_SECONDS = 30;

/**
 * Milliseconds until the next poll, or undefined when the timer should stay disarmed.
 * A configured value of 0 keeps the adaptive schedule. A negative value does not poll.
 */
export function pollDelayMs(input: {
  configuredSeconds: number;
  windowFocused: boolean;
  inBurst: boolean;
}): number | undefined {
  const configured = input.configuredSeconds;
  if (configured < 0) {
    return undefined;
  }
  if (!input.windowFocused) {
    return undefined;
  }
  if (input.inBurst) {
    return BURST_POLL_MS;
  }
  if (configured > 0) {
    return Math.max(MIN_CONFIGURED_IDLE_SECONDS, configured) * 1000;
  }
  return IDLE_POLL_MS;
}
