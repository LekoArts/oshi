import { registerApiRoute, type ContextWithMastra as Context } from '@mastra/core/server';

type Next = () => Promise<void>;
import { logoPng } from '../apps/resources';
import { WindowLimiter } from '../auth/rate-limit';
import { MODES, mcpPath, prmPath, type Mode } from './modes';


/** Per-grant MCP call limit. `grantFor` resolves a bearer for a resource to its grant (null when invalid). */
type McpRateLimit = { limiter: WindowLimiter; grantFor: (token: string, resource: string) => Promise<string | null> };

export type AllowlistOptions = {
  publicBaseUrl: string;
  enabledModes: Mode[];
  trustProxy?: boolean;
  mcpRateLimit?: McpRateLimit;
};

export function parseRateLimitPerMin(value: string | undefined): number {
  if (!value?.trim()) return 60;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error('MCP_RATE_LIMIT_PER_MIN must be a positive integer');
  return n;
}

const notFound = (c: Context) => c.json({ error: 'Not Found' }, 404);

/** MCP methods that can reach Simkl. Handshake, listing and resource reads are local and stay unmetered. */
const METERED_METHODS = new Set(['tools/call', 'events/poll', 'events/stream', 'events/subscribe']);

/** Reads the JSON-RPC method(s) from a clone of the body; anything unreadable counts, so the limit fails closed. */
async function countsTowardLimit(request: Request): Promise<boolean> {
  try {
    const body: unknown = JSON.parse(await request.clone().text());
    const messages = Array.isArray(body) ? body : [body];
    return messages.some((m) => {
      const method = (m as { method?: unknown } | null)?.method;
      return typeof method !== 'string' || METERED_METHODS.has(method);
    });
  } catch {
    return true;
  }
}

const OAUTH_ROUTES = new Set([
  'GET /.well-known/oauth-authorization-server',
  'POST /oauth/register',
  'GET /oauth/authorize',
  'POST /oauth/authorize/consent',
  'GET /oauth/simkl/callback',
  'POST /oauth/token',
  'POST /oauth/revoke',
]);

function isLoopback(url: URL) {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

function allowedHosts(publicBaseUrl: string): Set<string> {
  const url = new URL(publicBaseUrl);
  const hosts = new Set([url.host]);
  if (isLoopback(url)) {
    const port = url.port ? `:${url.port}` : '';
    for (const h of ['localhost', '127.0.0.1', '[::1]']) hosts.add(`${h}${port}`);
  }
  return hosts;
}

/**
 * Mastra Platform's edge forwards to the instance with its internal host in Host/X-Forwarded-Host and the public
 * host in `x-mastra-public-host`, which the edge overwrites. That header is honoured only when the operator trusts
 * proxy headers (`trustProxy`, see `proxy.ts`); otherwise the Host header must name PUBLIC_BASE_URL's host.
 */
function requestHost(c: Context, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const platformHost = c.req.header('x-mastra-public-host');
    if (platformHost) return platformHost;
  }
  return c.req.header('host');
}

/**
 * DNS-rebinding protection: the Host must be ours; on MCP paths a browser Origin, if present, must be ours too.
 * Returns a Response when the request must be rejected.
 */
function guardRequest(c: Context, opts: AllowlistOptions, { checkOrigin }: { checkOrigin: boolean }) {
  const host = requestHost(c, !!opts.trustProxy);
  if (!host || !allowedHosts(opts.publicBaseUrl).has(host.toLowerCase())) {
    return c.json({ error: 'Host not allowed' }, 403);
  }
  if (checkOrigin) {
    const origin = c.req.header('origin');
    if (origin && origin !== new URL(opts.publicBaseUrl).origin) {
      let originHost: string | undefined;
      try {
        originHost = new URL(origin).host;
      } catch {}
      if (!originHost || !allowedHosts(opts.publicBaseUrl).has(originHost)) {
        return c.json({ error: 'Origin not allowed' }, 403);
      }
    }
  }
  return undefined;
}

/** Route-level guard for public custom routes (user middleware does not run on `requiresAuth: false` routes). */
export function createRouteGuard(opts: AllowlistOptions) {
  return async (c: Context, next: Next) => {
    const rejected = guardRequest(c, opts, { checkOrigin: false });
    if (rejected) return rejected;
    await next();
  };
}

function challenge(opts: AllowlistOptions, serverId: string) {
  return `Bearer resource_metadata="${opts.publicBaseUrl}${prmPath(serverId)}"`;
}

/**
 * Deny-by-default path allowlist. Registered as server middleware, so it runs for every request that is not
 * framework-public, anonymous or authenticated. Framework-public built-ins are shadowed by `shadowRoutes`.
 */
export function createAllowlistMiddleware(opts: AllowlistOptions) {
  const mcpPaths = new Map(opts.enabledModes.map(m => [mcpPath(MODES[m].serverId), MODES[m].serverId]));

  return async (c: Context, next: Next) => {
    const path = c.req.path;
    const method = c.req.method;

    if (path === '/logo.png' && (method === 'GET' || method === 'HEAD')) {
      const rejected = guardRequest(c, opts, { checkOrigin: false });
      if (rejected) return rejected;
      return new Response(method === 'HEAD' ? null : logoPng, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if (path === '/health' && (method === 'GET' || method === 'HEAD')) return next();
    // Public OAuth routes normally bypass server middleware (requiresAuth: false) and carry their own route guard.
    if (OAUTH_ROUTES.has(`${method} ${path}`)) return next();

    const serverId = mcpPaths.get(path);
    if (serverId && (method === 'POST' || method === 'GET' || method === 'DELETE')) {
      const rejected = guardRequest(c, opts, { checkOrigin: true });
      if (rejected) return rejected;
      const authorization = c.req.header('authorization') ?? '';
      if (!/^Bearer\s+\S/i.test(authorization)) {
        return c.json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': challenge(opts, serverId) });
      }
      if (opts.mcpRateLimit && method === 'POST' && (await countsTowardLimit(c.req.raw))) {
        // Middleware runs before route auth, so resolve the grant here; invalid tokens fall through to the 401 path.
        const token = authorization.replace(/^Bearer\s+/i, '').trim();
        const grantId = await opts.mcpRateLimit.grantFor(token, `${opts.publicBaseUrl}${path}`);
        const wait = grantId ? opts.mcpRateLimit.limiter.hit(grantId) : 0;
        if (wait > 0) {
          return c.json(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32000,
                message: `Too many requests for this connection. Retry in ${wait} s.`,
                data: { retryAfterSeconds: wait },
              },
            },
            429,
            { 'Retry-After': String(wait) },
          );
        }
      }
      await next();
      if (c.res.status === 401 && !c.res.headers.has('www-authenticate')) {
        const res = new Response(c.res.body, c.res);
        res.headers.set('WWW-Authenticate', challenge(opts, serverId));
        c.res = res;
      }
      return;
    }

    return notFound(c);
  };
}

/**
 * Mastra's built-in /api/auth/* routes are `requiresAuth: false`, so server middleware never runs for them and custom
 * routes may not start with the API prefix. A param route constrained to the literal "api" is registered before the
 * built-ins and shadows them with 404. tests/server/allowlist.test.ts fails if a Mastra upgrade breaks this.
 */
export const shadowAuthRoutes = ['/:p{api}/auth', '/:p{api}/auth/*'].map(path =>
  registerApiRoute(path, { method: 'ALL', requiresAuth: false, handler: async c => notFound(c) }),
);
