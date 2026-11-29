import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'fs';
import * as fs from 'fs';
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

import { readAuthFromStateDb } from './stateDb';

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
});
