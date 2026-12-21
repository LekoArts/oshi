import { APP_NAME, APP_VERSION, SIMKL_API_BASE, SIMKL_WEB_BASE } from '../simkl/client';

/** Simkl AUTH V2 transport: browser consent on simkl.com, token/revoke/device on api.simkl.com. */

export type SimklOAuthConfig = {
  clientId: string;
  clientSecret?: string;
  apiBaseUrl?: string;
  publicBaseUrl?: string;
  fetch?: typeof fetch;
};

type SimklTokenSet = { accessToken: string; refreshToken: string; scope: string; expiresIn: number };

export class SimklOAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`Simkl OAuth error: ${code} (HTTP ${status})`);
    this.name = 'SimklOAuthError';
  }
}

const SIMKL_TOKEN_TIMEOUT_MS = 15_000;

export const simklScopeFor = (write: boolean) => (write ? 'media:read media:write' : 'media:read');
export const hasWriteScope = (scope: string) => scope.split(/\s+/).includes('media:write');

export function simklAuthorizeUrl(cfg: SimklOAuthConfig, p: { redirectUri: string; scope: string; state: string; codeChallenge: string }) {
  const url = new URL('/oauth2/authorize', SIMKL_WEB_BASE);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', p.redirectUri);
  url.searchParams.set('scope', p.scope);
  url.searchParams.set('state', p.state);
  url.searchParams.set('code_challenge', p.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function post(cfg: SimklOAuthConfig, path: string, form: Record<string, string>): Promise<Response> {
  const base = (cfg.apiBaseUrl ?? SIMKL_API_BASE).replace(/\/$/, '');
  const url = new URL(base + path);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('app-name', APP_NAME);
  url.searchParams.set('app-version', APP_VERSION);
  return (cfg.fetch ?? fetch)(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': `${APP_NAME}/${APP_VERSION} (+${cfg.publicBaseUrl ?? 'self-hosted'})`,
    },
    body: new URLSearchParams(form).toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(SIMKL_TOKEN_TIMEOUT_MS),
  });
}

async function tokenRequest(cfg: SimklOAuthConfig, form: Record<string, string>): Promise<SimklTokenSet> {
  const body: Record<string, string> = { client_id: cfg.clientId, ...form };
  if (cfg.clientSecret) body.client_secret = cfg.clientSecret;
  const res = await post(cfg, '/oauth2/token', body);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== 'string') {
    throw new SimklOAuthError(typeof json.error === 'string' ? json.error : 'token_error', res.status);
  }
  if (typeof json.token_type === 'string' && json.token_type.toLowerCase() !== 'bearer') {
    throw new SimklOAuthError('unsupported_token_type', res.status);
  }
  if (json.expires_in !== undefined && !(typeof json.expires_in === 'number' && json.expires_in > 0)) {
    throw new SimklOAuthError('invalid_expires_in', res.status); // never store a token that is already expired
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : String(form.refresh_token ?? ''),
    scope: typeof json.scope === 'string' ? json.scope : 'media:read',
    expiresIn: typeof json.expires_in === 'number' ? json.expires_in : 604_800,
  };
}

/** Exchanges an authorization code. Never retried: Simkl consumes codes even on a failed exchange. */
export const exchangeSimklCode = (cfg: SimklOAuthConfig, p: { code: string; redirectUri: string; codeVerifier: string }) =>
  tokenRequest(cfg, { grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.codeVerifier });

export const refreshSimklToken = (cfg: SimklOAuthConfig, refreshToken: string) =>
  tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken });

/** Best effort: Simkl's revoke always answers 200 and revokes the whole Simkl grant. */
export async function revokeSimklToken(cfg: SimklOAuthConfig, token: string): Promise<void> {
  const form: Record<string, string> = { client_id: cfg.clientId, token };
  if (cfg.clientSecret) form.client_secret = cfg.clientSecret;
  await post(cfg, '/oauth2/revoke', form).catch(() => undefined);
}
