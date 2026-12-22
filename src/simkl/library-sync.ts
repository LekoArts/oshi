import { count } from '../server/metrics';
import { randomUUID } from 'node:crypto';
import type { Client, InStatement } from '@libsql/client';
import { writeTransaction } from '../auth/store';
import type { RequestOptions } from './client';
import type { EndpointKey } from './endpoints';
import { SimklApiError } from './errors';
import { simklId } from './links';

/**
 * Activities-first delta sync of a user's library into `library_items` (guides/sync on api.simkl.org):
 * check /sync/activities, pull everything once, then only `date_from` deltas for types whose timestamps moved,
 * an ID-only diff when `removed_from_list` moved, and a ratings delta when `rated_at` moved. All changes and the
 * new activities snapshot are committed together, fenced by a per-user lease, and only after every fetch succeeded.
 */

export type LibraryType = 'shows' | 'movies' | 'anime';
export const LIBRARY_TYPES: LibraryType[] = ['shows', 'movies', 'anime'];
/** The /sync/activities key for each library type. */
const ACTIVITY_KEY: Record<LibraryType, string> = { shows: 'tv_shows', movies: 'movies', anime: 'anime' };
/** Statuses a type can hold, used to split a pull that exceeds Simkl's per-call item cap. */
const STATUSES: Record<LibraryType, string[]> = {
  shows: ['watching', 'plantowatch', 'hold', 'completed', 'dropped'],
  movies: ['plantowatch', 'completed', 'dropped'],
  anime: ['watching', 'plantowatch', 'hold', 'completed', 'dropped'],
};

export const LEASE_MS = 120_000;
const WAIT_FOR_OTHER_MS = 10_000;
/**
 * How long a synced snapshot is served without asking Simkl again (api-rules §7: cache user data for minutes;
 * guides/sync: active apps sync every 15-30 minutes). Writes through this server invalidate it, and callers can
 * force a refresh.
 */
export const FRESH_MS = 15 * 60_000;
const POLL_MS = 250;

export type SyncRequest = <T>(key: EndpointKey, options?: Omit<RequestOptions, 'accessToken' | 'simklUserId'>) => Promise<T>;

export class LibraryLoadingError extends Error {
  constructor() {
    super('Your Simkl library is still loading — try again in a minute');
    this.name = 'LibraryLoadingError';
  }
}

type Json = Record<string, unknown>;
type Activities = Record<string, unknown>;

interface LibraryRow {
  type: LibraryType;
  simkl_id: number;
  status: string | null;
  user_rating: number | null;
  item: Json;
}

type Pulled = Partial<Record<LibraryType, Json[]>>;

interface Changes {
  /** Types replaced wholesale (initial pull). */
  replace: Pulled;
  upserts: Pulled;
  /** Per type, the complete set of IDs Simkl holds; local rows missing from it are deleted. */
  keep: Partial<Record<LibraryType, Set<number>>>;
  /** Rows of the ratings delta: full watchlist entries; `user_rating: null` means the rating was removed. */
  ratings: { type: LibraryType; entry: Json }[];
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The numeric Simkl ID of a library entry (`{ show: { ids } }`, `{ movie: { ids } }` or a bare `{ ids }`). */
function entryId(entry: Json): number | undefined {
  for (const media of [entry.show, entry.movie, entry.anime, entry]) {
    const n = isObj(media) && isObj(media.ids) ? simklId(media.ids) : undefined;
    if (n !== undefined) return n;
  }
  return undefined;
}

/** Thrown when a 2xx sync response does not have the documented shape; nothing is saved for that sync. */
class LibraryShapeError extends Error {
  constructor(what: string) {
    super(`Simkl returned an unexpected ${what} response; the library snapshot was left unchanged`);
    this.name = 'LibraryShapeError';
  }
}

/**
 * The entries of one type in an /sync/all-items or /sync/ratings body. An empty library or delta comes back as
 * `null`, `[]` or `{}`; anything else that isn't `{ <type>: [ {...} ] }` is malformed and fails the whole sync,
 * so a bad body can never advance the snapshot or wipe a category. Every entry must carry a numeric Simkl ID and,
 * when present, a `user_rating` of null or 1-10. A per-type request may only answer with that type's key (a shows
 * pull answering `{ movies: [...] }` must not read as "no shows" and wipe them); an untyped request may carry any type.
 */
const entriesOf = (body: unknown, type: LibraryType, what: string, allowed: readonly string[] = [type]): Json[] => {
  if (body === null || (Array.isArray(body) && body.length === 0)) return [];
  if (!isObj(body)) throw new LibraryShapeError(what);
  // An error envelope or any unknown top-level key is not a library body (it would otherwise read as "empty").
  if (Object.keys(body).some(k => !allowed.includes(k))) throw new LibraryShapeError(what);
  const list = body[type];
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every(isObj)) throw new LibraryShapeError(what);
  for (const e of list) {
    if (entryId(e) === undefined) throw new LibraryShapeError(what);
    const r = e.user_rating;
    if (r !== undefined && r !== null && !(Number.isInteger(r) && (r as number) >= 1 && (r as number) <= 10)) throw new LibraryShapeError(what);
  }
  return list;
};

