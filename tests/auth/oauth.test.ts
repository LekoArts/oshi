import { beforeEach, describe, expect, it } from 'vitest';
import { AUTH_CODE_TTL_MS, REFRESH_REUSE_GRACE_MS } from '../../src/auth/server';
import {
  authorizeUrl,
  challengeOf,
  fullFlow,
  newVerifier,
  openConsent,
  REDIRECT_URI,
  register,
  simklCallback,
  submitConsent,
  tokenRequest,
} from '../helpers/oauth-flow';
import { BASE, createHarness, fileDb, RES, type Harness } from './harness';

let t = 1_800_000_000_000;
const now = () => t;
let h: Harness;

beforeEach(async () => {
  t = 1_800_000_000_000;
  h = await createHarness({ now });
});

const count = async (sql: string, args: (string | number)[] = []) => Number((await h.db.execute({ sql, args })).rows[0]![0]);

/** Runs up to the Simkl callback (consent approved) and returns what the callback needs. */
async function toCallback(resource = RES.read) {
  const clientId = (await register(h.send, BASE)).json.client_id!;
  const verifier = newVerifier();
  const consent = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource, challenge: challengeOf(verifier) }));
  const approved = await submitConsent(h.send, BASE, consent);
  const state = new URL(approved.headers.get('location')!).searchParams.get('state')!;
  return { clientId, verifier, consent, approved, state };
}

describe('authorization server metadata', () => {
  it('advertises S256, public clients, CIMD and the endpoints under PUBLIC_BASE_URL', async () => {
    const m = (await (await h.send(new Request(`${BASE}/.well-known/oauth-authorization-server`))).json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
    });
  });
});

describe('full flow', () => {
  it.each([
    ['read', RES.read, 'read-77', 'simkl.read', 'media:read'],
    ['write', RES.write, 'write-77', 'simkl.write', 'media:write'],
    ['write-unconfirmed', RES.unconfirmed, 'write-77', 'simkl.write', 'media:write'],
  ])('%s: register → authorize → consent → callback → token', async (_mode, resource, simklCode, scope, simklScope) => {
    const f = await fullFlow(h.send, BASE, { resource, simklCode });
    expect(f.consent.res.status).toBe(200);
    expect(f.consent.html).toContain('Test Client');
    const up = new URL(f.approved.headers.get('location')!);
    expect(up.origin + up.pathname).toBe('https://simkl.com/oauth2/authorize');
    expect(up.searchParams.get('code_challenge_method')).toBe('S256');
    expect(up.searchParams.get('scope')).toContain(simklScope);
    expect(up.searchParams.get('redirect_uri')).toBe(`${BASE}/oauth/simkl/callback`);
    expect(f.back.origin + f.back.pathname).toBe(REDIRECT_URI);
    expect(f.back.searchParams.get('state')).toBe('client-state-1');
    expect(f.token.res.status).toBe(200);
    expect(f.token.res.headers.get('cache-control')).toBe('no-store');
    expect(f.token.json).toMatchObject({ token_type: 'Bearer', scope });
    const principal = await h.server.authenticate(f.token.json.access_token, resource);
    expect(principal).toMatchObject({ simklUserId: 77, scope, resource, clientId: f.clientId });
  });

  it('shows the unconfirmed-writes warning only for the unconfirmed resource', async () => {
    const clientId = (await register(h.send, BASE)).json.client_id!;
    const c = (r: string) => openConsent(h.send, authorizeUrl(BASE, { clientId, resource: r, challenge: challengeOf(newVerifier()) }));
    expect((await c(RES.unconfirmed)).html).toMatch(/without a confirmation from this server/i);
    expect((await c(RES.write)).html).not.toMatch(/without a confirmation from this server/i);
  });

  it('error pages carry the strict page headers (no form targets) and never reflect the request', async () => {
    const url = authorizeUrl(BASE, { clientId: 'unknown-<b>x</b>', resource: RES.read, challenge: challengeOf(newVerifier()) });
    const res = await h.send(new Request(url));
    const body = await res.text();
    expect(res.status).toBe(400);
    expect(body).toContain('Unknown app');
    expect(body).not.toContain('<b>x</b>');
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('escapes client-supplied strings on the consent page and sets framing/CSP headers', async () => {
    const clientId = (await register(h.send, BASE, { redirect_uris: [REDIRECT_URI], client_name: '<script>alert(1)</script>' })).json.client_id!;
    const c = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource: RES.read, challenge: challengeOf(newVerifier()) }));
    expect(c.html).not.toContain('<script>alert(1)</script>');
    expect(c.html).toContain('&lt;script&gt;');
    expect(c.res.headers.get('content-security-policy')).toContain("default-src 'none'");
    // Browsers enforce form-action on the redirect after submit: approve goes to Simkl, deny to the client.
    expect(c.res.headers.get('content-security-policy')).toContain(`form-action 'self' https://simkl.com ${new URL(REDIRECT_URI).origin};`);
    expect(c.res.headers.get('x-frame-options')).toBe('DENY');
    expect(c.res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(c.html).toMatch(/unverified, dynamically registered/i);
  });
});

