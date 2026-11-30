import { describe, expect, it, vi } from 'vitest';
import {
  clearSessionTokenError,
  failedClearMessage,
  runClearSessionToken,
} from './clearSessionToken';

describe('runClearSessionToken', () => {
  it('returns ok when the secret delete succeeds', async () => {
    const clear = vi.fn(async () => undefined);
    await expect(runClearSessionToken(clear)).resolves.toEqual({ ok: true });
    expect(clear).toHaveBeenCalledOnce();
  });

  it('returns the delete error and does not treat it as success', async () => {
    const clear = vi.fn(async () => {
      throw new Error('OS keychain is locked');
    });

    await expect(runClearSessionToken(clear)).resolves.toEqual({
      ok: false,
      message: 'OS keychain is locked',
    });
  });

  it('explains a non-Error rejection', async () => {
    await expect(
      runClearSessionToken(async () => {
        throw 'storage unavailable';
      })
    ).resolves.toEqual({ ok: false, message: 'storage unavailable' });
  });

  it('explains an empty rejection', () => {
    expect(clearSessionTokenError(new Error('   '))).toBe(
      'Could not clear the session token.'
    );
    expect(clearSessionTokenError('')).toBe('Could not clear the session token.');
  });
});

describe('failedClearMessage', () => {
  it('reads a failed command result', () => {
    expect(failedClearMessage({ ok: false, message: 'keychain locked' })).toBe(
      'keychain locked'
    );
  });

  it('ignores success and unrelated values', () => {
    expect(failedClearMessage({ ok: true })).toBeUndefined();
    expect(failedClearMessage(undefined)).toBeUndefined();
    expect(failedClearMessage(null)).toBeUndefined();
    expect(failedClearMessage('nope')).toBeUndefined();
  });

  it('fills in a fallback when the failure has no message', () => {
    expect(failedClearMessage({ ok: false })).toBe('Could not clear the session token.');
    expect(failedClearMessage({ ok: false, message: '  ' })).toBe(
      'Could not clear the session token.'
    );
  });
});
