import { randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import { SCHEDULER_DDL } from '../auth/store';
import { SimklSchedulerBusyError } from './errors';

/**
 * Storage-backed rate scheduler shared by every instance using the same database.
 *
 * Each uncached attempt: (1) acquires the per-user lease, (2) claims all of its rate slots in one atomic
 * compare-and-set (sleeping and renewing the lease while it waits), (3) renews the lease, (4) runs `fn`
 * with an abort deadline derived from the renewed lease. Two successful claims on one key are always at
 * least that key's interval apart. Pre-dispatch work is bounded; on exhaustion nothing is sent.
 *
 * Slots (see `rateSlots`): Simkl's 10 GET/s and 1 POST/s apply per user of an app, so each user gets
 * their own slot; an app-wide guard at 5x those caps protects the shared client_id from suspension.
 */

export type SqlExecutor = Pick<Client, 'execute'>;

export const LEASE_MS = 30_000;
const LEASE_MARGIN_MS = 5_000;
const MAX_FETCH_MS = 20_000;
const MIN_FETCH_MS = 1_000;
const PRE_DISPATCH_MS = 60_000;
const LEASE_POLL_MS = 50;
/** Upper bound on one claim-loop sleep, so the lease is renewed well within its lifetime even under clock skew. */
const MAX_CLAIM_SLEEP_MS = 2_000;
/** Per-user spacing: 10 GET/s and 1 POST/s, with a margin. */
export const GET_INTERVAL_MS = 110;
export const POST_INTERVAL_MS = 1_050;
/** App-wide guard across all users: 50 GET/s and 5 POST/s, with a margin. */
export const APP_GET_INTERVAL_MS = 22;
export const APP_POST_INTERVAL_MS = 210;

interface RateSlot {
  key: string;
  intervalMs: number;
}

/**
 * The slots one uncached request must claim. Calls with no known user (public catalog lookups, the
 * sign-in callback's own identity lookup) share one `anon` slot spaced at the per-user caps.
 */
export function rateSlots(clientId: string, rateClass: 'get' | 'post', simklUserId?: string | number): RateSlot[] {
  const get = rateClass === 'get';
  const subject = simklUserId !== undefined ? `user:${simklUserId}` : 'anon';
  return [
    { key: `client:${clientId}:${subject}:${rateClass}`, intervalMs: get ? GET_INTERVAL_MS : POST_INTERVAL_MS },
    { key: `client:${clientId}:app:${rateClass}`, intervalMs: get ? APP_GET_INTERVAL_MS : APP_POST_INTERVAL_MS },
  ];
}

interface SchedulerOptions {
  onClaim?: (key: string, at: number) => void;
  random?: () => number;
}

interface AttemptSpec {
  /** Claimed together, atomically; each key keeps its own spacing. */
  slots: RateSlot[];
  /** `user:<simklUserId>`; omitted for calls with no known user (rate-spaced only). */
  userKey?: string;
}

class Cancelled extends Error {}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, Math.max(0, ms)));

export class RateScheduler {
  private ready: Promise<void> | undefined;

  constructor(
    private readonly db: SqlExecutor,
    private readonly opts: SchedulerOptions = {},
  ) {}

