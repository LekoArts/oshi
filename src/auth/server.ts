import type { Client, Row, Transaction } from '@libsql/client';
import { MODES, mcpPath, type Mode } from '../server/modes';
import type { SimklClient } from '../simkl/client';
import { SIMKL_WEB_BASE } from '../simkl/client';
import { CimdError, fetchClientMetadata, isCimdClientId, type CimdTransport, type Resolver } from './cimd';
import {
  decrypt,
  encrypt,
  isValidChallenge,
  isValidVerifier,
  pkceChallenge,
  randomToken,
  safeEqual,
  sha256,
} from './crypto';
import { consentCsp, consentPage, errorPage, PAGE_HEADERS } from './html';
import { MAX_REGISTRATION_BYTES, redirectMatches, validateClientMetadata } from './policy';
import {
  exchangeSimklCode,
  hasWriteScope,
  revokeSimklToken,
  simklAuthorizeUrl,
  simklScopeFor,
  type SimklOAuthConfig,
} from './simkl-oauth';
import { writeTransaction } from './store';

const AUTH_REQUEST_TTL_MS = 10 * 60_000;
export const AUTH_CODE_TTL_MS = 60_000;
const CODE_TOMBSTONE_MS = 24 * 60 * 60_000;
const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
/** A rotated refresh token presented again within this window is a benign concurrent refresh, not theft. */
export const REFRESH_REUSE_GRACE_MS = 30_000;
const SWEEP_PROBABILITY = 0.01;
const MAX_FORM_BYTES = 16 * 1024;

export type OAuthServerOptions = {
  db: Client;
  key: Buffer;
  publicBaseUrl: string;
  enabledModes: Mode[];
  simkl: SimklOAuthConfig;
  simklClient: SimklClient;
  ready?: () => Promise<void>;
  now?: () => number;
  random?: () => number;
  cimd?: { resolve?: Resolver; transport?: CimdTransport };
  onError?: (where: string, err: unknown) => void;
};

/** What an authenticated MCP request carries; becomes `authInfo.extra.user` in tool context. */
export type GrantPrincipal = {
  id: string;
  grantId: string;
  simklUserId: number;
  scope: string;
  resource: string;
  clientId: string;
};

type Client_ = { id: string; kind: 'dcr' | 'cimd'; redirectUris: string[]; clientName: string | null; cimdHost?: string };