/** IDs of an ID-only pull (entriesOf already guarantees each has one). */
const idsOf = (entries: Json[]): Set<number> => new Set(entries.map(e => entryId(e) as number));

const isMaxItems = (err: unknown) => err instanceof SimklApiError && err.status === 400 && err.code === 'max_items';
/** Watchlist-status buckets per type; only these moving calls for an /sync/all-items delta (guides/sync step 3). */
const STATUS_BUCKETS = ['watching', 'plantowatch', 'hold', 'completed', 'dropped', 'notinteresting'];
/**
 * A /sync/activities body: top-level `all` is a timestamp, or null on a brand-new account (guides/sync); each type
 * block present is an object, and a non-null `all` comes with at least one type block.
 */
const ACTIVITY_FIELDS = ['all', 'rated_at', 'removed_from_list', 'playback', ...STATUS_BUCKETS];
const isActivities = (a: unknown): a is Activities => {
  if (!isObj(a) || !(typeof a.all === 'string' || a.all === null)) return false;
  const blocks = LIBRARY_TYPES.map(t => a[ACTIVITY_KEY[t]]);
  if (blocks.some(b => b !== undefined && b !== null && !isObj(b))) return false;
  // A known timestamp that isn't a string or null would read as "unchanged" and let the watermark skip a real change.
  if (blocks.some(b => isObj(b) && ACTIVITY_FIELDS.some(f => b[f] !== undefined && b[f] !== null && typeof b[f] !== 'string'))) return false;
  return a.all === null || blocks.some(isObj);
};
const ts = (a: Activities | null, type: LibraryType, field: string): string | undefined => {
  const group = a?.[ACTIVITY_KEY[type]];
  const v = isObj(group) ? group[field] : undefined;
  return typeof v === 'string' ? v : undefined;
};

interface LibrarySyncOptions {
  db: Client;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Test hook: runs after every fetch succeeded, right before the commit transaction. */
  beforeCommit?: () => Promise<void>;
}

interface SyncState {
  version: number;
  hasSnapshot: boolean;
  episodeDates: boolean;
  syncedAt: number;
  /** Bumped by every write through this server. */
  dirtyGen: number;
  /** The dirtyGen the committed snapshot's activities read was taken under; fresh only while equal. */
  cleanGen: number;
}

export interface SyncResult {
  stale: boolean;
  /** Epoch ms when the served snapshot was last confirmed current against Simkl. */
  syncedAt: number;
}

