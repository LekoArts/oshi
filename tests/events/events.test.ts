import { afterEach, describe, expect, it, vi } from 'vitest';
import { EPISODE_AIRING } from '../../src/events/episode-airing';
import { ACTIVITIES_INTERVAL_MS, IDLE_INTERVAL_MS, LIBRARY_CHANGED, UNINITIALIZED_POLL_MS } from '../../src/events/library-changed';
import { INIT_RETRY_MS, RETENTION_MS } from '../../src/events/log';
import { drive, json } from '../simkl/helpers';
import { DAY, HOUR, MIN, OTHER, principal, setup, USER, type Harness } from './harness';

let h: Harness;
afterEach(() => {
  vi.useRealTimers();
  h?.close();
});

type Poll = { events: { eventId: string; data: any }[]; cursor: string | null; hasMore?: boolean; truncated?: boolean; nextPollMs?: number };
const ids = (r: Poll) => r.events.map(e => e.eventId);
const rows = async (event: string, user = USER) =>
  Number((await h.db.execute({ sql: 'SELECT COUNT(*) AS n FROM event_occurrences WHERE simkl_user_id = ? AND event_name = ?', args: [user, event] })).rows[0]!.n);
const activitiesCalls = () => h.ops().filter(o => o === 'GET /sync/activities').length;

/** First subscription: establishes the activities baseline and returns a usable cursor. */
async function subscribe(opts: { instance?: number } = {}) {
  const r = (await h.pollLibrary({ cursor: null, ...opts })) as Poll;
  expect(r.cursor).not.toBeNull();
  return r;
}
/** A change on simkl.com, then the minimum refresh interval passes. */
let stamp = 0;
function change(key: 'movies' | 'tv_shows' | 'anime' = 'movies', fields = ['plantowatch'], up = h.up) {
  up.touch(key, fields, `2026-12-20T13:${String(++stamp).padStart(2, '0')}:00Z`);
  h.clock.t += ACTIVITIES_INTERVAL_MS;
}

