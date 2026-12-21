import { createHash, randomBytes } from 'node:crypto';

export type Send = (req: Request) => Promise<Response>;

export const b64u = (b: Buffer) => b.toString('base64url');
export const newVerifier = () => b64u(randomBytes(32));
export const challengeOf = (v: string) => b64u(createHash('sha256').update(v).digest());

export const REDIRECT_URI = 'http://127.0.0.1:53682/callback';

const form = (data: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

export function cookieFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

export async function register(send: Send, base: string, body: unknown = { redirect_uris: [REDIRECT_URI], client_name: 'Test Client' }) {
  const res = await send(new Request(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return { res, json: (await res.clone().json().catch(() => ({}))) as { client_id?: string } };
}

export function authorizeUrl(base: string, p: { clientId: string; resource: string; challenge: string; state?: string; redirectUri?: string; extra?: Record<string, string> }) {
  const url = new URL(`${base}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', p.redirectUri ?? REDIRECT_URI);
  url.searchParams.set('code_challenge', p.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', p.resource);
  url.searchParams.set('state', p.state ?? 'client-state-1');
  for (const [k, v] of Object.entries(p.extra ?? {})) url.searchParams.set(k, v);
  return url.toString();
}

/** GET /oauth/authorize → consent page; returns the browser cookie and the hidden form fields. */
export async function openConsent(send: Send, url: string, cookie?: string) {
  const res = await send(new Request(url, { headers: cookie ? { cookie } : {} }));
  const html = await res.clone().text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  return { res, html, cookie: cookieFrom(res) || cookie || '', requestId: field('request_id'), csrf: field('csrf') };
}

export async function submitConsent(send: Send, base: string, p: { cookie: string; requestId: string; csrf: string; decision?: string }) {
  return send(
    new Request(`${base}/oauth/authorize/consent`, {
      ...form({ request_id: p.requestId, csrf: p.csrf, decision: p.decision ?? 'approve' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(p.cookie ? { cookie: p.cookie } : {}) },
    }),
  );
}

export async function simklCallback(send: Send, base: string, p: { cookie: string; state: string; code: string }) {
  const url = new URL(`${base}/oauth/simkl/callback`);
  url.searchParams.set('code', p.code);
  url.searchParams.set('state', p.state);
  return send(new Request(url, { headers: p.cookie ? { cookie: p.cookie } : {} }));
}

export async function tokenRequest(send: Send, base: string, data: Record<string, string>) {
  const res = await send(new Request(`${base}/oauth/token`, form(data)));
  return { res, json: (await res.clone().json().catch(() => ({}))) as Record<string, any> };
}

/**
 * The whole browser + client dance: register, authorize, consent, Simkl callback (code `<read|write>-<userId>`),
 * then exchange our code. Returns everything a test needs to poke at individual steps.
 */
export async function fullFlow(send: Send, base: string, p: { resource: string; simklCode: string; clientId?: string }) {
  const clientId = p.clientId ?? (await register(send, base)).json.client_id!;
  const verifier = newVerifier();
  const consent = await openConsent(send, authorizeUrl(base, { clientId, resource: p.resource, challenge: challengeOf(verifier) }));
  const approved = await submitConsent(send, base, consent);
  const upstreamState = new URL(approved.headers.get('location') ?? 'http://x/').searchParams.get('state') ?? '';
  const cb = await simklCallback(send, base, { cookie: consent.cookie, state: upstreamState, code: p.simklCode });
  const back = new URL(cb.headers.get('location') ?? 'http://x/');
  const code = back.searchParams.get('code') ?? '';
  const token = await tokenRequest(send, base, {
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    resource: p.resource,
  });
  return { clientId, verifier, consent, approved, upstreamState, cb, back, code, token };
}
