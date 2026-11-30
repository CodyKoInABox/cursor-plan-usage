export const DEFAULT_API_BASE_URL = 'https://api2.cursor.sh';

const CANONICAL_HREF = 'https://api2.cursor.sh/';

/** Thrown before a request is built, so the session token is not attached. */
export class ApiBaseUrlError extends Error {
  constructor() {
    super(
      'cursorPlanUsage.apiBaseUrl must be https://api2.cursor.sh. Other hosts are refused so the session token is not sent to them.'
    );
    this.name = 'ApiBaseUrlError';
  }
}

/**
 * `inspect('apiBaseUrl')` shape. Only `globalValue` is read. That field is
 * the user value, or the application value when the user value is unset.
 * Workspace, folder, and default values stay on the object so callers can
 * pass `inspect()` through, and are ignored.
 */
export interface ApiBaseUrlInspection {
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
  defaultValue?: unknown;
}

/**
 * Origin for dashboard calls that send the session token.
 *
 * A workspace must not be able to choose the host. Anything other than
 * https://api2.cursor.sh is refused. The return value is that constant,
 * never the raw setting text.
 */
export function resolveApiBaseUrl(
  inspected: ApiBaseUrlInspection | undefined
): string {
  const configured = configuredGlobalValue(inspected?.globalValue);
  if (configured === undefined) {
    return DEFAULT_API_BASE_URL;
  }
  if (!isCanonicalApiBaseUrl(configured)) {
    throw new ApiBaseUrlError();
  }
  return DEFAULT_API_BASE_URL;
}

function configuredGlobalValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isCanonicalApiBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.username === '' && url.password === '' && url.href === CANONICAL_HREF;
}
