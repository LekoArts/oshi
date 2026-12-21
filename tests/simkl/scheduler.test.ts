import type { Client, InStatement, ResultSet } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimklClient } from '../../src/simkl/client';
import { SimklSchedulerBusyError, SimklUncertainOutcomeError } from '../../src/simkl/errors';
import {
  APP_GET_INTERVAL_MS,
  APP_POST_INTERVAL_MS,
  GET_INTERVAL_MS,
  POST_INTERVAL_MS,
  RateScheduler,
  rateSlots,
  type SqlExecutor,
} from '../../src/simkl/scheduler';
import { drive, json, memoryDb, sharedFileDb, stubFetch } from './helpers';

// Single-slot specs exercise the claim/lease mechanism itself; the per-user + app-guard pair is covered below.
const POST = { slots: [{ key: 'client:c:post', intervalMs: POST_INTERVAL_MS }] };
const GET = { slots: [{ key: 'client:c:get', intervalMs: GET_INTERVAL_MS }] };

const sqlOf = (s: InStatement | string) => (typeof s === 'string' ? s : s.sql).replace(/\s+/g, ' ').trim();
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const fakeResult = (rowsAffected: number, rows: Record<string, unknown>[] = []) =>
  ({ rowsAffected, rows, columns: [], columnTypes: [], lastInsertRowid: undefined, toJSON: () => ({}) }) as unknown as ResultSet;

/** Wraps a DB so a test can delay, observe or fake individual statements. */
function wrap(db: SqlExecutor, hook: (sql: string, run: () => Promise<ResultSet>) => Promise<ResultSet>): SqlExecutor {
  return { execute: ((stmt: InStatement) => hook(sqlOf(stmt), () => db.execute(stmt))) as Client['execute'] };
}

const isRenew = (sql: string) => sql.startsWith('UPDATE call_locks SET until');
const isAcquire = (sql: string) => sql.startsWith('INSERT INTO call_locks');
const isClaim = (sql: string) => sql.startsWith('INSERT INTO rate_slots');
const isLastAt = (sql: string) => sql.startsWith('SELECT key, last_at');

interface Span {
  user?: string;
  start: number;
  end: number;
  aborted?: boolean;
}

/** An upstream stand-in that takes `ms` (or hangs until aborted) and records its span. */
function work(spans: Span[], ms: number, user?: string) {
  return (signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      const span: Span = { user, start: Date.now(), end: NaN };
      spans.push(span);
      const t = setTimeout(() => {
        span.end = Date.now();
        resolve('ok');
      }, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        span.end = Date.now();
        span.aborted = true;
        reject(signal.reason);
      });
    });
}

function claimsRecorder() {
  const claims: { key: string; at: number }[] = [];
  return { claims, onClaim: (key: string, at: number) => claims.push({ key, at }) };
}

function expectSpaced(times: number[], interval: number) {
  const sorted = [...times].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1], `gap ${i}`).toBeGreaterThanOrEqual(interval);
}

