import { afterEach, describe, expect, it } from 'vitest';
import { ENDPOINTS, endpointKey, type EndpointKey } from '../../../src/simkl/endpoints';
import { json } from '../../simkl/helpers';
import { ACTIVITIES, closeAll, ctx, setup, type Routes } from './harness';

afterEach(closeAll);

type Harness = Awaited<ReturnType<typeof setup>>;
interface Row {
  op: EndpointKey;
  tool: string;
  input: Record<string, unknown>;
  /** Other operations this row may legitimately send (each at most as declared, never the target). */
  prereqs?: EndpointKey[];
  /** Runs before the call under test; its requests are not counted. */
  prepare?: (h: Harness) => Promise<void>;
  routes?: Routes;
}

const ACT: EndpointKey = 'GET /sync/activities';
const LIB = { tool: 'simkl_get_library' };

/** Bring the library to a synced snapshot, then report a movies-only change so the next sync sends one delta request. */
const seedSnapshot = async (h: Harness) => {
  await h.tools.simkl_get_library.execute!({ action: 'items' }, ctx());
  h.route({ [ACT]: () => json(200, ACTIVITIES('A2', 'M2')) });
};

const ROWS: Row[] = [
  { op: 'GET /search/{type}', tool: 'simkl_search', input: { action: 'text', query: 'dark knight', type: 'movie' } },
  { op: 'GET /search/id', tool: 'simkl_search', input: { action: 'by_id', ids: { imdb: 'tt0468569' } } },
  { op: 'POST /search/file', tool: 'simkl_search', input: { action: 'by_file', file: 'The.Office.S02E03.mkv' } },
  { op: 'POST /search/random', tool: 'simkl_search', input: { action: 'random', type: 'movie' } },
  { op: 'GET /redirect', tool: 'simkl_search', input: { action: 'resolve_link', ids: { imdb: 'tt0468569' } } },
  { op: 'GET /movies/{id}', tool: 'simkl_get_item', input: { type: 'movie', id: 53536 } },
  { op: 'GET /tv/{id}', tool: 'simkl_get_item', input: { type: 'tv', id: 17465 } },
  { op: 'GET /anime/{id}', tool: 'simkl_get_item', input: { type: 'anime', id: 39687 } },
  { op: 'GET /tv/episodes/{id}', tool: 'simkl_get_item', input: { type: 'tv', id: 17465, include_episodes: true }, prereqs: ['GET /tv/{id}'] },
  { op: 'GET /anime/episodes/{id}', tool: 'simkl_get_item', input: { type: 'anime', id: 39687, include_episodes: true }, prereqs: ['GET /anime/{id}'] },
  { op: 'GET /discover/trending/{file}.json', tool: 'simkl_discover', input: { action: 'trending', period: 'week' } },
  { op: 'GET /discover/trending/{type}/{file}.json', tool: 'simkl_discover', input: { action: 'trending', type: 'movies' } },
  { op: 'GET /discover/dvd/{file}.json', tool: 'simkl_discover', input: { action: 'dvd' } },
  { op: 'GET /tv/best/{filter}', tool: 'simkl_discover', input: { action: 'best', type: 'tv', filter: 'year' } },
  { op: 'GET /anime/best/{filter}', tool: 'simkl_discover', input: { action: 'best', type: 'anime' } },
  { op: 'GET /tv/premieres/{param}', tool: 'simkl_discover', input: { action: 'premieres', type: 'tv', when: 'soon' } },
  { op: 'GET /anime/premieres/{param}', tool: 'simkl_discover', input: { action: 'premieres', type: 'anime' } },
  { op: 'GET /tv/airing', tool: 'simkl_discover', input: { action: 'airing', type: 'tv' } },
  { op: 'GET /anime/airing', tool: 'simkl_discover', input: { action: 'airing', type: 'anime', date: '2026-12-21' } },
  { op: 'GET /movies/genres/{genre}/{type}/{country}/{year}/{sort}', tool: 'simkl_discover', input: { action: 'genres', type: 'movies', genre: 'drama' } },
  { op: 'GET /tv/genres/{genre}/{type}/{country}/{network}/{year}/{sort}', tool: 'simkl_discover', input: { action: 'genres', type: 'tv', network: 'hbo' } },
  { op: 'GET /anime/genres/{genre}/{type}/{network}/{year}/{sort}', tool: 'simkl_discover', input: { action: 'genres', type: 'anime' } },
  { op: 'GET /changes', tool: 'simkl_discover', input: { action: 'changes', date_from: '2026-12-01T00:00:00Z' } },
  { op: 'GET /calendar/v2/{type}.json', tool: 'simkl_calendar', input: { type: 'tv' } },
  { op: 'GET /calendar/v2/{year}/{month}/{type}.json', tool: 'simkl_calendar', input: { type: 'anime', year: 2026, month: 12 } },
  { op: 'GET /calendar/{type}.json', tool: 'simkl_calendar', input: { type: 'movies', version: 'v1' } },
  { op: 'GET /calendar/{year}/{month}/{type}.json', tool: 'simkl_calendar', input: { type: 'tv', version: 'v1', year: 2026, month: 11 } },
  { op: 'GET /sync/all-items/{type}/{status}', ...LIB, input: { action: 'items', status: 'completed', refresh: true }, prereqs: [ACT], prepare: seedSnapshot },
  { op: ACT, ...LIB, input: { action: 'activities' } },
  { op: 'GET /sync/ratings/{type}/{rating}', ...LIB, input: { action: 'ratings', type: 'movies', rating: '8,9,10' } },
  { op: 'GET /sync/playback', ...LIB, input: { action: 'playback' } },
  { op: 'GET /sync/playback/{type}', ...LIB, input: { action: 'playback', playback_type: 'movies' } },
  { op: 'POST /sync/watched', ...LIB, input: { action: 'watched_status', items: [{ imdb: 'tt0468569' }] }, prepare: async h => void (await h.writeCapable()) },
  { op: 'GET /ratings/{type}', ...LIB, input: { action: 'community_ratings', type: 'movies', status: 'completed' } },
  { op: 'GET /lists/user/{userId}', tool: 'simkl_get_lists', input: { action: 'user_lists' } },
  { op: 'GET /lists/{id}', tool: 'simkl_get_lists', input: { action: 'list', list_id: 5 } },
  { op: 'GET /users/settings', tool: 'simkl_get_profile', input: { action: 'settings' } },
  { op: 'GET /users/{user_id}/stats', tool: 'simkl_get_profile', input: { action: 'stats' } },
  { op: 'GET /users/recently-watched-background/{user_id}', tool: 'simkl_get_profile', input: { action: 'recent_cover' } },
];

