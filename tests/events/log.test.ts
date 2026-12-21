import { afterEach, describe, expect, it } from 'vitest';
import { EPISODE_AIRING } from '../../src/events/episode-airing';
import { LIBRARY_CHANGED } from '../../src/events/library-changed';
import { CLAIM_MS, INIT_RETRY_MS, RETENTION_MS, type Computed, type EventLog, type Occurrence } from '../../src/events/log';
import { DAY, HOUR, OTHER, setup, USER, type Harness } from './harness';

let h: Harness;
afterEach(() => h?.close());

const occ = (eventName: string, id: string, data: Record<string, unknown> = {}): Occurrence => ({ eventName, eventId: id, data: { id, ...data } });
let seedN = 0;
/** Writes occurrences through a one-off source, at the harness clock. */
const seed = (log: EventLog, user: number, occurrences: Occurrence[]) =>
  log.ingest(user, `seed-${++seedN}`, 0, async () => ({ value: String(seedN), occurrences }));

const gate = <T>() => {
  let release!: (v: T) => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => (started = r));
  const p = new Promise<T>(r => (release = r));
  return { p, release, started, startedP };
};

describe('EventLog claims and fencing', () => {
  it('an abandoned claim is reclaimable at exactly 120 s, not before', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    void log.ingest(USER, 'src', 0, () => new Promise<Computed>(() => undefined)); // holder never returns
    await new Promise(r => setTimeout(r, 20));
    h.clock.t += CLAIM_MS - 1;
    expect(await log.ingest(USER, 'src', 0, async () => ({ value: 'late', occurrences: [] }))).toBe('skipped');
    h.clock.t += 1;
    expect(await log.ingest(USER, 'src', 0, async () => ({ value: 'v', occurrences: [] }))).toBe('committed');
    expect(await log.sourceValue(USER, 'src')).toBe('v');
  });

  for (const order of ['older commits first', 'newer commits first'] as const) {
    it(`watermark race (${order}): the claim after an expired deadline fences out the older holder`, async () => {
      h = await setup({ instances: 2 });
      const [a, b] = h.instances.map(i => i.deps.log) as [EventLog, EventLog];
      const g1 = gate<Computed>();
      const g2 = gate<Computed>();
      const older = a.ingest(USER, 'src', 0, () => (g1.started(), g1.p));
      await g1.startedP;
      h.clock.t += CLAIM_MS;
      const newer = b.ingest(USER, 'src', 0, () => (g2.started(), g2.p));
      await g2.startedP;
      const r1 = { value: 'old', occurrences: [occ(LIBRARY_CHANGED, 'stale')] };
      const r2 = { value: 'new', occurrences: [occ(LIBRARY_CHANGED, 'fresh')] };
      let outcomes: string[];
      if (order === 'older commits first') {
        g1.release(r1);
        const o1 = await older;
        g2.release(r2);
        outcomes = [o1, await newer];
      } else {
        g2.release(r2);
        const o2 = await newer;
        g1.release(r1);
        outcomes = [await older, o2];
      }
      expect(outcomes).toEqual(['fenced', 'committed']);
      expect(await a.sourceValue(USER, 'src')).toBe('new');
      const r = await a.read({ simklUserId: USER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 });
      expect(r.events.map(e => e.eventId)).toEqual(['fresh']);
    });
  }

  it('a failing compute releases its claim and leaves the watermark untouched', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    await expect(log.ingest(USER, 'src', 60_000, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await log.sourceValue(USER, 'src')).toBeNull();
    // Uninitialized: no interval, but a failed first refresh backs off for INIT_RETRY_MS (boundary tested).
    const ok = async () => ({ value: 'v', occurrences: [] });
    h.clock.t += INIT_RETRY_MS - 1;
    expect(await log.ingest(USER, 'src', 60_000, ok)).toBe('skipped');
    h.clock.t += 1;
    expect(await log.ingest(USER, 'src', 60_000, ok)).toBe('committed');
  });

  it('a refresh exactly `interval` after the previous claim refreshes; one ms earlier it does not', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    await log.ingest(USER, 'src', 60_000, async () => ({ value: '1', occurrences: [] }));
    h.clock.t += 60_000 - 1;
    expect(await log.ingest(USER, 'src', 60_000, async () => ({ value: '2', occurrences: [] }))).toBe('skipped');
    h.clock.t += 1;
    expect(await log.ingest(USER, 'src', 60_000, async () => ({ value: '2', occurrences: [] }))).toBe('committed');
  });

  it('deterministic event ids never duplicate an occurrence', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'x')]);
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'x'), occ(LIBRARY_CHANGED, 'y')]);
    const r = await log.read({ simklUserId: USER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 });
    expect(r.events.map(e => e.eventId)).toEqual(['x', 'y']);
  });
});