function expectNoOverlap(spans: Span[]) {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) expect(sorted[i].start, `span ${i}`).toBeGreaterThanOrEqual(sorted[i - 1].end);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('claim spacing across instances (shared temp-file DB)', () => {
  it('5 concurrent POSTs across two instances are claimed ≥ 1050 ms apart', async () => {
    const { claims, onClaim } = claimsRecorder();
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db, { onClaim }));
    const spans: Span[] = [];
    await drive(Promise.all([0, 1, 2, 3, 4].map(i => (i % 2 ? a : b).runAttempt(POST, work(spans, 5)))));
    expect(claims).toHaveLength(5);
    expectSpaced(claims.map(c => c.at), POST_INTERVAL_MS);
  });

  it('30 concurrent GETs never exceed 10 claims in any 1-second window', async () => {
    const { claims, onClaim } = claimsRecorder();
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db, { onClaim }));
    const spans: Span[] = [];
    await drive(Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).runAttempt(GET, work(spans, 1)))));
    const times = claims.map(c => c.at).sort((x, y) => x - y);
    expect(times).toHaveLength(30);
    expectSpaced(times, GET_INTERVAL_MS);
    for (const t of times) expect(times.filter(u => u >= t && u < t + 1000).length).toBeLessThanOrEqual(10);
  });

  it.each([30, 200])('a caller whose claim is %i ms late still keeps spacing', async lateMs => {
    const { claims, onClaim } = claimsRecorder();
    const [dbA, dbB] = sharedFileDb(2);
    let lateClaims = 0;
    const late = wrap(dbB, async (sql, run) => {
      // Every second claim statement from this instance runs late, after its `now` was taken.
      if (isClaim(sql) && lateClaims++ % 2 === 1) await delay(lateMs);
      return run();
    });
    const a = new RateScheduler(dbA, { onClaim });
    const b = new RateScheduler(late, { onClaim });
    const spans: Span[] = [];
    await drive(Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).runAttempt(POST, work(spans, 5)))));
    expect(claims).toHaveLength(8);
    expectSpaced(claims.map(c => c.at), POST_INTERVAL_MS);
  });

  it('a caller that waited 2 s for the user lease still keeps spacing', async () => {
    const { claims, onClaim } = claimsRecorder();
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db, { onClaim }));
    const spans: Span[] = [];
    const holder = a.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 2000, '1'));
    await drive(delay(10));
    const waiter = b.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 5, '1'));
    const others = Array.from({ length: 25 }, (_, i) => (i % 2 ? a : b).runAttempt({ ...GET, userKey: `user:${100 + i}` }, work(spans, 5)));
    await drive(Promise.all([holder, waiter, ...others]));
    const waiterSpan = spans.find(s => s.user === '1' && s.start > 0 && s !== spans[0])!;
    expect(waiterSpan.start).toBeGreaterThanOrEqual(spans[0].end);
    expectSpaced(claims.map(c => c.at), GET_INTERVAL_MS);
  });

  it('a caller that waits 40 s for a POST slot renews its lease; no other call for that user starts during its fetch', async () => {
    const [dbA, dbB] = sharedFileDb(2);
    const t0 = Date.now();
    let renewals = 0;
    // Instance B cannot win a POST claim for the first 40 s (heavy contention), so its caller keeps waiting.
    const contended = wrap(dbB, async (sql, run) => {
      if (Date.now() < t0 + 40_000) {
        if (isClaim(sql)) return fakeResult(0);
        if (isLastAt(sql)) return fakeResult(0, [{ key: 'client:c:post', last_at: Date.now() }]);
      }
      if (isRenew(sql)) renewals++;
      return run();
    });
    const a = new RateScheduler(dbA);
    const b = new RateScheduler(contended);
    const spans: Span[] = [];
    const x = b.runAttempt({ ...POST, userKey: 'user:7' }, work(spans, 500, 'x'));
    await drive(delay(100));
    const y = a.runAttempt({ ...GET, userKey: 'user:7' }, work(spans, 500, 'y'));
    await drive(Promise.all([x, y]));
    const xs = spans.find(s => s.user === 'x')!;
    const ys = spans.find(s => s.user === 'y')!;
    expect(xs.start).toBeGreaterThanOrEqual(t0 + 40_000);
    expect(renewals).toBeGreaterThan(20);
    expect(ys.start).toBeGreaterThanOrEqual(xs.end);
  });
});

