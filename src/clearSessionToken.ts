export type ClearSessionTokenResult = { ok: true } | { ok: false; message: string };

/** Message for a failed SecretStorage delete. Empty rejections still get an explanation. */
export function clearSessionTokenError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.trim()) {
    return message;
  }
  return 'Could not clear the session token.';
}

/**
 * Delete the session-token override. A rejection is returned instead of thrown
 * so the command can explain it without also opening VS Code's command-error
 * dialog, and the stored token stays in place.
 */
export async function runClearSessionToken(
  clear: () => Promise<void>
): Promise<ClearSessionTokenResult> {
  try {
    await clear();
  } catch (err) {
    return { ok: false, message: clearSessionTokenError(err) };
  }
  return { ok: true };
}

/** Failure message from a clear-token command result, if that result is a failure. */
export function failedClearMessage(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') {
    return undefined;
  }
  const record = result as { ok?: unknown; message?: unknown };
  if (record.ok !== false) {
    return undefined;
  }
  return typeof record.message === 'string' && record.message.trim()
    ? record.message
    : 'Could not clear the session token.';
}