describe('authorize validation', () => {
  let clientId: string;
  beforeEach(async () => {
    clientId = (await register(h.send, BASE)).json.client_id!;
  });
  const go = (p: Partial<Parameters<typeof authorizeUrl>[1]>) =>
    h.send(new Request(authorizeUrl(BASE, { clientId, resource: RES.read, challenge: challengeOf(newVerifier()), ...p })));

  it('renders an error page (no redirect) for an unknown client or unregistered redirect_uri', async () => {
    for (const res of [await go({ clientId: 'nope' }), await go({ redirectUri: 'http://127.0.0.1:1/other' }), await go({ redirectUri: 'https://evil.example/cb' })]) {
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('rejects a resource that is not one of the MCP URLs, and plain PKCE', async () => {
    for (const res of [await go({ resource: 'https://evil.example/mcp' }), await go({ extra: { code_challenge_method: 'plain' } })]) {
      expect([302, 303, 400]).toContain(res.status);
      if (res.status !== 400) expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBeTruthy();
      expect(await count('SELECT COUNT(*) FROM auth_requests')).toBe(0);
    }
  });

  it('rejects write resources when ENABLED_MODES=read', async () => {
    h = await createHarness({ now, enabledModes: ['read'] });
    const id = (await register(h.send, BASE)).json.client_id!;
    const res = await h.send(new Request(authorizeUrl(BASE, { clientId: id, resource: RES.write, challenge: challengeOf(newVerifier()) })));
    expect(res.status).not.toBe(200);
    expect(await count('SELECT COUNT(*) FROM auth_requests')).toBe(0);
  });

  it('accepts a loopback redirect on another port (RFC 8252)', async () => {
    const res = await go({ redirectUri: 'http://127.0.0.1:61000/callback' });
    expect(res.status).toBe(200);
  });
});

describe('consent', () => {
  let clientId: string;
  let consent: Awaited<ReturnType<typeof openConsent>>;
  beforeEach(async () => {
    clientId = (await register(h.send, BASE)).json.client_id!;
    consent = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource: RES.read, challenge: challengeOf(newVerifier()) }));
  });

  it('rejects a missing or wrong CSRF token', async () => {
    for (const csrf of ['', 'wrong-csrf-token']) {
      const res = await submitConsent(h.send, BASE, { ...consent, csrf });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(await count("SELECT COUNT(*) FROM auth_requests WHERE status = 'pending'")).toBe(1);
  });

  it('rejects a missing or foreign browser cookie', async () => {
    const other = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource: RES.read, challenge: challengeOf(newVerifier()) }));
    expect(other.cookie).not.toBe(consent.cookie);
    for (const cookie of ['', other.cookie]) {
      const res = await submitConsent(h.send, BASE, { ...consent, cookie });
      expect(res.status).toBe(400);
    }
    expect(await count("SELECT COUNT(*) FROM auth_requests WHERE status = 'consented'")).toBe(0);
  });

  it('sets an HttpOnly SameSite=Lax binding cookie on loopback http', () => {
    const raw = consent.res.headers.get('set-cookie')!;
    expect(raw).toMatch(/^simkl_auth=/);
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/SameSite=Lax/i);
  });

  it('deny redirects to the client with access_denied and its state', async () => {
    const res = await submitConsent(h.send, BASE, { ...consent, decision: 'deny' });
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT_URI);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('client-state-1');
  });

  it('cannot be approved twice', async () => {
    expect((await submitConsent(h.send, BASE, consent)).status).toBe(303);
    expect((await submitConsent(h.send, BASE, consent)).status).toBe(400);
  });

  it('expires after 10 minutes', async () => {
    t += 10 * 60_000 + 1;
    expect((await submitConsent(h.send, BASE, consent)).status).toBe(400);
  });
});

