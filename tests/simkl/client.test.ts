import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_VERSION,
  BURST_RETRY_MS,
  HISTORY_LOCK_WINDOW_MS,
  LIST_LOCK_WINDOW_MS,
  LOCK_RETRY_MS,
  SimklClient,
  chunkSyncBody,
  nextNewYorkMidnight,
} from '../../src/simkl/client';
import { ENDPOINTS, endpointKey, type EndpointKey } from '../../src/simkl/endpoints';
import {
  SimklApiError,
  SimklAuthError,
  SimklClientIdError,
  SimklQuotaError,
  SimklSchedulerBusyError,
  SimklUncertainOutcomeError,
} from '../../src/simkl/errors';
import { drive, headersOf, json, memoryDb, stubFetch, type Call } from './helpers';

const TOKEN = 'user-access-token-123';

function client(respond: (call: Call, i: number) => Response | Promise<Response>) {
  const stub = stubFetch(respond);
  const c = new SimklClient({
    clientId: 'test-client-id',
    db: memoryDb(),
    fetch: stub.fetch,
    publicBaseUrl: 'https://oshi.example',
    random: () => 0,
  });
  return { c, calls: stub.calls };
}

/** Params that satisfy every path template in the table. */
const PARAMS: Record<string, string | number> = {
  type: 'movies',
  id: 1,
  file: 'today_100',
  filter: 'all',
  param: 'all',
  genre: 'all',
  country: 'all',
  network: 'all',
  year: 2026,
  month: 1,
  sort: 'rank',
  status: 'all',
  rating: '10',
  userId: 7,
  user_id: 7,
  user_code: 'ABC',
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('SimklClient request shape', () => {
  const callable = [...ENDPOINTS.values()].filter(e => !('excluded' in e.mapping));

  it.each(callable.map(e => [endpointKey(e)]))('%s carries client_id, app-name, app-version and User-Agent, and Authorization only if uncached', async key => {
    const ep = ENDPOINTS.get(key as EndpointKey)!;
    const { c, calls } = client(() => (ep.redirect ? new Response(null, { status: 302, headers: { location: 'https://simkl.com/x' } }) : json(200, {})));
    await drive(c.request(key as EndpointKey, { params: PARAMS, body: ep.method === 'GET' ? undefined : {}, accessToken: TOKEN }));
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url.host).toBe(ep.rateClass === 'cdn' ? 'data.simkl.in' : 'api.simkl.com');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('app-name')).toBe('oshi');
    expect(url.searchParams.get('app-version')).toBe(APP_VERSION);
    expect(headersOf(init).get('user-agent')).toBe(`oshi/${APP_VERSION} (+https://oshi.example)`);
    if (ep.method === 'POST') expect(headersOf(init).get('content-type')).toBe('application/json');
    expect(init.method).toBe(ep.method);
    expect(headersOf(init).get('authorization')).toBe(ep.rateClass === 'cached' || ep.rateClass === 'cdn' ? null : `Bearer ${TOKEN}`);
  });

  it('sends the user token to uncached catalog endpoints (AUTH V2 answers 401 user_token_required without one)', async () => {
    const { c, calls } = client(() => json(200, []));
    await drive(c.request('GET /search/{type}', { params: { type: 'movie', q: 'heat' }, accessToken: TOKEN }));
    expect(headersOf(calls[0].init).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].url.pathname).toBe('/search/movie');
    expect(calls[0].url.searchParams.get('q')).toBe('heat');
  });

  it('drops optional trailing segments', async () => {
    const { c, calls } = client(() => json(200, {}));
    await drive(c.request('GET /sync/all-items/{type}/{status}', { params: { type: 'shows', date_from: '2026-01-01T00:00:00Z' } }));
    await drive(c.request('GET /sync/ratings/{type}/{rating}', { params: { type: 'movies' } }));
    expect(calls[0].url.pathname).toBe('/sync/all-items/shows');
    expect(calls[1].url.pathname).toBe('/sync/ratings/movies');
  });

  it('keeps commas literal in path segments but still encodes other unsafe characters', async () => {
    const { c, calls } = client(() => json(200, {}));
    await drive(c.request('GET /sync/ratings/{type}/{rating}', { params: { type: 'movies', rating: '8,9,10' } }));
    await drive(c.request('GET /lists/{id}', { params: { id: '1/../x?y' } }));
    expect(calls[0].url.pathname).toBe('/sync/ratings/movies/8,9,10');
    expect(calls[1].url.pathname).toBe('/lists/1%2F..%2Fx%3Fy');
  });

  it('refuses excluded (scrobble) endpoints without calling Simkl', async () => {
    const { c, calls } = client(() => json(200, {}));
    await expect(c.request('POST /scrobble/start', { body: {} })).rejects.toThrow(/excluded/);
    expect(calls).toHaveLength(0);
  });

  it('returns the Location of redirect endpoints without following it', async () => {
    const { c, calls } = client(() => new Response(null, { status: 302, headers: { location: 'https://simkl.com/movies/53536/heat' } }));
    const r = await drive(c.request('GET /redirect', { params: { to: 'simkl', imdb: 'tt0113277' } }));
    expect(r).toEqual({ location: 'https://simkl.com/movies/53536/heat' });
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('strips our echoed app params from redirect targets, keeping other query params', async () => {
    const loc = 'https://simkl.com/tv/11121/breaking-bad?client_id=test-client-id&app-name=oshi&app-version=1&s=2';
    const { c } = client(() => new Response(null, { status: 302, headers: { location: loc } }));
    const r = await drive(c.request('GET /redirect', { params: { to: 'simkl', imdb: 'tt0903747' } }));
    expect(r).toEqual({ location: 'https://simkl.com/tv/11121/breaking-bad?s=2' });
  });

  it('isolates dated airing caches by user and never reuses a relative day', async () => {
    const { c, calls } = client(() => json(200, []));
    const get = (simklUserId: number, date?: string) => drive(c.request('GET /tv/airing', { simklUserId, accessToken: TOKEN, params: { date } }));
    for (const id of [1, 1, 2]) await get(id, '23-12-2026');
    expect(calls).toHaveLength(2);
    for (const date of [undefined, 'today', 'tomorrow']) {
      await get(1, date);
      await get(1, date);
    }
    expect(calls).toHaveLength(8);
  });

  it('caches cached-endpoint responses by URL', async () => {
    const { c, calls } = client(() => json(200, { title: 'Heat', ids: { simkl: 53536 } }));
    const a = await drive(c.request('GET /movies/{id}', { params: { id: 53536 } }));
    const b = await drive(c.request('GET /movies/{id}', { params: { id: 53536 } }));
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });
});