describe('simkl.library.changed', () => {
  it('a null cursor starts from now: no history, a usable cursor even when empty, then only later changes', async () => {
    h = await setup();
    const first = await subscribe();
    expect(first.events).toEqual([]);
    expect(first.nextPollMs).toBe(ACTIVITIES_INTERVAL_MS);
    change();
    const r1 = (await h.pollLibrary({ cursor: first.cursor })) as Poll;
    expect(r1.events).toHaveLength(1);
    expect(r1.events[0]!.data).toEqual({ type: 'movies', changed: ['watchlist'], at: expect.any(String) });
    expect(ids(r1)[0]).toMatch(new RegExp(`^library:${USER}:movies:`));
    // A new subscriber does not get that history.
    const late = (await h.pollLibrary({ cursor: null })) as Poll;
    expect(late.events).toEqual([]);
    expect(late.cursor).not.toBeNull();
    change('tv_shows', ['rated_at']);
    const r2 = (await h.pollLibrary({ cursor: late.cursor })) as Poll;
    expect(r2.events.map(e => e.data)).toEqual([{ type: 'tv', changed: ['ratings'], at: expect.any(String) }]);
  });

  it('two independent subscribers with different cursors both receive every occurrence; replay returns identical ids', async () => {
    h = await setup();
    const a0 = await subscribe();
    change();
    const a1 = (await h.pollLibrary({ cursor: a0.cursor })) as Poll;
    expect(a1.events).toHaveLength(1);
    const b0 = (await h.pollLibrary({ cursor: null })) as Poll;
    change('anime', ['removed_from_list']);
    const a2 = (await h.pollLibrary({ cursor: a1.cursor })) as Poll;
    const b1 = (await h.pollLibrary({ cursor: b0.cursor })) as Poll;
    expect(ids(a2)).toHaveLength(1);
    expect(ids(b1)).toEqual(ids(a2));
    expect(a2.events[0]!.data.changed).toEqual(['removed']);
    // Subscriber A re-polls its first cursor (a lost response): both occurrences, same ids, nothing consumed by B.
    const replay1 = (await h.pollLibrary({ cursor: a0.cursor })) as Poll;
    const replay2 = (await h.pollLibrary({ cursor: a0.cursor })) as Poll;
    expect(ids(replay1)).toEqual([...ids(a1), ...ids(a2)]);
    expect(replay2).toEqual(replay1);
  });

  it('unchanged activities: no upstream call inside the interval, and no occurrence after it', async () => {
    h = await setup();
    const s = await subscribe();
    h.reset();
    h.clock.t += ACTIVITIES_INTERVAL_MS - 1;
    await h.pollLibrary({ cursor: s.cursor });
    expect(h.ops()).toEqual([]);
    h.clock.t += 1; // exactly one interval after the previous claim
    const r = (await h.pollLibrary({ cursor: s.cursor })) as Poll;
    expect(h.ops()).toEqual(['GET /sync/activities']);
    expect(r.events).toEqual([]);
    expect(await rows(LIBRARY_CHANGED)).toBe(0);
  });

  it('an idle user (no tool use in 2 h) is refreshed at most once a day, and polls themselves are not activity', async () => {
    h = await setup();
    const s = await subscribe();
    h.activity.idle = true;
    h.reset();
    h.clock.t += ACTIVITIES_INTERVAL_MS;
    const r = (await h.pollLibrary({ cursor: s.cursor })) as Poll;
    expect(h.ops()).toEqual([]);
    expect(r.nextPollMs).toBe(IDLE_INTERVAL_MS);
    h.clock.t += IDLE_INTERVAL_MS - ACTIVITIES_INTERVAL_MS; // exactly a day after the previous claim
    await h.pollLibrary({ cursor: s.cursor });
    expect(h.ops()).toEqual(['GET /sync/activities']);
    h.activity.idle = false;
    expect(((await h.pollLibrary({ cursor: s.cursor })) as Poll).nextPollMs).toBe(ACTIVITIES_INTERVAL_MS);
    expect((await h.db.execute('SELECT COUNT(*) AS n FROM user_activity')).rows[0]!.n).toBe(0);
  });

  it('pagination: maxEvents smaller than the backlog → hasMore, and the next poll continues', async () => {
    h = await setup();
    const s = await subscribe();
    h.up.touch('movies', ['plantowatch'], 'X1');
    h.up.touch('tv_shows', ['watching'], 'X2');
    change('anime', ['playback']);
    const p1 = (await h.pollLibrary({ cursor: s.cursor, maxEvents: 2 })) as Poll;
    expect(p1.events.map(e => e.data.type)).toEqual(['movies', 'tv']);
    expect(p1.hasMore).toBe(true);
    const p2 = (await h.pollLibrary({ cursor: p1.cursor, maxEvents: 2 })) as Poll;
    expect(p2.events.map(e => e.data)).toEqual([{ type: 'anime', changed: ['playback'], at: expect.any(String) }]);
    expect(p2.hasMore).toBeUndefined();
  });

  it('two instances polling concurrently for one user: one upstream refresh, no duplicate occurrences', async () => {
    h = await setup({ instances: 2 });
    const s = await subscribe();
    change();
    h.reset();
    const both = (await Promise.all([h.pollLibrary({ cursor: s.cursor, instance: 0 }), h.pollLibrary({ cursor: s.cursor, instance: 1 })])) as Poll[];
    expect(activitiesCalls()).toBe(1);
    expect(await rows(LIBRARY_CHANGED)).toBe(1);
    const after = (await h.pollLibrary({ cursor: s.cursor, instance: 1 })) as Poll;
    expect(ids(after)).toHaveLength(1);
    for (const r of both) for (const id of ids(r)) expect(ids(after)).toContain(id);
  });

  it('restart: occurrences and cursors survive a fresh MCPServer on the same database', async () => {
    h = await setup({ instances: 2 });
    const before = h.server(0);
    const s = (await before.poll(LIBRARY_CHANGED, null)) as Poll;
    expect(s.cursor).not.toBeNull();
    change();
    const r1 = (await before.poll(LIBRARY_CHANGED, s.cursor)) as Poll;
    expect(r1.events).toHaveLength(1);
    // "Restart": a new connection, EventLog, LibrarySync and MCPServer; nothing carried over in memory.
    const after = h.server(1);
    const replay = (await after.poll(LIBRARY_CHANGED, s.cursor)) as Poll;
    expect(ids(replay)).toEqual(ids(r1));
    change('tv_shows');
    const r2 = (await after.poll(LIBRARY_CHANGED, r1.cursor)) as Poll;
    expect(r2.events.map(e => e.data.type)).toEqual(['tv']);
  });

  it('authorize: no principal or an inactive grant is rejected; the user comes only from the principal', async () => {
    h = await setup();
    const srv = h.server(0);
    // Rejected by authorize itself (MCP -32024), before the poll source runs.
    const forbidden = { id: 'MCP_SERVER_EVENT_FORBIDDEN' };
    await expect(srv.poll(LIBRARY_CHANGED, null, null)).rejects.toMatchObject(forbidden);
    await expect(srv.poll(EPISODE_AIRING, null, null)).rejects.toMatchObject(forbidden);
    await h.db.execute("UPDATE grants SET status = 'revoked' WHERE id = 'g2'");
    await expect(srv.poll(LIBRARY_CHANGED, null, principal('g2', OTHER))).rejects.toMatchObject(forbidden);
    await expect(srv.poll(EPISODE_AIRING, null, principal('g2', OTHER))).rejects.toMatchObject(forbidden);
    await h.db.execute("UPDATE grants SET status = 'active' WHERE id = 'g2'");

    const mine = (await srv.poll(LIBRARY_CHANGED, null)) as Poll;
    change();
    expect(((await srv.poll(LIBRARY_CHANGED, mine.cursor)) as Poll).events).toHaveLength(1);
    // The other user, polling from 0, never sees user A's occurrence.
    const theirs = (await srv.poll(LIBRARY_CHANGED, '0', principal('g2', OTHER))) as Poll;
    expect(theirs.events).toEqual([]);
    expect(await rows(LIBRARY_CHANGED, OTHER)).toBe(0);
  });

  it('uninitialized source: no cursor until a refresh succeeds; the baseline then comes from that refresh', async () => {
    vi.useFakeTimers({ now: Date.now() });
    h = await setup();
    h.override(op => (op === 'GET /sync/activities' ? json(500, { error: 'server_error' }) : undefined));
    const r0 = (await drive(h.pollLibrary({ cursor: null }))) as Poll;
    expect(activitiesCalls()).toBe(5); // the client's whole retry budget was spent
    expect(r0).toEqual({ events: [], cursor: null, nextPollMs: UNINITIALIZED_POLL_MS });
    expect((await h.db.execute('SELECT COUNT(*) AS n FROM event_watermarks WHERE value IS NOT NULL')).rows[0]!.n).toBe(0);
    // A failed uninitialized source backs off INIT_RETRY_MS instead of retrying upstream on every poll.
    const skipped = (await drive(h.pollLibrary({ cursor: null }))) as Poll;
    expect(activitiesCalls()).toBe(5);
    expect(skipped.cursor).toBeNull();
    h.clock.t += INIT_RETRY_MS;
    const r1 = (await drive(h.pollLibrary({ cursor: null }))) as Poll;
    expect(activitiesCalls()).toBe(10);
    expect(r1.cursor).toBeNull();
    h.clock.t += INIT_RETRY_MS;

    h.up.touch('movies', ['plantowatch'], 'B1'); // a change before any baseline exists
    h.override(undefined);
    const base = (await drive(h.pollLibrary({ cursor: null }))) as Poll;
    expect(base.cursor).not.toBeNull();
    expect(base.events).toEqual([]);
    expect(await rows(LIBRARY_CHANGED)).toBe(0);
    change();
    const later = (await drive(h.pollLibrary({ cursor: base.cursor }))) as Poll;
    expect(later.events).toHaveLength(1);
  });

  it('slow initialization: no other claim succeeds while it is in flight, and it commits the baseline', async () => {
    h = await setup();
    let release!: () => void;
    const hold = new Promise<void>(r => (release = r));
    h.override(async op => {
      if (op !== 'GET /sync/activities') return undefined;
      await hold;
      return undefined;
    });
    const slow = h.pollLibrary({ cursor: null }) as Promise<Poll>;
    await vi.waitFor(() => expect(activitiesCalls()).toBe(1));
    for (let tick = 1; tick <= 3; tick++) {
      h.clock.t += 2000;
      const rs = (await Promise.all([0, 1, 2].map(() => h.pollLibrary({ cursor: null })))) as Poll[];
      for (const r of rs) expect(r.cursor).toBeNull();
    }
    expect(activitiesCalls()).toBe(1);
    h.clock.t += 2000; // the upstream answered after 8 s
    release();
    expect((await slow).cursor).not.toBeNull();
    expect(await h.instances[0]!.deps.log.sourceValue(USER, 'activities')).not.toBeNull();
    expect(((await h.pollLibrary({ cursor: null })) as Poll).cursor).not.toBeNull();
  });

  it('retention: a new subscriber after every row expired is not truncated; a stale cursor is', async () => {
    h = await setup();
    const s = await subscribe();
    change();
    change('tv_shows');
    const got = (await h.pollLibrary({ cursor: s.cursor })) as Poll;
    expect(got.events.length).toBeGreaterThan(0);
    h.clock.t += RETENTION_MS + HOUR;
    const fresh = (await h.pollLibrary({ cursor: null })) as Poll; // its refresh sweeps the expired rows
    expect(await rows(LIBRARY_CHANGED)).toBe(0);
    const through = await h.instances[0]!.deps.log.deletedThrough(USER, LIBRARY_CHANGED);
    expect(through).toBeGreaterThan(0);
    expect(fresh.truncated).toBeUndefined();
    expect(Number(fresh.cursor)).toBeGreaterThanOrEqual(through);
    expect(((await h.pollLibrary({ cursor: fresh.cursor })) as Poll).truncated).toBeUndefined();
    expect(((await h.pollLibrary({ cursor: String(through) })) as Poll).truncated).toBeUndefined();
    expect(((await h.pollLibrary({ cursor: s.cursor })) as Poll).truncated).toBe(true);
  });

  it('maxAgeMs: only recent rows are delivered, the cursor moves past skipped ones, a null cursor has no history', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    const t = h.clock.t;
    const seedAt = async (at: number, id: string) => {
      h.clock.t = at;
      await log.ingest(USER, `seed-${id}`, 0, async () => ({ value: id, occurrences: [{ eventName: LIBRARY_CHANGED, eventId: id, data: { type: 'movies', changed: ['watchlist'], at: id } }] }));
    };
    await seedAt(t - 2 * DAY, 'old');
    await seedAt(t - HOUR, 'recent');
    h.clock.t = t;
    const r = (await h.pollLibrary({ cursor: '0', maxAgeMs: DAY })) as Poll;
    expect(ids(r)).toEqual(['recent']);
    expect(Number(r.cursor)).toBe(await log.maxSeq(USER, LIBRARY_CHANGED));
    expect(((await h.pollLibrary({ cursor: null, maxAgeMs: DAY })) as Poll).events).toEqual([]);
    const none = (await h.pollLibrary({ cursor: '0', maxAgeMs: 30 * MIN })) as Poll;
    expect(none.events).toEqual([]);
    expect(none.cursor).toBe(r.cursor);
    expect(none.hasMore).toBeUndefined();
  });
});

