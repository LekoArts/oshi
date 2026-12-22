import type { ToolExecutionContext } from '@mastra/core/tools';
import { z } from 'zod';
import type { GrantPrincipal } from '../auth/server';
import { hasWriteScope } from '../auth/simkl-oauth';
import { GrantInactiveError, type SimklSessions } from '../auth/simkl-session';
import type { RequestOptions, SimklClient } from '../simkl/client';
import type { EndpointKey } from '../simkl/endpoints';
import { SimklAuthError, SimklQuotaError } from '../simkl/errors';
import type { LibrarySync } from '../simkl/library-sync';
import { attachLinks, type Section } from '../simkl/links';

export interface ToolDeps {
  sessions: SimklSessions;
  client: SimklClient;
  library: LibrarySync;
  lists: import('../simkl/list-cache').ListCache;
  now?: () => number;
}

/** The parts of a tool context the Simkl caller reads; event polls supply just the auth info. */
type AnyContext = { mcp?: { extra?: { authInfo?: unknown } }; tracingContext?: ToolExecutionContext['tracingContext'] } | undefined;
export type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The authenticated grant of the MCP request; never taken from tool arguments. */
export function principalOf(context: AnyContext): GrantPrincipal {
  const authInfo = context?.mcp?.extra?.authInfo as { extra?: { user?: unknown } } | undefined;
  const user = authInfo?.extra?.user as GrantPrincipal | undefined;
  if (!user?.grantId) throw new Error('Not signed in. Reconnect this MCP server to sign in with Simkl.');
  return user;
}

type CallOptions = Omit<RequestOptions, 'accessToken' | 'simklUserId' | 'tracingContext' | 'onResponse'> & {
  onResponse?: (h: Headers) => void;
};

interface Quota {
  limit: number;
  remaining: number;
}

/** Reads Simkl's AUTH V2 daily-allowance headers; absent headers mean "not reported", never zero. */
function quotaFrom(h: Headers): Quota | undefined {
  const limit = Number(h.get('x-ratelimit-limit'));
  const remaining = Number(h.get('x-ratelimit-remaining'));
  if (!h.has('x-ratelimit-limit') || !h.has('x-ratelimit-remaining') || !Number.isFinite(limit) || !Number.isFinite(remaining)) return undefined;
  return { limit, remaining };
}

/**
 * Calls on behalf of the signed-in user: the grant's Simkl token and user ID (rate spacing and the per-user lease),
 * one refresh-and-retry after a Simkl 401, and the latest reported daily quota.
 */
export async function userCaller(deps: ToolDeps, context: AnyContext, o: { activity?: boolean } = {}) {
  const principal = principalOf(context);
  let session = await deps.sessions.get(principal.grantId).catch(rethrowInactive);
  // A tool call is user activity (it sets the event cadence); an event poll is not.
  if (o.activity !== false) await deps.library.touch(session.simklUserId);
  let quota: Quota | undefined;
  const call = async <T>(key: EndpointKey, options: CallOptions = {}): Promise<T> => {
    const send = () =>
      deps.client.request<T>(key, {
        ...options,
        accessToken: session.accessToken,
        simklUserId: session.simklUserId,
        tracingContext: context?.tracingContext,
        onResponse: h => {
          quota = quotaFrom(h) ?? quota;
          options.onResponse?.(h);
        },
      });
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof SimklAuthError) || err.status !== 401) throw err;
      session = await deps.sessions.refresh(principal.grantId, session.version).catch(rethrowInactive);
      return send();
    }
  };
  return {
    call,
    get simklUserId() {
      return session.simklUserId;
    },
    /** Whether the grant's Simkl token carries media:write. */
    get canWrite() {
      return hasWriteScope(session.scope);
    },
    get quota() {
      return quota;
    },
  };
}

function rethrowInactive(err: unknown): never {
  if (err instanceof GrantInactiveError) throw new Error('Your Simkl sign-in has expired or was revoked. Reconnect this MCP server to sign in again.');
  throw err;
}

/** Simkl's header pagination (X-Pagination-Page / -Page-Count): the next page number, or null on the last page. */
export function nextPageFromHeaders(h: Headers | undefined): number | null {
  if (!h) return null;
  const page = Number(h.get('x-pagination-page'));
  const count = Number(h.get('x-pagination-page-count'));
  return Number.isInteger(page) && Number.isInteger(count) && page > 0 && page < count ? page + 1 : null;
}

