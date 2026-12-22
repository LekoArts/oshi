import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { EndpointKey } from '../../simkl/endpoints';
import { chunkSyncBody, type RequestOptions } from '../../simkl/client';
import { SimklPremiumError, SimklQuotaError, SimklUncertainOutcomeError } from '../../simkl/errors';
import { simklId } from '../../simkl/links';
import { clean, isObj, required, type Json, type ToolDeps } from '../shared';

export const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

export const ids = z
  .record(z.string().max(30), z.union([z.string().max(100), z.number().int()]))
  .refine(v => Object.values(v).some(x => x !== '' && x !== 0), 'ids needs at least one ID (simkl, imdb, tmdb, tvdb, mal, …)')
  .describe('Any IDs Simkl knows, e.g. { "simkl": 53992 } or { "imdb": "tt0111161" }. Prefer simkl IDs from read tools.');

const episode = z.strictObject({ number: z.number().int().min(0), watched_at: z.iso.datetime({ offset: true }).max(40).optional() });
const season = z.strictObject({ number: z.number().int().min(0), episodes: z.array(episode).min(1).max(500).optional() });

export const itemSchema = z.strictObject({
  type: z.enum(['movie', 'show', 'anime']).describe('movie, show (TV) or anime.'),
  ids,
  title: z.string().max(300).optional().describe('Optional; shown in the confirmation and helps Simkl match.'),
  year: z.number().int().min(1800).max(2200).optional(),
  rating: z.number().int().min(1).max(10).optional().describe('set_ratings: 1-10.'),
  watched_at: z.iso.datetime({ offset: true }).max(40).optional().describe('add_history / edit_history_dates: ISO 8601 date-time. Use 1970-01-01T00:00:01Z when the user does not remember ("a very long time ago").'),
  added_at: z.iso.datetime({ offset: true }).max(40).optional().describe('edit_history_dates: ISO 8601 date-time the title was added.'),
  memo: z.string().max(140).optional().describe('edit_history_memos: the memo text ("" clears it).'),
  memo_private: z.boolean().optional().describe('edit_history_memos: true keeps the memo private.'),
  seasons: z.array(season).min(1).max(100).optional().describe('Shows/anime: limit history changes to these seasons/episodes.'),
});
type Item = z.infer<typeof itemSchema>;
export type Field = 'title' | 'year' | 'rating' | 'watched_at' | 'added_at' | 'memo' | 'seasons';

const DETAIL_FIELDS = ['rating', 'watched_at', 'added_at', 'memo', 'memo_private', 'seasons'] as const;

/**
 * The action's items, rejecting any detail the action does not send (e.g. a memo on set_ratings, seasons on a movie), so the
 * confirmation never previews a change that would not happen.
 */
export function needItems(input: { action: string; items?: Item[] }, fields: Field[]): Item[] {
  const items = required(input.items, 'items', input.action);
  if (!items.length) throw new Error(`"items" must not be empty for action "${input.action}".`);
  const accepted = new Set<string>(fields.includes('memo') ? [...fields, 'memo_private'] : fields);
  for (const item of items) {
    const extra = DETAIL_FIELDS.filter(f => item[f] !== undefined && (!accepted.has(f) || (f === 'seasons' && item.type === 'movie')));
    if (extra.length) throw new Error(`Action "${input.action}" does not use ${extra.map(f => `"${f}"`).join(', ')}${extra.includes('seasons') && item.type === 'movie' ? ' (movies have no seasons)' : ''}; remove it from the item.`);
  }
  return items;
}

const BODY_KEY: Record<Item['type'], 'movies' | 'shows' | 'anime'> = { movie: 'movies', show: 'shows', anime: 'anime' };
const DETAIL_KEY: Record<Item['type'], EndpointKey> = { movie: 'GET /movies/{id}', show: 'GET /tv/{id}', anime: 'GET /anime/{id}' };


/**
 * Groups items under Simkl's `movies` / `shows` / `anime` keys, keeping only the fields an action accepts. `perItem` is
 * set on every item: Simkl answers `400 empty_field` to a top-level `to` on /sync/add-to-list despite the docs.
 */
