import { spawn, spawnSync } from 'child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  truncateSync,
  writeSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from 'node-sqlite3-wasm';
import { readItemStrings } from './sqlitePages';

const hasNativeSqlite3 =
  spawnSync('sqlite3', ['-version'], { encoding: 'utf8' }).status === 0;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * One transaction. Each autocommit insert fsyncs the file, and hundreds of
 * those exceed Vitest's 5s limit on the Windows CI runner.
 */
function insertRows(db: Database, rows: Array<[string, string]>): void {
  db.exec('BEGIN');
  for (const [key, value] of rows) {
    db.run('INSERT INTO ItemTable (key, value) VALUES (?, ?)', [key, value]);
  }
  db.exec('COMMIT');
}

function wasmDb(rows: Array<[string, string]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
  dirs.push(dir);
  const dbPath = join(dir, 'state.vscdb');
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)');
    insertRows(db, rows);
  } finally {
    db.close();
  }
  return dbPath;
}

describe('readItemStrings', () => {
  it('reads ItemTable values, including ones past interior pages', () => {
    const rows: Array<[string, string]> = [
      ['cursorAuth/accessToken', 'tok'],
      ['cursorAuth/cachedEmail', 'user@example.com'],
    ];
    for (let i = 0; i < 800; i++) {
      rows.push([`pad/${String(i).padStart(4, '0')}`, `v${i}`]);
    }
    rows.push(['cursorAuth/stripeMembershipType', 'pro']);
    const dbPath = wasmDb(rows);

    const got = readItemStrings(dbPath, [
      'cursorAuth/accessToken',
      'cursorAuth/stripeMembershipType',
      'cursorAuth/cachedEmail',
      'pad/0000',
      'pad/0400',
      'pad/0799',
      'missing',
    ]);
    expect(got.get('cursorAuth/accessToken')).toBe('tok');
    expect(got.get('cursorAuth/stripeMembershipType')).toBe('pro');
    expect(got.get('cursorAuth/cachedEmail')).toBe('user@example.com');
    expect(got.get('pad/0000')).toBe('v0');
    expect(got.get('pad/0400')).toBe('v400');
    expect(got.get('pad/0799')).toBe('v799');
    expect(got.get('missing')).toBeUndefined();
  });

  it('reads a value that spills onto overflow pages', () => {
    const big = `token-${'x'.repeat(20_000)}`;
    const dbPath = wasmDb([['cursorAuth/accessToken', big]]);
    expect(readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')).toBe(
      big
    );
  });

  it('scans ItemTable when it has no index', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
    dirs.push(dir);
    const dbPath = join(dir, 'state.vscdb');
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE ItemTable (key TEXT, value BLOB)');
      const rows: Array<[string, string]> = [['cursorAuth/accessToken', 'no-index-token']];
      for (let i = 0; i < 400; i++) {
        rows.push([`pad/${i}`, 'x']);
      }
      insertRows(db, rows);
    } finally {
      db.close();
    }
    expect(readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')).toBe(
      'no-index-token'
    );
  });

  it('reads a BLOB value as UTF-8', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
    dirs.push(dir);
    const dbPath = join(dir, 'state.vscdb');
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)');
      db.run('INSERT INTO ItemTable (key, value) VALUES (?, ?)', [
        'cursorAuth/accessToken',
        Buffer.from('blob-token', 'utf8'),
      ]);
    } finally {
      db.close();
    }
    expect(readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')).toBe(
      'blob-token'
    );
  });

  it('reads a WAL-stamped file from the main pages and does not rewrite the header', () => {
    const dbPath = wasmDb([['cursorAuth/accessToken', 'stamped']]);
    const fd = openSync(dbPath, 'r+');
    try {
      writeSync(fd, Buffer.from([2, 2]), 0, 2, 18);
    } finally {
      closeSync(fd);
    }
    expect(readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')).toBe(
      'stamped'
    );
    const header = Buffer.alloc(20);
    const readFd = openSync(dbPath, 'r');
    try {
      readSync(readFd, header, 0, 20, 0);
      expect([header[18], header[19]]).toEqual([2, 2]);
    } finally {
      closeSync(readFd);
    }
  });

  it('reads a sparse multi-gigabyte file from the first pages', () => {
    const dbPath = wasmDb([['cursorAuth/accessToken', 'sparse-token']]);
    truncateSync(dbPath, 2 * 1024 ** 3 + 4096);
    const started = Date.now();
    expect(readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')).toBe(
      'sparse-token'
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it.skipIf(!hasNativeSqlite3)(
    'reads a token that exists only in the WAL sidecar',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
      dirs.push(dir);
      const dbPath = join(dir, 'state.vscdb');
      const proc = spawn('sqlite3', [dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      try {
        proc.stdin.write(
          [
            'PRAGMA journal_mode=WAL;',
            'PRAGMA wal_autocheckpoint=0;',
            'CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB);',
            "INSERT INTO ItemTable (key, value) VALUES ('cursorAuth/accessToken', 'from-wal-only');",
          ].join('\n') + '\n'
        );
        const deadline = Date.now() + 2000;
        const walPath = `${dbPath}-wal`;
        while (Date.now() < deadline) {
          if (
            existsSync(walPath) &&
            readFileSync(walPath).includes('from-wal-only') &&
            existsSync(dbPath) &&
            !readFileSync(dbPath).includes('from-wal-only')
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(readFileSync(dbPath).includes('from-wal-only')).toBe(false);
        expect(
          readItemStrings(dbPath, ['cursorAuth/accessToken']).get('cursorAuth/accessToken')
        ).toBe('from-wal-only');
      } finally {
        // sqlite3 still has the database, WAL, and shm open. kill() only
        // requests termination; Windows refuses to delete those files until
        // the process has exited and dropped the handles. A clean quit would
        // checkpoint the WAL and hide the token this test just read.
        proc.kill();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('sqlite3 did not exit; the temp database is still locked'));
          }, 5000);
          const finish = () => {
            clearTimeout(timer);
            resolve();
          };
          if (proc.exitCode !== null || proc.signalCode !== null) {
            finish();
            return;
          }
          proc.once('exit', finish);
        });
      }
    }
  );
});
