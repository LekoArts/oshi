import { ITEM_CARD_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { Section } from '../../simkl/links';
import { readResult, detailInput, isObj, userCaller, READ_ANNOTATIONS, readOutputSchema, toModelText, withLinks, type ReadOutput, type ToolDeps } from '../shared';

const getItemInput = z.object({
  detail: detailInput,
  type: z.enum(['movie', 'tv', 'anime']).describe('Media type of the item.'),
  id: z.number().int().positive().describe('The numeric Simkl ID (from search results or simkl_url).'),
  include_episodes: z.boolean().optional().describe('tv/anime: also return the episode list.'),
});

const SECTION: Record<'movie' | 'tv' | 'anime', Section> = { movie: 'movies', tv: 'tv', anime: 'anime' };

export function getItemTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_get_item',
    title: 'Get Simkl item',
    description:
      'Full details of one movie, TV show or anime by its numeric Simkl ID: overview, genres, ratings, runtime, ' +
      'and optionally the episode list for shows and anime.',
    inputSchema: getItemInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Get Simkl item' }, _meta: { ui: { resourceUri: ITEM_CARD_URI } } },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      return readResult(deps, input.detail, async () => {
        const { call } = await userCaller(deps, context);
        const params = { id: input.id, extended: 'full' };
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
