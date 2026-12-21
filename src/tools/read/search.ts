import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { RedirectResult } from '../../simkl/client';
import { SIMKL_WEB_BASE } from '../../simkl/client';
import type { Section } from '../../simkl/links';
import {
  readResult, detailInput,
  nextPageFromHeaders,
  userCaller,
  READ_ANNOTATIONS,
  readOutputSchema,
  required,
  toModelText,
  withLinks,
  type ReadOutput,
  type ToolDeps,
} from '../shared';

const EXTERNAL_IDS = ['simkl', 'imdb', 'tmdb', 'tvdb', 'mal', 'anidb', 'anilist', 'kitsu', 'crunchyroll', 'netflix', 'hulu', 'letterboxd', 'traktslug'] as const;

const externalIds = z
  .object(Object.fromEntries(EXTERNAL_IDS.map(k => [k, z.union([z.string(), z.number()]).optional()])) as Record<(typeof EXTERNAL_IDS)[number], z.ZodOptional<z.ZodUnion<[z.ZodString, z.ZodNumber]>>>)
  .describe('External IDs, e.g. { "imdb": "tt0111161" } or { "tmdb": 278 }. At least one.');

const searchInput = z.object({
  detail: detailInput,
  action: z
    .enum(['text', 'by_id', 'by_file', 'random', 'resolve_link'])
    .describe(
      'text: search titles by words. by_id: look up an item by an external ID (IMDb, TMDB, TVDB, MAL…). ' +
        'by_file: identify a movie or episode from a file name. random: pick a random title matching filters. ' +
        'resolve_link: turn external IDs or a title into a simkl.com (or trailer) link.',
    ),
  query: z.string().max(200).optional().describe('text: the words to search for.'),
  type: z.enum(['movie', 'tv', 'anime', 'all']).optional().describe('text/random: media type (default all; random picks any).'),
  ids: externalIds.optional().describe('by_id / resolve_link: external IDs to look up.'),
  id_type: z.enum(['show', 'movie']).optional().describe('by_id: disambiguates TMDB/TVDB IDs shared by shows and movies.'),
  title: z.string().max(200).optional().describe('by_id / resolve_link: title hint.'),
  year: z.number().int().optional().describe('by_id / resolve_link: release year hint.'),
  file: z.string().max(500).optional().describe('by_file: a file name or path such as "The.Office.S02E03.mkv".'),
  genre: z.string().max(50).optional().describe('random: genre slug, e.g. "comedy".'),
  rating_from: z.number().min(1).max(10).optional().describe('random: minimum Simkl rating.'),
  rating_to: z.number().min(1).max(10).optional().describe('random: maximum Simkl rating.'),
  year_from: z.number().int().optional().describe('random: earliest year.'),
  year_to: z.number().int().optional().describe('random: latest year.'),
  country: z.string().max(10).optional().describe('random: country code, e.g. "us".'),
  link_to: z.enum(['simkl', 'trailer', 'watched']).optional().describe('resolve_link: target (default simkl).'),
  season: z.number().int().optional().describe('resolve_link: season number for an episode link.'),
  episode: z.number().int().optional().describe('resolve_link: episode number for an episode link.'),
  page: z.number().int().min(1).optional().describe('text: page number (from next_page).'),
  limit: z.number().int().min(1).max(50).optional().describe('text/random: results per page or number of picks.'),
});

type Input = z.infer<typeof searchInput>;

const sectionOf = (t: string | undefined): Section => (t === 'movie' ? 'movies' : t === 'anime' ? 'anime' : 'tv');

const idParams = (ids: Input['ids']) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(ids ?? {})) if (v !== undefined && v !== '') out[k] = String(v);
  return out;
};

export function searchTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_search',
    title: 'Search Simkl',
    description:
      'Find movies, TV shows and anime on Simkl: by words, by external ID, by file name, at random, or resolve a simkl.com link. ' +
      'Returns items with their numeric Simkl ID (use it with simkl_get_item) and simkl_url.',
    inputSchema: searchInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Search Simkl' } },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      const a = input.action;
      return readResult(deps, input.detail, async () => {
        const { call } = await userCaller(deps, context);
        if (a === 'text') {
          let headers: Headers | undefined;
          const type = input.type ?? 'all';
          const body = await call('GET /search/{type}', {
            params: { type, q: required(input.query, 'query', a), page: input.page, limit: input.limit ?? 10, extended: 'full' },
            onResponse: h => (headers = h),
          });
          return { action: a, heading: `Simkl search: "${input.query}"`, ...withLinks(body ?? [], sectionOf(type)), next_page: nextPageFromHeaders(headers) };
        }
        if (a === 'by_id') {
          const params = idParams(input.ids);
          if (!Object.keys(params).length) throw new Error('"ids" needs at least one external ID for action "by_id".');
          const body = await call('GET /search/id', { params: { ...params, type: input.id_type, title: input.title, year: input.year } });
          return { action: a, heading: 'Simkl ID lookup', ...withLinks(body ?? [], input.id_type === 'movie' ? 'movies' : 'tv') };
        }
        if (a === 'by_file') {
          const body = await call('POST /search/file', { body: { file: required(input.file, 'file', a) } });
          return { action: a, heading: 'Simkl file match', ...withLinks(body ?? [], 'tv') };
        }
        if (a === 'random') {
          const filters = {
            type: input.type === 'all' ? undefined : input.type,
            genre: input.genre,
            rating_from: input.rating_from,
            rating_to: input.rating_to,
            year_from: input.year_from,
            year_to: input.year_to,
            country: input.country,
            limit: input.limit,
          };
          const body = await call('POST /search/random', { body: Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined)) });
          return { action: a, heading: 'Random pick from Simkl', ...withLinks(body, sectionOf(input.type)) };
        }
        const params = idParams(input.ids);
        if (!Object.keys(params).length && !input.title) throw new Error('"ids" or "title" is required for action "resolve_link".');
        const to = input.link_to ?? 'simkl';
        const res = await call<RedirectResult>('GET /redirect', {
          params: { to, ...params, title: input.title, year: input.year, season: input.season, episode: input.episode },
        });
        const location = res.location ? new URL(res.location, SIMKL_WEB_BASE).toString() : null;
        const isSimkl = location?.startsWith(`${SIMKL_WEB_BASE}/`) ?? false;
        const simkl_url = isSimkl ? location : undefined;
        return {
          action: a,
          heading: location ? `Resolved link: ${location}` : 'No matching Simkl item',
          results: location ? { title: input.title, url: location, ...(simkl_url ? { simkl_url } : {}) } : null,
        };
      });
    },
  });
}