/** Simkl's body pagination (`pagination: { page, total_pages }`). */
export function nextPageFromBody(body: unknown): number | null {
  const p = isObj(body) && isObj(body.pagination) ? body.pagination : undefined;
  const page = Number(p?.page);
  const total = Number(p?.total_pages);
  return Number.isInteger(page) && Number.isInteger(total) && page > 0 && page < total ? page + 1 : null;
}

/** Adds `simkl_url` to every media item and reports how many items had no Simkl ID to link. */
export function withLinks(value: unknown, section: Section): { results: unknown; missing_links?: number } {
  const { value: results, missingLinks } = attachLinks(value, { section });
  return missingLinks ? { results, missing_links: missingLinks } : { results };
}

/** Local pagination for lists Simkl returns whole (CDN files, the library snapshot). */
export function paginate<T>(items: T[], page = 1, limit = 50): { page: T[]; next_page: number | null } {
  const start = (page - 1) * limit;
  return { page: items.slice(start, start + limit), next_page: start + limit < items.length ? page + 1 : null };
}

export function schedulePage<T>(entries: T[], input: { page?: number; limit?: number; detail?: string }, category: (entry: T) => string, allowOverview = true) {
  if (!allowOverview || input.page || input.limit || input.detail === 'full' || entries.length <= 15) {
    return { ...paginate(entries, input.page, input.limit), overview: false as const };
  }
  const counts = { tv: 0, anime: 0, movies: 0 };
  const page = entries.filter(entry => {
    const type = category(entry);
    if (type !== 'tv' && type !== 'anime' && type !== 'movies') return false;
    return ++counts[type] <= 5;
  });
  return { page, overview: true as const, counts, total: entries.length };
}

/** Strips control characters and newlines from Simkl strings shown in text content, capped at `max` chars. */
export function clean(value: unknown, max = 120): string {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const MAX_LINES = 25;

function titleOf(x: Json): string | undefined {
  for (const k of ['show', 'movie', 'anime']) {
    const m = x[k];
    if (isObj(m) && m.title) return String(m.title);
  }
  return x.title !== undefined ? String(x.title) : x.name !== undefined ? String(x.name) : undefined;
}

function yearOf(x: Json): unknown {
  for (const k of ['show', 'movie', 'anime']) {
    const m = x[k];
    if (isObj(m) && m.year) return m.year;
  }
  return x.year;
}

function idOf(x: Json): unknown {
  for (const k of ['show', 'movie', 'anime']) {
    const m = x[k];
    if (isObj(m) && isObj(m.ids)) return m.ids.simkl ?? m.ids.simkl_id;
  }
  if (isObj(x.ids)) return x.ids.simkl ?? x.ids.simkl_id;
  return x.simkl_id ?? x.id;
}

/** One line per item: title (year) · details · simkl id · simkl_url. */
function itemLine(x: unknown): string {
  if (!isObj(x)) return `- ${clean(JSON.stringify(x))}`;
  const parts: string[] = [];
  const title = titleOf(x);
  const year = yearOf(x);
  parts.push(title ? `${clean(title)}${year ? ` (${clean(year, 10)})` : ''}` : typeof x.result === 'boolean' ? (x.result ? 'Watched' : 'Not watched') : 'Simkl record');
  const ep = isObj(x.episode) ? x.episode : x.type === 'episode' ? x : undefined;
  if (ep && (ep.season !== undefined || ep.episode !== undefined)) {
    parts.push(`S${ep.season ?? '?'}E${ep.episode ?? '?'}${ep.title && ep !== x ? ` "${clean(ep.title, 60)}"` : ''}`);
  }
  if (x.status) parts.push(clean(x.status, 20));
  if (typeof x.user_rating === 'number') parts.push(`rated ${x.user_rating}/10`);
  else if (x.user_rating === null && x.library_type) parts.push('unrated');
  if (x.watched_at) parts.push(clean(x.watched_at, 32));
  else if (x.last_watched_at) parts.push(`last watched ${clean(x.last_watched_at, 32)}`);
  if (x.date) parts.push(clean(x.date, 30));
  const id = idOf(x);
  if (id !== undefined && id !== null) parts.push(`simkl id ${clean(id, 20)}`);
  if (typeof x.simkl_url === 'string') parts.push(x.simkl_url);
  return `- ${parts.join(' · ')}`;
}

function listLines(items: unknown[], heading?: string): string[] {
  const lines = heading ? [heading] : [];
  if (!items.length) lines.push('(no results)');
  for (const x of items.slice(0, MAX_LINES)) lines.push(itemLine(x));
  if (items.length > MAX_LINES) lines.push(`…and ${items.length - MAX_LINES} more (see structured content)`);
  return lines;
}

export function footer(out: Json): string[] {
  const lines: string[] = [];
  if (out.next_page !== undefined && out.next_page !== null) lines.push(`More results: call again with page ${out.next_page}.`);
  if (out.stale === true) lines.push('Note: another request was updating your library, so this may be slightly out of date.');
  if (typeof out.synced_at === 'string') {
    const mins = Math.max(0, Math.floor((Date.now() - Date.parse(out.synced_at)) / 60_000));
    lines.push(`Data checked against Simkl ${mins < 1 ? 'just now' : `${mins} min ago`}; pass refresh: true to check again now.`);
  }
  const q = out.quota;
  if (isObj(q)) lines.push(`Simkl daily allowance: ${q.remaining} of ${q.limit} requests left.`);
  return lines;
}

/** "in 6 hours" / "in 25 minutes" / "in 1 day" for a quota reset. */
function relativeTime(at: Date, now: number): string {
  const mins = Math.max(1, Math.round((at.getTime() - now) / 60_000));
  if (mins < 60) return `in ${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `in ${days} days`;
}

/** Turns Simkl errors into messages a person can act on; anything else is rethrown unchanged. */
export function quotaText(deps: ToolDeps, err: SimklQuotaError): string {
  const who = err.code === 'app_limit_exceeded' ? "This server's Simkl app has" : 'Your Simkl account has';
  return (
    `${who} used today's Simkl API allowance. It resets ${relativeTime(err.resetAt, (deps.now ?? Date.now)())} ` +
    `(midnight US Eastern). You can see per-app usage at https://simkl.com/settings/connected-apps`
  );
}

