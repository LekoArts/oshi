import type { Client } from '@libsql/client';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../../src/auth/store';
import { SimklClient } from '../../src/simkl/client';
import { FRESH_MS, LEASE_MS, LibraryLoadingError, LibrarySync, type SyncRequest } from '../../src/simkl/library-sync';
import { RateScheduler } from '../../src/simkl/scheduler';
import { json, stubFetch, type Call } from './helpers';
import { tempDbUrl } from '../helpers/temp-db';

const USER = 4242;
const show = (id: number, status = 'watching', extra: Record<string, unknown> = {}) => ({
  show: { title: `Show ${id}`, ids: { simkl: id, slug: `show-${id}` } },
  status,
  ...extra,
});
const movie = (id: number, status = 'plantowatch', extra: Record<string, unknown> = {}) => ({
  movie: { title: `Movie ${id}`, ids: { simkl: id, slug: `movie-${id}` } },
  status,
  ...extra,
});
const acts = (o: { all: string; shows?: Record<string, string>; movies?: Record<string, string>; anime?: Record<string, string> }) => ({
  all: o.all,
  tv_shows: { all: 'T0', rated_at: 'T0', removed_from_list: 'T0', ...o.shows },
  movies: { all: 'T0', rated_at: 'T0', removed_from_list: 'T0', ...o.movies },
  anime: { all: 'T0', rated_at: 'T0', removed_from_list: 'T0', ...o.anime },
});

/** The path + sorted query of a call (no client_id/app params), e.g. `GET /sync/all-items/shows?date_from=T0`. */
function describeCall(c: Call): string {
  const q = [...c.url.searchParams.entries()]
    .filter(([k]) => !['client_id', 'app-name', 'app-version'].includes(k))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return `${c.init.method ?? 'GET'} ${c.url.pathname}${q ? `?${q}` : ''}`;
}

type Routes = Record<string, unknown | (() => Response)>;

