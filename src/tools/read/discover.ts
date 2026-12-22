import { recordQuery } from '../../server/metrics';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { fetchDvd, fetchTrending, type TrendingFile } from '../../simkl/cdn';
import { simklUrl, type Section } from '../../simkl/links';
import {
  readResult, detailInput,
  isObj,
  nextPageFromHeaders,
  paginate,
  schedulePage,
  userCaller,
  READ_ANNOTATIONS,
  readOutputSchema,
  required,
  toModelText,
  withLinks,
  type ReadOutput,
  type ToolDeps,
} from '../shared';

const TRENDING_HEADING = 'Trending on Simkl';

const discoverInput = z.object({
  detail: detailInput,
  action: z
    .enum(['trending', 'dvd', 'best', 'premieres', 'airing', 'genres', 'changes'])
    .describe(
      'trending: what is trending on Simkl today/this week/this month. dvd: latest DVD/digital releases. ' +
        'best: all-time or periodic best tv/anime. premieres: new or upcoming tv/anime premieres. airing: single-day rankings by popularity or rank. For ordinary schedules use simkl_calendar. ' +
        'genres: browse by genre, country, network, year. changes: IDs of catalog items changed since a date.',
    ),
  type: z.enum(['movies', 'tv', 'anime']).optional().describe('Media type. trending: optional filter; best/premieres/airing: tv or anime (default tv); genres: required.'),
  period: z.enum(['today', 'week', 'month']).optional().describe('trending: period (default today).'),
  size: z.enum(['100', '500']).optional().describe('trending/dvd: size of the Simkl list to page through (default 100).'),
  filter: z.enum(['month', 'year', 'all', 'voted', 'watched']).optional().describe('best: ranking (default all).'),
  when: z.enum(['new', 'soon']).optional().describe('premieres: already premiered or coming soon (default new).'),
  category: z
    .string()
    .max(30)
    .optional()
    .describe('best/premieres/genres: sub-type, e.g. tv "series"|"documentary"|"mini-series", anime "tv"|"movies"|"ovas"|"onas", movies "movies".'),
  date: z.string().max(10).optional().describe('airing: day as YYYY-MM-DD (default today).'),
  sort: z.string().max(30).optional().describe('airing: time|rank|popularity. genres: popular-this-week|popular-this-month|popular-all-time|rank|release-date|voted|watched.'),
  genre: z.string().max(40).optional().describe('genres: genre slug, e.g. "drama" (default all).'),
  country: z.string().max(10).optional().describe('genres (movies/tv): country code, e.g. "us" (default all).'),
  network: z.string().max(40).optional().describe('genres (tv/anime): network slug, e.g. "hbo" (default all).'),
  year: z.string().max(10).optional().describe('genres: year or decade, e.g. "2024" or "2010s" (default all).'),
  date_from: z.string().max(30).optional().describe('changes: ISO date/time to list changes since.'),
  page: z.number().int().min(1).optional().describe('Page number (from next_page).'),
  limit: z.number().int().min(1).max(100).optional().describe('Results per page.'),
});

type Input = z.infer<typeof discoverInput>;
type ShowType = 'tv' | 'anime';

const SECTION: Record<string, Section> = { movies: 'movies', tv: 'tv', anime: 'anime', shows: 'tv' };
const showType = (t: Input['type']): ShowType => {
  if (t === 'movies') throw new Error('This action covers tv and anime only.');
  return t ?? 'tv';
};

