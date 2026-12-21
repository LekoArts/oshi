import type { Client } from '@libsql/client';
import { writeTransaction } from '../auth/store';

/**
 * Durable, replayable occurrence log behind the MCP Events poll sources.
 *
 * Upstream state is refreshed at most once per source interval per user, by whichever poller wins an atomic claim on
 * the source's watermark row. The claim bumps `version`, which fences the commit: a refresh only commits (new
 * watermark + its occurrences, in one transaction) if no later claim exists. Occurrences have deterministic ids, so a
 * repeated refresh never duplicates one. Subscribers hold their own cursor (`seq`), so they are independent, a lost
 * response is replayed by polling the same cursor, and nothing lives in process memory.
 */

export const CLAIM_MS = 120_000;
/** After a failed first refresh, the next attempt waits this long. */
export const INIT_RETRY_MS = 60_000;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SCAN_BATCH = 200;

type Json = Record<string, unknown>;

export interface Occurrence {
  eventName: string;
  eventId: string;
  data: Json;
}

export interface Computed {
  /** The new watermark (never null once a refresh succeeded). */
  value: string;
  occurrences: Occurrence[];
}

type IngestOutcome = 'committed' | 'skipped' | 'fenced';

interface ReadQuery {
  simklUserId: number;
  eventName: string;
  cursor: number;
  maxEvents: number;
  maxAgeMs?: number;
  /** Extra per-row filter (for example "has not aired yet"); skipped rows are passed over, never re-scanned. */
  keep?: (data: Json, now: number) => boolean;
}

interface ReadResult {
  events: { eventId: string; data: Json; timestamp: Date }[];
  cursor: number;
  hasMore: boolean;
  truncated: boolean;
}

interface EventLogOptions {
  db: Client;
  now?: () => number;
  ready?: () => Promise<void>;
}

export class EventLog {
  private readonly now: () => number;

  constructor(private readonly o: EventLogOptions) {
    this.now = o.now ?? Date.now;
  }

  /**
   * Refreshes `source` for the user if no other poller refreshed it within `intervalMs` (sources that never succeeded
   * have no interval) and no refresh is in flight. `compute` gets the previous watermark. A failing `compute` releases
   * the claim and rethrows; the watermark doesn't move, so nothing is lost.
   */
  async ingest(simklUserId: number, source: string, intervalMs: number, compute: (prev: string | null) => Promise<Computed>): Promise<IngestOutcome> {
    await this.o.ready?.();
    const db = this.o.db;
    await db.execute({
      sql: 'INSERT OR IGNORE INTO event_watermarks (simkl_user_id, source, checked_at, claimed_until, version) VALUES (?, ?, 0, 0, 0)',
      args: [simklUserId, source],
    });
    const now = this.now();
    const claim = await db.execute({
      sql: `UPDATE event_watermarks SET checked_at = ?, claimed_until = ?, version = version + 1
            WHERE simkl_user_id = ? AND source = ? AND claimed_until <= ? AND (value IS NULL OR checked_at <= ?)
            RETURNING value, version`,
      args: [now, now + CLAIM_MS, simklUserId, source, now, now - intervalMs],
    });
    const row = claim.rows[0];
    if (!row) return 'skipped';
    const version = Number(row.version);
    const prev = row.value == null ? null : String(row.value);

    let computed: Computed;
    try {
      computed = await compute(prev);
    } catch (err) {
      // An initialized source waits out its interval after a failure (checked_at moved). An uninitialized one has no
      // interval, so it backs off here instead of retrying upstream on every poll.
      await db
        .execute({
          sql: 'UPDATE event_watermarks SET claimed_until = ? WHERE simkl_user_id = ? AND source = ? AND version = ?',
          args: [prev === null ? this.now() + INIT_RETRY_MS : 0, simklUserId, source, version],
        })
        .catch(() => undefined);
      throw err;
    }

    const committedAt = this.now();
    return writeTransaction(db, async tx => {
      const fence = await tx.execute({
        sql: 'UPDATE event_watermarks SET value = ?, claimed_until = 0 WHERE simkl_user_id = ? AND source = ? AND version = ?',
        args: [computed.value, simklUserId, source, version],
      });
      if (fence.rowsAffected !== 1) {
        await tx.rollback();
        return 'fenced' as const;
      }
      for (const o of computed.occurrences) {
        await tx.execute({
          sql: 'INSERT OR IGNORE INTO event_occurrences (simkl_user_id, event_name, event_id, data_json, created_at) VALUES (?, ?, ?, ?, ?)',
          args: [simklUserId, o.eventName, o.eventId, JSON.stringify(o.data), committedAt],
        });
      }
      const cutoff = committedAt - RETENTION_MS;
      const expired = await tx.execute({
        sql: 'SELECT event_name, MAX(seq) AS through FROM event_occurrences WHERE simkl_user_id = ? AND created_at < ? GROUP BY event_name',
        args: [simklUserId, cutoff],
      });
      if (expired.rows.length) {
        await tx.execute({ sql: 'DELETE FROM event_occurrences WHERE simkl_user_id = ? AND created_at < ?', args: [simklUserId, cutoff] });
        for (const r of expired.rows) {
          await tx.execute({
            sql: `INSERT INTO event_retention (simkl_user_id, event_name, deleted_through_seq) VALUES (?, ?, ?)
                  ON CONFLICT (simkl_user_id, event_name) DO UPDATE SET deleted_through_seq = MAX(deleted_through_seq, excluded.deleted_through_seq)`,
            args: [simklUserId, String(r.event_name), Number(r.through)],
          });
        }
      }
      await tx.commit();
      return 'committed' as const;
    });
  }

