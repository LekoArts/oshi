import { count } from '../server/metrics';
import { SpanType, type TracingContext } from '@mastra/core/observability';
import { CALENDAR_TTL_MS, CATALOG_TTL_MS, TtlCache } from './cache';
import { getEndpoint, type Endpoint, type EndpointKey } from './endpoints';
import {
  SimklApiError,
  SimklAuthError,
  SimklPremiumError,
  SimklClientIdError,
  SimklQuotaError,
  SimklSchedulerBusyError,
  SimklUncertainOutcomeError,
} from './errors';
import { RateScheduler, rateSlots, type SqlExecutor } from './scheduler';

export const APP_NAME = 'oshi';
export const APP_VERSION = '1.0.0';
export const SIMKL_API_BASE = 'https://api.simkl.com';
const SIMKL_CDN_BASE = 'https://data.simkl.in';
export const SIMKL_WEB_BASE = 'https://simkl.com';

const MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;
/** Write locks clear when the earlier write finishes: retry shortly, within the lock window (rate-limits page). */
export const LOCK_RETRY_MS = 2_500;
/** `400 RATE_LIMIT`: the per-user history/edit-dates lock lasts at most 20 s. */
export const HISTORY_LOCK_WINDOW_MS = 20_000;
/** `400 rate_limit` (lowercase): the custom-lists lock ("try again in a minute"). */
export const LIST_LOCK_WINDOW_MS = 60_000;
/** A bare `429 rate_limit` clears in about a second; exponential backoff is overkill (rate-limits page). */
export const BURST_RETRY_MS = 1_000;
const UNCACHED_TIMEOUT_MS = 20_000;
const BATCH_SIZE = 50;
/** Sync-state reads whose documented empty answer is a literal `null`, never an empty body. */
const SYNC_STATE_READ = /^\/sync\/(activities|all-items|ratings)\b/;

type ParamValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  params?: Record<string, ParamValue>;
  body?: unknown;
  /** The user's Simkl access token. Only attached for endpoints with `auth: 'user'`. */
  accessToken?: string;
  /** Serializes this user's uncached calls across instances. */
  simklUserId?: number | string;
  /** Set false to bypass the catalog cache. */
  cache?: boolean;
  /** Parent span (a tool's `context.tracingContext`); each request records a child span with non-secret attributes. */
  tracingContext?: TracingContext;
  /** Receives the headers of the successful response (pagination, X-RateLimit-*). Not called on cache hits. */
  onResponse?: (headers: Headers) => void;
}

/** What a request span records. Never URLs, params, bodies or headers: those can carry tokens or user data. */
interface RequestTrace {
  attempts: number;
  status?: number;
  errorCode?: string;
  cached: boolean;
  schedulerWaitMs: number;
}

export interface RedirectResult {
  location: string | null;
}

const APP_PARAMS = ['client_id', 'app-name', 'app-version'];

/** Simkl echoes our app params back in redirect targets; they don't belong in a link we hand out. */
function withoutAppParams(location: string | null): string | null {
  if (!location) return location;
  const base = 'https://simkl.invalid';
  const url = new URL(location, base);
  if (!APP_PARAMS.some(p => url.searchParams.has(p))) return location;
  for (const p of APP_PARAMS) url.searchParams.delete(p);
  const s = url.toString();
  return s.startsWith(base) ? s.slice(base.length) : s;
}