describe('user lease', () => {
  it('a renewal that fails (lease stolen after forced expiry) restarts the attempt without dispatching', async () => {
    const db = memoryDb();
    let stolen = false;
    const thief = wrap(db, async (sql, run) => {
      if (isRenew(sql) && !stolen) {
        stolen = true;
        await db.execute({ sql: "UPDATE call_locks SET holder = 'thief', until = ? WHERE key = 'user:1'", args: [Date.now() + 30_000] });
      }
      return run();
    });
    const s = new RateScheduler(thief);
    const spans: Span[] = [];
    const t0 = Date.now();
    await drive(s.runAttempt({ ...POST, userKey: 'user:1' }, work(spans, 5)));
    expect(stolen).toBe(true);
    expect(spans).toHaveLength(1);
    expect(spans[0].start).toBeGreaterThanOrEqual(t0 + 30_000);
  });

  it('a renewal sent at t=0 that returns at t=8 s gives the fetch a 17 s budget (abort at t=25 s)', async () => {
    const db = memoryDb();
    let renewSentAt = 0;
    let renews = 0;
    const slow = wrap(db, async (sql, run) => {
      if (isRenew(sql) && renews++ === 0) {
        renewSentAt = Date.now();
        await delay(8_000);
      }
      return run();
    });
    const s = new RateScheduler(slow);
    const spans: Span[] = [];
    const err = await drive(s.runAttempt({ ...POST, userKey: 'user:1' }, work(spans, 60_000))).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(spans).toHaveLength(1);
    expect(spans[0].aborted).toBe(true);
    expect(spans[0].start - renewSentAt).toBeGreaterThanOrEqual(8_000);
    expect(spans[0].end).toBe(renewSentAt + 25_000);
  });

  it('a renewal that returns at t=26 s never invokes fn and re-acquires the lease', async () => {
    const db = memoryDb();
    let renews = 0;
    let acquires = 0;
    let renewSentAt = 0;
    const slow = wrap(db, async (sql, run) => {
      if (isAcquire(sql)) acquires++;
      if (isRenew(sql) && renews++ === 0) {
        renewSentAt = Date.now();
        await delay(26_000);
      }
      return run();
    });
    const s = new RateScheduler(slow);
    const spans: Span[] = [];
    await drive(s.runAttempt({ ...POST, userKey: 'user:1' }, work(spans, 5)));
    expect(spans).toHaveLength(1);
    expect(spans[0].start).toBeGreaterThanOrEqual(renewSentAt + 26_000);
    expect(acquires).toBeGreaterThanOrEqual(2);
  });

  it('renewals that always take 26 s end with SimklSchedulerBusyError after 60 s and never call upstream', async () => {
    const db = memoryDb();
    const t0 = Date.now();
    // Renewals sent before the 60 s deadline take 26 s; later ones are fast, so an attempt that ignored
    // its cancellation would go on to dispatch once the last slow renewal returns.
    const slow = wrap(db, async (sql, run) => {
      if (isRenew(sql) && Date.now() < t0 + 60_000) await delay(26_000);
      return run();
    });
    const s = new RateScheduler(slow);
    const spans: Span[] = [];
    const p = s.runAttempt({ ...POST, userKey: 'user:1' }, work(spans, 5));
    const err = await drive(p).catch(e => e);
    expect(err).toBeInstanceOf(SimklSchedulerBusyError);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(60_000);
    expect(Date.now() - t0).toBeLessThan(61_000);
    await drive(delay(120_000));
    expect(spans).toHaveLength(0);
  });

  it('one user’s uncached calls never overlap (mixed GETs and POSTs from both instances, 300 ms upstream)', async () => {
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db));
    const spans: Span[] = [];
    await drive(
      Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? a : b).runAttempt({ ...(i % 3 ? GET : POST), userKey: 'user:1' }, work(spans, 300, '1')),
        ),
      ),
    );
    expect(spans).toHaveLength(10);
    expectNoOverlap(spans);
  });

  it('a slow live holder is aborted at 20 s and no second call for that user starts before the abort', async () => {
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db));
    const spans: Span[] = [];
    const slow = a.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 25_000, 'slow')).catch(e => e);
    await drive(delay(10));
    const next = b.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 5, 'next'));
    await drive(Promise.all([slow, next]));
    const s = spans.find(x => x.user === 'slow')!;
    const n = spans.find(x => x.user === 'next')!;
    expect(s.aborted).toBe(true);
    expect(s.end - s.start).toBe(20_000);
    expect(n.start).toBeGreaterThanOrEqual(s.end);
  });

  it('a lease row deleted by its holder is re-acquired by insert', async () => {
    const db = memoryDb();
    const s = new RateScheduler(db);
    const spans: Span[] = [];
    await drive(s.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 5)));
    expect((await db.execute("SELECT count(*) AS n FROM call_locks WHERE key = 'user:1'")).rows[0].n).toBe(0);
    await db.execute({ sql: "INSERT INTO call_locks VALUES ('user:1', 'other', ?)", args: [Date.now() + 30_000] });
    const t0 = Date.now();
    setTimeout(() => void db.execute("DELETE FROM call_locks WHERE key = 'user:1' AND holder = 'other'"), 500);
    await drive(s.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 5)));
    expect(spans[1].start - t0).toBeGreaterThanOrEqual(500);
    expect(spans[1].start - t0).toBeLessThan(1_000);
  });

  it('an expired lease of a crashed holder is taken over after 30 s', async () => {
    const db = memoryDb();
    const s = new RateScheduler(db);
    await drive(s.runAttempt(GET, work([], 1))); // creates tables
    const t0 = Date.now();
    await db.execute({ sql: "INSERT INTO call_locks VALUES ('user:1', 'crashed', ?)", args: [t0 + 30_000] });
    const spans: Span[] = [];
    await drive(s.runAttempt({ ...GET, userKey: 'user:1' }, work(spans, 5)));
    expect(spans[0].start - t0).toBeGreaterThan(30_000);
    expect(spans[0].start - t0).toBeLessThan(30_500);
  });
});

