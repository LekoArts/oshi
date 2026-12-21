import { ListCache } from '../../src/simkl/list-cache';
import type { Client } from '@libsql/client';
import { encrypt } from '../../src/auth/crypto';
import { SimklSessions } from '../../src/auth/simkl-session';
import { SimklClient } from '../../src/simkl/client';
import { RateScheduler } from '../../src/simkl/scheduler';

export const KEY = Buffer.alloc(32, 9);
export const API = 'https://api.simkl.test';

/** A Simkl client and session store over `db`, with deterministic jitter, talking to the stubbed API. */
export function simklDeps(db: Client, fetch: typeof globalThis.fetch) {
  return {
    lists: new ListCache(db),
    client: new SimklClient({ clientId: 'cid', db, fetch, apiBaseUrl: API, scheduler: new RateScheduler(db, { random: () => 0 }), random: () => 0 }),
    sessions: new SimklSessions({ db, key: KEY, simkl: { clientId: 'cid', clientSecret: 's', apiBaseUrl: API, fetch } }),
  };
}

/** An active grant whose Simkl tokens are `access-<id>` / `refresh-<id>`; write scope gets a media:write token. */
export async function insertGrant(db: Client, g: { id: string; simklUserId: number; resource: string; scope: string }) {
  const now = Date.now();
  await db.execute({
    sql: `INSERT INTO grants (id, simkl_user_id, client_id, resource, scope, simkl_access_enc, simkl_refresh_enc, simkl_scope, simkl_expires_at, status, refreshing_until, created_at)
          VALUES (?, ?, 'c1', ?, ?, ?, ?, ?, ?, 'active', 0, ?)`,
    args: [g.id, g.simklUserId, g.resource, g.scope, encrypt(KEY, `access-${g.id}`), encrypt(KEY, `refresh-${g.id}`), g.scope === 'simkl.write' ? 'media:read media:write' : 'media:read', now + 7 * 86_400_000, now],
  });
}
