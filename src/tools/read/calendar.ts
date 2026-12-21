import { CALENDAR_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { fetchCalendar } from '../../simkl/cdn';
import type { LibraryType, SyncResult } from '../../simkl/library-sync';
import { simklUrl, toSimklId, type Section } from '../../simkl/links';
import { readResult, detailInput, isObj, paginate, principalOf, READ_ANNOTATIONS, readOutputSchema, refreshInput, syncedAt, toModelText, userCaller, withLinks, type Json, type ReadOutput, type ToolDeps } from '../shared';

const calendarInput = z.object({
  detail: detailInput,
  type: z.enum(['tv', 'anime', 'movies']).describe('tv/anime: episode air dates. movies: movie release dates.'),
  version: z.enum(['v2', 'v1']).optional().describe('v2 (default): compact calendar with show metadata. v1: legacy flat list.'),
  year: z.number().int().min(2024).optional().describe('With month: a whole calendar month instead of the rolling window.'),
  month: z.number().int().min(1).max(12).optional().describe('With year: a whole calendar month instead of the rolling window.'),
  only_my_library: z.boolean().optional().describe("Keep only titles in the signed-in user's Simkl library."),
  refresh: refreshInput.describe('only_my_library: check Simkl for library changes now instead of using data synced in the last 15 minutes.'),
  page: z.number().int().min(1).optional().describe('Page number (from next_page).'),
  limit: z.number().int().min(1).max(100).optional().describe('Entries per page (default 50).'),
});

const FILE = { tv: 'tv', anime: 'anime', movies: 'movie_release' } as const;
const SECTION: Record<'tv' | 'anime' | 'movies', Section> = { tv: 'tv', anime: 'anime', movies: 'movies' };
const LIBRARY: Record<'tv' | 'anime' | 'movies', LibraryType> = { tv: 'shows', anime: 'anime', movies: 'movies' };

/** v2 files are `{ calendar: [{ simkl_id, date, episode }], metadata: { [id]: show } }`; join them into one entry per airing. */
export function flatten(body: unknown): Json[] {
  if (Array.isArray(body)) return body.filter(isObj);
  if (!isObj(body) || !Array.isArray(body.calendar)) return [];
  const meta = isObj(body.metadata) ? body.metadata : {};
  return body.calendar.filter(isObj).map(entry => {
    const m = meta[String(entry.simkl_id)];
    const show = isObj(m) ? m : {};
    const ids = isObj(show.ids) ? show.ids : { simkl_id: entry.simkl_id };
    return {
      title: show.title,
      date: entry.date,
      ...(entry.episode !== undefined ? { episode: entry.episode } : {}),
      ...(entry.finale_type !== undefined && entry.finale_type !== null ? { finale_type: entry.finale_type } : {}),
      poster: show.poster,
      network: show.network,
      genres: show.genres,
      ids,
    };
  });
}

/** Date-only values (movie releases) count for the whole UTC day; unparseable dates are kept. */
export function notYetAired(date: unknown, now: number): boolean {
  if (typeof date !== 'string') return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date >= new Date(now).toISOString().slice(0, 10);
  const at = Date.parse(date);
  return Number.isNaN(at) || at >= now;
}

export const entrySimklId = (e: Json): number | undefined => {
  const ids = isObj(e.ids) ? e.ids : {};
  return toSimklId(ids.simkl ?? ids.simkl_id ?? e.simkl_id);
};

export function calendarTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_calendar',
    title: 'Simkl calendar',
    description:
      'Upcoming TV and anime episodes and movie releases from the Simkl calendar: the rolling window from now (already aired entries are left out), or a whole given month. ' +
      'Set only_my_library to see just the titles the user tracks.',
    inputSchema: calendarInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Simkl calendar' }, _meta: { ui: { resourceUri: CALENDAR_URI } } },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      return readResult(deps, input.detail, async () => {
        if ((input.year === undefined) !== (input.month === undefined)) throw new Error('Give both "year" and "month", or neither.');
        const body = await fetchCalendar(deps.client, { type: FILE[input.type], version: input.version ?? 'v2', year: input.year, month: input.month });
        let entries = flatten(body);
        // The rolling file starts before today; "coming up" should not list what already aired.
        if (input.year === undefined) {
          const now = (deps.now ?? Date.now)();
          entries = entries.filter(e => notYetAired(e.date, now));
        }
        let synced: SyncResult | undefined;
        // Browsing the calendar is user activity (it sets the event cadence) even when no Simkl user call is needed.
        if (!input.only_my_library) await deps.library.touch(principalOf(context).simklUserId);
        if (input.only_my_library) {
          const user = await userCaller(deps, context);
          synced = await deps.library.sync(user.simklUserId, user.call, input.refresh ? { maxAgeMs: 0 } : {});
          const mine = new Set((await deps.library.items(user.simklUserId, { type: LIBRARY[input.type] })).map(r => r.simkl_id));
          entries = entries.filter(e => {
            const id = entrySimklId(e);
            return id !== undefined && mine.has(id);
          });
        }
        const p = paginate(entries, input.page ?? 1, input.limit ?? 50);
        const linked = withLinks(p.page, SECTION[input.type]);
        // An entry whose metadata was missing still has its numeric ID; link it directly.
        const results = (linked.results as Json[]).map(e => {
          if (typeof e.simkl_url === 'string') return e;
          const id = entrySimklId(e);
          return id ? { ...e, simkl_url: simklUrl(SECTION[input.type], { simkl_id: id }) } : e;
        });
        const when = input.year ? `${input.year}-${String(input.month).padStart(2, '0')}` : 'coming up';
        return {
          action: 'calendar',
          heading: `Simkl ${{ tv: 'TV', anime: 'anime', movies: 'movie' }[input.type]} calendar, ${when}${input.only_my_library ? ' (your library)' : ''}`,
          results,
          next_page: p.next_page,
          ...(synced ? { stale: synced.stale, ...syncedAt(synced.syncedAt) } : {}),
        };
      });
    },
  });
}