describe('per-user slots with an app-wide guard', () => {
  it('rateSlots: a user slot at the per-user caps plus the app guard; unknown users share one anon slot', () => {
    expect(rateSlots('c', 'get', 42)).toEqual([
      { key: 'client:c:user:42:get', intervalMs: GET_INTERVAL_MS },
      { key: 'client:c:app:get', intervalMs: APP_GET_INTERVAL_MS },
    ]);
    expect(rateSlots('c', 'post')).toEqual([
      { key: 'client:c:anon:post', intervalMs: POST_INTERVAL_MS },
      { key: 'client:c:app:post', intervalMs: APP_POST_INTERVAL_MS },
    ]);
    expect(GET_INTERVAL_MS).toBeGreaterThanOrEqual(100); // 10 GET/s per user
    expect(POST_INTERVAL_MS).toBeGreaterThanOrEqual(1000); // 1 POST/s per user
    expect(APP_GET_INTERVAL_MS).toBeGreaterThanOrEqual(20); // 50 GET/s per app
    expect(APP_POST_INTERVAL_MS).toBeGreaterThanOrEqual(200); // 5 POST/s per app
  });

  it('20 users x 3 POSTs across two instances: each user ≥ 1050 ms apart, the app ≥ 210 ms apart, both keys of a claim at the same instant', async () => {
    const { claims, onClaim } = claimsRecorder();
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db, { onClaim }));
    const spans: Span[] = [];
    const calls = Array.from({ length: 60 }, (_, i) => {
      const user = String(i % 20);
      return (i % 2 ? a : b).runAttempt({ slots: rateSlots('c', 'post', user), userKey: `user:${user}` }, work(spans, 5, user));
    });
    await drive(Promise.all(calls));
    expect(spans).toHaveLength(60);
    const app = claims.filter(c => c.key === 'client:c:app:post');
    expect(app).toHaveLength(60);
    expectSpaced(app.map(c => c.at), APP_POST_INTERVAL_MS);
    for (let u = 0; u < 20; u++) {
      const mine = claims.filter(c => c.key === `client:c:user:${u}:post`);
      expect(mine).toHaveLength(3);
      expectSpaced(mine.map(c => c.at), POST_INTERVAL_MS);
      for (const m of mine) expect(app.some(x => x.at === m.at)).toBe(true);
    }
    // Faster than one shared 1 POST/s slot would allow (60 POSTs ≥ 59 s), bounded by the app guard (≥ 59 × 210 ms).
    const times = app.map(c => c.at).sort((x, y) => x - y);
    expect(times.at(-1)! - times[0]).toBeLessThan(59 * POST_INTERVAL_MS);
  });

  it('two users GETting at full speed: each user stays ≤ 10 claims per second, the app ≤ 50', async () => {
    const { claims, onClaim } = claimsRecorder();
    const [a, b] = sharedFileDb(2).map(db => new RateScheduler(db, { onClaim }));
    const calls = Array.from({ length: 80 }, (_, i) => {
      const user = String(i % 2);
      return (i % 4 < 2 ? a : b).runAttempt({ slots: rateSlots('c', 'get', user), userKey: `user:${user}` }, work([], 1));
    });
    await drive(Promise.all(calls));
    const maxInWindow = (times: number[]) => {
      const t = [...times].sort((x, y) => x - y);
      let max = 0;
      for (let i = 0, j = 0; i < t.length; i++) {
        while (t[i] - t[j] >= 1000) j++;
        max = Math.max(max, i - j + 1);
      }
      return max;
    };
    for (const u of ['0', '1']) {
      const mine = claims.filter(c => c.key === `client:c:user:${u}:get`).map(c => c.at);
      expect(mine).toHaveLength(40);
      expect(maxInWindow(mine)).toBeLessThanOrEqual(10);
    }
    expect(maxInWindow(claims.filter(c => c.key === 'client:c:app:get').map(c => c.at))).toBeLessThanOrEqual(50);
  });

  it('a claim is all-or-nothing: a busy app guard leaves the user slot untouched', async () => {
    const db = memoryDb();
    const s = new RateScheduler(db);
    await drive(s.runAttempt({ slots: rateSlots('c', 'post', 'other') }, work([], 1)));
    const before = (await db.execute("SELECT count(*) AS n FROM rate_slots WHERE key = 'client:c:user:1:post'")).rows[0].n;
    const p = s.runAttempt({ slots: rateSlots('c', 'post', '1') }, work([], 1));
    await vi.advanceTimersByTimeAsync(APP_POST_INTERVAL_MS / 2);
    const during = (await db.execute("SELECT count(*) AS n FROM rate_slots WHERE key = 'client:c:user:1:post'")).rows[0].n;
    await drive(p);
    expect(before).toBe(0);
    expect(during).toBe(0);
  });
});

