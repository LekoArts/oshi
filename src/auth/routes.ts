import { isIP } from 'node:net';
import { registerApiRoute, type ContextWithMastra as Context } from '@mastra/core/server';
import { createRouteGuard, type AllowlistOptions } from '../server/allowlist';
import { WindowLimiter } from './rate-limit';
import type { OAuthServer } from './server';

type Limits = { register: WindowLimiter; authorize: WindowLimiter; token: WindowLimiter };

const defaultLimits = (): Limits => ({
  register: new WindowLimiter(10),
  authorize: new WindowLimiter(30),
  token: new WindowLimiter(60),
});

/**
 * Client IP for abuse limits. With trusted proxy headers (see `proxy.ts`) the LAST X-Forwarded-For entry is used:
 * the trusted proxy appends the address it saw, and earlier entries are client-supplied. Otherwise the socket
 * address, when the runtime exposes it, else one shared bucket (a conservative fallback: limits apply to everyone).
 */
export function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  type Bindings = { incoming?: { socket?: { remoteAddress?: string } } };
  const env = c.env as (Bindings & { server?: Bindings }) | undefined;
  return (env?.server ?? env)?.incoming?.socket?.remoteAddress ?? 'unknown';
}

export function oauthRoutes(server: OAuthServer, opts: AllowlistOptions, limits: Limits = defaultLimits()) {
  const guard = createRouteGuard(opts);
  const limited = (c: Context, limiter: WindowLimiter, handle: () => Promise<Response> | Response) => {
    const wait = limiter.hit(clientIp(c, !!opts.trustProxy));
    if (wait > 0) {
      return c.json({ error: 'too_many_requests', error_description: 'Too many requests; try again shortly' }, 429, {
        'retry-after': String(wait),
      });
    }
    return handle();
  };
  const route = (path: string, method: 'GET' | 'POST', handler: (c: Context) => Promise<Response> | Response) =>
    registerApiRoute(path, { method, requiresAuth: false, middleware: [guard], handler });

  return [
    route('/.well-known/oauth-authorization-server', 'GET', () => server.metadata()),
    route('/oauth/register', 'POST', c => limited(c, limits.register, () => server.register(c.req.raw))),
    route('/oauth/authorize', 'GET', c => limited(c, limits.authorize, () => server.authorize(c.req.raw))),
    route('/oauth/authorize/consent', 'POST', c => limited(c, limits.authorize, () => server.consent(c.req.raw))),
    route('/oauth/simkl/callback', 'GET', c => limited(c, limits.authorize, () => server.callback(c.req.raw))),
    route('/oauth/token', 'POST', c => limited(c, limits.token, () => server.token(c.req.raw))),
    route('/oauth/revoke', 'POST', c => limited(c, limits.token, () => server.revoke(c.req.raw))),
  ];
}
