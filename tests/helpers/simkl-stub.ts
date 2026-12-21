import { createServer, type Server } from 'node:http';

export type StubCall = { method: string; path: string; params: URLSearchParams; form?: URLSearchParams; authorization?: string };

/**
 * A fake Simkl API for auth tests. Authorization codes encode the outcome:
 *   `write-<userId>` → media:read media:write; `read-<userId>` → media:read; `fail` → invalid_grant.
 * Access tokens are `at-<userId>-<n>`; refresh tokens are `rt-<userId>` and never rotate (like Simkl).
 */
export function createSimklStub() {
  const calls: StubCall[] = [];
  let n = 0;
  const state = {
    /** Next refresh outcome: 'ok' issues a new access token, 'invalid_grant' rejects. */
    refresh: 'ok' as 'ok' | 'invalid_grant',
    expiresIn: 604_800,
    /** Scope a refresh returns, per refresh token; unknown tokens (seeded directly) refresh read-only unless set here. */
    refreshScope: new Map<string, string>(),
    /** Called before answering a token request (e.g. to advance a fake clock while "Simkl is slow"). */
    onToken: undefined as undefined | (() => void | Promise<void>),
    /** Called before answering a revoke request; may throw or hang to simulate a failing or slow Simkl. */
    onRevoke: undefined as undefined | (() => void | Promise<void>),
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const form = req.method === 'POST' ? new URLSearchParams(await req.text()) : undefined;
    calls.push({ method: req.method, path: url.pathname, params: url.searchParams, form, authorization: req.headers.get('authorization') ?? undefined });

    if (req.method === 'POST' && url.pathname === '/oauth2/token') {
      await state.onToken?.();
      if (form?.get('grant_type') === 'authorization_code') {
        const m = /^(read|write)-(\d+)$/.exec(form.get('code') ?? '');
        if (!m) return json({ error: 'invalid_grant' }, 400);
        n += 1;
        state.refreshScope.set(`rt-${m[2]}`, m[1] === 'write' ? 'media:read media:write' : 'media:read');
        return json({
          access_token: `at-${m[2]}-${n}`,
          refresh_token: `rt-${m[2]}`,
          token_type: 'bearer',
          scope: m[1] === 'write' ? 'media:read media:write' : 'media:read',
          expires_in: state.expiresIn,
        });
      }
      if (form?.get('grant_type') === 'refresh_token') {
        if (state.refresh === 'invalid_grant') return json({ error: 'invalid_grant' }, 400);
        const m = /^rt-(\d+)$/.exec(form.get('refresh_token') ?? '');
        if (!m) return json({ error: 'invalid_grant' }, 400);
        n += 1;
        return json({ access_token: `at-${m[1]}-${n}`, refresh_token: form.get('refresh_token'), token_type: 'bearer', scope: state.refreshScope.get(form.get('refresh_token') ?? '') ?? 'media:read', expires_in: state.expiresIn });
      }
      return json({ error: 'unsupported_grant_type' }, 400);
    }
    if (req.method === 'POST' && url.pathname === '/oauth2/revoke') {
      await state.onRevoke?.();
      return new Response(null, { status: 200 });
    }
    if (req.method === 'GET' && url.pathname === '/users/settings') {
      const m = /^Bearer at-(\d+)-\d+$/.exec(req.headers.get('authorization') ?? '');
      if (!m) return json({ error: 'unauthorized' }, 401);
      return json({ user: { name: 'Test User' }, account: { id: Number(m[1]), timezone: 'UTC' } });
    }
    return json({ error: 'not_found' }, 404);
  }

  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init))) as typeof fetch;

  /** Serves the stub over HTTP (for the built server); returns its base URL. */
  async function listen(): Promise<{ url: string; close: () => Promise<void> }> {
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const r = await handle(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body }));
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise(r => server.close(() => r())) };
  }

  return { calls, state, handle, fetch: fetchImpl, listen };
}