  /** Creates the scheduler's tables (idempotent; retried after a failure). */
  init() {
    this.ready ??= (async () => {
      for (const ddl of SCHEDULER_DDL) await this.db.execute(ddl);
    })().catch(err => {
      // A transient DB failure (e.g. on wake-up) must not poison this instance: the next call tries again.
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  /** Runs `fn` once, after a successful claim, under the user lease. Rejects with SimklSchedulerBusyError when nothing could be sent in time. */
  async runAttempt<T>(spec: AttemptSpec, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await this.init();
    return new Promise<T>((resolve, reject) => {
      let state: 'pre' | 'dispatched' | 'cancelled' = 'pre';
      const deadline = setTimeout(() => {
        if (state !== 'pre') return;
        state = 'cancelled';
        reject(new SimklSchedulerBusyError());
      }, PRE_DISPATCH_MS);
      const check = () => {
        if (state === 'cancelled') throw new Cancelled();
      };
      const dispatch = (signal: AbortSignal) => {
        check();
        state = 'dispatched';
        clearTimeout(deadline);
        return fn(signal);
      };
      this.attempt(spec, check, dispatch).then(resolve, err => {
        clearTimeout(deadline);
        if (!(err instanceof Cancelled)) reject(err);
      });
    });
  }

  private async attempt<T>(
    { slots, userKey }: AttemptSpec,
    check: () => void,
    dispatch: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const holder = randomUUID();
    for (;;) {
      check();
      if (userKey) await this.acquire(userKey, holder, check);
      try {
        if (!(await this.claim(slots, userKey, holder, check))) continue;
        let budget = MAX_FETCH_MS;
        if (userKey) {
          const renewedUntil = await this.renew(userKey, holder);
          check();
          if (renewedUntil === null) continue;
          budget = Math.min(MAX_FETCH_MS, renewedUntil - LEASE_MARGIN_MS - Date.now());
          if (budget < MIN_FETCH_MS) continue;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Simkl request timed out')), budget);
        try {
          return await dispatch(controller.signal);
        } finally {
          clearTimeout(timer);
        }
      } finally {
        if (userKey) await this.release(userKey, holder).catch(() => undefined);
      }
    }
  }

  private async acquire(key: string, holder: string, check: () => void) {
    for (;;) {
      const now = Date.now();
      const r = await this.db.execute({
        sql: `INSERT INTO call_locks (key, holder, until) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET holder = excluded.holder, until = excluded.until
              WHERE call_locks.until < ?`,
        args: [key, holder, now + LEASE_MS, now],
      });
      check();
      if (r.rowsAffected === 1) return;
      await sleep(LEASE_POLL_MS);
      check();
    }
  }

  /** Returns the new lease expiry, or null when the lease is no longer ours. */
  private async renew(key: string, holder: string): Promise<number | null> {
    const until = Date.now() + LEASE_MS;
    const r = await this.db.execute({
      sql: 'UPDATE call_locks SET until = ? WHERE key = ? AND holder = ?',
      args: [until, key, holder],
    });
    return r.rowsAffected === 1 ? until : null;
  }

  private async release(key: string, holder: string) {
    await this.db.execute({ sql: 'DELETE FROM call_locks WHERE key = ? AND holder = ?', args: [key, holder] });
  }

  /**
   * Claims every slot in one statement: all keys advance to `now`, or none does. Returns false when the
   * lease was lost while waiting (the attempt restarts).
   */
  private async claim(slots: RateSlot[], userKey: string | undefined, holder: string, check: () => void): Promise<boolean> {
    const keys = slots.map(() => 'SELECT ? AS k').join(' UNION ALL ');
    const busy = slots.map(() => '(key = ? AND last_at > ?)').join(' OR ');
    for (;;) {
      const now = Date.now();
      const r = await this.db.execute({
        sql: `INSERT INTO rate_slots (key, last_at)
              SELECT k, ? FROM (${keys})
              WHERE NOT EXISTS (SELECT 1 FROM rate_slots WHERE ${busy})
              ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at`,
        args: [now, ...slots.map(s => s.key), ...slots.flatMap(s => [s.key, now - s.intervalMs])],
      });
      check();
      if (r.rowsAffected === slots.length) {
        for (const slot of slots) this.opts.onClaim?.(slot.key, now);
        return true;
      }
      const rows = await this.db.execute({
        sql: `SELECT key, last_at FROM rate_slots WHERE key IN (${slots.map(() => '?').join(', ')})`,
        args: slots.map(s => s.key),
      });
      check();
      if (userKey && (await this.renew(userKey, holder)) === null) return false;
      check();
      const lastAt = new Map(rows.rows.map(row => [String(row.key), Number(row.last_at)]));
      const readyAt = Math.max(...slots.map(s => (lastAt.get(s.key) ?? 0) + s.intervalMs));
      const jitter = Math.floor((this.opts.random ?? Math.random)() * 21);
      await sleep(Math.min(MAX_CLAIM_SLEEP_MS, readyAt - Date.now() + jitter));
      check();
    }
  }
}