interface SimklClientOptions {
  clientId: string;
  db: SqlExecutor;
  publicBaseUrl?: string;
  /** Test/stub override of the API host (env SIMKL_API_BASE_URL). Also used for CDN files unless cdnBaseUrl is set. */
  apiBaseUrl?: string;
  cdnBaseUrl?: string;
  fetch?: typeof fetch;
  scheduler?: RateScheduler;
  cache?: TtlCache<string>;
  random?: () => number;
  /** Called when a spent daily quota could not be remembered (the circuit breaker is then per-call only). */
  onQuotaPersistFailure?: (err: unknown) => void;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const QUOTA_CODES = new Set(['user_limit_exceeded', 'app_limit_exceeded']);

/** The next midnight in America/New_York after `now`, DST-aware. */
export function nextNewYorkMidnight(now: Date = new Date()): Date {
  const parts = (t: number) => {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }).formatToParts(new Date(t));
    const get = (type: string) => Number(f.find(p => p.type === type)?.value);
    return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute'), s: get('second') };
  };
  const offset = (t: number) => {
    const p = parts(t);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(t / 1000) * 1000;
  };
  const today = parts(now.getTime());
  const wallMidnight = Date.UTC(today.y, today.m - 1, today.d + 1, 0, 0, 0);
  let utc = wallMidnight - offset(wallMidnight);
  utc = wallMidnight - offset(utc);
  return new Date(utc);
}

/** A daily allowance resets within a day; anything outside (now, now + 26 h] is not a usable reset time. */
function parseRetryAfter(value: string | null, now: number): Date | undefined {
  if (!value) return undefined;
  const t = /^\d+$/.test(value.trim()) ? now + Number(value.trim()) * 1000 : Date.parse(value);
  return Number.isNaN(t) || t <= now || t > now + 26 * 3_600_000 ? undefined : new Date(t);
}

/** Splits `items` into arrays of at most `size`. */
export function chunk<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Splits a Simkl sync body such as `{ movies: [...], shows: [...] }` into bodies of at most 50 items in total,
 * keeping each item under its original key. Non-array keys are copied into every chunk.
 */
export function chunkSyncBody(body: Record<string, unknown>): Record<string, unknown>[] {
  const flat: [string, unknown][] = [];
  const shared: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (Array.isArray(v)) for (const item of v) flat.push([k, item]);
    else shared[k] = v;
  }
  if (flat.length === 0) return [body];
  return chunk(flat, BATCH_SIZE).map(part => {
    const out: Record<string, unknown> = { ...shared };
    for (const [k, item] of part) ((out[k] ??= []) as unknown[]).push(item);
    return out;
  });
}

export class SimklClient {
  readonly scheduler: RateScheduler;
  private readonly cache: TtlCache<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly cdnBase: string;
  private readonly userAgent: string;
  private readonly random: () => number;

  constructor(private readonly opts: SimklClientOptions) {
    if (!opts.clientId) throw new Error('Simkl client_id is required');
    this.scheduler = opts.scheduler ?? new RateScheduler(opts.db, { random: opts.random });
    this.cache = opts.cache ?? new TtlCache<string>();
    this.fetchImpl = opts.fetch ?? fetch;
    this.apiBase = (opts.apiBaseUrl ?? SIMKL_API_BASE).replace(/\/$/, '');
    this.cdnBase = (opts.cdnBaseUrl ?? opts.apiBaseUrl ?? SIMKL_CDN_BASE).replace(/\/$/, '');
    this.random = opts.random ?? Math.random;
    this.userAgent = `${APP_NAME}/${APP_VERSION} (+${opts.publicBaseUrl ?? 'self-hosted'})`;
  }

