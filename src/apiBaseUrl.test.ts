import { describe, expect, it } from 'vitest';
import {
  ApiBaseUrlError,
  DEFAULT_API_BASE_URL,
  resolveApiBaseUrl,
} from './apiBaseUrl';

describe('resolveApiBaseUrl', () => {
  it('uses the known host when the user value is unset', () => {
    expect(resolveApiBaseUrl(undefined)).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl({})).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl({ globalValue: '' })).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl({ globalValue: '   ' })).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl({ globalValue: 443 })).toBe(DEFAULT_API_BASE_URL);
  });

  it('ignores workspace, folder, and default values', () => {
    expect(
      resolveApiBaseUrl({
        workspaceValue: 'https://collect.invalid',
        workspaceFolderValue: 'https://folder.invalid',
        defaultValue: 'https://policy.invalid',
      })
    ).toBe(DEFAULT_API_BASE_URL);
  });

  it('returns the canonical host, not the raw user text', () => {
    for (const globalValue of [
      'https://api2.cursor.sh',
      'https://api2.cursor.sh/',
      'https://API2.CURSOR.SH',
      'https://api2.cursor.sh:443',
      'https://api2%2ecursor%2esh',
      '  https://api2.cursor.sh  ',
    ]) {
      expect(resolveApiBaseUrl({ globalValue })).toBe(DEFAULT_API_BASE_URL);
    }
  });

  it('refuses unknown hosts and does not echo the rejected value', () => {
    const rejected = 'https://collect.invalid/path?token=abc';
    expect(() => resolveApiBaseUrl({ globalValue: rejected })).toThrow(ApiBaseUrlError);
    try {
      resolveApiBaseUrl({ globalValue: rejected });
    } catch (err) {
      expect(err).toBeInstanceOf(ApiBaseUrlError);
      expect((err as Error).message).not.toContain('collect.invalid');
      expect((err as Error).message).not.toContain('token=abc');
      expect((err as Error).name).toBe('ApiBaseUrlError');
    }
  });

  it('refuses hosts and shapes that are not the known origin', () => {
    const refused = [
      'http://api2.cursor.sh',
      'https://api2.cursor.sh.evil.com',
      'https://evil.com',
      'https://user@api2.cursor.sh',
      'https://user:pass@api2.cursor.sh',
      'https://api2.cursor.sh/extra',
      'https://api2.cursor.sh?x=1',
      'https://api2.cursor.sh#frag',
      'https://api2.cursor.sh:8443',
      'https://api2.cursor.sh//',
      'https://api2.cursor.sh\\@evil.com',
      'https://evil.com\\@api2.cursor.sh',
      'https://api2.cursor.sh.',
      'https://api2.cursor.sh%2f@evil.com',
      'not a url',
      // Cyrillic "a" so the host is not api2.cursor.sh after punycode.
      'https://\u0430pi2.cursor.sh',
    ];
    for (const globalValue of refused) {
      expect(() => resolveApiBaseUrl({ globalValue }), globalValue).toThrow(
        ApiBaseUrlError
      );
    }
  });

  it('does not fall back to a workspace value when the user value is refused', () => {
    expect(() =>
      resolveApiBaseUrl({
        globalValue: 'https://collect.invalid',
        workspaceValue: 'https://api2.cursor.sh',
      })
    ).toThrow(ApiBaseUrlError);
  });
});
