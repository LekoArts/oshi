/** Redirect-URI policy shared by Dynamic Client Registration and Client ID Metadata Documents. */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * WHATWG URL parsing still lets characters such as `;`, `,` and `'` through in hostnames. Redirect hosts end up
 * in the consent page's CSP `form-action`, so only DNS names (IDNs arrive as punycode), IPv4 and bracketed IPv6
 * are accepted.
 */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

/** True when `origin` is a plain scheme://host[:port] that is safe to place in a CSP source list. */
export const isCspSafeOrigin = (origin: string) => {
  const m = /^https?:\/\/([^/:]+|\[[^\]]+\])(?::\d{1,5})?$/.exec(origin);
  return Boolean(m && HOST.test(m[1]!));
};

export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000 || value.includes('*')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes('#')) return false;
  if (url.username || url.password) return false;
  if (!isCspSafeOrigin(url.origin)) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return false;
}

export const MAX_REGISTRATION_BYTES = 16 * 1024;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 200;

export type ClientMetadata = { redirect_uris: string[]; client_name: string | null };

/** Validates RFC 7591 / CIMD client metadata. Returns an RFC 7591 error description on failure. */
export function validateClientMetadata(body: unknown, source: 'dcr' | 'cimd'): { ok: true; value: ClientMetadata } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) return { ok: false, error: 'redirect_uris is required' };
  if (uris.length > MAX_REDIRECT_URIS) return { ok: false, error: `At most ${MAX_REDIRECT_URIS} redirect_uris` };
  for (const u of uris) {
    if (!isAllowedRedirectUri(u)) {
      return { ok: false, error: 'redirect_uris must be https (no fragment or wildcard) or loopback http' };
    }
  }
  const name = b.client_name;
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > MAX_CLIENT_NAME)) {
    return { ok: false, error: `client_name must be a string of at most ${MAX_CLIENT_NAME} characters` };
  }
  const grantTypes = b.grant_types;
  if (grantTypes !== undefined) {
    // A published document describes capabilities across servers, not a request to register every grant here.
    if (source === 'cimd') {
      if (!Array.isArray(grantTypes) || !grantTypes.includes('authorization_code') ||
          grantTypes.some(g => typeof g !== 'string' || !g.trim())) {
        return { ok: false, error: 'grant_types must be a list of strings including authorization_code' };
      }
    } else if (!Array.isArray(grantTypes) || grantTypes.some(g => g !== 'authorization_code' && g !== 'refresh_token')) {
      return { ok: false, error: 'Only authorization_code and refresh_token grants are supported' };
    }
  }
  const responseTypes = b.response_types;
  if (responseTypes !== undefined && (!Array.isArray(responseTypes) || responseTypes.some(r => r !== 'code'))) {
    return { ok: false, error: 'Only the code response type is supported' };
  }
  return { ok: true, value: { redirect_uris: uris as string[], client_name: typeof name === 'string' ? name : null } };
}

/**
 * Exact string match, except that loopback http redirect URIs match on any port (RFC 8252 section 7.3,
 * native apps pick an ephemeral port at sign-in time). Scheme, host, path and query must still be identical.
 */
export function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  if (!isAllowedRedirectUri(requested)) return false;
  const req = new URL(requested);
  if (req.protocol !== 'http:') return false;
  return registered.some(r => {
    const reg = new URL(r);
    return reg.protocol === 'http:' && reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search;
  });
}