describe('Simkl callback', () => {
  it('is rejected before consent (no upstream state exists yet)', async () => {
    const clientId = (await register(h.send, BASE)).json.client_id!;
    const consent = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource: RES.read, challenge: challengeOf(newVerifier()) }));
    const res = await simklCallback(h.send, BASE, { cookie: consent.cookie, state: consent.requestId, code: 'read-1' });
    expect(res.status).toBe(400);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(0);
  });

  it('rejects an unknown or mismatched upstream state, and a missing cookie', async () => {
    const c = await toCallback();
    expect((await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: 'unknown-state', code: 'read-1' })).status).toBe(400);
    expect((await simklCallback(h.send, BASE, { cookie: '', state: c.state, code: 'read-1' })).status).toBe(400);
    expect((await simklCallback(h.send, BASE, { cookie: 'simkl_auth=forged', state: c.state, code: 'read-1' })).status).toBe(400);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(0);
    expect(h.stub.calls.filter(x => x.path === '/oauth2/token')).toHaveLength(0);
  });

  it('rejects a replayed callback', async () => {
    const c = await toCallback();
    expect((await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-1' })).status).toBe(302);
    expect((await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-1' })).status).toBe(400);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(1);
  });

  it('two concurrent callbacks for one state create exactly one grant', async () => {
    const c = await toCallback();
    const results = await Promise.all([1, 2].map(() => simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-1' })));
    expect(results.map(r => r.status).sort()).toEqual([302, 400]);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(1);
    expect(h.stub.calls.filter(x => x.path === '/oauth2/token')).toHaveLength(1);
  });

  it('refuses a write grant when Simkl returns only media:read, and revokes the Simkl token', async () => {
    const c = await toCallback(RES.write);
    const res = await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-5' });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/read-only access/);
    expect(res.headers.get('location')).toBeNull();
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(0);
    expect(await count('SELECT COUNT(*) FROM auth_codes')).toBe(0);
    expect(h.stub.calls.some(x => x.path === '/oauth2/revoke')).toBe(true);
  });

  it('refuses a read grant when Simkl returns media:write, and revokes that token', async () => {
    const c = await toCallback(RES.read);
    const res = await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'write-5' });
    expect(res.status).toBe(403);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(0);
    expect(h.stub.calls.some(x => x.path === '/oauth2/revoke')).toBe(true);
  });

  it("starts our code's 60 s lifetime when it is issued, not when the callback arrived", async () => {
    const c = await toCallback();
    h.stub.state.onToken = () => void (t += 50_000); // Simkl takes 50 s to answer
    const cb = await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-9' });
    h.stub.state.onToken = undefined;
    const code = new URL(cb.headers.get('location')!).searchParams.get('code')!;
    t += 30_000; // 80 s after the callback arrived, 30 s after issuance
    const tk = await tokenRequest(h.send, BASE, {
      grant_type: 'authorization_code', code, client_id: c.clientId, redirect_uri: REDIRECT_URI, code_verifier: c.verifier, resource: RES.read,
    });
    expect(tk.res.status).toBe(200);
  });

  it('sends the client secret and PKCE verifier to the Simkl token endpoint once, and the code is not retried on failure', async () => {
    const c = await toCallback();
    const res = await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'fail' });
    expect(res.status).toBe(502);
    const tokenCalls = h.stub.calls.filter(x => x.path === '/oauth2/token');
    expect(tokenCalls).toHaveLength(1);
    const body = tokenCalls[0]!.form!;
    expect(body.get('client_secret')).toBe('test-client-secret-xyz');
    expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(await count('SELECT COUNT(*) FROM grants')).toBe(0);
  });

  it('maps a Simkl error/cancel to access_denied for the client', async () => {
    const c = await toCallback();
    const url = new URL(`${BASE}/oauth/simkl/callback`);
    url.searchParams.set('state', c.state);
    url.searchParams.set('error', 'access_denied');
    const res = await h.send(new Request(url, { headers: { cookie: c.consent.cookie } }));
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  });
});