export const detailInput = z.enum(['compact', 'full']).optional().describe('Compact by default. Use full to include all available fields, such as list notes and external IDs.');

const mediaFields = new Set([
  'title', 'year', 'type', 'poster', 'ids', 'simkl_url', 'status', 'user_rating', 'position', 'rank', 'release_date',
  'date', 'episode', 'season', 'air_date', 'aired_at', 'runtime', 'library_type', 'watched_episodes_count', 'total_episodes_count',
]);

const trendingFields = new Set([...mediaFields, 'media_type', 'movie', 'show', 'anime', 'simkl_id', 'simkl', 'watchers', 'rating', 'country']);

function compact(value: unknown, action: string): unknown {
  if (Array.isArray(value)) return value.map(v => compact(v, action));
  if (!isObj(value)) return value;
  const media = isObj(value.ids) && typeof value.title === 'string';
  const entries = Object.entries(value).filter(([key]) => {
    if (action === 'trending') return trendingFields.has(key);
    if (action === 'items' && ['seasons', 'episodes', 'overview', 'genres', 'country', 'network'].includes(key)) return false;
    if (action === 'list' || action === 'user_lists') {
      if (['top_items', 'description', 'private_tags', 'tags', 'note'].includes(key)) return false;
      if (media) return mediaFields.has(key);
    }
    if (!media) return true;
    if (['fanart', 'logo', 'images', 'recommendations', 'trailers', 'cast', 'translations', 'alternative_titles'].includes(key)) return false;
    return key !== 'overview' || action === 'get';
  });
  return Object.fromEntries(entries.map(([key, v]) => {
    if (media && key === 'ids' && isObj(v) && (v.simkl || v.simkl_id))
      return [key, Object.fromEntries(Object.entries(v).filter(([k]) => k === 'simkl' || k === 'simkl_id'))];
    return [key, compact(v, action)];
  }));
}

