import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedactingLogger, redact, redactString } from '../../src/server/redact';

const SECRETS = {
  authorization: 'Bearer abc.def.ghi',
  cookie: 'sid=cookie-secret',
  client_secret: 'client-secret-value',
  code: 'auth-code-value',
  code_verifier: 'verifier-value',
  state: 'state-value',
  refresh_token: 'refresh-value',
  access_token: 'access-value',
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('redact', () => {
  it('masks every secret field, including nested and differently cased keys', () => {
    const out = JSON.stringify(redact({ ...SECRETS, nested: { Authorization: 'Bearer x', 'Set-Cookie': 'a=b' }, ok: 1 }));
    for (const value of Object.values(SECRETS)) expect(out).not.toContain(value);
    expect(out).not.toContain('Bearer x');
    expect(out).not.toContain('a=b');
    expect(out).toContain('"ok":1');
  });

  it('scrubs secret query params and the whole query of /oauth/* URLs', () => {
    const url =
      'https://x.test/cb?code=auth-code-value&state=state-value&client_secret=client-secret-value&code_verifier=verifier-value&refresh_token=refresh-value&access_token=access-value&keep=1';
    const out = redactString(url);
    for (const value of Object.values(SECRETS)) expect(out).not.toContain(value);
    expect(out).toContain('keep=1');
    expect(redactString('GET /oauth/authorize?client_id=c&redirect_uri=r')).toBe('GET /oauth/authorize?[REDACTED]');
  });

  it.each(['SIMKL_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY', 'MCP_REQUEST_STATE_KEY'])(
    'scrubs bearer tokens and the %s value inside free text and errors',
    name => {
      vi.stubEnv(name, 'server-secret-0123456789');
      expect(redactString('header Bearer abc.def and server-secret-0123456789')).not.toMatch(/abc\.def|server-secret/);
      const err = redact(new Error('failed with server-secret-0123456789')) as Error;
      expect(err.message).not.toContain('server-secret');
    },
  );

  it('RedactingLogger never prints secrets', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    new RedactingLogger({ level: 'info' }).info('callback /oauth/simkl/callback?code=auth-code-value', SECRETS);
    const printed = JSON.stringify([...spy.mock.calls, ...log.mock.calls]);
    expect(printed.length).toBeGreaterThan(2);
    for (const value of Object.values(SECRETS)) expect(printed).not.toContain(value);
  });
});