describe('token endpoint: authorization_code', () => {
  async function codeFor(resource = RES.read) {
    const c = await toCallback(resource);
    const cb = await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: resource === RES.read ? 'read-9' : 'write-9' });
    return { ...c, code: new URL(cb.headers.get('location')!).searchParams.get('code')! };
  }
  const exchange = (c: { clientId: string; verifier: string; code: string }, over: Record<string, string> = {}) =>
    tokenRequest(h.send, BASE, {
      grant_type: 'authorization_code',
      code: c.code,
      client_id: c.clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: c.verifier,
      resource: RES.read,
      ...over,
    });

  it('rejects a PKCE mismatch', async () => {
    const c = await codeFor();
    const r = await exchange(c, { code_verifier: newVerifier() });
    expect(r.res.status).toBe(400);
    expect(r.json.error).toBe('invalid_grant');
  });

  it('rejects client substitution, redirect substitution and a wrong resource', async () => {
    const other = (await register(h.send, BASE)).json.client_id!;
    const overs: Record<string, string>[] = [{ client_id: other }, { redirect_uri: 'http://127.0.0.1:53682/other' }, { resource: RES.write }];
    for (const over of overs) {
      const c = await codeFor();
      const r = await exchange(c, over);
      expect(r.json.error, JSON.stringify(over)).toBe('invalid_grant');
      // the code was not consumed by the failed attempt; the legitimate client still gets its tokens
      expect((await exchange(c)).res.status).toBe(200);
    }
  });

  it('a reused code is rejected and the tokens issued from it are revoked', async () => {
    const c = await codeFor();
    const first = await exchange(c);
    expect(first.res.status).toBe(200);
    expect(await h.server.authenticate(first.json.access_token, RES.read)).not.toBeNull();
    const second = await exchange(c);
    expect(second.json.error).toBe('invalid_grant');
    expect(await h.server.authenticate(first.json.access_token, RES.read)).toBeNull();
    const refresh = await tokenRequest(h.send, BASE, { grant_type: 'refresh_token', refresh_token: first.json.refresh_token, client_id: c.clientId });
    expect(refresh.json.error).toBe('invalid_grant');
  });

  it('two concurrent exchanges of one code: exactly one succeeds', async () => {
    const [db1, db2] = fileDb(2);
    h = await createHarness({ now, db: db1 });
    const h2 = await createHarness({ now, db: db2, stub: h.stub });
    const c = await codeFor();
    const req = (send: typeof h.send) =>
      tokenRequest(send, BASE, { grant_type: 'authorization_code', code: c.code, client_id: c.clientId, redirect_uri: REDIRECT_URI, code_verifier: c.verifier, resource: RES.read });
    const results = await Promise.all([req(h.send), req(h2.send)]);
    expect(results.map(r => r.res.status).sort()).toEqual([200, 400]);
  });

  it('requires the resource parameter', async () => {
    const c = await codeFor();
    const res = await tokenRequest(h.send, BASE, { grant_type: 'authorization_code', code: c.code, client_id: c.clientId, redirect_uri: REDIRECT_URI, code_verifier: c.verifier });
    expect(res.json.error).toBe('invalid_request');
    expect((await exchange(c)).res.status).toBe(200); // the code was not burned by the malformed request
  });

  it('rejects duplicated singleton parameters', async () => {
    const c = await codeFor();
    const body = new URLSearchParams({ grant_type: 'authorization_code', code: c.code, client_id: c.clientId, redirect_uri: REDIRECT_URI, code_verifier: c.verifier, resource: RES.read });
    body.append('resource', RES.write);
    const res = await h.send(new Request(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request');
  });

  it('issues nothing for a grant that is no longer active', async () => {
    const c = await codeFor();
    await h.db.execute("UPDATE grants SET status = 'dead'");
    expect((await exchange(c)).json.error).toBe('invalid_grant');
    expect(await count('SELECT COUNT(*) FROM access_tokens')).toBe(0);
  });

  it('a code expires after 60 seconds', async () => {
    const c = await codeFor();
    t += AUTH_CODE_TTL_MS + 1;
    expect((await exchange(c)).json.error).toBe('invalid_grant');
  });

  it('tombstones: a code reused after its expiry (within 24 h) is still detected, and sweeping keeps the tombstone', async () => {
    const c = await codeFor();
    const first = await exchange(c);
    t += AUTH_CODE_TTL_MS + 60 * 60_000; // an hour past expiry
    await h.server.sweep();
    expect(await count('SELECT COUNT(*) FROM auth_codes')).toBe(1);
    expect((await exchange(c)).json.error).toBe('invalid_grant');
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'revoked'")).toBe(1);
    expect(first.json.access_token).toBeTruthy();
    t += 24 * 60 * 60_000;
    await h.server.sweep();
    expect(await count('SELECT COUNT(*) FROM auth_codes')).toBe(0);
  });
});

