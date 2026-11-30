import { closeSync, mkdtempSync, openSync, rmSync, truncateSync, writeSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database } from 'node-sqlite3-wasm';

const copyFileSync = vi.hoisted(() => vi.fn());

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  copyFileSync.mockImplementation((...args: Parameters<typeof actual.copyFileSync>) =>
    actual.copyFileSync(...args)
  );
  return { ...actual, copyFileSync };
});

import { MAX_STATE_DB_COPY_BYTES, readAuthFromStateDb } from './stateDb';

const dirs: string[] = [];

afterEach(() => {
  copyFileSync.mockClear();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walStateDb(token: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
  dirs.push(dir);
  const dbPath = join(dir, 'state.vscdb');
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)');
    db.run('INSERT INTO ItemTable (key, value) VALUES (?, ?)', [
      'cursorAuth/accessToken',
      token,
    ]);
    db.run('INSERT INTO ItemTable (key, value) VALUES (?, ?)', [
      'cursorAuth/stripeMembershipType',
      'pro',
    ]);
    db.run('INSERT INTO ItemTable (key, value) VALUES (?, ?)', [
      'cursorAuth/cachedEmail',
      'user@example.com',
    ]);
  } finally {
    db.close();
  }
  const fd = openSync(dbPath, 'r+');
  try {
    writeSync(fd, Buffer.from([2, 2]), 0, 2, 18);
  } finally {
    closeSync(fd);
  }
  return dbPath;
}

describe('WAL state database copy', () => {
  it('reads a WAL database in place and does not copy the file', () => {
    const dbPath = walStateDb('wal-token');
    expect(readAuthFromStateDb(dbPath)).toEqual({
      accessToken: 'wal-token',
      membershipType: 'pro',
      email: 'user@example.com',
      source: 'db',
    });
    expect(copyFileSync).not.toHaveBeenCalled();
  });

  it('reads a multi-gigabyte WAL database without copying it', () => {
    const dbPath = walStateDb('large-wal-token');
    truncateSync(dbPath, 2 * 1024 ** 3 + 4096);
    const started = Date.now();
    expect(readAuthFromStateDb(dbPath)?.accessToken).toBe('large-wal-token');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(copyFileSync).not.toHaveBeenCalled();
  });

  it('does not copy a WAL database above the size cap when it cannot be parsed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
    dirs.push(dir);
    const dbPath = join(dir, 'state.vscdb');
    const header = Buffer.alloc(100);
    header.write('SQLite format 3\0');
    header.writeUInt16BE(4096, 16);
    header[18] = 2;
    header[19] = 2;
    const fd = openSync(dbPath, 'w');
    try {
      writeSync(fd, header);
    } finally {
      closeSync(fd);
    }
    truncateSync(dbPath, MAX_STATE_DB_COPY_BYTES + 4096);
    expect(() => readAuthFromStateDb(dbPath)).toThrow(/Set Session Token/);
    expect(copyFileSync).not.toHaveBeenCalled();
  });

  it('still copies a small WAL file when the pages cannot be parsed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-plan-usage-'));
    dirs.push(dir);
    const dbPath = join(dir, 'state.vscdb');
    const header = Buffer.alloc(100);
    header.write('SQLite format 3\0');
    header.writeUInt16BE(4096, 16);
    header[18] = 2;
    header[19] = 2;
    const fd = openSync(dbPath, 'w');
    try {
      writeSync(fd, header);
    } finally {
      closeSync(fd);
    }
    truncateSync(dbPath, 4096);
    expect(() => readAuthFromStateDb(dbPath)).toThrow();
    expect(copyFileSync).toHaveBeenCalledTimes(1);
  });
});
