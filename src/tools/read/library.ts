import { recordQuery } from '../../server/metrics';
import { LIBRARY_BOARD_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { LIBRARY_TYPES, type LibraryType } from '../../simkl/library-sync';
import type { Section } from '../../simkl/links';
import { readResult, detailInput, isObj, refreshInput, syncedAt, paginate, READ_ANNOTATIONS, readOutputSchema, required, toModelText, userCaller, withLinks, type ReadOutput, type ToolDeps } from '../shared';

const ALL_RATINGS = '1,2,3,4,5,6,7,8,9,10';
const MEDIA = z.enum(['movies', 'tv', 'anime']);
const STATUS = z.enum(['watching', 'plantowatch', 'hold', 'completed', 'dropped']);

const lookupItem = z
  .object({
    simkl: z.number().int().optional(),
    imdb: z.string().max(20).optional(),
    tmdb: z.union([z.string(), z.number()]).optional(),
    tvdb: z.union([z.string(), z.number()]).optional(),
    mal: z.union([z.string(), z.number()]).optional(),
    anidb: z.union([z.string(), z.number()]).optional(),
    type: z.enum(['show', 'movie', 'anime']).optional(),
    season: z.number().int().min(0).optional(),
    episode: z.number().int().min(1).optional(),
  })
  .describe('An item by any external ID; add season + episode for an episode-level check.');

const WATCHED_STATUS = {
  write: 'watched_status: whether specific titles or episodes are watched and their list. For status plus ratings use items with ids instead. ',
  read: 'watched_status: not available on this read-only connection (Simkl answers it only for write sign-ins); use items instead. ',
};

const libraryInputFor = (writeConnection: boolean) => z.strictObject({
  detail: detailInput,
  action: z
    .enum(['items', 'activities', 'ratings', 'playback', 'watched_status', 'community_ratings'])
    .describe(
      "items: for “have I watched these and what did I rate them?” send all Simkl IDs together in ids, once. Each result includes status and user_rating (null means unrated). Also lists the library. activities: when each part of the library last changed. " +
        "ratings: the user's own ratings. playback: paused playback positions. " +
        WATCHED_STATUS[writeConnection ? 'write' : 'read'] +
        'community_ratings: Simkl ratings for the titles in a part of the library.',
    ),
  ids: z.array(z.number().int().positive()).min(1).max(50).optional().describe('items: check up to 50 Simkl IDs together for membership, status, personal rating, progress and latest watch. Do not combine with id.'),
  id: z.number().int().positive().optional().describe('items: look up one Simkl ID instead of paging through the library.'),
  type: MEDIA.optional().describe('items/ratings/community_ratings: media type (default: all types).'),
  status: STATUS.optional().describe('items: only this list. community_ratings: which list to rate (default all).'),
  rating: z
    .string()
    .regex(/^(10|[1-9])(,(10|[1-9]))*$/)
    .optional()
    .describe('ratings: rating buckets, e.g. "10" or "8,9,10" (default: every rating).'),
  date_from: z.string().max(30).optional().describe('ratings/playback: only entries since this ISO date.'),
  playback_type: z.enum(['episodes', 'movies']).optional().describe('playback: only episodes or only movies.'),
  items: z.array(lookupItem).min(1).max(100).optional().describe('watched_status: titles or episodes to check.'),
  fields: z.string().max(100).optional().describe('community_ratings: comma-separated extra fields, e.g. "rank,simkl".'),
  refresh: refreshInput,
  page: z.number().int().min(1).optional().describe('items: page number (from next_page).'),
  limit: z.number().int().min(1).max(200).optional().describe('items: entries per page (default 50).'),
});


const LIB: Record<'movies' | 'tv' | 'anime', LibraryType> = { movies: 'movies', tv: 'shows', anime: 'anime' };
const SECTION: Record<LibraryType, Section> = { movies: 'movies', shows: 'tv', anime: 'anime' };

/** writeConnection: the connection holds a media:write grant (write URLs); it only changes what the model is told. */
export function libraryTool(deps: ToolDeps, writeConnection = true, show = false) {
  return createTool({
    id: show ? 'simkl_show_library' : 'simkl_get_library',
    title: show ? 'Show Simkl library board' : 'Check library records',
    description: show ? 'Open the interactive library board only when explicitly requested. Never use for research or ordinary questions.' :
      "Read the signed-in user's Simkl library: tracked items by list, recent activity, the user's ratings, paused playback, " +
      (writeConnection ? 'watched status of specific titles only on explicit request, ' : '') +
      'and community ratings. Use items with ids once for personal status and ratings, not a second ratings or watched_status lookup. Never open a board for research. Use simkl_get_watch_history instead for viewing dates. Results include each title’s simkl_url.',
    inputSchema: show ? libraryInputFor(writeConnection).pick({ id: true, type: true, status: true, refresh: true, page: true, limit: true, detail: true }).extend({ action: z.literal('items').default('items') }) : libraryInputFor(writeConnection),
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: show ? 'Show Simkl library board' : 'Check library records' }, _meta: show ? { ui: { resourceUri: LIBRARY_BOARD_URI } } : undefined },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      const a = input.action;
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        const user = await userCaller(deps, context);
        const direct = (heading: string, results: { results: unknown; missing_links?: number }): ReadOutput => ({
          action: a,
          heading,
          ...results,
          next_page: null,
          stale: false,
          ...(user.quota ? { quota: user.quota } : {}),
        });
        const ids = 'ids' in input ? input.ids : undefined;
        if (ids && (a !== 'items' || input.id)) throw new Error('Use ids only with items, without id.');
        switch (a) {
          case 'items': {
            const synced = await deps.library.sync(user.simklUserId, user.call, { tracingContext: context?.tracingContext, maxAgeMs: input.refresh ? 0 : undefined });
            const rows = await deps.library.items(user.simklUserId, { type: input.type ? LIB[input.type] : undefined, status: input.status, id: input.id, ids });
            const p = paginate(rows, input.page ?? 1, input.limit ?? 50);
            const linked = p.page.map(r => withLinks({ ...r.item, library_type: r.type }, SECTION[r.type]));
            const missing = linked.reduce((n, l) => n + (l.missing_links ?? 0), 0);
            return {
              action: a,
              heading: `Your Simkl library${input.status ? ` — ${input.status}` : ''}${input.type ? ` (${input.type})` : ''}: ${rows.length} item${rows.length === 1 ? '' : 's'}`,
              ...(ids ? { unmatched_ids: ids.filter(id => !rows.some(r => r.simkl_id === id)) } : {}),
              results: linked.map(l => l.results),
              next_page: p.next_page,
              stale: synced.stale,
              ...syncedAt(synced.syncedAt),
              ...(missing ? { missing_links: missing } : {}),
              ...(user.quota ? { quota: user.quota } : {}),
            };
          }
          case 'activities':
            return direct('Your Simkl library activity timestamps', { results: await user.call('GET /sync/activities') });
          case 'ratings': {
            const fresh = !input.refresh && !input.date_from && input.detail !== 'full' && await deps.library.freshAt(user.simklUserId);
            if (fresh) {
              const rows = await deps.library.items(user.simklUserId, { type: input.type ? LIB[input.type] : undefined });
              const buckets = input.rating?.split(',').map(Number);
              const rated: Record<string, unknown[]> = {};
              for (const row of rows) {
                if (!row.user_rating || (buckets && !buckets.includes(row.user_rating))) continue;
                const { movie, show, anime, user_rating, user_rated_at, status } = row.item;
                (rated[row.type] ??= []).push(withLinks({ movie, show, anime, user_rating, user_rated_at, status }, SECTION[row.type]).results);
              }
              return { ...direct('Your Simkl ratings', { results: rated }), ...syncedAt(fresh) };
            }
            // The type segment is required before a rating segment, and omitting the rating returns unrated rows too,
            // so every rating is requested unless a date_from delta (which must omit it to report removals) is asked for.
            const rating = input.rating ?? (input.date_from ? undefined : ALL_RATINGS);
            // Without a rating segment the type is optional too: one untyped call covers every type.
            const types: (LibraryType | undefined)[] = input.type ? [LIB[input.type]] : rating === undefined ? [undefined] : LIBRARY_TYPES;
            const merged: Record<string, unknown[]> = {};
            for (const type of types) {
              const body = await user.call('GET /sync/ratings/{type}/{rating}', { params: { ...(type ? { type } : {}), rating, date_from: input.date_from } });
              if (isObj(body)) for (const [k, v] of Object.entries(body)) if (Array.isArray(v)) (merged[k] ??= []).push(...v);
            }
            return direct(`Your Simkl ratings${input.rating ? ` (${input.rating})` : ''}`, withLinks(merged, input.type ? SECTION[LIB[input.type]] : 'tv'));
          }
          case 'playback': {
            const params = { date_from: input.date_from };
            const body = input.playback_type
              ? await user.call('GET /sync/playback/{type}', { params: { ...params, type: input.playback_type } })
              : await user.call('GET /sync/playback', { params });
            return direct('Your paused playback on Simkl', withLinks(body ?? [], input.playback_type === 'movies' ? 'movies' : 'tv'));
          }
          case 'watched_status': {
            const items = required(input.items, 'items', a);
            // Simkl answers POST /sync/watched with 403 insufficient_scope for a media:read token.
            if (!user.canWrite) throw new Error('watched_status needs a write-capable connection: Simkl only answers this lookup for media:write sign-ins. Use action "items" to see which list a title is in.');
            const body = await user.call('POST /sync/watched', { body: items });
            return direct('Watched status on Simkl', withLinks(body ?? [], 'tv'));
          }
          case 'community_ratings': {
            const type = input.type ?? 'all';
            const body = await user.call('GET /ratings/{type}', { params: { type, user_watchlist: input.status ?? 'all', fields: input.fields } });
            return direct(`Simkl ratings for your ${input.status ?? 'library'}`, withLinks(body ?? [], type === 'all' ? 'tv' : SECTION[LIB[type]]));
          }
        }
      });
    },
  });
}
