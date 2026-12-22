import { recordQuery } from '../../server/metrics';
import { localDay, timezone } from './dates';
import { CALENDAR_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { fetchCalendar } from '../../simkl/cdn';
import type { LibraryType, SyncResult } from '../../simkl/library-sync';
import { simklUrl, toSimklId, type Section } from '../../simkl/links';
import { readResult, detailInput, isObj, paginate, principalOf, READ_ANNOTATIONS, readOutputSchema, refreshInput, syncedAt, toModelText, userCaller, withLinks, type Json, type ReadOutput, type ToolDeps } from '../shared';

const calendarInput = z.object({
  detail: detailInput,
  from: z.iso.date().optional().describe('Inclusive local date, instead of year/month.'),
  to: z.iso.date().optional().describe('Inclusive, up to 31 days; defaults to from.'),
  timezone: timezone.optional().describe('IANA timezone for date filtering, defaults to UTC.'),
  type: z.enum(['tv', 'anime', 'movies', 'all']).describe('tv/anime: episode air dates. movies: movie release dates.'),
  version: z.enum(['v2', 'v1']).optional().describe('v2 (default): compact calendar with show metadata. v1: legacy flat list.'),
  year: z.number().int().min(2024).optional().describe('With month: a whole calendar month instead of the rolling window.'),
  month: z.number().int().min(1).max(12).optional().describe('With year: a whole calendar month instead of the rolling window.'),
  only_my_library: z.boolean().optional().describe("Keep only titles in the signed-in user's Simkl library."),
  refresh: refreshInput.describe('Only for explicit rechecks of library membership. Omit for ordinary questions.'),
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

export function calendarTool(deps: ToolDeps, show = false) {
  return createTool({
    id: show ? 'simkl_show_calendar' : 'simkl_calendar',
    title: show ? 'Show Simkl calendar' : 'Check release dates',
    description: show ? 'Open the interactive calendar only when explicitly requested. Never use for research or ordinary questions.' :
      'Upcoming TV and anime episodes and movie releases from the Simkl calendar: the rolling window from now (already aired entries are left out), or a whole given month. ' +
      'For broad questions call once with type all, omitting page and limit. Public results over 15 entries give counts and examples, including for one category. Do not fetch more for an overview. ' +
      'Use page 1 and follow next_page only for explicit complete listings. Use only_my_library only when asked about tracked titles, never alongside a general lookup.',
    inputSchema: calendarInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: show ? 'Show Simkl calendar' : 'Check release dates' }, _meta: show ? { ui: { resourceUri: CALENDAR_URI } } : undefined },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        if ((input.year === undefined) !== (input.month === undefined)) throw new Error('Give both "year" and "month", or neither.');
        const { from, timezone: zone = 'UTC' } = input;
        const to = input.to ?? from;
        if ((input.to && !from) || (from && to && (input.year || from < '2024-01-01' || to < from || Date.parse(to) - Date.parse(from) > 30 * 86400000))) {
          throw new Error('Use an inclusive date range of up to 31 days since 2024, without year/month.');
        }
        const day = localDay(zone);
        const now = (deps.now ?? Date.now)();
        const months: { year?: number; month?: number }[] = [];
        if (from && to) {
          // UTC feeds can spill into a neighboring month for non-UTC local dates.
          const pad = zone === 'UTC' ? 0 : 86400000;
          const month = new Date(Date.parse(from) - pad);
          month.setUTCDate(1);
          while (month.getTime() <= Date.parse(to) + pad) {
            if (month.getUTCFullYear() >= 2024) months.push({ year: month.getUTCFullYear(), month: month.getUTCMonth() + 1 });
            month.setUTCMonth(month.getUTCMonth() + 1);
          }
        } else months.push({ year: input.year, month: input.month });
        const userId = principalOf(context).simklUserId;
        let synced: SyncResult | undefined;
        if (input.only_my_library) {
          const user = await userCaller(deps, context);
          synced = await deps.library.sync(userId, user.call, { tracingContext: context?.tracingContext, maxAgeMs: input.refresh ? 0 : undefined });
        } else await deps.library.touch(userId);
        const entries: Json[] = [];
        const types = input.type === 'all' ? (['tv', 'anime', 'movies'] as const) : [input.type];
        for (const type of types) {
          const mine = input.only_my_library ? new Set((await deps.library.items(userId, { type: LIBRARY[type] })).map(r => r.simkl_id)) : undefined;
          for (const month of months) {
            const body = await fetchCalendar(deps.client, { type: FILE[type], version: input.version, ...month }, context?.tracingContext);
            for (const e of flatten(body)) {
              if (from && to) {
                if (typeof e.date !== 'string' || !Number.isFinite(Date.parse(e.date))) continue;
                const date = e.date.length === 10 ? e.date : day(Date.parse(e.date));
                if (date < from || date > to) continue;
              } else if (!input.year) {
                const upcoming = typeof e.date === 'string' && e.date.length === 10 ? e.date >= day(now) : notYetAired(e.date, now);
                if (!upcoming) continue;
              }
              const id = entrySimklId(e);
              if (mine && (!id || !mine.has(id))) continue;
              const linked = withLinks(e, SECTION[type]).results;
              if (!isObj(linked)) continue;
              if (!linked.simkl_url && id) linked.simkl_url = simklUrl(SECTION[type], { simkl_id: id });
              entries.push({ ...linked, media_type: type });
            }
          }
        }
        const dateKey = (date: unknown) => {
          if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))) return 'unknown';
          return date.length === 10 ? date : day(Date.parse(date));
        };
        entries.sort((a, b) => dateKey(a.date).localeCompare(dateKey(b.date)) || Date.parse(String(a.date)) - Date.parse(String(b.date)));
        const when = from ? `${from} to ${to} (${zone})` : input.year ? `${input.year}-${String(input.month).padStart(2, '0')}` : 'coming up';
        if (!show && !synced && !input.page && !input.limit && input.detail !== 'full' && entries.length > 15) {
          const counts = { tv: 0, anime: 0, movies: 0 };
          const results = entries.filter(entry => {
            const type = entry.media_type;
            if (type !== 'tv' && type !== 'anime' && type !== 'movies') return false;
            counts[type]++;
            return counts[type] <= 5;
          });
          return {
            action: 'calendar', timezone: zone, total: entries.length, counts, results, overview: true,
            heading: `Simkl releases, ${when}: ${entries.length} entries (${input.type === 'all' ? `${counts.tv} TV, ${counts.anime} anime, ${counts.movies} movies` : input.type}). First five per category at most, not a complete list.`,
          };
        }
        const p = paginate(entries, input.page ?? 1, input.limit ?? 50);
        const results = p.page;
        return {
          action: 'calendar',
          timezone: zone,
          heading: `Simkl ${{ tv: 'TV', anime: 'anime', movies: 'movie', all: 'release' }[input.type]} calendar, ${when}${input.only_my_library ? ' (your library)' : ''}`,
          results,
          next_page: p.next_page,
          ...(synced ? { stale: synced.stale, ...syncedAt(synced.syncedAt) } : {}),
        };
      });
    },
  });
}
