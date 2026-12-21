import { randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import type { AnySpan } from '@mastra/core/observability';
import { count } from '../server/metrics';
import { FRESH_MS } from './library-sync';

// A lease doubles as the write fence: invalidating a row removes permission for an older GET to refill it.
export class ListCache {
  constructor(private db: Client, private now = Date.now) {}

  async read(user: number, list: number, key: string, refresh: boolean, load: () => Promise<unknown>, span?: AnySpan) {
    const args = [user, list, key];
    const owner = randomUUID();
    const deadline = Date.now() + 30_000;
    let waiting = false;
    while (true) {
      const now = this.now();
      const { rows: [row] } = await this.db.execute({
        sql: 'SELECT * FROM list_cache WHERE user_id=? AND list_id=? AND query=?', args,
      });
      if (row && !row.owner && Number(row.expires) > now && (!refresh || waiting)) {
        count(span, 'cacheHits');
        return { body: JSON.parse(String(row.body)) as unknown, syncedAt: Number(row.expires) - FRESH_MS };
      }
      if (!row || Number(row.expires) <= now || !row.owner) {
        const claim = await this.db.execute({
          sql: `INSERT INTO list_cache(user_id,list_id,query,owner,expires) VALUES (?,?,?,?,?)
            ON CONFLICT(user_id,list_id,query) DO UPDATE SET owner=excluded.owner, expires=excluded.expires, body=NULL
            WHERE expires<=? OR (owner IS NULL AND expires=?)`,
          args: [...args, owner, now + 60_000, now, row?.expires ?? -1],
        });
        if (claim.rowsAffected) break;
      }
      if (Date.now() >= deadline) throw new Error('List refresh still running. Try again shortly.');
      if (!waiting) count(span, 'coalesced');
      waiting = true;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    count(span, 'cacheMisses');
    try {
      const body = await load();
      const syncedAt = this.now();
      const [saved] = await this.db.batch([
        { sql: 'UPDATE list_cache SET body=?, expires=?, revision=owner, owner=NULL WHERE owner=?', args: [JSON.stringify(body ?? null), syncedAt + FRESH_MS, owner] },
        { sql: 'DELETE FROM list_cache WHERE expires<=?', args: [syncedAt] },
      ], 'write');
      if (!saved.rowsAffected) throw new Error('The list changed during refresh. Ask for the list again.');
      return { body, syncedAt };
    } catch (error) {
      await this.db.execute({ sql: 'DELETE FROM list_cache WHERE owner=?', args: [owner] });
      throw error;
    }
  }

  identity(user: number, list: number) {
    return ListCache.lookup(this.db, user, list, this.now());
  }

  static async lookup(db: Pick<Client, 'execute'>, user: number, list: number, now: number) {
    const { rows } = await db.execute({
      sql: `SELECT body, revision FROM list_cache WHERE user_id=? AND list_id IN (0,?) AND expires>? ORDER BY expires DESC, revision`,
      args: [user, list, now],
    });
    const names = new Map<number, string>();
    let revision: string | undefined;
    for (const row of rows) {
      if (!row.body) return; // A pending refresh may change the displayed name.
      const body = JSON.parse(String(row.body));
      const lists = Array.isArray(body) ? body : Array.isArray(body?.lists) ? body.lists : [body];
      for (const entry of lists) {
        if (typeof entry?.name !== 'string' || !entry.name.trim() || !Number.isSafeInteger(entry.id)) continue;
        if (names.has(entry.id) && names.get(entry.id) !== entry.name) return undefined;
        if (entry.id === list) revision ??= String(row.revision);
        names.set(entry.id, entry.name);
      }
    }
    const name = names.get(list);
    if (!name || !revision || name.length > 120 || name !== name.trim() || /\s\s|[\u0000-\u001f\u007f-\u009f\u2028-\u202e]/.test(name)) return;
    if (![...names].some(([id, other]) => id !== list && other.trim().replace(/\s+/g, ' ').toLowerCase() === name.toLowerCase()))
      return { name, revision };
  }

  async invalidate(user: number, ids: number[], uncertainFavorites = false) {
    // Collaborators can change a list visible in other users' pages. Fence pending directory reads too.
    // Without a known owner, even an unseen list can move onto a cached first page.
    await this.db.execute({
      sql: `WITH affected AS MATERIALIZED (
          SELECT json_extract(query, '$.userId') AS directory, json_extract(l.value, '$.id') AS id
          FROM list_cache, json_each(CASE json_type(body) WHEN 'array' THEN body ELSE json_extract(body, '$.lists') END) AS l
          WHERE list_id=0 AND json_extract(query, '$.userId') IS NOT NULL
            AND json_extract(query, '$.followed') IS NULL AND json_extract(query, '$.collaborants') IS NULL
            AND json_extract(l.value, '$.id') IN (SELECT value FROM json_each(?1))
        )
        DELETE FROM list_cache WHERE list_id IN (SELECT value FROM json_each(?1))
        OR (list_id=0 AND (owner IS NOT NULL OR user_id=?2 OR json_extract(query, '$.userId') IS NULL
          OR json_extract(query, '$.userId')=?2 OR json_extract(query, '$.userId') IN (SELECT directory FROM affected)
          OR ?3 OR EXISTS (SELECT value FROM json_each(?1) EXCEPT SELECT id FROM affected)
          OR json_extract(query, '$.followed')='true' OR json_extract(query, '$.collaborants')='true'))
        OR (?3 AND (user_id=?2 OR owner IS NOT NULL OR json_extract(body, '$.type')='favorite'))`,
      args: [JSON.stringify(ids), user, Number(uncertainFavorites)],
    });
  }
}
