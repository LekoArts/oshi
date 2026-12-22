import { recordQuery } from '../../server/metrics';
import { ITEM_CARD_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { Section } from '../../simkl/links';
import { clean, readResult, detailInput, isObj, userCaller, READ_ANNOTATIONS, readOutputSchema, toModelText, withLinks, type ReadOutput, type ToolDeps } from '../shared';

const getItemInput = z.object({
  detail: detailInput,
  type: z.enum(['movie', 'tv', 'anime']).describe('Media type of the item.'),
  id: z.number().int().positive().describe('The numeric Simkl ID (from search results or simkl_url).'),
  next_episode: z.boolean().optional().describe('Return only the next scheduled TV/anime episode by air date, not the next unwatched one.'),
  include_episodes: z.boolean().optional().describe('tv/anime: include episodes only when the user asks for an episode listing, never to reconstruct viewing history.'),
});

const SECTION: Record<'movie' | 'tv' | 'anime', Section> = { movie: 'movies', tv: 'tv', anime: 'anime' };

export function getItemTool(deps: ToolDeps, show = false) {
  return createTool({
    id: show ? 'simkl_show_item' : 'simkl_get_item',
    title: show ? 'Show Simkl item card' : 'Look up title details',
    description: show ? 'Open the interactive item card only when explicitly requested. Never use for research or ordinary questions.' :
      'Full details of one movie, TV show or anime by its numeric Simkl ID: overview, genres, ratings, runtime, ' +
      'Use next_episode for the next airing instead of downloading a full episode listing.',
    inputSchema: getItemInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: show ? 'Show Simkl item card' : 'Look up title details' }, _meta: show ? { ui: { resourceUri: ITEM_CARD_URI } } : undefined },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        const { call } = await userCaller(deps, context);
        const params = { id: input.id, extended: 'full' };
        if (input.next_episode) {
          if (show || input.type === 'movie' || input.include_episodes) throw new Error('Use next_episode alone on simkl_get_item for TV or anime.');
          const episodes = await call(input.type === 'tv' ? 'GET /tv/episodes/{id}' : 'GET /anime/episodes/{id}', { params });
          if (!Array.isArray(episodes)) throw new Error('Episode schedule unavailable.');
          const now = (deps.now ?? Date.now)();
          const next = episodes.filter(isObj).filter(e => typeof e.date === 'string' && z.iso.datetime({ offset: true }).safeParse(e.date).success && Date.parse(e.date) > now)
            .sort((a, b) => Date.parse(String(a.date)) - Date.parse(String(b.date)))[0];
          return { action: 'next_episode', heading: next ? `Next scheduled episode for ${input.id}: ${clean(next.title ?? '')} ${next.date}` : 'No future air date on file',
            results: next ? { season: next.season, episode: next.episode, title: clean(next.title ?? ''), date: next.date, type: next.type } : null };
        }
        const item =
          input.type === 'movie'
            ? await call('GET /movies/{id}', { params })
            : input.type === 'tv'
              ? await call('GET /tv/{id}', { params })
              : await call('GET /anime/{id}', { params });
        if (!isObj(item)) throw new Error(`No ${input.type} with Simkl ID ${input.id}.`);
        let value: Record<string, unknown> = item;
        if (input.include_episodes) {
          if (input.type === 'movie') throw new Error('"include_episodes" only applies to tv and anime.');
          const episodes =
            input.type === 'tv'
              ? await call('GET /tv/episodes/{id}', { params: { id: input.id, extended: 'full' } })
              : await call('GET /anime/episodes/{id}', { params: { id: input.id, extended: 'full' } });
          value = { ...item, episodes: Array.isArray(episodes) ? episodes : [] };
        }
        return { action: 'get', heading: `Simkl ${input.type} ${input.id}`, ...withLinks(value, SECTION[input.type]) };
      });
    },
  });
}
