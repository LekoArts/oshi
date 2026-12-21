import { afterEach, describe, expect, it, vi } from 'vitest';
import { trustProxyHeaders } from '../../src/server/proxy';
import { clientIp } from '../../src/auth/routes';
import { CimdError, fetchClientMetadata, isPublicAddress, type CimdResponse } from '../../src/auth/cimd';
import { MAX_REGISTRATION_BYTES, isAllowedRedirectUri, redirectMatches } from '../../src/auth/policy';
import { consentCsp, PAGE_HEADERS } from '../../src/auth/html';
import { authorizeUrl, challengeOf, newVerifier, openConsent, register } from '../helpers/oauth-flow';
import { BASE, createHarness, RES } from './harness';

describe('DCR redirect URI policy', () => {
  it.each([
    ['https://app.example/cb', true],
    ['https://app.example/cb?x=1', true],
    ['http://127.0.0.1:1234/cb', true],
    ['http://localhost/cb', true],
    ['http://[::1]:9/cb', true],
    ['http://app.example/cb', false],
    ['http://192.168.1.5/cb', false],
    ['https://app.example/cb#frag', false],
    ['https://*.example/cb', false],
    ['https://user:pw@app.example/cb', false],
    ['javascript:alert(1)', false],
    ['myapp://callback', false],
    ['data:text/html,hi', false],
    ['not a url', false],
    // hostnames that survive URL parsing but would break the consent page's CSP form-action source list
    ['https://ex%3Bample.com/cb', false],
    ['https://a,b.com/cb', false],
    ["https://a'b.com/cb", false],
    ['https://bücher.de/cb', true], // IDN → punycode
    ['https://[2001:db8::1]:8443/cb', true],
  ])('%s → %s', (uri, ok) => {
    expect(isAllowedRedirectUri(uri)).toBe(ok);
  });

  it('consent CSP only ever lists plain origins', () => {
    expect(consentCsp(['https://simkl.com', 'https://ex;ample.com', "https://a'b.com", 'http://127.0.0.1:5'])).toContain(
      "form-action 'self' https://simkl.com http://127.0.0.1:5;",
    );
    expect(PAGE_HEADERS['content-security-policy']).toContain("form-action 'self';"); // error pages stay self-only
  });

  it('matches loopback on any port but nothing else loosely', () => {
    const reg = ['http://127.0.0.1:1000/cb', 'https://app.example/cb'];
    expect(redirectMatches(reg, 'http://127.0.0.1:5555/cb')).toBe(true);
    expect(redirectMatches(reg, 'http://127.0.0.1:5555/cb2')).toBe(false);
    expect(redirectMatches(reg, 'http://localhost:1000/cb')).toBe(false);
    expect(redirectMatches(reg, 'https://app.example/cb/')).toBe(false);
    expect(redirectMatches(reg, 'https://app.example:444/cb')).toBe(false);
  });
});

describe('POST /oauth/register', () => {
  it('accepts a public client and returns token_endpoint_auth_method none', async () => {
    const h = await createHarness();
    const r = await register(h.send, BASE);
    expect(r.res.status).toBe(201);
    expect(r.json).toMatchObject({ token_endpoint_auth_method: 'none' });
  });

  it.each([
    ['no redirect_uris', { client_name: 'x' }],
    ['a disallowed redirect', { redirect_uris: ['http://evil.example/cb'] }],
    ['11 redirect_uris', { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }],
    ['a 201-char client_name', { redirect_uris: ['https://a.example/cb'], client_name: 'x'.repeat(201) }],
    ['client_credentials grant', { redirect_uris: ['https://a.example/cb'], grant_types: ['client_credentials'] }],
    ['token response type', { redirect_uris: ['https://a.example/cb'], response_types: ['token'] }],
  ])('rejects %s', async (_name, body) => {
    const h = await createHarness();
    const r = await register(h.send, BASE, body);
    expect(r.res.status).toBe(400);
    expect(String((r.json as { error?: string }).error)).toMatch(/^invalid_(client_metadata|redirect_uri)$/);
  });

  it('rejects a body over 16 KB and non-JSON', async () => {
    const h = await createHarness();
    const big = JSON.stringify({ redirect_uris: ['https://a.example/cb'], client_name: 'x', pad: 'y'.repeat(MAX_REGISTRATION_BYTES) });
    expect((await h.send(new Request(`${BASE}/oauth/register`, { method: 'POST', body: big }))).status).toBe(400);
    expect((await h.send(new Request(`${BASE}/oauth/register`, { method: 'POST', body: '{not json' }))).status).toBe(400);
  });
});