describe('token endpoint: refresh_token', () => {
  async function tokens(resource = RES.read) {
    const f = await fullFlow(h.send, BASE, { resource, simklCode: resource === RES.read ? 'read-3' : 'write-3' });
    return { clientId: f.clientId, access: f.token.json.access_token as string, refresh: f.token.json.refresh_token as string };
  }
  const refresh = (clientId: string, token: string, extra: Record<string, string> = {}) =>
    tokenRequest(h.send, BASE, { grant_type: 'refresh_token', refresh_token: token, client_id: clientId, ...extra });

  it('rotates: a new refresh token each time, the old one stops working', async () => {
    const tk = await tokens();
    const r1 = await refresh(tk.clientId, tk.refresh);
    expect(r1.res.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(tk.refresh);
    expect(await h.server.authenticate(r1.json.access_token, RES.read)).not.toBeNull();
    expect((await refresh(tk.clientId, r1.json.refresh_token)).res.status).toBe(200);
  });

  it('concurrent refresh with one token within 30 s: one success, no revocation', async () => {
    const tk = await tokens();
    const results = await Promise.all([refresh(tk.clientId, tk.refresh), refresh(tk.clientId, tk.refresh)]);
    expect(results.map(r => r.res.status).sort()).toEqual([200, 400]);
    const ok = results.find(r => r.res.status === 200)!;
    t += REFRESH_REUSE_GRACE_MS - 1;
    expect((await refresh(tk.clientId, tk.refresh)).json.error).toBe('invalid_grant');
    expect(await h.server.authenticate(ok.json.access_token, RES.read)).not.toBeNull();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'active'")).toBe(1);
  });

  it('reuse after the 30 s grace revokes the whole grant', async () => {
    const tk = await tokens();
    const r1 = await refresh(tk.clientId, tk.refresh);
    t += REFRESH_REUSE_GRACE_MS + 1;
    expect((await refresh(tk.clientId, tk.refresh)).json.error).toBe('invalid_grant');
    expect(await h.server.authenticate(r1.json.access_token, RES.read)).toBeNull();
    expect((await refresh(tk.clientId, r1.json.refresh_token)).json.error).toBe('invalid_grant');
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'revoked'")).toBe(1);
  });

  it('refresh issues nothing for a grant that is no longer active', async () => {
    const tk = await tokens();
    await h.db.execute("UPDATE grants SET status = 'dead'");
    expect((await refresh(tk.clientId, tk.refresh)).json.error).toBe('invalid_grant');
    expect(await count('SELECT COUNT(*) FROM access_tokens')).toBe(1);
  });

  it('a refresh token presented by another client, or for another resource, is rejected without revoking', async () => {
    const tk = await tokens();
    const other = (await register(h.send, BASE)).json.client_id!;
    expect((await refresh(other, tk.refresh)).json.error).toBe('invalid_grant');
    expect((await refresh(tk.clientId, tk.refresh, { resource: RES.write })).json.error).toBe('invalid_grant');
    expect((await refresh(tk.clientId, tk.refresh)).res.status).toBe(200);
  });
});

describe('audience binding', () => {
  it('a token for resource A does not authenticate on resource B', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-4' });
    const token = f.token.json.access_token;
    expect(await h.server.authenticate(token, RES.read)).not.toBeNull();
    expect(await h.server.authenticate(token, RES.write)).toBeNull();
    expect(await h.server.authenticate(token, RES.unconfirmed)).toBeNull();
  });

  it('access tokens expire after an hour', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-4' });
    t += 60 * 60_000 + 1;
    expect(await h.server.authenticate(f.token.json.access_token, RES.read)).toBeNull();
  });
});