describe('SimklClient error handling', () => {
  it('429 rate_limit is retried after about a second each time (no exponential backoff), at most 5 attempts, ignoring Retry-After', async () => {
    const { c, calls } = client(() => json(429, { error: 'rate_limit' }, { 'retry-after': '36000' }));
    const p = drive(c.request('GET /search/{type}', { params: { type: 'movie', q: 'x' } }));
    await expect(p).rejects.toBeInstanceOf(SimklApiError);
    expect(calls).toHaveLength(5);
    const gaps = calls.slice(1).map((call, i) => call.at - calls[i].at);
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(BURST_RETRY_MS);
      expect(gap).toBeLessThan(BURST_RETRY_MS + 500);
    }
  });

  it('429 rate_limit then success returns the data', async () => {
    const { c, calls } = client((_c, i) => (i < 2 ? json(429, { error: 'rate_limit' }) : json(200, [{ ok: 1 }])));
    await expect(drive(c.request('GET /search/{type}', { params: { type: 'movie', q: 'x' } }))).resolves.toEqual([{ ok: 1 }]);
    expect(calls).toHaveLength(3);
  });

  it('429 user_limit_exceeded → SimklQuotaError with the next New York midnight, no retry', async () => {
    const { c, calls } = client(() => json(429, { error: 'user_limit_exceeded' }));
    const err = await drive(c.request('GET /sync/activities', { accessToken: TOKEN })).catch(e => e);
    expect(err).toBeInstanceOf(SimklQuotaError);
    // 2026-12-20 12:00Z is 07:00 EST; next midnight EST = 2026-12-21T05:00Z
    expect((err as SimklQuotaError).resetAt.toISOString()).toBe('2026-12-21T05:00:00.000Z');
    expect(calls).toHaveLength(1);
  });

  it('429 app_limit_exceeded with Retry-After uses the header', async () => {
    const { c } = client(() => json(429, { error: 'app_limit_exceeded' }, { 'retry-after': '120' }));
    const err = await drive(c.request('GET /sync/activities', { accessToken: TOKEN })).catch(e => e);
    expect((err as SimklQuotaError).resetAt.toISOString()).toBe('2026-12-20T12:02:00.000Z');
  });

  it('nextNewYorkMidnight is correct across both DST boundaries', () => {
    // Spring forward 2026-03-08 02:00 EST → EDT
    expect(nextNewYorkMidnight(new Date('2026-03-07T12:00:00Z')).toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(nextNewYorkMidnight(new Date('2026-03-08T12:00:00Z')).toISOString()).toBe('2026-03-09T04:00:00.000Z');
    // Fall back 2026-11-01 02:00 EDT → EST
    expect(nextNewYorkMidnight(new Date('2026-10-31T12:00:00Z')).toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(nextNewYorkMidnight(new Date('2026-11-01T12:00:00Z')).toISOString()).toBe('2026-11-02T05:00:00.000Z');
    // Just before and after New York midnight
    expect(nextNewYorkMidnight(new Date('2026-12-21T04:59:59Z')).toISOString()).toBe('2026-12-21T05:00:00.000Z');
    expect(nextNewYorkMidnight(new Date('2026-12-21T05:00:00Z')).toISOString()).toBe('2026-12-22T05:00:00.000Z');
  });

  it('400 RATE_LIMIT (history write lock) → retried shortly, not after a 20 s backoff; a once write is retried too', async () => {
    const { c, calls } = client((_c, i) => (i < 2 ? json(400, { error: 'RATE_LIMIT' }) : json(201, { added: 1 })));
    await expect(drive(c.request('POST /sync/history', { body: { movies: [] }, accessToken: TOKEN }))).resolves.toEqual({ added: 1 });
    expect(calls).toHaveLength(3);
    for (let i = 1; i < calls.length; i++) {
      const gap = calls[i].at - calls[i - 1].at;
      expect(gap).toBeGreaterThanOrEqual(LOCK_RETRY_MS);
      expect(gap).toBeLessThan(LOCK_RETRY_MS + 1_500);
    }
  });

  it('400 RATE_LIMIT that never clears → error once the 20 s lock window has passed', async () => {
    const { c, calls } = client(() => json(400, { error: 'RATE_LIMIT' }));
    await expect(drive(c.request('POST /sync/history/edit-dates', { body: {}, accessToken: TOKEN }))).rejects.toBeInstanceOf(SimklApiError);
    expect(calls).toHaveLength(1 + HISTORY_LOCK_WINDOW_MS / LOCK_RETRY_MS);
    expect(calls.at(-1)!.at - calls[0].at).toBeGreaterThanOrEqual(HISTORY_LOCK_WINDOW_MS);
    expect(calls.at(-1)!.at - calls[0].at).toBeLessThan(HISTORY_LOCK_WINDOW_MS + 10_000);
  });

  it('400 rate_limit (custom-lists lock) on a list write → retried shortly; gives up after the 60 s window', async () => {
    const ok = client((_c, i) => (i === 0 ? json(400, { error: 'rate_limit', message: 'Your lists are being updated, try again in a minute' }) : json(200, { ok: 1 })));
    await expect(drive(ok.c.request('POST /lists/{id}/items', { params: { id: 7 }, body: { movies: [] }, accessToken: TOKEN }))).resolves.toEqual({ ok: 1 });
    expect(ok.calls).toHaveLength(2);
    expect(ok.calls[1].at - ok.calls[0].at).toBeLessThan(LOCK_RETRY_MS + 1_500);

    const stuck = client(() => json(400, { error: 'rate_limit' }));
    await expect(drive(stuck.c.request('POST /lists', { body: { name: 'x' }, accessToken: TOKEN }))).rejects.toBeInstanceOf(SimklApiError);
    expect(stuck.calls).toHaveLength(1 + LIST_LOCK_WINDOW_MS / LOCK_RETRY_MS);
  });

  it('400 rate_limit (lowercase) on a /sync write is a sync lock: one retry after a short wait, never the 60 s list window', async () => {
    const stuck = client(() => json(400, { error: 'rate_limit' }));
    await expect(drive(stuck.c.request('POST /sync/add-to-list', { body: { movies: [] }, accessToken: TOKEN }))).rejects.toBeInstanceOf(SimklApiError);
    expect(stuck.calls).toHaveLength(2);
    expect(stuck.calls[1].at - stuck.calls[0].at).toBeLessThan(LIST_LOCK_WINDOW_MS);
  });

  it('a spent daily allowance is remembered: no further uncached call for that user until the reset', async () => {
    const { c, calls } = client(() => json(429, { error: 'user_limit_exceeded' }, { 'retry-after': '3600' }));
    await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(() => undefined);
    expect(calls).toHaveLength(1);
    const again = await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(e => e);
    expect(again).toBeInstanceOf(SimklQuotaError);
    expect((again as SimklQuotaError).resetAt.toISOString()).toBe('2026-12-20T13:00:00.000Z');
    expect(calls).toHaveLength(1);
    // Another user is unaffected; cached endpoints are never blocked.
    await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 2 })).catch(() => undefined);
    expect(calls).toHaveLength(2);
    vi.setSystemTime(new Date('2026-12-20T13:00:01Z'));
    await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(() => undefined);
    expect(calls).toHaveLength(3);
  });

  it('app_limit_exceeded blocks every user until the reset', async () => {
    const { c, calls } = client(() => json(429, { error: 'app_limit_exceeded' }, { 'retry-after': '60' }));
    await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(() => undefined);
    const other = await drive(c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 9 })).catch(e => e);
    expect(other).toBeInstanceOf(SimklQuotaError);
    expect(calls).toHaveLength(1);
  });

  it('a call queued behind one that spends the allowance is not sent (re-checked at dispatch)', async () => {
    const { c, calls } = client(() => json(429, { error: 'user_limit_exceeded' }, { 'retry-after': '3600' }));
    const both = await drive(
      Promise.all([
        c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 }).catch(e => e),
        c.request('GET /sync/playback', { accessToken: TOKEN, simklUserId: 1 }).catch(e => e),
      ]),
    );
    expect(both.every(e => e instanceof SimklQuotaError)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('a remembered quota block is shared by clients on the same DB and namespaced by client_id', async () => {
    const db = memoryDb();
    const stub = stubFetch(() => json(429, { error: 'user_limit_exceeded' }, { 'retry-after': '3600' }));
    const mk = (clientId: string) => new SimklClient({ clientId, db, fetch: stub.fetch, random: () => 0 });
    await drive(mk('cid-a').request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(() => undefined);
    const sibling = await drive(mk('cid-a').request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(e => e);
    expect(sibling).toBeInstanceOf(SimklQuotaError);
    expect(stub.calls).toHaveLength(1);
    await drive(mk('cid-b').request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 })).catch(() => undefined);
    expect(stub.calls).toHaveLength(2);
  });

  it('the quota block is stored before the lease is released: a queued call never races a slow block write', async () => {
    const db = memoryDb();
    const slow = new Proxy(db, {
      get(target, prop, recv) {
        if (prop !== 'execute') return Reflect.get(target, prop, recv);
        return async (stmt: string | { sql: string; args?: unknown }) => {
          const sql = typeof stmt === 'string' ? stmt : stmt.sql;
          if (sql.startsWith('INSERT INTO quota_blocks')) await new Promise(r => setTimeout(r, 2_000));
          return target.execute(stmt as never);
        };
      },
    });
    const stub = stubFetch(() => json(429, { error: 'user_limit_exceeded' }, { 'retry-after': '3600' }));
    const c = new SimklClient({ clientId: 'cid', db: slow, fetch: stub.fetch, random: () => 0 });
    const both = await drive(
      Promise.all([
        c.request('GET /sync/activities', { accessToken: TOKEN, simklUserId: 1 }).catch(e => e),
        c.request('GET /sync/playback', { accessToken: TOKEN, simklUserId: 1 }).catch(e => e),
      ]),
    );
    expect(both.every(e => e instanceof SimklQuotaError)).toBe(true);
    expect(stub.calls).toHaveLength(1);
  });

  it('a once write rejected by a lock, then blocked by a spent allowance, is a quota error, not uncertain', async () => {
    const db = memoryDb();
    const stub = stubFetch(async () => {
      // Another request spends the allowance while this write waits out the lock.
      await db.execute({
        sql: 'INSERT INTO quota_blocks (key, code, until) VALUES (?, ?, ?)',
        args: ['user:cid:1', 'user_limit_exceeded', Date.now() + 3_600_000],
      });
      return json(400, { error: 'RATE_LIMIT' });
    });
    const c = new SimklClient({ clientId: 'cid', db, fetch: stub.fetch, random: () => 0 });
    const err = await drive(c.request('POST /sync/history', { body: { movies: [] }, accessToken: TOKEN, simklUserId: 1 })).catch(e => e);
    expect(err).toBeInstanceOf(SimklQuotaError);
    expect(err).not.toBeInstanceOf(SimklUncertainOutcomeError);
    expect(stub.calls).toHaveLength(1);
  });

  it('a dispatch-time quota lookup that outlasts the fetch budget sends nothing: a once write is not uncertain', async () => {
    const db = memoryDb();
    let lookups = 0;
    const slow = new Proxy(db, {
      get(target, prop, recv) {
        if (prop !== 'execute') return Reflect.get(target, prop, recv);
        return async (stmt: string | { sql: string; args?: unknown }) => {
          const sql = typeof stmt === 'string' ? stmt : stmt.sql;
          // The first lookup runs before scheduling; the second, inside the attempt, takes longer than the 20 s budget.
          if (sql.startsWith('SELECT code, until FROM quota_blocks') && ++lookups === 2) await new Promise(r => setTimeout(r, 21_000));
          return target.execute(stmt as never);
        };
      },
    });
    const stub = stubFetch(() => json(201, {}));
    const c = new SimklClient({ clientId: 'cid', db: slow, fetch: stub.fetch, random: () => 0 });
    const err = await drive(c.request('POST /sync/history', { body: { movies: [] }, accessToken: TOKEN, simklUserId: 1 })).catch(e => e);
    expect(err).toBeInstanceOf(SimklSchedulerBusyError);
    expect(err).not.toBeInstanceOf(SimklUncertainOutcomeError);
    expect(stub.calls).toHaveLength(0);
  });

  it('412 client_id_failed → SimklClientIdError, no retry', async () => {
    const { c, calls } = client(() => json(412, { error: 'client_id_failed' }));
    await expect(drive(c.request('GET /search/id', { params: { imdb: 'tt1' } }))).rejects.toBeInstanceOf(SimklClientIdError);
    expect(calls).toHaveLength(1);
  });

  it('treats a premium refusal as terminal, not an authentication failure', async () => {
    const { c, calls } = client(() => json(403, { error: 'premium_only' }));
    await expect(c.request('POST /lists', { accessToken: TOKEN, body: { name: 'Test' } })).rejects.toThrow(/PRO or VIP.*Do not retry/);
    expect(calls).toHaveLength(1);
  });

  it('401 → SimklAuthError, no retry', async () => {
    const { c, calls } = client(() => json(401, { error: 'invalid_token' }));
    await expect(drive(c.request('GET /users/settings', { accessToken: TOKEN }))).rejects.toBeInstanceOf(SimklAuthError);
    expect(calls).toHaveLength(1);
  });

  it('500 is retried for a read', async () => {
    const { c, calls } = client((_c, i) => (i < 2 ? json(500, {}) : json(200, { ok: true })));
    await expect(drive(c.request('GET /sync/activities', { accessToken: TOKEN }))).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  it('500 is retried for an idempotent write', async () => {
    const { c, calls } = client((_c, i) => (i < 1 ? json(503, {}) : json(201, { ok: true })));
    await expect(drive(c.request('POST /sync/add-to-list', { body: { movies: [] }, accessToken: TOKEN }))).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it('500 on POST /sync/history → SimklUncertainOutcomeError with exactly one upstream call', async () => {
    const { c, calls } = client(() => json(500, {}));
    await expect(drive(c.request('POST /sync/history', { body: { movies: [] }, accessToken: TOKEN }))).rejects.toBeInstanceOf(
      SimklUncertainOutcomeError,
    );
    expect(calls).toHaveLength(1);
  });

  it('a network error on a once write is an uncertain outcome; on a read it is retried', async () => {
    const once = client(() => Promise.reject(new TypeError('fetch failed')));
    await expect(drive(once.c.request('POST /lists', { body: {}, accessToken: TOKEN }))).rejects.toBeInstanceOf(SimklUncertainOutcomeError);
    expect(once.calls).toHaveLength(1);
    const readc = client((_c, i) => (i === 0 ? Promise.reject(new TypeError('fetch failed')) : json(200, {})));
    await expect(drive(readc.c.request('GET /sync/activities', { accessToken: TOKEN }))).resolves.toEqual({});
    expect(readc.calls).toHaveLength(2);
  });

  it('once writes still retry 429 rate_limit (rejected before processing)', async () => {
    const { c, calls } = client((_c, i) => (i === 0 ? json(429, { error: 'rate_limit' }) : json(201, { ok: 1 })));
    await expect(drive(c.request('POST /sync/history', { body: {}, accessToken: TOKEN }))).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  });

  it('error messages carry no token, client_id or query string', async () => {
    const { c } = client(() => json(418, { error: 'teapot' }));
    const err = (await drive(c.request('GET /sync/activities', { accessToken: TOKEN })).catch(e => e)) as Error;
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain('test-client-id');
    expect(err.message).not.toContain('?');
  });
});

describe('batching', () => {
  it('chunkSyncBody keeps at most 50 items per body across keys', () => {
    const body = {
      movies: Array.from({ length: 70 }, (_, i) => ({ ids: { simkl: i } })),
      shows: Array.from({ length: 40 }, (_, i) => ({ ids: { simkl: 1000 + i } })),
      to: 'plantowatch',
    };
    const parts = chunkSyncBody(body);
    expect(parts).toHaveLength(3);
    for (const p of parts) {
      const n = ((p.movies as unknown[]) ?? []).length + ((p.shows as unknown[]) ?? []).length;
      expect(n).toBeLessThanOrEqual(50);
      expect(p.to).toBe('plantowatch');
    }
  });

});

describe('response bodies are read inside the bounded attempt', () => {
  /** A 200 whose body never finishes; like real fetch, the stream errors when the request's signal aborts. */
  const stalledBody = (call: Call) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"added":'));
          call.init.signal?.addEventListener('abort', () => controller.error(call.init.signal?.reason ?? new Error('aborted')));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  it('a stalled body on a once-class write times out as an uncertain outcome after one upstream call', async () => {
    const { c, calls } = client(call => stalledBody(call));
    const p = c.request('POST /sync/history', { body: { movies: [{ ids: { simkl: 1 } }] }, accessToken: TOKEN, simklUserId: 7 });
    await expect(drive(p, 100)).rejects.toBeInstanceOf(SimklUncertainOutcomeError);
    expect(calls).toHaveLength(1);
  });

  it('an interrupted body on a read is retried', async () => {
    const { c, calls } = client((_call, i) =>
      i === 0
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"x":'));
                controller.error(new Error('connection reset'));
              },
            }),
            { status: 200 },
          )
        : json(200, { ok: true }),
    );
    await expect(drive(c.request('GET /users/settings', { accessToken: TOKEN, simklUserId: 7 }))).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it('a complete but malformed 200 body is an uncertain outcome for writes (any retry class) and an error for reads, never retried', async () => {
    const malformed = () => new Response('{"added": {"movies": 1', { status: 200, headers: { 'content-type': 'application/json' } });
    for (const key of ['POST /sync/history', 'POST /sync/add-to-list'] as const) {
      const { c, calls } = client(malformed);
      await expect(drive(c.request(key, { body: { movies: [{ ids: { simkl: 1 } }] }, accessToken: TOKEN, simklUserId: 7 }))).rejects.toBeInstanceOf(
        SimklUncertainOutcomeError,
      );
      expect(calls).toHaveLength(1);
    }
    const { c, calls } = client(malformed);
    await expect(drive(c.request('GET /users/settings', { accessToken: TOKEN, simklUserId: 7 }))).rejects.toMatchObject({ code: 'invalid_response' });
    expect(calls).toHaveLength(1);
  });
});