export async function readResult(deps: ToolDeps, detail: z.infer<typeof detailInput>, load: () => Promise<ReadOutput>): Promise<ReadOutput> {
  try {
    const out = await load();
    return detail === 'full' ? out : { ...out, results: compact(out.results, out.action) };
  } catch (err) {
    if (err instanceof SimklQuotaError) throw new Error(quotaText(deps, err));
    throw err;
  }
}

export function required<T>(value: T | undefined | null, field: string, action: string): T {
  if (value === undefined || value === null || value === '') throw new Error(`"${field}" is required for action "${action}".`);
  return value;
}

export const READ_ANNOTATIONS = { readOnlyHint: true, openWorldHint: true } as const;

/** The structured result every read tool returns (`structuredContent`). */
export const readOutputSchema = z
  .object({
    action: z.string(),
    heading: z.string().optional(),
    results: z.unknown(),
    next_page: z.number().int().nullable().optional(),
    stale: z.boolean().optional(),
    /** When library data in this result was last confirmed current against Simkl (ISO 8601). */
    synced_at: z.string().optional(),
    quota: z.object({ limit: z.number(), remaining: z.number() }).optional(),
    missing_links: z.number().int().optional(),
  })
  .passthrough();

export type ReadOutput = z.infer<typeof readOutputSchema>;

const SCALAR_FIELDS = 12;

function objectLines(x: Json): string[] {
  const lines = [itemLine(x)];
  let n = 0;
  for (const [k, v] of Object.entries(x)) {
    if (n >= SCALAR_FIELDS) break;
    if (['title', 'year', 'simkl_url', 'ids', 'status', 'date', 'user_rating'].includes(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      lines.push(`  ${k}: ${clean(v, k === 'overview' ? 400 : 120)}`);
      n++;
    } else if (Array.isArray(v) && v.every(e => typeof e === 'string')) {
      lines.push(`  ${k}: ${clean(v.join(', '), 200)}`);
      n++;
    } else if (Array.isArray(v)) {
      lines.push(`  ${k}: ${v.length} entries (see structured content)`);
      n++;
    }
  }
  return lines;
}

/** Concise text for the model: heading, one line per item (with its simkl_url), pagination and freshness notes. */
function summarize(out: ReadOutput): string {
  const lines: string[] = [out.heading ?? `simkl ${out.action}`];
  if (Array.isArray(out.unmatched_ids) && out.unmatched_ids.length) lines.push(`No matching records for IDs: ${out.unmatched_ids.join(', ')}`);
  const r = out.results;
  if (Array.isArray(r)) lines.push(...listLines(r));
  else if (isObj(r) && Array.isArray(r.lists)) {
    for (const list of r.lists.slice(0, MAX_LINES)) if (isObj(list)) lines.push(`- ${clean(list.name)} · list ID ${clean(list.id, 20)}`);
    if (!r.lists.length) lines.push('(no lists)');
    if (r.lists.length > MAX_LINES) lines.push(`…and ${r.lists.length - MAX_LINES} more (see structured content)`);
  } else if (isObj(r) && Array.isArray(r.items)) lines.push(...listLines(r.items, clean(r.name ?? '')));
  else if (isObj(r) && r.error === 'premium_only') lines.push('Custom lists require Simkl PRO or VIP.');
  else if (isObj(r)) {
    const groups = Object.entries(r).filter(([, v]) => Array.isArray(v));
    if (groups.length && groups.length === Object.keys(r).length) {
      for (const [k, v] of groups) lines.push(...listLines(v as unknown[], `${k}:`));
    } else lines.push(...objectLines(r));
  } else if (r !== undefined && r !== null) lines.push(clean(r, 400));
  else lines.push('(no results)');
  lines.push(...footer(out));
  return lines.join('\n');
}

/** `toModelOutput` for read tools: the concise summary replaces the raw JSON for the model. */
export const toModelText = (out: unknown) => ({ type: 'text', value: summarize(out as ReadOutput) });

/** Library freshness for a sync result: `refresh` forces the activities check; the age is reported in outputs. */
export const refreshInput = z
  .boolean()
  .optional()
  .describe('Omit for ordinary reads, including today and after a write. Only set true for an explicit recheck; writes invalidate the 15-minute cache.');
export const syncedAt = (ms: number) => (ms > 0 ? { synced_at: new Date(ms).toISOString() } : {});