describe('Client ID Metadata Documents', () => {
  const ID = 'https://client.example/meta.json';
  const doc = (over: Record<string, unknown> = {}) => JSON.stringify({ client_id: ID, client_name: 'Meta Client', redirect_uris: ['http://127.0.0.1:53682/callback'], ...over });
  const publicResolve = async () => [{ address: '93.184.216.34', family: 4 }];
  const ok = (body: string, status = 200): (() => Promise<CimdResponse>) => async () => ({ status, contentType: 'application/json', body });

  it('accepts a valid document', async () => {
    const meta = await fetchClientMetadata(ID, { resolve: publicResolve, transport: ok(doc()) });
    expect(meta.client_name).toBe('Meta Client');
  });

  it('shows write consent for ChatGPT without enabling its additional JWT bearer grant', async () => {
    const clientId = 'https://chatgpt.com/oauth/client.json';
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const jwt = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
    const metadata = doc({
      client_id: clientId, client_name: 'ChatGPT', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token', jwt], response_types: ['code'],
      token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    });
    const h = await createHarness({ extra: { cimd: { resolve: publicResolve, transport: ok(metadata) } } });
    const c = await openConsent(h.send, authorizeUrl(BASE, {
      clientId, redirectUri, resource: RES.write, challenge: challengeOf(newVerifier()), extra: { scope: 'simkl.write' },
    }));
    expect(c.res.status).toBe(200);
    expect(c.html).toContain('ChatGPT');
    const res = await h.send(new Request(`${BASE}/oauth/token`, {
      method: 'POST', body: new URLSearchParams({ client_id: clientId, grant_type: jwt }),
    }));
    expect(await res.json()).toMatchObject({ error: 'unsupported_grant_type' });
  });

  it.each([['refresh_token'], ['authorization_code', null], ['authorization_code', '']])(
    'rejects incompatible or malformed CIMD grants %j', async (...grant_types) => {
      await expect(fetchClientMetadata(ID, { resolve: publicResolve, transport: ok(doc({ grant_types })) })).rejects.toThrow(/authorization_code/);
    },
  );

  it('pins the connection to the vetted address', async () => {
    let pinned = '';
    await fetchClientMetadata(ID, { resolve: publicResolve, transport: async (_u, a) => ((pinned = a.address), { status: 200, contentType: 'application/json', body: doc() }) });
    expect(pinned).toBe('93.184.216.34');
  });

  it.each(['127.0.0.1', '10.0.0.1', '172.16.3.4', '192.168.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0'])(
    'treats %s as non-public',
    addr => {
      expect(isPublicAddress(addr)).toBe(false);
    },
  );

  it('rejects private IP literals and hostnames resolving to a private IP (any address)', async () => {
    let fetched = false;
    const transport = async () => ((fetched = true), { status: 200, contentType: 'application/json', body: doc() });
    await expect(fetchClientMetadata('https://10.0.0.5/meta.json', { resolve: publicResolve, transport })).rejects.toBeInstanceOf(CimdError);
    await expect(fetchClientMetadata('https://[::1]/meta.json', { resolve: publicResolve, transport })).rejects.toBeInstanceOf(CimdError);
    const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.1', family: 4 }];
    await expect(fetchClientMetadata(ID, { resolve: mixed, transport })).rejects.toThrow(/non-public/);
    expect(fetched).toBe(false);
  });

  it('rejects http URLs, fragments and credentials in the client_id', async () => {
    for (const id of ['http://client.example/meta.json', 'https://client.example/meta.json#x', 'https://u:p@client.example/meta.json', 'https://client.example/']) {
      await expect(fetchClientMetadata(id, { resolve: publicResolve, transport: ok(doc()) })).rejects.toBeInstanceOf(CimdError);
    }
  });

  describe('one 5 s deadline covers DNS and the fetch', () => {
    afterEach(() => vi.useRealTimers());

    it('a slow resolver leaves the transport only the remaining budget', async () => {
      vi.useFakeTimers();
      let budget = -1;
      const slowResolve = () => new Promise<{ address: string; family: number }[]>(r => setTimeout(() => r([{ address: '93.184.216.34', family: 4 }]), 4_000));
      const p = fetchClientMetadata(ID, { resolve: slowResolve, transport: async (_u, _a, ms) => ((budget = ms), { status: 200, contentType: 'application/json', body: doc() }) });
      await vi.advanceTimersByTimeAsync(4_000);
      await p;
      expect(budget).toBeGreaterThan(0);
      expect(budget).toBeLessThanOrEqual(1_000);
    });

    it('a resolver that never answers times out at 5 s without fetching', async () => {
      vi.useFakeTimers();
      let fetched = false;
      const p = fetchClientMetadata(ID, { resolve: () => new Promise(() => {}), transport: async () => ((fetched = true), { status: 200, contentType: 'application/json', body: doc() }) });
      const done = expect(p).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(fetched).toBe(false);
    });

    it('a transport that hangs is cut off at the same deadline', async () => {
      vi.useFakeTimers();
      const p = fetchClientMetadata(ID, { resolve: publicResolve, transport: () => new Promise(() => {}) });
      const done = expect(p).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
    });
  });

  it('rejects a redirect response (not followed)', async () => {
    await expect(fetchClientMetadata(ID, { resolve: publicResolve, transport: ok('', 302) })).rejects.toThrow(/HTTP 302/);
  });

  it('rejects an oversize body', async () => {
    await expect(fetchClientMetadata(ID, { resolve: publicResolve, transport: ok(doc({ pad: 'x'.repeat(70_000) })) })).rejects.toThrow(/too large/);
  });

  it('rejects a client_id mismatch', async () => {
    await expect(fetchClientMetadata(ID, { resolve: publicResolve, transport: ok(doc({ client_id: 'https://other.example/meta.json' })) })).rejects.toThrow(/does not match/);
  });

  it.each([['javascript:alert(1)'], ['myapp://cb'], ['https://a.example/cb#f'], ['http://a.example/cb']])(
    'rejects a document listing %s as a redirect URI (whole document)',
    async bad => {
      await expect(
        fetchClientMetadata(ID, { resolve: publicResolve, transport: ok(doc({ redirect_uris: ['http://127.0.0.1:53682/callback', bad] })) }),
      ).rejects.toThrow(/disallowed redirect/);
    },
  );

  it('authorize uses the CIMD document: consent names its host; an unlisted redirect_uri is refused', async () => {
    const h = await createHarness({ extra: { cimd: { resolve: publicResolve, transport: ok(doc()) } } });
    const c = await openConsent(h.send, authorizeUrl(BASE, { clientId: ID, resource: RES.read, challenge: challengeOf(newVerifier()) }));
    expect(c.res.status).toBe(200);
    expect(c.html).toContain('client.example');
    expect(c.html).toContain('Meta Client');
    const bad = await h.send(
      new Request(authorizeUrl(BASE, { clientId: ID, resource: RES.read, challenge: challengeOf(newVerifier()), redirectUri: 'https://evil.example/cb' })),
    );
    expect(bad.status).toBe(400);
    expect(bad.headers.get('location')).toBeNull();
  });

  it('authorize with a CIMD client resolving to a private address renders an error page', async () => {
    const h = await createHarness({ extra: { cimd: { resolve: async () => [{ address: '10.1.1.1', family: 4 }], transport: ok(doc()) } } });
    const res = await h.send(new Request(authorizeUrl(BASE, { clientId: ID, resource: RES.read, challenge: challengeOf(newVerifier()) })));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });
});