describe('simkl.episode.airing', () => {
  const T = () => h.clock.t;

  it('positive case: a watched show airing in 3 h → one occurrence; bootstraps the library; new subscribers get the window snapshot', async () => {
    h = await setup();
    h.up.watch('show', 100);
    h.up.airing('tv', 100, T() + 3 * HOUR, 1, 5);
    h.up.airing('tv', 200, T() + 3 * HOUR, 1, 1); // not in the user's library
    h.up.airing('tv', 100, T() + 25 * HOUR, 1, 6); // outside the 24 h window
    const a = (await h.pollAiring({ cursor: null })) as Poll;
    expect(h.ops()).toContain('GET /sync/all-items/{type}/{status}'); // no snapshot yet → bootstrapped
    expect(ids(a)).toEqual([`airing:${USER}:100:1:5`]);
    expect(a.events[0]!.data).toEqual({
      show: { title: 'show 100', simkl_url: 'https://simkl.com/tv/100/show-100' },
      season: 1,
      episode: 5,
      airs_at: new Date(T() + 3 * HOUR).toISOString(),
      simkl_url: 'https://simkl.com/tv/100/s/season-1/episode-5/',
    });
    expect(a.nextPollMs).toBe(15 * MIN);
    // A second poll adds nothing.
    expect(((await h.pollAiring({ cursor: a.cursor })) as Poll).events).toEqual([]);
    expect(await rows(EPISODE_AIRING)).toBe(1);
    // A subscriber created later with a null cursor also receives it.
    expect(ids((await h.pollAiring({ cursor: null })) as Poll)).toEqual([`airing:${USER}:100:1:5`]);
    // Two hours later episode 6 enters the window; the saved cursor yields only the new one.
    h.clock.t += 2 * HOUR;
    const b = (await h.pollAiring({ cursor: a.cursor })) as Poll;
    expect(ids(b)).toEqual([`airing:${USER}:100:1:6`]);
    expect(await rows(EPISODE_AIRING)).toBe(2);
  });

  it('airing filter: already-aired rows are skipped in seq order, also when they air between ingestion and a poll', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    const mk = (id: string, airsIn: number) => ({ eventName: EPISODE_AIRING, eventId: id, data: { show: { title: id }, season: 1, episode: 1, airs_at: new Date(T() + airsIn).toISOString() } });
    await log.ingest(USER, 'seed', 0, async () => ({ value: '1', occurrences: [mk('tomorrow', DAY - HOUR), mk('yesterday', -DAY), mk('in2h', 2 * HOUR)] }));
    const all = (await h.pollAiring({ cursor: null })) as Poll;
    expect(ids(all)).toEqual(['tomorrow', 'in2h']);
    const p1 = (await h.pollAiring({ cursor: null, maxEvents: 1 })) as Poll;
    expect(ids(p1)).toEqual(['tomorrow']);
    expect(p1.hasMore).toBe(true);
    const p2 = (await h.pollAiring({ cursor: p1.cursor, maxEvents: 1 })) as Poll;
    expect(ids(p2)).toEqual(['in2h']);
    h.clock.t += 3 * HOUR; // "in2h" has aired
    expect(ids((await h.pollAiring({ cursor: p1.cursor })) as Poll)).toEqual([]);
    expect(ids((await h.pollAiring({ cursor: null })) as Poll)).toEqual(['tomorrow']);
  });

  it('maxAgeMs on a null-cursor airing poll delivers only recent rows', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    const t = T();
    const seedAt = async (at: number, id: string) => {
      h.clock.t = at;
      await log.ingest(USER, `seed-${id}`, 0, async () => ({ value: id, occurrences: [{ eventName: EPISODE_AIRING, eventId: id, data: { show: { title: id }, season: 1, episode: 1, airs_at: new Date(t + 5 * DAY).toISOString() } }] }));
    };
    await seedAt(t - 2 * DAY, 'old');
    await seedAt(t - HOUR, 'recent');
    h.clock.t = t;
    const r = (await h.pollAiring({ cursor: null, maxAgeMs: DAY })) as Poll;
    expect(ids(r)).toEqual(['recent']);
    expect(Number(r.cursor)).toBe(await log.maxSeq(USER, EPISODE_AIRING));
  });

  it('retention: a new airing subscriber after every row expired is not truncated; a stale cursor is', async () => {
    h = await setup();
    h.up.watch('show', 100);
    h.up.airing('tv', 100, T() + HOUR, 1, 1);
    const a = (await h.pollAiring({ cursor: null })) as Poll;
    expect(a.events).toHaveLength(1);
    h.clock.t += RETENTION_MS + HOUR;
    const fresh = (await h.pollAiring({ cursor: null })) as Poll;
    const through = await h.instances[0]!.deps.log.deletedThrough(USER, EPISODE_AIRING);
    expect(through).toBeGreaterThan(0);
    expect(fresh.truncated).toBeUndefined();
    expect(Number(fresh.cursor)).toBeGreaterThanOrEqual(through);
    expect(((await h.pollAiring({ cursor: '0' })) as Poll).truncated).toBe(true);
  });
});