const str = (row: Row | undefined, k: string) => (row?.[k] == null ? undefined : String(row[k]));
const num = (row: Row | undefined, k: string) => Number(row?.[k] ?? 0);

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', ...headers },
  });
}
const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);
const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...PAGE_HEADERS, ...headers } });

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Reads at most `limit` bytes, cancelling the stream as soon as it overflows, so an oversize body is never buffered. */
export async function readBody(req: Request, limit: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** OAuth parameters must not repeat (RFC 6749 §3.1); a repeated one makes the form invalid. */
const SINGLETON_PARAMS = ['grant_type', 'code', 'client_id', 'redirect_uri', 'code_verifier', 'resource', 'refresh_token', 'scope', 'token', 'token_type_hint', 'state', 'csrf', 'decision', 'request_id'];

async function readForm(req: Request): Promise<URLSearchParams | null> {
  const type = req.headers.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/x-www-form-urlencoded')) return null;
  const text = await readBody(req, MAX_FORM_BYTES);
  if (text === null) return null;
  const form = new URLSearchParams(text);
  return SINGLETON_PARAMS.some(k => form.getAll(k).length > 1) ? null : form;
}

export class OAuthServer {
  readonly resources: Map<string, Mode>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly secureCookies: boolean;
  readonly cookieName: string;

  constructor(private readonly o: OAuthServerOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.resources = new Map(o.enabledModes.map(m => [`${o.publicBaseUrl}${mcpPath(MODES[m].serverId)}`, m]));
    this.secureCookies = new URL(o.publicBaseUrl).protocol === 'https:';
    this.cookieName = this.secureCookies ? '__Host-simkl_auth' : 'simkl_auth';
  }

  private sweeping: Promise<unknown> | undefined;

  private get db() {
    return this.o.db;
  }

  private async ready() {
    await this.o.ready?.();
    // Sweeping may revoke grants at Simkl (slow upstream calls), so it never runs on the request's critical path.
    if (this.random() < SWEEP_PROBABILITY && !this.sweeping) {
      this.sweeping = this.sweep()
        .catch(err => this.o.onError?.('sweep', err))
        .finally(() => (this.sweeping = undefined));
    }
  }

  private get callbackUrl() {
    return `${this.o.publicBaseUrl}/oauth/simkl/callback`;
  }

  /** Deletes expired rows, keeping tombstones: used codes for 24 h past expiry, rotated refresh tokens until their own expiry. */
  async sweep(): Promise<void> {
    const now = this.now();
    await this.db.batch(
      [
        { sql: 'DELETE FROM auth_requests WHERE expires_at < ?', args: [now] },
        { sql: 'DELETE FROM auth_codes WHERE expires_at < ?', args: [now - CODE_TOMBSTONE_MS] },
        { sql: 'DELETE FROM access_tokens WHERE expires_at < ?', args: [now] },
        { sql: 'DELETE FROM refresh_tokens WHERE expires_at < ?', args: [now] },
      ],
      'write',
    );
    // Retire grants nobody can use any more (code never exchanged, or every token expired) so their Simkl
    // credentials are revoked upstream and erased instead of lingering in the database.
    const orphans = await this.db.execute({
      sql: `SELECT id FROM grants g WHERE g.status = 'active' AND g.created_at < ?
              AND NOT EXISTS (SELECT 1 FROM access_tokens a WHERE a.grant_id = g.id AND a.revoked = 0 AND a.expires_at > ?)
              AND NOT EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.grant_id = g.id AND r.revoked = 0 AND r.rotated_at IS NULL AND r.expires_at > ?)
              AND NOT EXISTS (SELECT 1 FROM auth_codes c WHERE c.grant_id = g.id AND c.used_at IS NULL AND c.expires_at > ?)
            LIMIT 20`,
      args: [now - AUTH_CODE_TTL_MS, now, now, now],
    });
    for (const row of orphans.rows) await this.revokeGrant(String(row.id));
    // Belt and braces: no ended grant keeps credentials, whatever interrupted its revocation.
    await this.db.execute("UPDATE grants SET simkl_access_enc = '', simkl_refresh_enc = '' WHERE status != 'active' AND (simkl_access_enc != '' OR simkl_refresh_enc != '')");
  }

  metadata(): Response {
    const base = this.o.publicBaseUrl;
    return json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...new Set([...this.resources.values()].map(m => MODES[m].scope))],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  }

  // ---------------------------------------------------------------- registration

  async register(req: Request): Promise<Response> {
    await this.ready();
    const text = await readBody(req, MAX_REGISTRATION_BYTES);
    if (text === null) return oauthError('invalid_client_metadata', `Body must be at most ${MAX_REGISTRATION_BYTES} bytes`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return oauthError('invalid_client_metadata', 'Body must be JSON');
    }
    const checked = validateClientMetadata(body, 'dcr');
    if (!checked.ok) {
      const code = /redirect/.test(checked.error) ? 'invalid_redirect_uri' : 'invalid_client_metadata';
      return oauthError(code, checked.error);
    }
    const id = `mcp_${randomToken(18)}`;
    const now = this.now();
    await this.db.execute({
      sql: `INSERT INTO oauth_clients (id, kind, redirect_uris, client_name, cimd_url, created_at, last_used_at)
            VALUES (?, 'dcr', ?, ?, NULL, ?, ?)`,
      args: [id, JSON.stringify(checked.value.redirect_uris), checked.value.client_name, now, now],
    });
    return json(
      {
        client_id: id,
        client_id_issued_at: Math.floor(now / 1000),
        redirect_uris: checked.value.redirect_uris,
        client_name: checked.value.client_name ?? undefined,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  }

  private async resolveClient(clientId: string): Promise<Client_ | null> {
    if (!clientId || clientId.length > 2000) return null;
    const now = this.now();
    if (isCimdClientId(clientId)) {
      const meta = await fetchClientMetadata(clientId, this.o.cimd);
      await this.db.execute({
        sql: `INSERT INTO oauth_clients (id, kind, redirect_uris, client_name, cimd_url, created_at, last_used_at)
              VALUES (?, 'cimd', ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET redirect_uris=excluded.redirect_uris, client_name=excluded.client_name, last_used_at=excluded.last_used_at`,
        args: [clientId, JSON.stringify(meta.redirect_uris), meta.client_name, clientId, now, now],
      });
      return { id: clientId, kind: 'cimd', redirectUris: meta.redirect_uris, clientName: meta.client_name, cimdHost: new URL(clientId).host };
    }
    const rs = await this.db.execute({ sql: "SELECT * FROM oauth_clients WHERE id = ? AND kind = 'dcr'", args: [clientId] });
    const row = rs.rows[0];
    if (!row) return null;
    await this.db.execute({ sql: 'UPDATE oauth_clients SET last_used_at = ? WHERE id = ?', args: [now, clientId] });
    return { id: clientId, kind: 'dcr', redirectUris: JSON.parse(String(row.redirect_uris)), clientName: str(row, 'client_name') ?? null };
  }

  private redirectWith(redirectUri: string, params: Record<string, string | undefined>): Response {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    url.searchParams.set('iss', this.o.publicBaseUrl);
    return new Response(null, { status: 302, headers: { location: url.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }

  private cookieHeader(value: string, maxAgeSeconds: number) {
    const attrs = [`${this.cookieName}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
    if (this.secureCookies) attrs.push('Secure');
    return attrs.join('; ');
  }

  private browserToken(req: Request): string | undefined {
    const v = parseCookies(req.headers.get('cookie'))[this.cookieName];
    return v && /^[A-Za-z0-9_-]{43}$/.test(v) ? v : undefined;
  }

  // ---------------------------------------------------------------- authorize + consent

  async authorize(req: Request): Promise<Response> {
    await this.ready();
    const q = new URL(req.url).searchParams;
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';

    let client: Client_ | null;
    try {
      client = await this.resolveClient(clientId);
    } catch (err) {
      const msg = err instanceof CimdError ? err.message : 'The app could not be verified.';
      return html(errorPage('Unknown app', msg), 400);
    }
    if (!client) return html(errorPage('Unknown app', 'This app is not registered with this server.'), 400);
    if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
      return html(errorPage('Invalid redirect', 'The return address is not registered for this app.'), 400);
    }

    const state = q.get('state') ?? undefined;
    const fail = (error: string, description: string) =>
      this.redirectWith(redirectUri, { error, error_description: description, state });
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    const challenge = q.get('code_challenge');
    if (q.get('code_challenge_method') !== 'S256' || !isValidChallenge(challenge)) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const resource = q.get('resource') ?? '';
    const mode = this.resources.get(resource);
    if (!mode || q.getAll('resource').length !== 1) return fail('invalid_target', 'resource must be one of this server\'s MCP URLs');
    const scope = MODES[mode].scope;
    const requested = (q.get('scope') ?? '').split(/\s+/).filter(Boolean);
    if (requested.some(s => s !== scope)) return fail('invalid_scope', `This resource only offers the scope ${scope}`);

    const browser = this.browserToken(req) ?? randomToken();
    const csrf = randomToken();
    const id = randomToken(18);
    const now = this.now();
    await this.db.execute({
      sql: `INSERT INTO auth_requests (id, client_id, redirect_uri, client_state, code_challenge, resource, scope, csrf_hash,
              browser_hash, upstream_state_hash, simkl_verifier_enc, status, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'pending', ?, ?)`,
      args: [id, client.id, redirectUri, state ?? null, challenge, resource, scope, sha256(csrf), sha256(browser), `unset:${id}`, now + AUTH_REQUEST_TTL_MS, now],
    });
    return html(
      consentPage({
        requestId: id,
        csrf,
        clientName: client.clientName,
        clientOrigin: client.kind === 'cimd' ? { kind: 'cimd', host: client.cimdHost! } : { kind: 'dcr' },
        redirectHost: new URL(redirectUri).host,
        modeLabel: MODES[mode].label,
        unconfirmedWrites: mode === 'write-unconfirmed',
        writes: mode !== 'read',
      }),
      200,
      {
        'set-cookie': this.cookieHeader(browser, AUTH_REQUEST_TTL_MS / 1000),
        'content-security-policy': consentCsp([new URL(SIMKL_WEB_BASE).origin, new URL(redirectUri).origin]),
      },
    );
  }

  async consent(req: Request): Promise<Response> {
    await this.ready();
    const origin = req.headers.get('origin');
    if (origin && origin !== 'null' && origin !== new URL(this.o.publicBaseUrl).origin) {
      return html(errorPage('Request blocked', 'This form must be submitted from this server.'), 403);
    }
    const form = await readForm(req);
    const browser = this.browserToken(req);
    const requestId = form?.get('request_id') ?? '';
    const csrf = form?.get('csrf') ?? '';
    const decision = form?.get('decision');
    if (!form || !browser || !requestId || !csrf || (decision !== 'approve' && decision !== 'deny')) {
      return html(errorPage('Sign-in expired', 'This sign-in request is missing or expired. Start again from your app.'), 400);
    }
    const now = this.now();
    if (decision === 'deny') {
      const rs = await this.db.execute({
        sql: `UPDATE auth_requests SET status = 'denied'
              WHERE id = ? AND status = 'pending' AND expires_at > ? AND browser_hash = ? AND csrf_hash = ?
              RETURNING redirect_uri, client_state`,
        args: [requestId, now, sha256(browser), sha256(csrf)],
      });
      const row = rs.rows[0];
      if (!row) return html(errorPage('Sign-in expired', 'This sign-in request is missing or expired. Start again from your app.'), 400);
      return this.redirectWith(String(row.redirect_uri), { error: 'access_denied', state: str(row, 'client_state') });
    }

    const upstreamState = randomToken();
    const verifier = randomToken(48);
    const rs = await this.db.execute({
      sql: `UPDATE auth_requests SET status = 'consented', upstream_state_hash = ?, simkl_verifier_enc = ?
            WHERE id = ? AND status = 'pending' AND expires_at > ? AND browser_hash = ? AND csrf_hash = ?
            RETURNING resource`,
      args: [sha256(upstreamState), encrypt(this.o.key, verifier), requestId, now, sha256(browser), sha256(csrf)],
    });
    const row = rs.rows[0];
    if (!row) return html(errorPage('Sign-in expired', 'This sign-in request is missing or expired. Start again from your app.'), 400);
    const mode = this.resources.get(String(row.resource))!;
    const location = simklAuthorizeUrl(this.o.simkl, {
      redirectUri: this.callbackUrl,
      scope: simklScopeFor(mode !== 'read'),
      state: upstreamState,
      codeChallenge: pkceChallenge(verifier),
    });
    return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }

  // ---------------------------------------------------------------- Simkl callback

  async callback(req: Request): Promise<Response> {
    await this.ready();
    const q = new URL(req.url).searchParams;
    const state = q.get('state') ?? '';
    const browser = this.browserToken(req);
    const expired = () => html(errorPage('Sign-in expired', 'This sign-in could not be matched to a request from this browser. Start again from your app.'), 400);
    if (!state || !browser) return expired();

    const now = this.now();
    const rs = await this.db.execute({
      sql: `UPDATE auth_requests SET status = 'completed'
            WHERE upstream_state_hash = ? AND status = 'consented' AND expires_at > ? AND browser_hash = ?
            RETURNING *`,
      args: [sha256(state), now, sha256(browser)],
    });
    const ar = rs.rows[0];
    if (!ar) return expired();
    const redirectUri = String(ar.redirect_uri);
    const clientState = str(ar, 'client_state');
    const mode = this.resources.get(String(ar.resource));
    if (!mode) return expired();

    const code = q.get('code');
    if (q.get('error') || !code) {
      return this.redirectWith(redirectUri, { error: 'access_denied', error_description: 'Simkl sign-in was cancelled', state: clientState });
    }

    let tokens;
    let tokensReceivedAt: number;
    try {
      tokens = await exchangeSimklCode(this.o.simkl, {
        code,
        redirectUri: this.callbackUrl,
        codeVerifier: decrypt(this.o.key, String(ar.simkl_verifier_enc)),
      });
      tokensReceivedAt = this.now();
    } catch (err) {
      this.o.onError?.('simkl-token-exchange', err);
      return html(errorPage('Simkl sign-in failed', 'Simkl did not accept the sign-in. Start again from your app.'), 502);
    }

    const wantsWrite = mode !== 'read';
    if (wantsWrite && !hasWriteScope(tokens.scope)) {
      await revokeSimklToken(this.o.simkl, tokens.refreshToken || tokens.accessToken);
      return html(
        errorPage('Write access was not granted', 'Simkl granted read-only access, but this connection needs permission to change your library. Nothing was connected. Start again from your app and allow changes on Simkl.'),
        403,
      );
    }
    // A read connection must hold a read-only Simkl token, so Simkl itself refuses writes through it.
    if (!wantsWrite && hasWriteScope(tokens.scope)) {
      await revokeSimklToken(this.o.simkl, tokens.refreshToken || tokens.accessToken);
      return html(
        errorPage('Unexpected Simkl permission', 'Simkl granted permission to change your library, but this is a read-only connection. Nothing was connected. Start again from your app.'),
        403,
      );
    }

    let simklUserId: number;
    try {
      const settings = await this.o.simklClient.request<{ account?: { id?: number } }>('GET /users/settings', {
        accessToken: tokens.accessToken,
        cache: false,
      });
      simklUserId = Number(settings?.account?.id);
      if (!Number.isSafeInteger(simklUserId) || simklUserId <= 0) throw new Error('Simkl settings had no account id');
    } catch (err) {
      this.o.onError?.('simkl-settings', err);
      await revokeSimklToken(this.o.simkl, tokens.refreshToken || tokens.accessToken);
      return html(errorPage('Simkl sign-in failed', 'Could not read your Simkl account. Start again from your app.'), 502);
    }

    const grantId = randomToken(18);
    const ourCode = randomToken();
    // Upstream calls above may have waited on the scheduler; the code's lifetime starts now, at issuance.
    const issuedAt = this.now();
    await this.db.batch(
      [
        {
          sql: `INSERT INTO grants (id, simkl_user_id, client_id, resource, scope, simkl_access_enc, simkl_refresh_enc, simkl_scope,
                  simkl_expires_at, status, refreshing_until, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?)`,
          args: [
            grantId,
            simklUserId,
            String(ar.client_id),
            String(ar.resource),
            String(ar.scope),
            encrypt(this.o.key, tokens.accessToken),
            encrypt(this.o.key, tokens.refreshToken),
            tokens.scope,
            tokensReceivedAt + tokens.expiresIn * 1000,
            issuedAt,
          ],
        },
        {
          sql: `INSERT INTO auth_codes (hash, auth_request_id, grant_id, client_id, redirect_uri, resource, code_challenge, used_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          args: [sha256(ourCode), String(ar.id), grantId, String(ar.client_id), redirectUri, String(ar.resource), String(ar.code_challenge), issuedAt + AUTH_CODE_TTL_MS],
        },
      ],
      'write',
    );
    return this.redirectWith(redirectUri, { code: ourCode, state: clientState });
  }

  // ---------------------------------------------------------------- token endpoint

  async token(req: Request): Promise<Response> {
    await this.ready();
    const form = await readForm(req);
    if (!form) return oauthError('invalid_request', 'Body must be application/x-www-form-urlencoded (at most 16 KB)');
    const grantType = form.get('grant_type');
    if (grantType === 'authorization_code') return this.exchangeCode(form);
    if (grantType === 'refresh_token') return this.refresh(form);
    return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  /**
   * Consumes a credential and issues its replacement tokens in one write transaction, so a failure can never burn a
   * valid credential without a replacement, and a concurrent grant revocation (also a write transaction) either
   * happens entirely before (no tokens issued) or after (the new tokens are revoked with the rest).
   * `consume` returns the consumed row, or undefined when nothing matched (the transaction is rolled back).
   */
  private async consumeAndIssue(
    consume: (tx: Transaction, now: number) => Promise<Row | undefined>,
    clientId: string,
    refresh = randomToken(),
  ): Promise<{ ok: true; response: Response } | { ok: false; reason: 'no-match' | 'grant-inactive' }> {
    return writeTransaction(this.db, async tx => {
      const now = this.now();
      const row = await consume(tx, now);
      if (!row) {
        await tx.rollback();
        return { ok: false as const, reason: 'no-match' as const };
      }
      const grantId = String(row.grant_id);
      const resource = String(row.resource);
      const grant = (await tx.execute({ sql: "SELECT scope FROM grants WHERE id = ? AND status = 'active'", args: [grantId] })).rows[0];
      if (!grant) {
        await tx.rollback();
        return { ok: false as const, reason: 'grant-inactive' as const };
      }
      const access = randomToken();
      await tx.execute({
        sql: 'INSERT INTO access_tokens (hash, grant_id, client_id, resource, expires_at, revoked) VALUES (?, ?, ?, ?, ?, 0)',
        args: [sha256(access), grantId, clientId, resource, now + ACCESS_TOKEN_TTL_MS],
      });
      await tx.execute({
        sql: 'INSERT INTO refresh_tokens (hash, grant_id, client_id, resource, rotated_at, replaced_by, expires_at, revoked) VALUES (?, ?, ?, ?, NULL, NULL, ?, 0)',
        args: [sha256(refresh), grantId, clientId, resource, now + REFRESH_TOKEN_TTL_MS],
      });
      await this.beforeCommit?.();
      await tx.commit();
      return {
        ok: true as const,
        response: json({
          access_token: access,
          token_type: 'Bearer',
          expires_in: ACCESS_TOKEN_TTL_MS / 1000,
          refresh_token: refresh,
          scope: String(grant.scope),
        }),
      };
    });
  }

  /** Test hook: runs inside the issuing transaction just before commit. */
  beforeCommit?: () => Promise<void>;

  private async exchangeCode(form: URLSearchParams): Promise<Response> {
    const code = form.get('code') ?? '';
    const clientId = form.get('client_id') ?? '';
    const redirectUri = form.get('redirect_uri') ?? '';
    const verifier = form.get('code_verifier');
    const resource = form.get('resource') ?? '';
    if (!code || !clientId || !redirectUri || !resource || !isValidVerifier(verifier)) {
      return oauthError('invalid_request', 'code, client_id, redirect_uri, resource and a valid code_verifier are required');
    }
    const hash = sha256(code);
    // Every binding is checked in the consuming UPDATE, so a wrong attempt cannot burn the legitimate code.
    const result = await this.consumeAndIssue(async (tx, now) => {
      const rs = await tx.execute({
        sql: `UPDATE auth_codes SET used_at = ?
              WHERE hash = ? AND used_at IS NULL AND expires_at > ? AND client_id = ? AND redirect_uri = ? AND code_challenge = ? AND resource = ?
              RETURNING grant_id, resource`,
        args: [now, hash, now, clientId, redirectUri, pkceChallenge(verifier), resource],
      });
      return rs.rows[0];
    }, clientId);
    if (result.ok) return result.response;
    if (result.reason === 'no-match') {
      const prior = (await this.db.execute({ sql: 'SELECT grant_id, used_at FROM auth_codes WHERE hash = ?', args: [hash] })).rows[0];
      if (prior && prior.used_at != null) await this.revokeGrant(String(prior.grant_id));
      return oauthError('invalid_grant', 'The authorization code is invalid, expired, already used, or does not match this request');
    }
    return oauthError('invalid_grant', 'The grant is no longer active');
  }

  private async refresh(form: URLSearchParams): Promise<Response> {
    const token = form.get('refresh_token') ?? '';
    const clientId = form.get('client_id') ?? '';
    const resource = form.get('resource');
    if (!token || !clientId) return oauthError('invalid_request', 'refresh_token and client_id are required');
    const hash = sha256(token);
    const nextRefresh = randomToken();
    const result = await this.consumeAndIssue(
      async (tx, now) => {
        const rs = await tx.execute({
          sql: `UPDATE refresh_tokens SET rotated_at = ?, replaced_by = ?
                WHERE hash = ? AND rotated_at IS NULL AND revoked = 0 AND expires_at > ? AND client_id = ?
                  AND (? IS NULL OR resource = ?)
                RETURNING grant_id, resource`,
          args: [now, sha256(nextRefresh), hash, now, clientId, resource, resource],
        });
        return rs.rows[0];
      },
      clientId,
      nextRefresh,
    );
    if (result.ok) return result.response;
    if (result.reason === 'no-match') {
      const now = this.now();
      const prior = (await this.db.execute({ sql: 'SELECT * FROM refresh_tokens WHERE hash = ?', args: [hash] })).rows[0];
      if (prior && prior.rotated_at != null && String(prior.client_id) === clientId && now - num(prior, 'rotated_at') > REFRESH_REUSE_GRACE_MS) {
        await this.revokeGrant(String(prior.grant_id));
      }
      return oauthError('invalid_grant', 'The refresh token is invalid, expired, already used, or belongs to another client');
    }
    return oauthError('invalid_grant', 'The grant is no longer active');
  }

  // ---------------------------------------------------------------- revocation

  /** RFC 7009: always 200. Revoking a refresh token ends the grant; revoking the last live access token does too. */
  async revoke(req: Request): Promise<Response> {
    await this.ready();
    const form = await readForm(req);
    const token = form?.get('token');
    const clientId = form?.get('client_id');
    if (!form || !token) return oauthError('invalid_request', 'token is required');
    const hash = sha256(token);
    const now = this.now();
    const refresh = (await this.db.execute({ sql: 'SELECT grant_id, client_id FROM refresh_tokens WHERE hash = ?', args: [hash] })).rows[0];
    if (refresh) {
      if (!clientId || String(refresh.client_id) === clientId) await this.revokeGrant(String(refresh.grant_id));
      return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
    }
    const access = (
      await this.db.execute({
        sql: 'UPDATE access_tokens SET revoked = 1 WHERE hash = ? AND (? IS NULL OR client_id = ?) RETURNING grant_id',
        args: [hash, clientId ?? null, clientId ?? null],
      })
    ).rows[0];
    if (access) {
      const grantId = String(access.grant_id);
      const live = await this.db.execute({
        sql: `SELECT (SELECT COUNT(*) FROM access_tokens WHERE grant_id = ? AND revoked = 0 AND expires_at > ?)
                   + (SELECT COUNT(*) FROM refresh_tokens WHERE grant_id = ? AND revoked = 0 AND rotated_at IS NULL AND expires_at > ?) AS n`,
        args: [grantId, now, grantId, now],
      });
      if (num(live.rows[0], 'n') === 0) await this.revokeGrant(grantId);
    }
    return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
  }

  async revokeGrant(grantId: string): Promise<void> {
    // Read the refresh token and erase every credential in the same transaction that ends the grant, so nothing
    // that happens afterwards (a crash, a slow Simkl) can leave credentials on an ended grant.
    const enc = await writeTransaction(this.db, async tx => {
      const row = (await tx.execute({ sql: "SELECT simkl_refresh_enc FROM grants WHERE id = ? AND status != 'revoked'", args: [grantId] })).rows[0];
      await tx.execute({ sql: "UPDATE grants SET status = 'revoked', simkl_access_enc = '', simkl_refresh_enc = '' WHERE id = ?", args: [grantId] });
      await tx.execute({ sql: 'UPDATE access_tokens SET revoked = 1 WHERE grant_id = ?', args: [grantId] });
      await tx.execute({ sql: 'UPDATE refresh_tokens SET revoked = 1 WHERE grant_id = ?', args: [grantId] });
      await tx.commit();
      return str(row, 'simkl_refresh_enc');
    });
    if (enc) {
      let plain: string | undefined;
      try {
        plain = decrypt(this.o.key, enc);
      } catch (err) {
        this.o.onError?.('revoke-decrypt', err);
      }
      if (plain) await revokeSimklToken(this.o.simkl, plain);
    }
  }

  // ---------------------------------------------------------------- MCP bearer validation

  /** Validates an MCP access token for `resource` (the exact MCP URL requested). Audience-bound: a token for another resource is rejected. */
  async authenticate(token: string, resource: string): Promise<GrantPrincipal | null> {
    if (!token || token.length > 200) return null;
    await this.o.ready?.();
    const rs = await this.db.execute({
      sql: `SELECT a.grant_id, a.client_id, a.resource, g.simkl_user_id, g.scope
            FROM access_tokens a JOIN grants g ON g.id = a.grant_id
            WHERE a.hash = ? AND a.revoked = 0 AND a.expires_at > ? AND g.status = 'active'`,
      args: [sha256(token), this.now()],
    });
    const row = rs.rows[0];
    if (!row || !safeEqual(String(row.resource), resource)) return null;
    return {
      id: String(row.grant_id),
      grantId: String(row.grant_id),
      simklUserId: num(row, 'simkl_user_id'),
      scope: String(row.scope),
      resource: String(row.resource),
      clientId: String(row.client_id),
    };
  }
}