  /** Builds the request URL. Exposed for tests and for callers that need a stable cache key. */
  buildUrl(ep: Endpoint, params: Record<string, ParamValue> = {}): URL {
    const query = { ...params };
    let path = ep.path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
      const v = query[name];
      delete query[name];
      if (v === undefined || v === null || v === '') {
        if (ep.optionalSegments?.includes(name)) return '\u0000';
        throw new Error(`Missing path parameter "${name}" for ${ep.method} ${ep.path}`);
      }
      // Commas are legal in a path segment and Simkl expects them literally in lists such as /sync/ratings/movies/8,9,10.
      return encodeURIComponent(String(v)).replace(/%2C/gi, ',');
    });
    // Only trailing segments may be omitted: /sync/all-items/{type}/{status} without type but with status is invalid.
    if (/\u0000\/[^\u0000]/.test(path)) throw new Error(`Only trailing path parameters may be omitted for ${ep.method} ${ep.path}`);
    path = path.replace(/\/\u0000/g, '');
    const base = ep.host === 'cdn' ? this.cdnBase : ep.host === 'web' ? SIMKL_WEB_BASE : this.apiBase;
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    url.searchParams.set('client_id', this.opts.clientId);
    url.searchParams.set('app-name', APP_NAME);
    url.searchParams.set('app-version', APP_VERSION);
    return url;
  }

  async request<T = unknown>(key: EndpointKey, options: RequestOptions = {}): Promise<T> {
    const ep = getEndpoint(key);
    const parent = options.tracingContext?.currentSpan;
    if (!parent) return this.send<T>(key, ep, options, { attempts: 0, cached: false, schedulerWaitMs: 0 });
    const span = parent.createChildSpan({
      type: SpanType.GENERIC,
      name: `simkl ${ep.method} ${ep.path}`,
      input: { method: ep.method, path: ep.path, rateClass: ep.rateClass, retry: ep.retry, userScoped: ep.auth === 'user' },
    });
    const trace: RequestTrace = { attempts: 0, cached: false, schedulerWaitMs: 0 };
    try {
      const result = await this.send<T>(key, ep, options, trace);
      span.end({ output: { ...trace } });
      return result;
    } catch (err) {
      span.error({ error: err as Error, metadata: { ...trace, errorName: (err as Error).name } });
      throw err;
    }
  }

  private async send<T>(key: EndpointKey, ep: Endpoint, options: RequestOptions, trace: RequestTrace): Promise<T> {
    if ('excluded' in ep.mapping && ep.mapping.excluded !== 'auth') {
      throw new Error(`${key} is excluded from this server and cannot be called`);
    }
    const op = `${ep.method} ${ep.path}`;
    const url = this.buildUrl(ep, options.params);
    const headers: Record<string, string> = { 'User-Agent': this.userAgent, Accept: 'application/json' };
    // Cached and CDN endpoints must never carry Authorization, whatever the caller passes.
    if (ep.auth === 'user' && options.accessToken) headers.Authorization = `Bearer ${options.accessToken}`;
    let body: string | undefined;
    if (ep.method !== 'GET' && options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const init: RequestInit = { method: ep.method, headers, body, redirect: ep.redirect ? 'manual' : 'follow' };

    const exempt = ep.rateClass === 'cached' || ep.rateClass === 'cdn';
    // Relative dates use Simkl's day boundary, so only cache absolute schedules.
    const airing = (ep.path === '/tv/airing' || ep.path === '/anime/airing') && options.simklUserId !== undefined &&
      !!options.accessToken && /^\d{2}-\d{2}-\d{4}$/.test(url.searchParams.get('date') ?? '');
    const cacheable = (exempt || airing) && ep.method === 'GET' && options.cache !== false;
    const cacheKey = airing ? `airing:${options.simklUserId}:${url}` : url.toString();
    if (cacheable) {
      const hit = this.cache.get(cacheKey);
      if (hit !== undefined) {
        count(options.tracingContext?.currentSpan, 'cacheHits');
        trace.cached = true;
        return JSON.parse(hit) as T;
      }
      count(options.tracingContext?.currentSpan, 'cacheMisses');
    }

    if (!exempt) await this.assertNotBlocked(options.simklUserId);

    let attempt = 0;
    let lockWaitedMs = 0;
    for (;;) {
      attempt++;
      // Whether *this* attempt reached fetch. Every attempt that loops again was definitively rejected by Simkl
      // (burst 429 or a write lock), so an earlier attempt never makes a later no-send outcome uncertain.
      let sent = false;
      let quota: { code: 'user_limit_exceeded' | 'app_limit_exceeded'; resetAt: Date } | undefined;
      trace.attempts = attempt;
      const attemptStart = Date.now();
      let res: Response;
      let text: string;
      try {
        // The body is read inside the attempt, so the abort deadline and the per-user lease cover it too.
        const send = async (signal: AbortSignal): Promise<{ res: Response; text: string }> => {
          trace.schedulerWaitMs += Date.now() - attemptStart;
          // Another call may have spent the allowance while this one queued or backed off.
          if (!exempt) await this.assertNotBlocked(options.simklUserId);
          // A slow lookup can eat the whole fetch budget; then nothing is sent, which is a definite no-send.
          if (signal.aborted) throw new SimklSchedulerBusyError();
          count(options.tracingContext?.currentSpan, 'upstreamRequests');
          if (ep.host === 'cdn') count(options.tracingContext?.currentSpan, 'cdnRequests');
          sent = true;
          const r = await this.fetchImpl(url, { ...init, signal });
          if (ep.redirect && r.status >= 300 && r.status < 400) return { res: r, text: '' };
          const body = await r.text();
          const code = r.status === 429 ? errorCode(body) : undefined;
          if (code && QUOTA_CODES.has(code)) {
            // Remember a spent allowance while still holding this user's lease, so a call queued behind this one
            // sees the block at its own pre-dispatch check instead of racing the write.
            const now = Date.now();
            quota = {
              code: code as 'user_limit_exceeded' | 'app_limit_exceeded',
              resetAt: parseRetryAfter(r.headers.get('retry-after'), now) ?? nextNewYorkMidnight(new Date(now)),
            };
            await this.block(quota.code, quota.resetAt, options.simklUserId);
          }
          return { res: r, text: body };
        };
        ({ res, text } = exempt
          ? await this.withTimeout(send)
          : await this.scheduler.runAttempt(
              {
                slots: rateSlots(this.opts.clientId, ep.rateClass === 'get' ? 'get' : 'post', options.simklUserId),
                userKey: options.simklUserId !== undefined ? `user:${options.simklUserId}` : undefined,
              },
              send,
            ));
      } catch (err) {
        // Failed before this attempt's fetch (a remembered quota block, a busy scheduler, the quota lookup itself):
        // nothing was sent, and every earlier attempt was definitively rejected, so the outcome is certain.
        if (!sent) throw err;
        // The request was dispatched and failed in flight (network error or timeout).
        if (ep.retry === 'once') throw new SimklUncertainOutcomeError(op);
        if (attempt < MAX_ATTEMPTS) {
          await this.backoff(attempt);
          continue;
        }
        throw new SimklApiError(0, 'network_error', op);
      }

      if (ep.redirect && res.status >= 300 && res.status < 400) {
        const result: RedirectResult = { location: withoutAppParams(res.headers.get('location')) };
        if (cacheable) this.cache.set(cacheKey, JSON.stringify(result), CATALOG_TTL_MS);
        return result as T;
      }
      trace.status = res.status;
      if (res.ok) {
        options.onResponse?.(res.headers);
        let value: unknown;
        try {
          // Sync reads document a literal `null` for "empty"; an empty body there is a broken response, not an empty library.
          if (!text && ep.method === 'GET' && SYNC_STATE_READ.test(ep.path)) throw new Error('empty body');
          value = text ? JSON.parse(text) : null;
        } catch {
          // A 2xx means Simkl accepted the request, but its result is unreadable: a write's outcome is unknown, never retried.
          if (ep.semantics === 'write') throw new SimklUncertainOutcomeError(op);
          throw new SimklApiError(res.status, 'invalid_response', op);
        }
        if (cacheable) this.cache.set(cacheKey, text || 'null', airing || ep.path.startsWith('/calendar') ? CALENDAR_TTL_MS : CATALOG_TTL_MS);
        return (ep.redirect ? { location: null, ...(value as object) } : value) as T;
      }

      const code = errorCode(text);
      trace.errorCode = code && ['client_id_failed', 'rate_limit', 'app_limit_exceeded', 'user_limit_exceeded', 'max_items', 'premium_only'].includes(code) ? code : 'other';
      if (res.status === 429) {
        if (quota) throw new SimklQuotaError(quota.code, quota.resetAt);
        // Per-second burst (rate_limit): rejected before processing, so safe to retry for every class.
        // It clears in about a second; Retry-After carries the daily reset here and is deliberately ignored.
        if (attempt < MAX_ATTEMPTS) {
          await sleep(BURST_RETRY_MS + Math.floor(this.random() * 250));
          continue;
        }
        throw new SimklApiError(429, code, op);
      }
      if (res.status === 400 && (code === 'RATE_LIMIT' || code === 'rate_limit')) {
        // A per-user write lock (history/edit-dates: RATE_LIMIT; custom lists: rate_limit). The write was
        // rejected before processing, so retrying is safe for every class. No backoff: retry shortly
        // until the lock window has passed.
        // Lowercase rate_limit means the 60 s custom-list lock only on /lists endpoints; on /sync endpoints it is
        // the 20 s per-user sync lock timing out, and guides/sync says: wait a few seconds and retry once.
        const window =
          code === 'rate_limit' ? (ep.path.startsWith('/lists') ? LIST_LOCK_WINDOW_MS : LOCK_RETRY_MS) : HISTORY_LOCK_WINDOW_MS;
        if (lockWaitedMs < window) {
          lockWaitedMs += LOCK_RETRY_MS;
          attempt--;
          await sleep(LOCK_RETRY_MS);
          continue;
        }
        throw new SimklApiError(400, code, op);
      }
      if (res.status === 412) throw new SimklClientIdError();
      if (res.status === 403 && code === 'premium_only') throw new SimklPremiumError();
      if (res.status === 401 || res.status === 403) throw new SimklAuthError(res.status, code);
      if (res.status === 500 || res.status === 502 || res.status === 503) {
        if (ep.retry === 'once') throw new SimklUncertainOutcomeError(op);
        if (attempt < MAX_ATTEMPTS) {
          await this.backoff(attempt);
          continue;
        }
      }
      throw new SimklApiError(res.status, code, op);
    }
  }

  private quotaKey(scope: 'app' | 'user', simklUserId?: number | string) {
    return scope === 'app' ? `app:${this.opts.clientId}` : `user:${this.opts.clientId}:${simklUserId}`;
  }

  /**
   * A spent daily allowance is remembered (across instances) until it resets, so no further uncached call is sent
   * for that user (or, for app_limit_exceeded, for anyone) until then. Checked before scheduling and again right
   * before each dispatch, so queued calls and retries stop too.
   */
  private async assertNotBlocked(simklUserId: number | string | undefined) {
    await this.scheduler.init();
    const keys = simklUserId !== undefined ? [this.quotaKey('app'), this.quotaKey('user', simklUserId)] : [this.quotaKey('app')];
    const rs = await this.opts.db.execute({
      sql: `SELECT code, until FROM quota_blocks WHERE key IN (${keys.map(() => '?').join(', ')}) AND until > ? ORDER BY until DESC LIMIT 1`,
      args: [...keys, Date.now()],
    });
    const row = rs.rows[0];
    if (row) throw new SimklQuotaError(String(row.code) as 'user_limit_exceeded' | 'app_limit_exceeded', new Date(Number(row.until)));
  }

  private async block(code: 'user_limit_exceeded' | 'app_limit_exceeded', resetAt: Date, simklUserId: number | string | undefined) {
    const key = code === 'app_limit_exceeded' ? this.quotaKey('app') : simklUserId !== undefined ? this.quotaKey('user', simklUserId) : undefined;
    if (!key) return;
    await this.opts.db
      .execute({
        sql: 'INSERT INTO quota_blocks (key, code, until) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET code = excluded.code, until = excluded.until',
        args: [key, code, resetAt.getTime()],
      })
      .catch(err => this.opts.onQuotaPersistFailure?.(err));
  }

  private async withTimeout<R>(send: (signal: AbortSignal) => Promise<R>): Promise<R> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Simkl request timed out')), UNCACHED_TIMEOUT_MS);
    try {
      return await send(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private backoff(attempt: number) {
    const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1));
    return sleep(base + Math.floor(this.random() * 250));
  }
}

function errorCode(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: unknown };
    return typeof body?.error === 'string' ? body.error : undefined;
  } catch {
    return undefined;
  }
}