  /** The source's watermark; null while no refresh has ever succeeded. */
  async sourceValue(simklUserId: number, source: string): Promise<string | null> {
    await this.o.ready?.();
    const rs = await this.o.db.execute({
      sql: 'SELECT value FROM event_watermarks WHERE simkl_user_id = ? AND source = ?',
      args: [simklUserId, source],
    });
    const v = rs.rows[0]?.value;
    return v == null ? null : String(v);
  }

  /** Highest `seq` whose rows were deleted by retention for this user and event (0 if none). */
  async deletedThrough(simklUserId: number, eventName: string): Promise<number> {
    await this.o.ready?.();
    const rs = await this.o.db.execute({
      sql: 'SELECT deleted_through_seq FROM event_retention WHERE simkl_user_id = ? AND event_name = ?',
      args: [simklUserId, eventName],
    });
    return Number(rs.rows[0]?.deleted_through_seq ?? 0);
  }

  async maxSeq(simklUserId: number, eventName: string): Promise<number> {
    await this.o.ready?.();
    const rs = await this.o.db.execute({
      sql: 'SELECT MAX(seq) AS m FROM event_occurrences WHERE simkl_user_id = ? AND event_name = ?',
      args: [simklUserId, eventName],
    });
    return Number(rs.rows[0]?.m ?? 0);
  }

  /**
   * Rows after `cursor` for this user and event, in `seq` order. Rows older than `maxAgeMs` and rows `keep` rejects are
   * scanned past without being delivered. The returned cursor is the last scanned `seq`.
   */
  async read(q: ReadQuery): Promise<ReadResult> {
    await this.o.ready?.();
    const now = this.now();
    const truncated = q.cursor < (await this.deletedThrough(q.simklUserId, q.eventName));
    const events: ReadResult['events'] = [];
    let cursor = q.cursor;
    let hasMore = false;
    scan: for (;;) {
      const rs = await this.o.db.execute({
        sql: `SELECT seq, event_id, data_json, created_at FROM event_occurrences
              WHERE simkl_user_id = ? AND event_name = ? AND seq > ? ORDER BY seq LIMIT ?`,
        args: [q.simklUserId, q.eventName, cursor, SCAN_BATCH],
      });
      for (const r of rs.rows) {
        if (events.length >= q.maxEvents) {
          hasMore = true;
          break scan;
        }
        cursor = Number(r.seq);
        const createdAt = Number(r.created_at);
        if (q.maxAgeMs !== undefined && createdAt < now - q.maxAgeMs) continue;
        const data = JSON.parse(String(r.data_json)) as Json;
        if (q.keep && !q.keep(data, now)) continue;
        events.push({ eventId: String(r.event_id), data, timestamp: new Date(createdAt) });
      }
      if (rs.rows.length < SCAN_BATCH) break;
    }
    return { events, cursor, hasMore, truncated };
  }
}

/** Parses a client-held cursor; anything but a non-negative integer string is rejected. */
export function parseCursor(cursor: string): number {
  if (!/^\d{1,15}$/.test(cursor)) throw new Error('Invalid event cursor');
  return Number(cursor);
}