export function syncBody(items: Item[], fields: Field[], perItem: Json = {}): Json {
  const body: Json = {};
  for (const item of items) {
    const out: Json = { ...perItem, ids: item.ids };
    for (const f of fields) {
      if (f === 'memo') {
        if (item.memo !== undefined) out.memo = item.memo_private === undefined ? item.memo : { text: item.memo, is_private: item.memo_private };
      } else if (item[f] !== undefined && (f !== 'seasons' || item.type !== 'movie')) out[f] = item[f];
    }
    ((body[BODY_KEY[item.type]] ??= []) as unknown[]).push(out);
  }
  return body;
}

/** One Simkl request a write performs. `batched` bodies are sent in chunks of at most 50 items. */
interface WriteCall {
  key: EndpointKey;
  params?: Record<string, string | number | undefined>;
  body?: Json;
  batched?: boolean;
}

/** What a validated write will do: the request, plus the human preview the confirmation form shows. */
export interface WritePlan {
  call: WriteCall;
  /** Plain-words action, e.g. "Add to your Simkl library as Plan to Watch". */
  summary: string;
  items: Item[];
  /** Non-item targets shown in the preview, e.g. "List: 123". */
  target?: string;
  targetStatus?: string;
  consequences: string[];
}

/** Stable hash of a tool call's arguments; binds an approval to exactly these arguments. */
export function argsHash(tool: string, input: unknown): string {
  return createHash('sha256').update(`${tool}\n${canonicalJson(input)}`).digest('base64url');
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .filter(k => v[k] !== undefined)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

const PREVIEW_ITEMS = 10;

/**
 * The confirmation form text. Titles come from Simkl's cached catalog (no user token, no quota), else are marked unverified;
 * every Simkl string is stripped of control characters and capped.
 */
export async function previewMessage(deps: ToolDeps, plan: WritePlan, user: number, tracingContext?: RequestOptions['tracingContext']) {
  if (plan.items.length > PREVIEW_ITEMS)
    throw new Error(`Split this change into confirmations of at most ${PREVIEW_ITEMS} titles. Nothing changed.`);
  for (const item of plan.items) if (item.seasons) seasonsText(item.seasons, true);
  const id = Number(plan.call.params?.id);
  const list = id && plan.call.key.includes('/lists/') ? await deps.lists.identity(user, id) : undefined;
  const destination = list ? `“${clean(list.name)}”` : `list ${id}`;
  const labels = await Promise.all(plan.items.map(item => itemLabel(deps, item, tracingContext)));
  const n = plan.items.length;
  const kind = n && plan.items.every(i => i.type === plan.items[0].type) ? TYPE_LABEL[plan.items[0].type] : 'title';
  const subject = n === 1 ? labels[0].label : `${n} ${kind}${kind === 'anime' ? '' : 's'}`;
  const question = plan.summary.replace(/\{titles\}|\{list\}/g, token => token === '{titles}' ? subject : destination);
  const lines = [`${question}?`];
  if (plan.target) lines.push(clean(plan.target, 2600));
  if (n > 1) {
    for (const item of labels) {
      const ambiguous = labels.some(other => other !== item && other.name === item.name);
      lines.push(`• ${item.label}${ambiguous && item.verified ? ` [${item.ids}]` : ''}`);
    }
  }
  lines.push(...plan.consequences);
  return { message: lines.join('\n'), revision: list?.revision, subject: id && n === 1 && labels[0].verified ? labels[0].name : undefined, destination: id ? destination : undefined };
}

const TYPE_LABEL: Record<Item['type'], string> = { movie: 'movie', show: 'TV show', anime: 'anime' };

async function itemLabel(deps: ToolDeps, item: Item, tracingContext?: RequestOptions['tracingContext']) {
  // The caller's title is shown only as unverified: a confirmation must name what the IDs actually point to.
  let title: string | undefined;
  let year: number | undefined;
  const id = simklId(item.ids);
  if (id !== undefined) {
    try {
      const detail = await deps.client.request<Json>(DETAIL_KEY[item.type], { tracingContext, params: { id } });
      if (isObj(detail) && isObj(detail.ids) && simklId(detail.ids) === id) {
        title = typeof detail.title === 'string' ? detail.title.trim() : undefined;
        year = typeof detail.year === 'number' ? detail.year : undefined;
      }
    } catch {
      // The preview falls back to the IDs; the write itself is unaffected.
    }
  }
  const idText = Object.entries(item.ids)
    .slice(0, 3)
    .map(([k, v]) => `${clean(k, 30)} ${clean(String(v), 100)}`)
    .join(', ');
  const name = title
    ? `${clean(title)}${year ? ` (${year})` : ''}`
    : `${!id && item.title ? `"${clean(item.title)}" as named by the assistant, not verified` : 'title not verified'} [${idText}]`;
  const extras: string[] = [];
  if (item.rating !== undefined) extras.push(`rating ${item.rating}/10`);
  if (item.watched_at !== undefined) extras.push(`watched ${dateText(item.watched_at)}`);
  if (item.added_at !== undefined) extras.push(`added ${dateText(item.added_at)}`);
  if (item.memo !== undefined) extras.push(item.memo === '' ? 'memo cleared' : `memo "${clean(item.memo, 140)}"${item.memo_private ? ' (private)' : ''}`);
  if (item.seasons?.length) extras.push(seasonsText(item.seasons));
  return { name, ids: idText, verified: !!title, label: extras.length ? `${name} — ${extras.join(', ')}` : name };
}

const SEASONS_BUDGET = 300;

/** Lists seasons and episodes up to a length budget, then says exactly how much was left out instead of cutting mid-word. */
export function seasonsText(seasons: z.infer<typeof season>[], requireComplete = false): string {
  const parts: string[] = [];
  let used = 0;
  let moreSeasons = 0;
  let moreEpisodes = 0;
  const fits = (text: string) => used + text.length + 2 <= SEASONS_BUDGET;
  for (const s of seasons) {
    if (moreSeasons || moreEpisodes) {
      if (s.episodes?.length) moreEpisodes += s.episodes.length;
      else moreSeasons++;
      continue;
    }
    if (!s.episodes?.length) {
      const text = `${s.number}`;
      if (fits(text)) { parts.push(text); used += text.length + 2; } else moreSeasons++;
      continue;
    }
    const eps: string[] = [];
    let i = 0;
    for (; i < s.episodes.length; i++) {
      const e = s.episodes[i]!;
      const text = clean(e.watched_at ? `${e.number} ${dateText(e.watched_at)}` : `${e.number}`, 80);
      if (!fits(`${s.number} (episodes ${[...eps, text].join(', ')})`)) break;
      eps.push(text);
    }
    if (eps.length) {
      const text = `${s.number} (episodes ${eps.join(', ')})`;
      parts.push(text);
      used += text.length + 2;
    }
    moreEpisodes += s.episodes.length - i;
  }
  if (requireComplete && (moreEpisodes || moreSeasons)) throw new Error('Split the episode selection into smaller confirmations so every target is visible. Nothing changed.');
  const rest = [
    moreEpisodes ? `${moreEpisodes} more episode${moreEpisodes === 1 ? '' : 's'}` : '',
    moreSeasons ? `${moreSeasons} more whole season${moreSeasons === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return `seasons ${parts.join('; ')}${rest.length ? ` …and ${rest.join(' and ')}` : ''}`;
}

/** Simkl stores any date on 1970-01-01/02 as its "very long time ago" placeholder; say so instead of printing 1970. */
export function dateText(value: string): string {
  return /^1970-01-0[12]/.test(value) ? 'a very long time ago (date unknown)' : `at ${clean(value, 40)}`;
}

type ChunkOutcome =
  | { chunk: number; items: number; ok: true; result: unknown; not_found: number }
  | { chunk: number; items: number; ok: false; error: string };

const countItems = (body: Json | undefined) =>
  body ? Object.values(body).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0) : 0;

/** Simkl answers 200 with `not_found: { movies: [...], shows: [...] }` (or an array) for items it could not match. */
function countNotFound(result: unknown): number {
  if (!isObj(result)) return 0;
  const nf = result.not_found;
  if (Array.isArray(nf)) return nf.length;
  return isObj(nf) ? countItems(nf) : 0;
}

export function mutationCounts(chunks: ChunkOutcome[]) {
  const totals: Record<string, number> = {};
  function amount(v: unknown): number {
    if (Array.isArray(v)) return v.length;
    if (isObj(v)) {
      const { statuses, ...counters } = v;
      return Object.values(counters).reduce<number>((sum, value) => sum + amount(value), 0) || amount(statuses);
    }
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  }
  for (const c of chunks) {
    if (!c.ok || !isObj(c.result)) continue;
    if (Array.isArray(c.result.errors)) totals.refused = (totals.refused ?? 0) + c.result.errors.length;
    for (const key of ['added', 'updated', 'existing', 'deleted', 'removed', 'wrong_type', 'not_found']) {
      if (key in c.result) totals[key] = (totals[key] ?? 0) + amount(c.result[key]);
    }
  }
  return totals;
}

const UNCERTAIN = 'Outcome uncertain: Simkl may or may not have applied this. Check with simkl_get_library before retrying.';

/**
 * Sends the plan's request in 50-item chunks; each chunk succeeds or fails on its own. A spent daily quota fails every
 * later chunk too, so after one the remaining chunks are reported as not sent instead of being attempted.
 */
export async function perform(
  plan: WritePlan,
  call: (key: EndpointKey, options: { params?: WriteCall['params']; body?: Json }) => Promise<unknown>,
  quotaText: (err: SimklQuotaError) => string,
): Promise<ChunkOutcome[]> {
  const outcomes: ChunkOutcome[] = [];
  let stopReason: string | undefined;
  const c = plan.call;
  const bodies = c.batched && c.body ? chunkSyncBody(c.body) : [c.body];
  for (const body of bodies) {
    const chunk = outcomes.length;
    const items = countItems(body);
    if (stopReason) {
      outcomes.push({ chunk, items, ok: false, error: `Not sent: ${stopReason}` });
      continue;
    }
    try {
      const result = await call(c.key, { params: c.params, body });
      if (isObj(result) && result.error === 'premium_only') throw new SimklPremiumError();
      if (isObj(result) && result.error) throw new Error('Simkl rejected this request.');
      // `ok` means Simkl accepted the request; how many titles it could not match is reported separately in not_found.
      outcomes.push({ chunk, items, ok: true, result, not_found: countNotFound(result) });
    } catch (err) {
      if (err instanceof SimklPremiumError) stopReason = err.message;
      if (err instanceof SimklQuotaError) stopReason = quotaText(err);
      const error = err instanceof SimklUncertainOutcomeError ? UNCERTAIN.replace('simkl_get_library', c.key.includes('/lists') ? 'simkl_get_lists (refresh: true)' : 'simkl_get_library (refresh: true)') : (stopReason ?? errorText(err));
      outcomes.push({ chunk, items, ok: false, error });
    }
  }
  return outcomes;
}

const errorText = (err: unknown) => clean(err instanceof Error ? err.message : 'Simkl request failed', 300);

export const writeOutputSchema = z.object({
  action: z.string(),
  status: z.enum(['applied', 'partial', 'cancelled', 'unchanged']),
  confirmation: z.enum(['server', 'none']),
  message: z.string(),
  verification_required: z.boolean().optional(),
  refused: z.number().optional(),
  added: z.number().optional(), updated: z.number().optional(), existing: z.number().optional(),
  deleted: z.number().optional(), removed: z.number().optional(), wrong_type: z.number().optional(), not_found: z.number().optional(),
  chunks: z
    .array(
      z.object({
        chunk: z.number(),
        items: z.number(),
        ok: z.boolean(),
        result: z.unknown().optional(),
        not_found: z.number().optional(),
        error: z.string().optional(),
      }),
    )
    .optional(),
});
export type WriteOutput = z.infer<typeof writeOutputSchema>;

export const writeModelText = (out: unknown) => {
  const o = out as WriteOutput;
  const lines = [o.message];
  for (const c of o.chunks ?? []) {
    if (!c.ok) lines.push(`Request ${c.chunk + 1} (${c.items} items) failed: ${c.error}`);
    else if (c.not_found && isObj(c.result) && isObj(c.result.not_found) && c.result.not_found.episodes)
      lines.push(`Request ${c.chunk + 1}: ${c.not_found} unmatched entries (see not_found in the result).`);
    else if (c.not_found) lines.push(`Request ${c.chunk + 1}: Simkl did not find ${c.not_found} of ${c.items} titles (see not_found in the result).`);
  }
  return { type: 'text', value: lines.join('\n') };
};
