import {
  closeSync,
  constants,
  copyFileSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from 'node-sqlite3-wasm';
import { TokenError } from './errors';
import {
  defaultUnsealOptions,
  isSealed,
  unsealToken,
  type UnsealOptions,
} from './safeStorage';
import { readItemStrings, SqliteReadError } from './sqlitePages';
import type { AuthResult } from './types';

/**
 * Largest state.vscdb that may be copied when it cannot be read in place.
 * A multi-gigabyte WAL file must not be copyFileSync'd on the extension host.
 */
export const MAX_STATE_DB_COPY_BYTES = 32 * 1024 * 1024;

const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken';
const MEMBERSHIP_KEY = 'cursorAuth/stripeMembershipType';
const EMAIL_KEY = 'cursorAuth/cachedEmail';

/** SQLite header: write/read format version. 2 = WAL. */
const WAL_FORMAT_VERSION = 2;
const ROLLBACK_FORMAT_VERSION = 1;

function sqliteText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return new TextDecoder('utf-8').decode(value);
  }
  return undefined;
}

function readTextItem(db: Database, key: string): string | undefined {
  const row = db.get('SELECT value FROM ItemTable WHERE key = ?', key);
  if (!row || !('value' in row)) {
    return undefined;
  }
  return sqliteText(row.value);
}

function authFromValues(
  read: (key: string) => string | undefined,
  unseal: UnsealOptions
): AuthResult | undefined {
  const sealedOrPlain = read(ACCESS_TOKEN_KEY);
  if (!sealedOrPlain) {
    return undefined;
  }
  // Decrypt right after the row is read. The plaintext stays in memory only.
  const accessToken = unsealToken(sealedOrPlain, unseal);
  const sealed = isSealed(sealedOrPlain) ? { sealed: true } : {};
  return {
    accessToken,
    ...sealed,
    membershipType: read(MEMBERSHIP_KEY),
    email: read(EMAIL_KEY),
    source: 'db',
  };
}

/**
 * `unseal` must describe the ORIGINAL state.vscdb, not a temp copy: the Windows
 * decryption key lives in Cursor's Local State, found relative to that path.
 */
function queryAuth(dbPath: string, unseal: UnsealOptions): AuthResult | undefined {
  const db = new Database(dbPath, { readOnly: true });
  try {
    return authFromValues((key) => readTextItem(db, key), unseal);
  } finally {
    db.close();
  }
}

function queryAuthFromPages(dbPath: string, unseal: UnsealOptions): AuthResult | undefined {
  const values = readItemStrings(dbPath, [ACCESS_TOKEN_KEY, MEMBERSHIP_KEY, EMAIL_KEY]);
  return authFromValues((key) => values.get(key), unseal);
}

function isOpenFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unable to open database file|Could not open the database|SQLITE_CANTOPEN|database is locked|SQLITE_BUSY/i.test(
    msg
  );
}

/** True when the SQLite header says WAL. Never writes the source file. */
function fileUsesWal(dbPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.alloc(20);
    const n = readSync(fd, header, 0, 20, 0);
    if (n < 20) {
      return false;
    }
    return header[18] === WAL_FORMAT_VERSION || header[19] === WAL_FORMAT_VERSION;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * WASM SQLite is built without WAL/shared-memory, so a WAL-mode file cannot be
 * opened at all. Rewrite the format-version bytes on a copy only.
 */
function disableWalHeader(dbPath: string): void {
  const fd = openSync(dbPath, 'r+');
  try {
    const header = Buffer.alloc(20);
    const n = readSync(fd, header, 0, 20, 0);
    if (n < 20) {
      return;
    }
    if (
      header[18] !== WAL_FORMAT_VERSION &&
      header[19] !== WAL_FORMAT_VERSION
    ) {
      return;
    }
    header[18] = ROLLBACK_FORMAT_VERSION;
    header[19] = ROLLBACK_FORMAT_VERSION;
    writeSync(fd, header, 18, 2, 18);
  } finally {
    closeSync(fd);
  }
}

function queryAuthFromCopy(
  dbPath: string,
  unseal: UnsealOptions
): AuthResult | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
  const tmpPath = join(dir, 'state.vscdb');
  try {
    copyFileSync(dbPath, tmpPath, constants.COPYFILE_FICLONE);
    disableWalHeader(tmpPath);
    return queryAuth(tmpPath, unseal);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refuseLargeCopy(): never {
  throw new TokenError(
    'token-read',
    'Cursor’s state database is too large to copy, and it could not be read in place. Run “Plan Usage: Set Session Token”. That command does not read the database.'
  );
}

/**
 * Read Cursor auth keys from `state.vscdb`.
 *
 * A rollback-journal file is opened in place. A WAL file is read in place
 * too: the three auth keys are looked up from the pages on disk, including
 * a WAL sidecar when it has one, and the file is not copied. Copying is only
 * a fallback for a small file that could not be parsed, and never for a
 * multi-gigabyte database. The live Cursor database is never modified.
 */
export function readAuthFromStateDb(
  dbPath: string,
  unseal: UnsealOptions = defaultUnsealOptions(dbPath)
): AuthResult | undefined {
  if (!fileUsesWal(dbPath)) {
    try {
      return queryAuth(dbPath, unseal);
    } catch (err) {
      if (!isOpenFailure(err)) {
        throw err;
      }
    }
  } else {
    try {
      return queryAuthFromPages(dbPath, unseal);
    } catch (err) {
      if (!(err instanceof SqliteReadError)) {
        throw err;
      }
    }
  }
  if (statSync(dbPath).size > MAX_STATE_DB_COPY_BYTES) {
    refuseLargeCopy();
  }
  return queryAuthFromCopy(dbPath, unseal);
}
