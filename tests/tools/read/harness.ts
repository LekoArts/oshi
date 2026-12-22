import type { Client } from '@libsql/client';
import type { GrantPrincipal } from '../../../src/auth/server';
import { migrate, openDb } from '../../../src/auth/store';
import { ENDPOINTS, endpointKey, type EndpointKey } from '../../../src/simkl/endpoints';
import { LibrarySync } from '../../../src/simkl/library-sync';
import { readTools } from '../../../src/server/servers';
import type { ToolDeps } from '../../../src/tools/shared';
import { json, stubFetch, type Call } from '../../simkl/helpers';
import { tempDbUrl } from '../../helpers/temp-db';
import { insertGrant, simklDeps } from '../../helpers/simkl-deps';

export const USER = 4242;

export const PRINCIPAL: GrantPrincipal = {
  id: 'g1',
  grantId: 'g1',
  simklUserId: USER,
  scope: 'simkl.read',
  resource: 'http://localhost:4111/api/mcp/simkl/mcp',
  clientId: 'c1',
};

/** The MCP tool context the server hands a tool for an authenticated request. */
export const ctx = (principal: GrantPrincipal = PRINCIPAL) => ({ mcp: { extra: { authInfo: { extra: { user: principal } } } } }) as never;

/** Matches a request path to the endpoint template it came from (most literal template wins, optional trailing segments allowed). */
const TEMPLATES = [...ENDPOINTS.values()].map(e => {
  let src = e.path.replace(/[.]/g, '\\.');
  for (const seg of e.optionalSegments ?? []) src = src.replace(`/{${seg}}`, `(?:/[^/]+)?`);
  src = src.replace(/\{[^}]+\}/g, '[^/]+');
  return { key: endpointKey(e), method: e.method, re: new RegExp(`^${src}$`), literal: e.path.replace(/\{[^}]+\}/g, '').length };
});

export function operationOf(c: Call): EndpointKey {
  const method = c.init.method ?? 'GET';
  const hits = TEMPLATES.filter(t => t.method === method && t.re.test(c.url.pathname)).sort((a, b) => b.literal - a.literal);
  if (!hits.length) throw new Error(`no endpoint matches ${method} ${c.url.pathname}`);
  return hits[0]!.key;
}

const media = (kind: 'movie' | 'show' | 'anime', id: number, idKey: 'simkl' | 'simkl_id' = 'simkl') => ({
  title: `${kind} ${id}`,
  ids: { [idKey]: id, slug: `${kind}-${id}` },
});

export const ACTIVITIES = (all = 'A1', movies = 'M1') => ({
  all,
  tv_shows: { all: 'S1', rated_at: 'S1', removed_from_list: 'S1' },
  movies: { all: movies, completed: movies, rated_at: 'M1', removed_from_list: 'M1' },
  anime: { all: 'N1', rated_at: 'N1', removed_from_list: 'N1' },
});

/** Plausible bodies per operation, shaped like the OpenAPI examples. */
export function defaultResponse(op: EndpointKey, c: Call): Response {
  switch (op) {
    case 'GET /redirect':
      return new Response(null, { status: 302, headers: { location: 'https://simkl.com/movies/53536/the-dark-knight' } });
    case 'GET /users/recently-watched-background/{user_id}':
      return json(200, { id: 123, title: 'Film', poster: '12/123', fanart: '12/banner', url: 'https://simkl.com/movies/123/film' });
    case 'GET /movies/{id}':
      return json(200, { ...media('movie', 53536), type: 'movie' });
    case 'GET /tv/{id}':
      return json(200, { ...media('show', 17465), type: 'show' });
    case 'GET /anime/{id}':
      return json(200, { ...media('anime', 39687), type: 'anime' });
    case 'GET /tv/episodes/{id}':
    case 'GET /anime/episodes/{id}':
      return json(200, [{ title: 'Pilot', season: 1, episode: 1, ids: { simkl_id: 999 } }]);
    case 'GET /discover/trending/{file}.json':
      return json(200, { movies: [media('movie', 1, 'simkl_id')], tv: [media('show', 2, 'simkl_id')], anime: [media('anime', 3, 'simkl_id')] });
    case 'GET /calendar/v2/{type}.json':
    case 'GET /calendar/v2/{year}/{month}/{type}.json':
      return json(200, { calendar: [{ simkl_id: 17465, date: new Date(Date.now() + 86_400_000).toISOString(), episode: { season: 2, episode: 3 } }], metadata: { '17465': { title: 'Show', ids: { simkl_id: 17465, slug: 'show' } } } });
    case 'GET /changes':
      return json(200, { shows: [17465], movies: [53536], anime: [] });
    case 'GET /sync/activities':
      return json(200, ACTIVITIES());
    case 'GET /sync/all-items/{type}/{status}': {
      const type = c.url.pathname.split('/')[3];
      if (type === 'shows') return json(200, { shows: [{ show: media('show', 17465), status: 'watching' }] });
      if (type === 'movies') return json(200, { movies: [{ movie: media('movie', 53536), status: 'plantowatch' }] });
      if (type === 'anime') return json(200, {});
      return json(200, { movies: [{ movie: media('movie', 777), status: 'completed' }] });
    }
    case 'GET /sync/ratings/{type}/{rating}':
      return json(200, { movies: [{ movie: media('movie', 53536), user_rating: 9 }] });
    case 'POST /sync/watched':
      return json(200, [{ movie: media('movie', 53536), result: 'watched', list: 'completed' }]);
    case 'GET /users/settings':
      return json(200, { user: { name: 'tester' }, account: { id: USER } });
    case 'GET /users/{user_id}/stats':
      return json(200, { total_mins: 100 });
    case 'GET /lists/user/{userId}':
      return json(200, { lists: [{ id: 5, name: 'Mine' }], pagination: { page: 1, limit: 10, total_items: 1, total_pages: 1 } });
    case 'GET /lists/{id}':
      return json(200, { id: 5, items: [{ movie: media('movie', 53536) }], pagination: { page: 1, limit: 10, total_items: 1, total_pages: 1 } });
    case 'POST /search/random':
      return json(200, { ...media('movie', 53536, 'simkl_id'), type: 'movie' });
    case 'POST /search/file':
      return json(200, { type: 'episode', show: media('show', 17465), episode: { season: 1, episode: 1 } });
    default:
      return json(200, [{ ...media('show', 17465, 'simkl_id') }]);
  }
}

export type Routes = Partial<Record<EndpointKey, (c: Call) => Response>>;

const open: Client[] = [];
export function closeAll() {
  for (const d of open.splice(0)) d.close();
}

export async function setup() {
  const url = tempDbUrl();
  const db = openDb(url);
  open.push(db);
  await migrate(db);
  await insertGrant(db, { id: 'g1', simklUserId: USER, resource: PRINCIPAL.resource, scope: 'simkl.read' });
  let routes: Routes = {};
  const stub = stubFetch(c => {
    const op = operationOf(c);
    return (routes[op] ?? (call => defaultResponse(op, call)))(c);
  });
  const { client, sessions, lists } = simklDeps(db, stub.fetch);
  const deps: ToolDeps = { client, sessions, lists, library: new LibrarySync({ db }) };
  const tools = readTools(deps);
  return {
    /** Makes g1's Simkl token write-capable (media:write), as on the write URLs. */
    writeCapable: () => db.execute("UPDATE grants SET simkl_scope = 'media:read media:write' WHERE id = 'g1'"),
    db,
    stub,
    tools,
    route: (r: Routes) => void (routes = r),
    ops: () => stub.calls.map(operationOf),
    reset: () => void stub.calls.splice(0),
  };
}