export class LibrarySync {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: LibrarySyncOptions) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  }

  /**
   * Brings the user's snapshot up to date. Returns `stale: true` when another worker held the sync lease for the
   * whole wait and the existing snapshot is served as is; throws LibraryLoadingError when there is no snapshot yet.
   * A snapshot synced within `maxAgeMs` (default FRESH_MS) is served without any upstream call; `maxAgeMs: 0`
   * forces the activities check. `syncedAt` is when the served snapshot was last confirmed against Simkl.
   */
  async sync(simklUserId: number, request: SyncRequest, o: { maxAgeMs?: number; episodeDates?: boolean; tracingContext?: RequestOptions['tracingContext'] } = {}): Promise<SyncResult> {
    const maxAge = o.maxAgeMs ?? FRESH_MS;
    // Fresh = synced within maxAge and not invalidated by a write since the activities read it was built from.
    const isFresh = (s: SyncState) =>
      s.hasSnapshot && (!o.episodeDates || s.episodeDates) && maxAge > 0 && s.cleanGen === s.dirtyGen && s.syncedAt > this.now() - maxAge;
    const first = await this.state(simklUserId);
    count(o.tracingContext?.currentSpan, isFresh(first) ? 'snapshotHits' : 'snapshotMisses');
    if (isFresh(first)) return { stale: false, syncedAt: first.syncedAt };

    const holder = randomUUID();
    let lease = await this.acquire(simklUserId, holder);
    if (!lease) {
      const deadline = this.now() + WAIT_FOR_OTHER_MS;
      while (!lease && this.now() < deadline) {
        await this.sleep(POLL_MS);
        const s = await this.state(simklUserId);
        // Another worker committed a clean snapshot while we waited: it is current.
        if (s.version > first.version && s.hasSnapshot && (!o.episodeDates || s.episodeDates) && s.cleanGen === s.dirtyGen) return { stale: false, syncedAt: s.syncedAt };
        lease = await this.acquire(simklUserId, holder);
      }
      if (!lease) return this.served(simklUserId, o.episodeDates);
    }

    try {
      // Someone may have refreshed between our freshness check and the lease: don't ask Simkl again.
      if (maxAge > 0) {
        const s = await this.state(simklUserId);
        if (isFresh(s)) {
          await this.release(simklUserId, holder);
          return { stale: false, syncedAt: s.syncedAt };
        }
      }
      const activities = await request<unknown>('GET /sync/activities');
      if (!isActivities(activities)) throw new LibraryShapeError('activities');
      const prev = lease.activities;
      const changes: Changes = { replace: {}, upserts: {}, keep: {}, ratings: [] };
      // Upgrade once on demand; subsequent deltas must preserve recorded episode dates.
      const episodeDates = lease.episodeDates || !!o.episodeDates;
      const extra: Record<string, string> = episodeDates
        ? { extended: 'full', episode_watched_at: 'yes', include_all_episodes: 'original' } : {};
      if (prev === null || (episodeDates && !lease.episodeDates)) {
        for (const type of LIBRARY_TYPES) changes.replace[type] = await this.pull(request, type, extra);
      } else if (prev.all !== activities.all) {
        await this.collectDeltas(request, prev, activities, changes, extra);
      }
      await this.o.beforeCommit?.();
      const committed = await this.commit(simklUserId, holder, lease.version, lease.dirtyGen, activities, changes, episodeDates);
      if (committed) {
        // A write that landed mid-sync left the snapshot dirty: what this sync read may predate it.
        const after = await this.state(simklUserId);
        return { stale: after.dirtyGen > after.cleanGen, syncedAt: after.syncedAt };
      }
      // Fenced out: a newer worker owns the snapshot now and ours is discarded.
      return this.served(simklUserId, o.episodeDates);
    } catch (err) {
      await this.release(simklUserId, holder);
      throw err;
    }
  }

  /** The existing snapshot served as is (another worker owns the sync), or "still loading" when there is none. */
  private async served(simklUserId: number, episodeDates?: boolean): Promise<SyncResult> {
    const s = await this.state(simklUserId);
    if (s.hasSnapshot && (!episodeDates || s.episodeDates)) return { stale: true, syncedAt: s.syncedAt };
    throw new LibraryLoadingError();
  }

  private async release(simklUserId: number, holder: string) {
    await this.o.db.execute({
      sql: 'UPDATE library_sync SET lease_holder = NULL, lease_until = NULL WHERE simkl_user_id = ? AND lease_holder = ?',
      args: [simklUserId, holder],
    });
  }

  /** Records that the user just used a tool (at most one write a minute). */
  async touch(simklUserId: number): Promise<void> {
    const now = this.now();
    await this.o.db.execute({
      sql: `INSERT INTO user_activity (simkl_user_id, last_tool_at) VALUES (?, ?)
            ON CONFLICT(simkl_user_id) DO UPDATE SET last_tool_at = excluded.last_tool_at WHERE last_tool_at <= ?`,
      args: [simklUserId, now, now - 60_000],
    });
  }

  /** When the user last used a tool, or 0 if never. */
  async lastActive(simklUserId: number): Promise<number> {
    const rs = await this.o.db.execute({ sql: 'SELECT last_tool_at FROM user_activity WHERE simkl_user_id = ?', args: [simklUserId] });
    return Number(rs.rows[0]?.last_tool_at ?? 0);
  }

  /**
   * Marks the user's snapshot as needing an activities check on the next read: called after every write through
   * this server, including uncertain outcomes. The snapshot and its age stay, so reads never lose data. A sync that
   * read activities before this call commits its data but not as fresh (its generation is older).
   */
  async invalidate(simklUserId: number): Promise<void> {
    await this.o.db.execute({ sql: 'UPDATE library_sync SET dirty_gen = dirty_gen + 1 WHERE simkl_user_id = ?', args: [simklUserId] });
  }

  /** The /sync/activities object of the user's current snapshot, or null when there is no snapshot yet. */
  async activities(simklUserId: number): Promise<Activities | null> {
    const rs = await this.o.db.execute({ sql: 'SELECT activities_json FROM library_sync WHERE simkl_user_id = ?', args: [simklUserId] });
    const raw = rs.rows[0]?.activities_json;
    return raw == null ? null : (JSON.parse(String(raw)) as Activities);
  }

  async freshAt(user: number) {
    const s = await this.state(user);
    return s.hasSnapshot && s.cleanGen === s.dirtyGen && s.syncedAt > this.now() - FRESH_MS ? s.syncedAt : undefined;
  }

  /** Rows of the user's snapshot, newest additions first. */
  async items(simklUserId: number, filter: { type?: LibraryType; status?: string; id?: number; ids?: number[] } = {}): Promise<LibraryRow[]> {
    const where = ['simkl_user_id = ?'];
    const args: (string | number)[] = [simklUserId];
    if (filter.ids?.length) {
      where.push(`simkl_id IN (${filter.ids.map(() => '?').join(',')})`);
      args.push(...filter.ids);
    }
    if (filter.id) where.push('simkl_id = ?') && args.push(filter.id);
    if (filter.type) where.push('type = ?') && args.push(filter.type);
    if (filter.status) where.push('status = ?') && args.push(filter.status);
    const rs = await this.o.db.execute({
      sql: `SELECT type, simkl_id, status, user_rating, data_json FROM library_items WHERE ${where.join(' AND ')}
            ORDER BY json_extract(data_json, '$.added_to_watchlist_at') DESC, simkl_id`,
      args,
    });
    return rs.rows.map(r => {
      const item = JSON.parse(String(r.data_json)) as Json;
      const rating = r.user_rating === null ? null : Number(r.user_rating);
      return {
        type: String(r.type) as LibraryType,
        simkl_id: Number(r.simkl_id),
        status: r.status === null ? null : String(r.status),
        user_rating: rating,
        item: { ...item, user_rating: rating },
      };
    });
  }

  private async state(simklUserId: number): Promise<SyncState> {
    const row = (
      await this.o.db.execute({
        sql: 'SELECT version, activities_json, synced_at, dirty_gen, clean_gen, episode_dates FROM library_sync WHERE simkl_user_id = ?',
        args: [simklUserId],
      })
    ).rows[0];
    return {
      version: Number(row?.version ?? 0),
      hasSnapshot: row?.activities_json != null,
      syncedAt: Number(row?.synced_at ?? 0),
      episodeDates: Number(row?.episode_dates) === 1,
      dirtyGen: Number(row?.dirty_gen ?? 0),
      cleanGen: Number(row?.clean_gen ?? 0),
    };
  }

  private async acquire(simklUserId: number, holder: string) {
    const now = this.now();
    await this.o.db.execute({ sql: 'INSERT OR IGNORE INTO library_sync (simkl_user_id, version) VALUES (?, 0)', args: [simklUserId] });
    const row = (
      await this.o.db.execute({
        sql: `UPDATE library_sync SET lease_holder = ?, lease_until = ?
              WHERE simkl_user_id = ? AND (lease_until IS NULL OR lease_until < ?)
              RETURNING version, activities_json, dirty_gen, episode_dates`,
        args: [holder, now + LEASE_MS, simklUserId, now],
      })
    ).rows[0];
    if (!row) return null;
    return {
      version: Number(row.version),
      episodeDates: Number(row?.episode_dates) === 1,
      dirtyGen: Number(row.dirty_gen),
      activities: row.activities_json == null ? null : (JSON.parse(String(row.activities_json)) as Activities),
    };
  }

  /**
   * guides/sync step 3: compare bucket by bucket and call only what moved, every `date_from` being the saved
   * snapshot's top-level `all`, passed exactly as Simkl returned it.
   */
  private async collectDeltas(request: SyncRequest, prev: Activities, next: Activities, changes: Changes, extra: Record<string, string>) {
    // Exactly as Simkl returned it; null on a brand-new account, where leaving date_from off returns everything.
    const from = typeof prev.all === 'string' ? prev.all : undefined;
    const since: Record<string, string> = from ? { date_from: from } : {};
    const moved = (t: LibraryType, field: string) => ts(prev, t, field) !== ts(next, t, field);

    const listMoved = LIBRARY_TYPES.filter(t => STATUS_BUCKETS.some(b => moved(t, b)));
    if (listMoved.length) Object.assign(changes.upserts, await this.pullTypes(request, listMoved, { ...since, ...extra }));

    const removedMoved = LIBRARY_TYPES.filter(t => moved(t, 'removed_from_list'));
    if (removedMoved.length) {
      const pulled = await this.pullTypes(request, removedMoved, { extended: 'simkl_ids_only' });
      for (const t of removedMoved) changes.keep[t] = idsOf(pulled[t] ?? []);
    }

    // A first rating moves rated_at from absent to set, which counts as moved too.
    const ratedMoved = LIBRARY_TYPES.filter(t => moved(t, 'rated_at'));
    if (ratedMoved.length) {
      // No rating segment: a filter would drop the `user_rating: null` rows that carry removals.
      const pulled = await this.pullRatings(request, ratedMoved, from);
      for (const t of ratedMoved) for (const e of pulled[t] ?? []) changes.ratings.push({ type: t, entry: e });
    }
  }

  /**
   * The given types' /sync/all-items entries: one combined call when several types are needed (falling back to
   * per-type calls on `400 max_items`), else the single type, itself split by status on `400 max_items`.
   */
  private async pullTypes(request: SyncRequest, types: LibraryType[], query: Record<string, string>): Promise<Pulled> {
    const out: Pulled = {};
    if (types.length > 1) {
      try {
        const body = await request<unknown>('GET /sync/all-items/{type}/{status}', { params: { ...query } });
        for (const t of types) out[t] = entriesOf(body, t, 'library', LIBRARY_TYPES);
        return out;
      } catch (err) {
        if (!isMaxItems(err)) throw err;
      }
    }
    for (const t of types) out[t] = await this.pull(request, t, query);
    return out;
  }

  private async pullRatings(request: SyncRequest, types: LibraryType[], from: string | undefined): Promise<Pulled> {
    const out: Pulled = {};
    const get = (type?: LibraryType) =>
      request<unknown>('GET /sync/ratings/{type}/{rating}', { params: { ...(type ? { type } : {}), ...(from ? { date_from: from } : {}) } });
    if (types.length > 1) {
      try {
        const body = await get();
        for (const t of types) out[t] = entriesOf(body, t, 'ratings', LIBRARY_TYPES);
        return out;
      } catch (err) {
        if (!isMaxItems(err)) throw err;
      }
    }
    for (const t of types) out[t] = entriesOf(await get(t), t, 'ratings');
    return out;
  }

  /** One type, split by status if Simkl refuses the whole type with `400 max_items`. */
  private async pull(request: SyncRequest, type: LibraryType, query: Record<string, string>): Promise<Json[]> {
    try {
      return entriesOf(await request<unknown>('GET /sync/all-items/{type}/{status}', { params: { type, ...query } }), type, 'library');
    } catch (err) {
      if (!isMaxItems(err)) throw err;
    }
    const out: Json[] = [];
    for (const status of STATUSES[type]) {
      out.push(...entriesOf(await request<unknown>('GET /sync/all-items/{type}/{status}', { params: { type, status, ...query } }), type, 'library'));
    }
    return out;
  }

  private async commit(simklUserId: number, holder: string, version: number, gen: number, activities: Activities, c: Changes, episodeDates: boolean) {
    return writeTransaction(this.o.db, async tx => {
      const fence = await tx.execute({
        sql: `UPDATE library_sync SET version = version + 1, lease_holder = NULL, lease_until = NULL, activities_json = ?, synced_at = ?,
              clean_gen = ?, episode_dates = ? WHERE simkl_user_id = ? AND lease_holder = ? AND version = ?`,
        args: [JSON.stringify(activities), this.now(), gen, Number(episodeDates), simklUserId, holder, version],
      });
      if (fence.rowsAffected !== 1) {
        await tx.rollback();
        return false;
      }
      const upsert = (type: LibraryType, e: Json, ratingOnly = false): InStatement | undefined => {
        const id = entryId(e);
        if (id === undefined) return undefined;
        const rating = typeof e.user_rating === 'number' ? e.user_rating : null;
        return {
          sql: `INSERT INTO library_items (simkl_user_id, type, simkl_id, status, data_json, user_rating) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (simkl_user_id, type, simkl_id) DO UPDATE SET status = excluded.status, data_json = ${ratingOnly && episodeDates
                  ? `json_set(library_items.data_json, '$.user_rating', excluded.user_rating, '$.status', excluded.status, '$.user_rated_at', json_extract(excluded.data_json, '$.user_rated_at'))`
                  : 'excluded.data_json'},
                user_rating = excluded.user_rating`,
          args: [simklUserId, type, id, typeof e.status === 'string' ? e.status : null, JSON.stringify(e), rating],
        };
      };
      const stmts: (InStatement | undefined)[] = [];
      for (const [type, list] of Object.entries(c.replace) as [LibraryType, Json[]][]) {
        stmts.push({ sql: 'DELETE FROM library_items WHERE simkl_user_id = ? AND type = ?', args: [simklUserId, type] });
        for (const e of list) stmts.push(upsert(type, e));
      }
      for (const [type, list] of Object.entries(c.upserts) as [LibraryType, Json[]][]) for (const e of list) stmts.push(upsert(type, e));
      // Ratings don't include recorded episode dates. Preserve hydrated snapshots on conflict.
      const merges: (InStatement | undefined)[] = c.ratings.map(({ type, entry }) => {
        const rating = typeof entry.user_rating === 'number' ? entry.user_rating : null;
        if (typeof entry.status === 'string') return upsert(type, { ...entry, user_rating: rating }, true);
        const id = entryId(entry);
        return id === undefined
          ? undefined
          : {
              sql: `UPDATE library_items SET user_rating = ?, data_json = json_patch(json_set(data_json, '$.user_rating', ?), json_object('user_rated_at', ?))
                    WHERE simkl_user_id = ? AND type = ? AND simkl_id = ?`,
              args: [rating, rating, rating && typeof entry.user_rated_at === 'string' ? entry.user_rated_at : null, simklUserId, type, id],
            };
      });
      for (const batch of [stmts, merges]) {
        const defined = batch.filter((x): x is InStatement => x !== undefined);
        if (defined.length) await tx.batch(defined);
      }
      // Deletions last, so no merged row can bring back an item Simkl no longer holds.
      for (const [type, keep] of Object.entries(c.keep) as [LibraryType, Set<number>][]) {
        const local = await tx.execute({
          sql: 'SELECT simkl_id FROM library_items WHERE simkl_user_id = ? AND type = ?',
          args: [simklUserId, type],
        });
        // Removing an item also wipes its rating on Simkl; deleting the row drops both.
        const gone = local.rows.map(r => Number(r.simkl_id)).filter(id => !keep.has(id));
        if (gone.length) {
          await tx.batch(
            gone.map(id => ({
              sql: 'DELETE FROM library_items WHERE simkl_user_id = ? AND type = ? AND simkl_id = ?',
              args: [simklUserId, type, id],
            })),
          );
        }
      }
      await tx.commit();
      return true;
    });
  }
}