describe('revocation (RFC 7009)', () => {
  const revoke = (token: string, clientId?: string) =>
    h.send(
      new Request(`${BASE}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, ...(clientId ? { client_id: clientId } : {}) }).toString(),
      }),
    );

  it('revoking the refresh token ends the grant and revokes the Simkl token', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-6' });
    expect((await revoke(f.token.json.refresh_token, f.clientId)).status).toBe(200);
    expect(await h.server.authenticate(f.token.json.access_token, RES.read)).toBeNull();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'revoked'")).toBe(1);
    expect(h.stub.calls.some(x => x.path === '/oauth2/revoke')).toBe(true);
  });

  it('erases the stored Simkl credentials of a revoked grant', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-6' });
    await revoke(f.token.json.refresh_token, f.clientId);
    const row = (await h.db.execute('SELECT simkl_access_enc, simkl_refresh_enc FROM grants')).rows[0]!;
    expect(row.simkl_access_enc).toBe('');
    expect(row.simkl_refresh_enc).toBe('');
  });

  it('sweeping retires a grant whose code was never exchanged, revoking it at Simkl and erasing it', async () => {
    const c = await toCallback();
    await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'read-9' });
    await h.server.sweep();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'active'")).toBe(1); // code still live
    t += AUTH_CODE_TTL_MS + 1;
    await h.server.sweep();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'revoked' AND simkl_refresh_enc = ''")).toBe(1);
    expect(h.stub.calls.some(x => x.path === '/oauth2/revoke')).toBe(true);
  });

  it('sweeping keeps a grant with a live refresh token', async () => {
    await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-6' });
    t += 2 * 60 * 60_000; // access token expired, refresh token alive
    await h.server.sweep();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'active'")).toBe(1);
  });

  it('always answers 200, including for unknown tokens', async () => {
    expect((await revoke('not-a-token')).status).toBe(200);
  });

  it('revoking only the access token keeps the grant while a refresh token lives', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.read, simklCode: 'read-6' });
    await revoke(f.token.json.access_token, f.clientId);
    expect(await h.server.authenticate(f.token.json.access_token, RES.read)).toBeNull();
    expect(await count("SELECT COUNT(*) FROM grants WHERE status = 'active'")).toBe(1);
  });
});

describe('secrets at rest and in errors', () => {
  it('stores no plaintext Simkl token, client secret, or our tokens/codes', async () => {
    const f = await fullFlow(h.send, BASE, { resource: RES.write, simklCode: 'write-8' });
    const dump: string[] = [];
    for (const table of ['grants', 'auth_requests', 'auth_codes', 'access_tokens', 'refresh_tokens', 'oauth_clients']) {
      dump.push(JSON.stringify((await h.db.execute(`SELECT * FROM ${table}`)).rows));
    }
    const all = dump.join('\n');
    expect(all).not.toMatch(/at-8-\d+/);
    expect(all).not.toContain('rt-8');
    expect(all).not.toContain('test-client-secret-xyz');
    expect(all).not.toContain(f.token.json.access_token);
    expect(all).not.toContain(f.token.json.refresh_token);
    expect(all).not.toContain(f.code);
    expect(all).not.toContain(f.upstreamState);
    expect(all).not.toContain(f.verifier);
    expect(all).toMatch(/v1:/);
  });

  it('error callbacks never carry tokens, codes, verifiers or state', async () => {
    const c = await toCallback(RES.write);
    await simklCallback(h.send, BASE, { cookie: c.consent.cookie, state: c.state, code: 'fail' });
    expect(h.errors.length).toBeGreaterThan(0);
    const text = h.errors.map(e => `${e.where} ${e.err instanceof Error ? `${e.err.message} ${e.err.stack}` : String(e.err)}`).join('\n');
    for (const secret of [c.state, c.verifier, 'test-client-secret-xyz', c.consent.csrf]) expect(text).not.toContain(secret);
  });
});