describe('scheduler through SimklClient', () => {
  it('single instance: upstream arrival spacing ≥ interval − 5 ms for 5 POSTs', async () => {
    const stub = stubFetch(() => json(200, {}));
    const c = new SimklClient({ clientId: 'c', db: memoryDb(), fetch: stub.fetch, random: () => 0 });
    await drive(Promise.all([1, 2, 3, 4, 5].map(i => c.request('POST /search/random', { body: { i } }))));
    expect(stub.calls).toHaveLength(5);
    expectSpaced(stub.calls.map(x => x.at), POST_INTERVAL_MS - 5);
  });

  it('with 80 ms added to every statement, 5 sequential POSTs complete and claim spacing holds', async () => {
    const { claims, onClaim } = claimsRecorder();
    const slowDb = wrap(memoryDb(), async (_sql, run) => {
      await delay(80);
      return run();
    });
    const stub = stubFetch(() => json(200, {}));
    const c = new SimklClient({ clientId: 'c', db: slowDb, fetch: stub.fetch, scheduler: new RateScheduler(slowDb, { onClaim }) });
    await drive(
      (async () => {
        for (let i = 0; i < 5; i++) await c.request('POST /sync/watched', { body: [], accessToken: 't', simklUserId: 1 });
      })(),
    );
    expect(stub.calls).toHaveLength(5);
    expectSpaced(claims.filter(x => x.key === 'client:c:user:1:post').map(x => x.at), POST_INTERVAL_MS);
    expectSpaced(claims.filter(x => x.key === 'client:c:app:post').map(x => x.at), APP_POST_INTERVAL_MS);
    expect(claims).toHaveLength(10);
  });

  // The sent attempt was a burst 429, which Simkl rejects before processing: the retry's busy error is a definite
  // no-send, not an uncertain outcome. (A `once` attempt whose outcome is unknown is never retried at all.)
  it('a busy error on a retry after a rejected once attempt is a definite no-send (SimklSchedulerBusyError)', async () => {
    const db = memoryDb();
    let slowRenewals = false;
    const wrapped = wrap(db, async (sql, run) => {
      if (slowRenewals && isRenew(sql)) await delay(26_000);
      return run();
    });
    const stub = stubFetch(() => {
      slowRenewals = true;
      return json(429, { error: 'rate_limit' });
    });
    const c = new SimklClient({ clientId: 'c', db: wrapped, fetch: stub.fetch, random: () => 0 });
    const err = await drive(c.request('POST /sync/history', { body: {}, accessToken: 't', simklUserId: 1 })).catch(e => e);
    expect(err).toBeInstanceOf(SimklSchedulerBusyError);
    expect(err).not.toBeInstanceOf(SimklUncertainOutcomeError);
    expect(stub.calls).toHaveLength(1);
  });

  it('the lease is released between retry attempts', async () => {
    const db = memoryDb();
    let duringBackoff: unknown;
    const stub = stubFetch((_call, i) => {
      if (i === 0) {
        setTimeout(async () => {
          duringBackoff = (await db.execute('SELECT count(*) AS n FROM call_locks')).rows[0].n;
        }, 500);
        return json(500, {});
      }
      return json(200, { ok: true });
    });
    const c = new SimklClient({ clientId: 'c', db, fetch: stub.fetch, random: () => 0 });
    await expect(drive(c.request('GET /sync/activities', { accessToken: 't', simklUserId: 1 }))).resolves.toEqual({ ok: true });
    expect(stub.calls).toHaveLength(2);
    expect(duringBackoff).toBe(0);
  });

  it('cached calls are not delayed by a held lease or a busy rate slot', async () => {
    const db = memoryDb();
    let release!: () => void;
    const stub = stubFetch(call =>
      call.url.pathname === '/sync/activities'
        ? new Promise<Response>(r => (release = () => r(json(200, {}))))
        : json(200, { title: 'Heat', ids: { simkl: 53536 } }),
    );
    const c = new SimklClient({ clientId: 'c', db, fetch: stub.fetch });
    const held = c.request('GET /sync/activities', { accessToken: 't', simklUserId: 1 });
    await drive(delay(50));
    expect(stub.calls).toHaveLength(1);
    const t0 = Date.now();
    await c.request('GET /movies/{id}', { params: { id: 53536 }, accessToken: 't', simklUserId: 1 });
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1].at).toBe(t0);
    release();
    await drive(held);
  });
});

describe('initialization', () => {
  it('a failed table setup does not poison the instance: the next call retries it', async () => {
    const db = memoryDb();
    let fail = true;
    const flaky: SqlExecutor = {
      execute: ((stmt: InStatement) => {
        if (fail) return Promise.reject(new Error('db waking up'));
        return db.execute(stmt);
      }) as SqlExecutor['execute'],
    };
    const s = new RateScheduler(flaky);
    await expect(s.init()).rejects.toThrow('db waking up');
    fail = false;
    await expect(s.init()).resolves.toBeUndefined();
    const rs = await db.execute("SELECT name FROM sqlite_master WHERE name = 'rate_slots'");
    expect(rs.rows).toHaveLength(1);
  });
});