const READ_OPS = [...ENDPOINTS.values()].filter(e => 'tool' in e.mapping && e.semantics === 'read').map(endpointKey);

describe('read-tool dispatch: one row per concrete read operation', () => {
  it('has exactly one row per read operation in endpoints.ts (39)', () => {
    expect(ROWS).toHaveLength(39);
    expect([...ROWS.map(r => r.op)].sort()).toEqual([...READ_OPS].sort());
  });

  it.each(ROWS)('$op ← $tool $input', async row => {
    const h = await setup();
    if (row.prepare) await row.prepare(h);
    if (row.routes) h.route(row.routes);
    h.reset();
    const tool = (h.tools as Record<string, { execute?: (i: unknown, c: unknown) => Promise<unknown> }>)[row.tool]!;
    const out = (await tool.execute!(row.input, ctx())) as Record<string, unknown>;
    expect(out).toMatchObject({ results: expect.anything() });

    const ops = h.ops();
    expect(ops.filter(o => o === row.op), `requests: ${ops.join(' | ')}`).toHaveLength(1);
    const allowed = row.prereqs ?? [];
    for (const o of ops) if (o !== row.op) expect(allowed, `undeclared request ${o}`).toContain(o);
    // The mapping in endpoints.ts says this tool owns the operation.
    const mapping = ENDPOINTS.get(row.op)!.mapping;
    expect('tool' in mapping && mapping.tool).toBe(row.tool);
  });

  it('simkl_get_library items serves a fresh snapshot with no request, and refresh: true checks only activities when unchanged', async () => {
    const h = await setup();
    await h.tools.simkl_get_library.execute!({ action: 'items' }, ctx());
    h.reset();
    const cached = (await h.tools.simkl_get_library.execute!({ action: 'items', type: 'tv' }, ctx())) as Record<string, unknown>;
    expect(h.ops()).toEqual([]);
    expect(cached).toMatchObject({ stale: false, synced_at: expect.any(String) });
    const out = (await h.tools.simkl_get_library.execute!({ action: 'items', type: 'tv', refresh: true }, ctx())) as Record<string, unknown>;
    expect(h.ops()).toEqual([ACT]);
    expect(out).toMatchObject({ stale: false, next_page: null });
    expect(out.results).toEqual([expect.objectContaining({ simkl_url: 'https://simkl.com/tv/17465/show-17465' })]);
  });
});