describe('EventLog read', () => {
  it('pages by maxEvents with hasMore, and replays the same cursor identically', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    await seed(log, USER, ['a', 'b', 'c'].map(id => occ(LIBRARY_CHANGED, id)));
    const q = { simklUserId: USER, eventName: LIBRARY_CHANGED, maxEvents: 2 };
    const p1 = await log.read({ ...q, cursor: 0 });
    expect(p1.events.map(e => e.eventId)).toEqual(['a', 'b']);
    expect(p1.hasMore).toBe(true);
    const p2 = await log.read({ ...q, cursor: p1.cursor });
    expect(p2.events.map(e => e.eventId)).toEqual(['c']);
    expect(p2.hasMore).toBe(false);
    expect(await log.read({ ...q, cursor: 0 })).toEqual(p1);
  });

  it('user A never reads user B’s occurrences', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'mine')]);
    await seed(log, OTHER, [occ(LIBRARY_CHANGED, 'theirs')]);
    const mine = await log.read({ simklUserId: USER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 });
    const theirs = await log.read({ simklUserId: OTHER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 });
    expect(mine.events.map(e => e.eventId)).toEqual(['mine']);
    expect(theirs.events.map(e => e.eventId)).toEqual(['theirs']);
  });

  it('retention: expired rows are deleted, truncation is reported exactly below deleted_through_seq', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    // Interleave two users' rows so sequence gaps exist.
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'u1'), occ(EPISODE_AIRING, 'a1')]);
    await seed(log, OTHER, [occ(LIBRARY_CHANGED, 'o1')]);
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'u2')]);
    h.clock.t += RETENTION_MS + HOUR;
    await seed(log, USER, []); // any committed ingest sweeps that user's expired rows
    const through = await log.deletedThrough(USER, LIBRARY_CHANGED);
    expect(through).toBeGreaterThan(0);
    const q = { simklUserId: USER, eventName: LIBRARY_CHANGED, maxEvents: 10 };
    expect((await log.read({ ...q, cursor: 0 })).truncated).toBe(true);
    expect((await log.read({ ...q, cursor: through - 1 })).truncated).toBe(true);
    expect((await log.read({ ...q, cursor: through })).truncated).toBe(false);
    expect((await log.read({ ...q, cursor: through + 50 })).truncated).toBe(false);
    // The other user's rows were not swept (only the ingesting user's).
    expect((await log.read({ simklUserId: OTHER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 })).events).toHaveLength(1);
    expect(await log.deletedThrough(USER, EPISODE_AIRING)).toBeGreaterThan(0);
  });

  it('maxAgeMs and keep skip rows without re-scanning them; the cursor moves past skipped rows', async () => {
    h = await setup();
    const log = h.instances[0]!.deps.log;
    const t = h.clock.t;
    h.clock.t = t - 2 * DAY;
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'old')]);
    h.clock.t = t - HOUR;
    await seed(log, USER, [occ(LIBRARY_CHANGED, 'recent')]);
    h.clock.t = t;
    const q = { simklUserId: USER, eventName: LIBRARY_CHANGED, cursor: 0, maxEvents: 10 };
    const r = await log.read({ ...q, maxAgeMs: DAY });
    expect(r.events.map(e => e.eventId)).toEqual(['recent']);
    const none = await log.read({ ...q, maxAgeMs: 30 * 60_000 });
    expect(none.events).toEqual([]);
    expect(none.cursor).toBe(r.cursor);
    expect(none.hasMore).toBe(false);
    const kept = await log.read({ ...q, keep: d => d.id !== 'recent' });
    expect(kept.events.map(e => e.eventId)).toEqual(['old']);
    expect(kept.cursor).toBe(r.cursor);
  });
});