const dbs: Client[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

async function setup(count = 1) {
  const url = tempDbUrl();
  const list = Array.from({ length: count }, () => openDb(url));
  dbs.push(...list);
  await migrate(list[0]);
  let routes: Routes = {};
  const stub = stubFetch(call => {
    const key = describeCall(call);
    const r = routes[key];
    if (r === undefined) return json(500, { error: `unrouted ${key}` });
    return typeof r === 'function' ? (r as () => Response)() : json(200, r);
  });
  const clock = { t: Date.now() };
  const make = (db: Client, extra: Partial<ConstructorParameters<typeof LibrarySync>[0]> = {}) => {
    const client = new SimklClient({
      clientId: 'cid',
      db,
      fetch: stub.fetch,
      apiBaseUrl: 'https://api.simkl.test',
      scheduler: new RateScheduler(db, { random: () => 0 }),
      random: () => 0,
    });
    const request: SyncRequest = (key, o) => client.request(key, { ...o, accessToken: 'tok', simklUserId: USER });
    const sync = new LibrarySync({ db, now: () => clock.t, sleep: async ms => void (clock.t += ms), ...extra });
    return { sync, request };
  };
  return {
    dbs: list,
    stub,
    clock,
    make,
    route: (r: Routes) => void (routes = r),
    calls: () => stub.calls.map(describeCall),
    reset: () => void stub.calls.splice(0),
  };
}

const initialRoutes = (a = acts({ all: 'A1' })): Routes => ({
  'GET /sync/activities': a,
  'GET /sync/all-items/shows': { shows: [show(1), show(2, 'completed', { user_rating: 8 })] },
  'GET /sync/all-items/movies': { movies: [movie(10)] },
  'GET /sync/all-items/anime': {},
});

async function seed(t: Awaited<ReturnType<typeof setup>>) {
  const { sync, request } = t.make(t.dbs[0]);
  t.route(initialRoutes());
  expect(await sync.sync(USER, request)).toMatchObject({ stale: false });
  t.reset();
  // Past the freshness window, so the next sync checks Simkl (the window itself has its own tests).
  t.clock.t += FRESH_MS;
  return { sync, request };
}

describe('library sync', () => {
  it('initial sync pulls every type sequentially after /sync/activities', async () => {
    const t = await setup();
    const { sync } = await seed(t);
    const rows = await sync.items(USER);
    expect(rows.map(r => `${r.type}:${r.simkl_id}:${r.status}:${r.user_rating}`).sort()).toEqual([
      'movies:10:plantowatch:null',
      'shows:1:watching:null',
      'shows:2:completed:8',
    ]);
  });

  it('initial sync request order', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    t.route(initialRoutes());
    await sync.sync(USER, request);
    expect(t.calls()).toEqual([
      'GET /sync/activities',
      'GET /sync/all-items/shows',
      'GET /sync/all-items/movies',
      'GET /sync/all-items/anime',
    ]);
  });

  it('unchanged activities make no all-items call', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route(initialRoutes());
    expect(await sync.sync(USER, request)).toMatchObject({ stale: false });
    expect(t.calls()).toEqual(['GET /sync/activities']);
  });

  it('a moved status bucket uses a date_from delta anchored at the saved top-level `all` and applies status moves', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { all: 'T1', completed: 'T1' } }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(1, 'completed'), show(3, 'plantowatch')] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/all-items/shows?date_from=A1']);
    const shows = await sync.items(USER, { type: 'shows' });
    expect(shows.map(r => `${r.simkl_id}:${r.status}`).sort()).toEqual(['1:completed', '2:completed', '3:plantowatch']);
  });

  it('two types with moved status buckets use one combined delta', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { all: 'T2', watching: 'T2' }, movies: { all: 'T3', plantowatch: 'T3' } }),
      'GET /sync/all-items?date_from=A1': { shows: [show(4)], movies: [movie(11)] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/all-items?date_from=A1']);
    expect((await sync.items(USER)).map(r => r.simkl_id).sort((a, b) => a - b)).toEqual([1, 2, 4, 10, 11]);
  });

  it('a moved removed_from_list fetches IDs only and deletes the missing row with its rating', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }),
      'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: 1 } } }] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/all-items/shows?extended=simkl_ids_only']);
    const shows = await sync.items(USER, { type: 'shows' });
    expect(shows.map(r => r.simkl_id)).toEqual([1]);
    const rated = await t.dbs[0].execute('SELECT COUNT(*) AS n FROM library_items WHERE user_rating IS NOT NULL');
    expect(Number(rated.rows[0].n)).toBe(0);
  });

  it('a moved rated_at fetches a ratings delta without a rating segment; null clears the rating', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { rated_at: 'T1' } }),
      'GET /sync/ratings/shows?date_from=A1': { shows: [show(2, 'completed', { user_rating: null }), show(1, 'watching', { user_rating: 6 })] },
    });
    await sync.sync(USER, request);
    // A rating-only change never calls /sync/all-items.
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/ratings/shows?date_from=A1']);
    const byId = Object.fromEntries((await sync.items(USER, { type: 'shows' })).map(r => [r.simkl_id, r]));
    expect(byId[2].user_rating).toBeNull();
    expect(byId[2].item.user_rating).toBeNull();
    expect(byId[1].user_rating).toBe(6);
  });

  it('a snapshot synced within the freshness window is served with no upstream call; maxAgeMs 0 forces the check', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    t.route(initialRoutes());
    const first = await sync.sync(USER, request);
    expect(first.syncedAt).toBe(t.clock.t);
    t.reset();
    t.clock.t += FRESH_MS - 1;
    expect(await sync.sync(USER, request)).toEqual({ stale: false, syncedAt: first.syncedAt });
    expect(t.calls()).toEqual([]);
    expect(await sync.sync(USER, request, { maxAgeMs: 0 })).toEqual({ stale: false, syncedAt: t.clock.t });
    expect(t.calls()).toEqual(['GET /sync/activities']);
    t.reset();
    t.clock.t += FRESH_MS; // exactly one window after the forced check: due again
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities']);
  });

  it('touch records tool activity at most once a minute; lastActive reads it', async () => {
    const t = await setup();
    const { sync } = t.make(t.dbs[0]);
    expect(await sync.lastActive(USER)).toBe(0);
    const t0 = t.clock.t;
    await sync.touch(USER);
    t.clock.t += 59_999;
    await sync.touch(USER);
    expect(await sync.lastActive(USER)).toBe(t0);
    t.clock.t += 1;
    await sync.touch(USER);
    expect(await sync.lastActive(USER)).toBe(t0 + 60_000);
  });

  it('invalidate makes the next read check Simkl and keeps the snapshot rows', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    t.route(initialRoutes());
    await sync.sync(USER, request);
    t.reset();
    await sync.invalidate(USER);
    expect(await sync.items(USER)).toHaveLength(3);
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities']);
  });

  it('a write that lands while a sync is in flight is not lost: the committed snapshot is not fresh', async () => {
    const t = await setup(2);
    const { request } = await seed(t);
    let release!: () => void;
    let reached!: () => void;
    const atCommit = new Promise<void>(r => (reached = r));
    const w = t.make(t.dbs[0], {
      beforeCommit: () =>
        new Promise<void>(r => {
          release = r;
          reached();
        }),
    });
    t.route({ 'GET /sync/activities': acts({ all: 'A1' }) });
    const p = w.sync.sync(USER, request);
    await atCommit;
    // The write's invalidation arrives through another instance's DB connection.
    await t.make(t.dbs[1]!).sync.invalidate(USER);
    release();
    // The in-flight sync committed what it read, but says so: its data may predate the write.
    expect((await p).stale).toBe(true);
    t.reset();
    const plain = t.make(t.dbs[0]);
    await plain.sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities']);
    // That check under the new generation makes the snapshot fresh again.
    t.reset();
    await plain.sync.sync(USER, request);
    expect(t.calls()).toEqual([]);
  });

  it('a brand-new account (activities.all null) syncs, and its first activity pulls everything without date_from', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    t.route({
      'GET /sync/activities': { all: null },
      'GET /sync/all-items/shows': null,
      'GET /sync/all-items/movies': null,
      'GET /sync/all-items/anime': null,
    });
    expect(await sync.sync(USER, request)).toMatchObject({ stale: false });
    expect(await sync.items(USER)).toEqual([]);
    t.reset();
    t.clock.t += FRESH_MS;
    t.route({
      'GET /sync/activities': { all: 'A1', movies: { all: 'T1', plantowatch: 'T1' } },
      'GET /sync/all-items/movies': { movies: [movie(10)] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/all-items/movies']);
    expect((await sync.items(USER)).map(r => r.simkl_id)).toEqual([10]);
  });

  it('a playback-only change makes no library request', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({ 'GET /sync/activities': acts({ all: 'A2', movies: { all: 'T1', playback: 'T1' } }) });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities']);
    expect(JSON.parse(String((await t.dbs[0].execute('SELECT activities_json FROM library_sync')).rows[0].activities_json)).all).toBe('A2');
  });

  it("a type's first rating (rated_at absent before) is fetched", async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    const noRating = { ...acts({ all: 'A1' }), movies: { all: 'T0', removed_from_list: 'T0' } };
    t.route({ ...initialRoutes(), 'GET /sync/activities': noRating });
    await sync.sync(USER, request);
    t.reset();
    t.clock.t += FRESH_MS;
    t.route({
      'GET /sync/activities': { ...noRating, all: 'A2', movies: { all: 'T1', rated_at: 'T1', removed_from_list: 'T0' } },
      'GET /sync/ratings/movies?date_from=A1': { movies: [movie(10, 'plantowatch', { user_rating: 7 })] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/ratings/movies?date_from=A1']);
    expect((await sync.items(USER, { type: 'movies' }))[0].user_rating).toBe(7);
  });

  it('matches cold membership after rating a planned movie and clearing its rating', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', movies: { rated_at: 'T1' } }),
      'GET /sync/ratings/movies?date_from=A1': { movies: [movie(10, 'completed', { user_rating: 9 })] },
    });
    await sync.sync(USER, request);
    expect(await sync.items(USER, { type: 'movies' })).toMatchObject([{ status: 'completed', user_rating: 9 }]);
    t.clock.t += FRESH_MS;
    const final = acts({ all: 'A3', movies: { rated_at: 'T2' } });
    t.route({
      'GET /sync/activities': final,
      'GET /sync/ratings/movies?date_from=A2': { movies: [{ movie: movie(10).movie, user_rating: null }] },
    });
    await sync.sync(USER, request);
    const fresh = await setup();
    const cold = fresh.make(fresh.dbs[0]);
    fresh.route({ ...initialRoutes(final), 'GET /sync/all-items/movies': { movies: [movie(10, 'completed', { user_rating: null })] } });
    await cold.sync.sync(USER, cold.request);
    expect(await sync.items(USER)).toEqual(await cold.sync.items(USER));
  });

  it('ratings rows are merged as full entries; several types use one untyped ratings call', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { rated_at: 'T1' }, movies: { rated_at: 'T1' } }),
      'GET /sync/ratings?date_from=A1': {
        shows: [show(1, 'completed', { user_rating: 9, last_watched_at: 'W' })],
        movies: [movie(12, 'completed', { user_rating: 5 })],
      },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/ratings?date_from=A1']);
    const rows = Object.fromEntries((await sync.items(USER)).map(r => [`${r.type}:${r.simkl_id}`, r]));
    expect(rows['shows:1'].status).toBe('completed');
    expect(rows['shows:1'].item.last_watched_at).toBe('W');
    expect(rows['shows:1'].user_rating).toBe(9);
    expect(rows['movies:12'].user_rating).toBe(5);
  });

  it('a combined delta refused with 400 max_items falls back to per-type pulls', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { watching: 'T1' }, movies: { completed: 'T1' } }),
      'GET /sync/all-items?date_from=A1': () => json(400, { error: 'max_items', message: 'Too many items' }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(5)] },
      'GET /sync/all-items/movies?date_from=A1': { movies: [movie(13)] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual([
      'GET /sync/activities',
      'GET /sync/all-items?date_from=A1',
      'GET /sync/all-items/shows?date_from=A1',
      'GET /sync/all-items/movies?date_from=A1',
    ]);
    expect((await sync.items(USER)).map(r => r.simkl_id).sort((a, b) => a - b)).toEqual([1, 2, 5, 10, 13]);
  });

  it('removals in two types use one combined ID-only call', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' }, movies: { removed_from_list: 'T1' } }),
      'GET /sync/all-items?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: 2 } } }], movies: [] },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toEqual(['GET /sync/activities', 'GET /sync/all-items?extended=simkl_ids_only']);
    expect((await sync.items(USER)).map(r => `${r.type}:${r.simkl_id}`)).toEqual(['shows:2']);
  });

  it.each([
    ['activities that are not an object with a string `all`', { 'GET /sync/activities': 'oops' }],
    [
      'an ID-only body whose type is not a list',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: 'nope' } },
    ],
    [
      'an ID-only entry without a Simkl ID',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: {} } }] } },
    ],
    [
      'a per-type ID-only body answering with another type (must not wipe the shows)',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { movies: [{ movie: { ids: { simkl: 5 } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is `true`',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: true } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is `[123]`',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: [123] } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is an unsafe integer',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: 2 ** 60 } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is an exponent string',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: '1e3' } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is a fraction',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: 1.5 } } }] } },
    ],
    [
      'an ID-only entry whose Simkl ID is zero',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }), 'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [{ show: { ids: { simkl: 0 } } }] } },
    ],
    ['activities whose status timestamp is not a string', { 'GET /sync/activities': acts({ all: 'A2', shows: { watching: 123 as unknown as string } }) }],
    [
      'a delta body that is not an object',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { watching: 'T1' } }), 'GET /sync/all-items/shows?date_from=A1': 42 },
    ],
    [
      'a delta body with an unknown top-level key',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { watching: 'T1' } }), 'GET /sync/all-items/shows?date_from=A1': { shows: [], episodes: [] } },
    ],
    [
      'a delta entry without a Simkl ID',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { watching: 'T1' } }), 'GET /sync/all-items/shows?date_from=A1': { shows: [{ show: { title: 'x', ids: {} }, status: 'watching' }] } },
    ],
    [
      'a delta entry with an invalid user_rating',
      { 'GET /sync/activities': acts({ all: 'A2', shows: { watching: 'T1' } }), 'GET /sync/all-items/shows?date_from=A1': { shows: [show(1, 'watching', { user_rating: 'ten' })] } },
    ],
    ['activities whose type block is not an object', { 'GET /sync/activities': { all: 'A2', movies: 'x' } }],
  ])('a malformed response (%s) fails the sync and changes nothing', async (_name, routes) => {
    const t = await setup();
    const { sync, request } = await seed(t);
    const before = await sync.items(USER);
    t.route(routes as Routes);
    await expect(sync.sync(USER, request)).rejects.toThrow(/unexpected/);
    expect(await sync.items(USER)).toEqual(before);
    const stored = await t.dbs[0].execute('SELECT activities_json, lease_holder FROM library_sync');
    expect(JSON.parse(String(stored.rows[0].activities_json)).all).toBe('A1');
    expect(stored.rows[0].lease_holder).toBeNull();
  });

  it('a failure mid-sync keeps the old snapshot and the next call retries from it', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    const before = await sync.items(USER);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { all: 'T1', watching: 'T1', removed_from_list: 'T1' } }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(9)] },
      'GET /sync/all-items/shows?extended=simkl_ids_only': () => json(404, { error: 'not_found' }),
    });
    await expect(sync.sync(USER, request)).rejects.toThrow();
    expect(await sync.items(USER)).toEqual(before);
    const stored = await t.dbs[0].execute({ sql: 'SELECT activities_json, lease_holder FROM library_sync WHERE simkl_user_id = ?', args: [USER] });
    expect(JSON.parse(String(stored.rows[0].activities_json)).all).toBe('A1');
    expect(stored.rows[0].lease_holder).toBeNull();

    t.reset();
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { all: 'T1', watching: 'T1', removed_from_list: 'T1' } }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(9)] },
      'GET /sync/all-items/shows?extended=simkl_ids_only': { shows: [1, 9].map(id => ({ show: { ids: { simkl: id } } })) },
    });
    await sync.sync(USER, request);
    expect(t.calls()).toContain('GET /sync/all-items/shows?date_from=A1');
    expect((await sync.items(USER, { type: 'shows' })).map(r => r.simkl_id).sort()).toEqual([1, 9]);
  });

  it('two concurrent syncs for one user make one upstream sequence', async () => {
    const t = await setup(2);
    const a = t.make(t.dbs[0]);
    const b = t.make(t.dbs[1], { sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))) });
    t.route(initialRoutes());
    const [ra, rb] = await Promise.all([a.sync.sync(USER, a.request), b.sync.sync(USER, b.request)]);
    expect([ra.stale, rb.stale]).toEqual([false, false]);
    expect(t.calls().filter(c => c === 'GET /sync/activities')).toHaveLength(1);
    expect(t.calls()).toHaveLength(4);
  });

  it('lease expiry before commit: the stale worker is fenced out and cannot release the new lease', async () => {
    const t = await setup(2);
    await seed(t);
    let releaseA!: () => void;
    let reachedA!: () => void;
    const aAtCommit = new Promise<void>(r => (reachedA = r));
    const a = t.make(t.dbs[0], {
      beforeCommit: () =>
        new Promise<void>(r => {
          releaseA = r;
          reachedA();
        }),
    });
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { all: 'T1', dropped: 'T1' } }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(1, 'dropped')] },
    });
    const pa = a.sync.sync(USER, a.request);
    await aAtCommit;

    t.clock.t += LEASE_MS + 1;
    let bReleaseHeld!: () => void;
    let bHolding!: () => void;
    const bAtCommit = new Promise<void>(r => (bHolding = r));
    const b = t.make(t.dbs[1], {
      beforeCommit: () =>
        new Promise<void>(r => {
          bReleaseHeld = r;
          bHolding();
        }),
    });
    t.route({
      'GET /sync/activities': acts({ all: 'A3', shows: { all: 'T2', hold: 'T2' } }),
      'GET /sync/all-items/shows?date_from=A1': { shows: [show(1, 'hold')] },
    });
    const pb = b.sync.sync(USER, b.request);
    await bAtCommit;
    const leaseB = (await t.dbs[0].execute({ sql: 'SELECT lease_holder FROM library_sync WHERE simkl_user_id = ?', args: [USER] })).rows[0]
      .lease_holder;
    expect(leaseB).not.toBeNull();

    // A wakes while B still holds the lease: A's commit is discarded and B's lease survives.
    releaseA();
    expect(await pa).toMatchObject({ stale: true });
    const afterA = (await t.dbs[0].execute({ sql: 'SELECT lease_holder, activities_json FROM library_sync WHERE simkl_user_id = ?', args: [USER] }))
      .rows[0];
    expect(afterA.lease_holder).toBe(leaseB);
    expect(JSON.parse(String(afterA.activities_json)).all).toBe('A1');

    bReleaseHeld();
    expect(await pb).toMatchObject({ stale: false });
    const row = (await b.sync.items(USER, { type: 'shows' })).find(r => r.simkl_id === 1);
    expect(row?.status).toBe('hold');
    const final = (await t.dbs[0].execute({ sql: 'SELECT activities_json FROM library_sync WHERE simkl_user_id = ?', args: [USER] })).rows[0];
    expect(JSON.parse(String(final.activities_json)).all).toBe('A3');
  });

  it('no snapshot and a lease held elsewhere → still loading', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    await t.dbs[0].execute({
      sql: 'INSERT INTO library_sync (simkl_user_id, version, lease_holder, lease_until) VALUES (?, 0, ?, ?)',
      args: [USER, 'other', t.clock.t + LEASE_MS],
    });
    await expect(sync.sync(USER, request)).rejects.toBeInstanceOf(LibraryLoadingError);
    expect(t.calls()).toEqual([]);
  });

  it('an existing snapshot with a lease held elsewhere is served stale', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    await t.dbs[0].execute({
      sql: 'UPDATE library_sync SET lease_holder = ?, lease_until = ? WHERE simkl_user_id = ?',
      args: ['other', t.clock.t + LEASE_MS, USER],
    });
    expect(await sync.sync(USER, request)).toMatchObject({ stale: true });
    expect(t.calls()).toEqual([]);
  });

  it('400 max_items splits the pull by status', async () => {
    const t = await setup();
    const { sync, request } = t.make(t.dbs[0]);
    t.route({
      ...initialRoutes(),
      'GET /sync/all-items/shows': () => json(400, { error: 'max_items' }),
      'GET /sync/all-items/shows/watching': { shows: [show(1)] },
      'GET /sync/all-items/shows/plantowatch': {},
      'GET /sync/all-items/shows/hold': {},
      'GET /sync/all-items/shows/completed': { shows: [show(2, 'completed')] },
      'GET /sync/all-items/shows/dropped': {},
    });
    await sync.sync(USER, request);
    expect(t.calls().slice(0, 7)).toEqual([
      'GET /sync/activities',
      'GET /sync/all-items/shows',
      'GET /sync/all-items/shows/watching',
      'GET /sync/all-items/shows/plantowatch',
      'GET /sync/all-items/shows/hold',
      'GET /sync/all-items/shows/completed',
      'GET /sync/all-items/shows/dropped',
    ]);
    expect((await sync.items(USER, { type: 'shows' })).map(r => r.simkl_id).sort()).toEqual([1, 2]);
  });

  it('a failing status split keeps the old snapshot', async () => {
    const t = await setup();
    const { sync, request } = await seed(t);
    const before = await sync.items(USER);
    t.route({
      'GET /sync/activities': acts({ all: 'A2', shows: { removed_from_list: 'T1' } }),
      'GET /sync/all-items/shows?extended=simkl_ids_only': () => json(400, { error: 'max_items' }),
      'GET /sync/all-items/shows/watching?extended=simkl_ids_only': { shows: [] },
      'GET /sync/all-items/shows/plantowatch?extended=simkl_ids_only': () => json(400, { error: 'max_items' }),
    });
    await expect(sync.sync(USER, request)).rejects.toThrow(/max_items/);
    expect(await sync.items(USER)).toEqual(before);
  });
});