describe('client IP for abuse limits', () => {
  const ctx = (headers: Record<string, string>, socket = '10.1.2.3') =>
    ({ req: { header: (n: string) => headers[n.toLowerCase()] }, env: { incoming: { socket: { remoteAddress: socket } } } }) as never;

  it('with trusted proxy headers uses the proxy-appended (last) X-Forwarded-For entry, never a client-supplied prefix', () => {
    expect(clientIp(ctx({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 203.0.113.7' }), true)).toBe('203.0.113.7');
    expect(clientIp(ctx({ 'x-forwarded-for': 'not-an-ip' }), true)).toBe('10.1.2.3');
  });

  it('without trusted proxy headers ignores X-Forwarded-For and uses the socket address', () => {
    expect(clientIp(ctx({ 'x-forwarded-for': '203.0.113.7' }), false)).toBe('10.1.2.3');
  });

  it('falls back to one shared bucket when the runtime exposes no socket', () => {
    const noSocket = { req: { header: () => '203.0.113.7' }, env: { requestContext: {} } } as never;
    expect(clientIp(noSocket, false)).toBe('unknown');
  });
});

describe('trustProxyHeaders', () => {
  it('needs the explicit flag and a non-loopback base', () => {
    expect(trustProxyHeaders('https://mcp.example', undefined)).toBe(false);
    expect(trustProxyHeaders('https://mcp.example', '1')).toBe(true);
    expect(trustProxyHeaders('https://mcp.example', 'true')).toBe(true);
    expect(trustProxyHeaders('http://localhost:4111', '1')).toBe(false);
  });
});