export function discoverTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_discover',
    title: 'Discover on Simkl',
    description:
      'Browse Simkl catalog lists: trending, DVD releases, best-of, premieres, ranked airings, genre/country/network browsing, and catalog changes. For what airs tomorrow use simkl_calendar. For an airing overview omit page and limit; for first N then next N use limit N and pages 1 then 2. ' +
      'Use compact detail for titles and links. Return these results directly. Do not check library, ratings or watched status unless the user explicitly requests personalization or exclusions.',
    inputSchema: discoverInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Discover on Simkl' } },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      const a = input.action;
      const page = input.page ?? 1;
      const limit = input.limit ?? 25;
      let headers: Headers | undefined;
      const onResponse = (h: Headers) => (headers = h);
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        const { call } = await userCaller(deps, context);
        switch (a) {
          case 'trending': {
            const file = `${input.period ?? 'today'}_${input.size ?? '100'}` as TrendingFile;
            const body = await fetchTrending(deps.client, file, input.type, context?.tracingContext);
            // The all-types file is { movies: [...], tv: [...], anime: [...] }; flatten it, keeping each item's section.
            const items: unknown[] = [];
            if (Array.isArray(body)) items.push(...(withLinks(body, SECTION[input.type ?? 'tv']).results as unknown[]));
            else if (isObj(body))
              for (const [k, v] of Object.entries(body))
                if (Array.isArray(v)) for (const it of withLinks(v, SECTION[k] ?? 'tv').results as unknown[]) items.push(isObj(it) ? { ...it, media_type: k } : it);
            const p = paginate(items, page, limit);
            return { action: a, heading: `${TRENDING_HEADING} (${input.period ?? 'today'}${input.type ? `, ${input.type}` : ''})`, results: p.page, next_page: p.next_page };
          }
          case 'dvd': {
            const body = await fetchDvd(deps.client, `releases_${input.size ?? '100'}`, context?.tracingContext);
            const p = paginate(Array.isArray(body) ? body : [], page, limit);
            return { action: a, heading: 'Latest DVD and digital releases on Simkl', ...withLinks(p.page, 'movies'), next_page: p.next_page };
          }
          case 'best': {
            const t = showType(input.type);
            const params = { filter: input.filter ?? 'all', type: input.category };
            const body = t === 'tv' ? await call('GET /tv/best/{filter}', { params }) : await call('GET /anime/best/{filter}', { params });
            const p = paginate(Array.isArray(body) ? body : [], page, limit);
            return { action: a, heading: `Best ${t} on Simkl (${params.filter})`, ...withLinks(p.page, t), next_page: p.next_page };
          }
          case 'premieres': {
            const t = showType(input.type);
            const params = { param: input.when ?? 'new', type: input.category, page, limit };
            const body =
              t === 'tv' ? await call('GET /tv/premieres/{param}', { params, onResponse }) : await call('GET /anime/premieres/{param}', { params, onResponse });
            return { action: a, heading: `${params.param === 'soon' ? 'Upcoming' : 'New'} ${t} premieres on Simkl`, ...withLinks(body ?? [], t), next_page: nextPageFromHeaders(headers) };
          }
          case 'airing': {
            const t = showType(input.type);
            const day = input.date ?? 'today';
            if (day !== 'today' && day !== 'tomorrow' && !z.iso.date().safeParse(day).success)
              throw new Error('Use YYYY-MM-DD, today or tomorrow for airing dates.');
            const params = { date: day.split('-').reverse().join('-'), sort: input.sort ?? 'time' };
            const body = t === 'tv' ? await call('GET /tv/airing', { params }) : await call('GET /anime/airing', { params });
            const p = schedulePage(Array.isArray(body) ? body : [], input, () => t);
            const heading = `${t} airing ${input.date ?? 'today'} on Simkl`;
            const linked = withLinks(p.page, t);
            if (p.overview) return { action: a, heading: `${heading}: first five of ${p.total}, not a complete list.`, ...linked, overview: true, counts: p.counts, total: p.total };
            return { action: a, heading, ...linked, next_page: p.next_page };
          }
          case 'genres': {
            const t = required(input.type, 'type', a);
            const common = { genre: input.genre ?? 'all', year: input.year ?? 'all', sort: input.sort ?? 'popular-this-week', page, limit };
            let body: unknown;
            if (t === 'movies')
              body = await call('GET /movies/genres/{genre}/{type}/{country}/{year}/{sort}', {
                params: { ...common, type: input.category ?? 'movies', country: input.country ?? 'all' },
                onResponse,
              });
            else if (t === 'tv')
              body = await call('GET /tv/genres/{genre}/{type}/{country}/{network}/{year}/{sort}', {
                params: { ...common, type: input.category ?? 'all', country: input.country ?? 'all', network: input.network ?? 'all' },
                onResponse,
              });
            else
              body = await call('GET /anime/genres/{genre}/{type}/{network}/{year}/{sort}', {
                params: { ...common, type: input.category ?? 'all', network: input.network ?? 'all' },
                onResponse,
              });
            return { action: a, heading: `Simkl ${t}: genre ${common.genre}, year ${common.year}`, ...withLinks(body ?? [], SECTION[t]), next_page: nextPageFromHeaders(headers) };
          }
          case 'changes': {
            const body = await call('GET /changes', { params: { date_from: input.date_from, type: input.type === 'tv' ? 'shows' : input.type } });
            // { shows: [id…], movies: [id…], anime: [id…] } → linked objects, so every ID carries its simkl_url.
            const results: Record<string, unknown[]> = {};
            if (isObj(body))
              for (const [k, v] of Object.entries(body))
                if (Array.isArray(v)) {
                  const ids = v.filter(id => Number.isInteger(Number(id)));
                  const p = paginate(ids, page, limit);
                  results[k] = p.page.map(id => ({ simkl_id: Number(id), simkl_url: simklUrl(SECTION[k] ?? 'tv', { simkl_id: Number(id) }) }));
                }
            return { action: a, heading: `Simkl catalog changes${input.date_from ? ` since ${input.date_from}` : ''}`, results };
          }
        }
      });
    },
  });
}
