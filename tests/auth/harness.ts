import type { Client } from '@libsql/client';
import { OAuthServer, type OAuthServerOptions } from '../../src/auth/server';
import { migrate, openDb } from '../../src/auth/store';
import { SimklClient } from '../../src/simkl/client';
import type { Mode } from '../../src/server/modes';
import { createSimklStub } from '../helpers/simkl-stub';
import type { Send } from '../helpers/oauth-flow';
import { tempDbUrl } from '../helpers/temp-db';

export const BASE = 'http://localhost:4111';
export const KEY = Buffer.alloc(32, 9);
export const RES = {
  read: `${BASE}/api/mcp/simkl/mcp`,
  write: `${BASE}/api/mcp/simkl-write/mcp`,
  unconfirmed: `${BASE}/api/mcp/simkl-write-unconfirmed/mcp`,
};

/** A temp-file DB; several clients on one URL simulate several instances. */
export function fileDb(count = 1): Client[] {
  const url = tempDbUrl();
  return Array.from({ length: count }, () => openDb(url));
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** An in-process OAuthServer over a real DB with Simkl stubbed. `send` dispatches like the HTTP routes do. */
export async function createHarness(
  o: { db?: Client; enabledModes?: Mode[]; now?: () => number; stub?: ReturnType<typeof createSimklStub>; extra?: Partial<OAuthServerOptions> } = {},
) {
  const db = o.db ?? fileDb()[0]!;
  await migrate(db);
  const stub = o.stub ?? createSimklStub();
  const simkl = { clientId: 'cid', clientSecret: 'test-client-secret-xyz', apiBaseUrl: 'http://stub.simkl', fetch: stub.fetch };
  const simklClient = new SimklClient({ clientId: 'cid', db, apiBaseUrl: 'http://stub.simkl', fetch: stub.fetch });
  const errors: { where: string; err: unknown }[] = [];
  const server = new OAuthServer({
    db,
    key: KEY,
    publicBaseUrl: BASE,
    enabledModes: o.enabledModes ?? ['read', 'write', 'write-unconfirmed'],
    simkl,
    simklClient,
    now: o.now,
    random: () => 0.5,
    onError: (where, err) => errors.push({ where, err }),
    ...o.extra,
  });
  const send: Send = async req => {
    const { pathname } = new URL(req.url);
    const m = req.method;
    if (m === 'GET' && pathname === '/.well-known/oauth-authorization-server') return server.metadata();
    if (m === 'POST' && pathname === '/oauth/register') return server.register(req);
    if (m === 'GET' && pathname === '/oauth/authorize') return server.authorize(req);
    if (m === 'POST' && pathname === '/oauth/authorize/consent') return server.consent(req);
    if (m === 'GET' && pathname === '/oauth/simkl/callback') return server.callback(req);
    if (m === 'POST' && pathname === '/oauth/token') return server.token(req);
    if (m === 'POST' && pathname === '/oauth/revoke') return server.revoke(req);
    return new Response('not found', { status: 404 });
  };
  return { db, stub, server, send, errors };
}
