import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readTools } from '../../src/server/servers';
import { ENDPOINTS, endpointKey, type Endpoint } from '../../src/simkl/endpoints';

const spec = JSON.parse(readFileSync(new URL('../fixtures/simkl-openapi.json', import.meta.url), 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
};

const specOps = Object.entries(spec.paths).flatMap(([path, item]) =>
  ['get', 'post', 'delete', 'put', 'patch'].filter(m => m in item).map(m => `${m.toUpperCase()} ${path}`),
);

// The expected operation matrix, encoded independently of src: [operation, tool, action, class].
// Class: R/W + rate class (GET|POST|C=cached|CDN) + retry class for writes.
const MATRIX: [string, string, string, string][] = [
  ['GET /search/{type}', 'simkl_search', 'text', 'R GET'],
  ['GET /search/id', 'simkl_search', 'by_id', 'R GET'],
  ['POST /search/file', 'simkl_search', 'by_file', 'R POST'],
  ['POST /search/random', 'simkl_search', 'random', 'R POST'],
  ['GET /redirect', 'simkl_search', 'resolve_link', 'R C'],
  ['GET /movies/{id}', 'simkl_get_item', 'get', 'R C'],
  ['GET /tv/{id}', 'simkl_get_item', 'get', 'R C'],
  ['GET /anime/{id}', 'simkl_get_item', 'get', 'R C'],
  ['GET /tv/episodes/{id}', 'simkl_get_item', 'include_episodes', 'R C'],
  ['GET /anime/episodes/{id}', 'simkl_get_item', 'include_episodes', 'R C'],
  ['GET /discover/trending/{file}.json', 'simkl_discover', 'trending', 'R CDN'],
  ['GET /discover/trending/{type}/{file}.json', 'simkl_discover', 'trending', 'R CDN'],
  ['GET /discover/dvd/{file}.json', 'simkl_discover', 'dvd', 'R CDN'],
  ['GET /tv/best/{filter}', 'simkl_discover', 'best', 'R GET'],
  ['GET /anime/best/{filter}', 'simkl_discover', 'best', 'R GET'],
  ['GET /tv/premieres/{param}', 'simkl_discover', 'premieres', 'R GET'],
  ['GET /anime/premieres/{param}', 'simkl_discover', 'premieres', 'R GET'],
  ['GET /tv/airing', 'simkl_discover', 'airing', 'R GET'],
  ['GET /anime/airing', 'simkl_discover', 'airing', 'R GET'],
  ['GET /movies/genres/{genre}/{type}/{country}/{year}/{sort}', 'simkl_discover', 'genres', 'R GET'],
  ['GET /tv/genres/{genre}/{type}/{country}/{network}/{year}/{sort}', 'simkl_discover', 'genres', 'R GET'],
  ['GET /anime/genres/{genre}/{type}/{network}/{year}/{sort}', 'simkl_discover', 'genres', 'R GET'],
  ['GET /changes', 'simkl_discover', 'changes', 'R GET'],
  ['GET /calendar/v2/{type}.json', 'simkl_calendar', 'calendar', 'R CDN'],
  ['GET /calendar/v2/{year}/{month}/{type}.json', 'simkl_calendar', 'calendar', 'R CDN'],
  ['GET /calendar/{type}.json', 'simkl_calendar', 'calendar', 'R CDN'],
  ['GET /calendar/{year}/{month}/{type}.json', 'simkl_calendar', 'calendar', 'R CDN'],
  ['GET /sync/all-items/{type}/{status}', 'simkl_get_library', 'items', 'R GET'],
  ['GET /sync/activities', 'simkl_get_library', 'activities', 'R GET'],
  ['GET /sync/ratings/{type}/{rating}', 'simkl_get_library', 'ratings', 'R GET'],
  ['GET /sync/playback', 'simkl_get_library', 'playback', 'R GET'],
  ['GET /sync/playback/{type}', 'simkl_get_library', 'playback', 'R GET'],
  ['POST /sync/watched', 'simkl_get_library', 'watched_status', 'R POST'],
  ['GET /ratings/{type}', 'simkl_get_library', 'community_ratings', 'R GET'],
  ['GET /lists/user/{userId}', 'simkl_get_lists', 'user_lists', 'R GET'],
  ['GET /lists/{id}', 'simkl_get_lists', 'list', 'R GET'],
  ['GET /users/settings', 'simkl_get_profile', 'settings', 'R GET'],
  ['GET /users/{user_id}/stats', 'simkl_get_profile', 'stats', 'R GET'],
  ['GET /users/recently-watched-background/{user_id}', 'simkl_get_profile', 'recent_cover', 'R GET'],
  ['POST /sync/add-to-list', 'simkl_update_library', 'add_to_list', 'W POST idem'],
  ['POST /sync/history', 'simkl_update_library', 'add_history', 'W POST once'],
  ['POST /sync/history/remove', 'simkl_update_library', 'remove_history', 'W POST idem'],
  ['POST /sync/history/edit-dates', 'simkl_update_library', 'edit_history_dates', 'W POST idem'],
  ['POST /sync/history/edit-memos', 'simkl_update_library', 'edit_history_memos', 'W POST idem'],
  ['POST /sync/ratings', 'simkl_update_library', 'set_ratings', 'W POST idem'],
  ['POST /sync/ratings/remove', 'simkl_update_library', 'remove_ratings', 'W POST idem'],
  ['DELETE /sync/playback/{id}', 'simkl_update_library', 'remove_playback', 'W POST idem'],
  ['POST /lists', 'simkl_manage_lists', 'create', 'W POST once'],
  ['POST /lists/{id}', 'simkl_manage_lists', 'update', 'W POST idem'],
  ['DELETE /lists/{id}', 'simkl_manage_lists', 'delete', 'W POST idem'],
  ['POST /lists/{id}/items', 'simkl_manage_lists', 'add_items', 'W POST idem'],
  ['POST /lists/{id}/items/remove', 'simkl_manage_lists', 'remove_items', 'W POST idem'],
  ['POST /lists/favorites', 'simkl_manage_lists', 'add_favorites', 'W POST idem'],
  ['POST /lists/favorites/remove', 'simkl_manage_lists', 'remove_favorites', 'W POST idem'],
];

const SCROBBLE = ['POST /scrobble/start', 'POST /scrobble/pause', 'POST /scrobble/stop', 'POST /scrobble/checkin'];
const AUTH = [
  'GET /oauth/authorize',
  'GET /oauth/pin',
  'GET /oauth/pin/{user_code}',
  'POST /oauth/token',
  'GET /oauth2/authorize',
  'POST /oauth2/token',
  'POST /oauth2/device',
  'POST /oauth2/revoke',
];

function classOf(e: Endpoint): string {
  const rate = { get: 'GET', post: 'POST', cached: 'C', cdn: 'CDN' }[e.rateClass];
  const sem = e.semantics === 'read' ? 'R' : 'W';
  return e.semantics === 'write' ? `${sem} ${rate} ${e.retry}` : `${sem} ${rate}`;
}

describe('endpoint coverage', () => {
  it('every spec operation appears exactly once in endpoints.ts and nothing else does', () => {
    const keys = [...ENDPOINTS.values()].map(endpointKey);
    expect(keys).toHaveLength(66);
    expect([...keys].sort()).toEqual([...specOps].sort());
  });

  it('4 scrobble and 8 auth operations are excluded; 54 are mapped', () => {
    const all = [...ENDPOINTS.values()];
    const scrobble = all.filter(e => 'excluded' in e.mapping && e.mapping.excluded === 'scrobble').map(endpointKey);
    const auth = all.filter(e => 'excluded' in e.mapping && e.mapping.excluded === 'auth').map(endpointKey);
    const mapped = all.filter(e => 'tool' in e.mapping);
    expect(scrobble.sort()).toEqual([...SCROBBLE].sort());
    expect(auth.sort()).toEqual([...AUTH].sort());
    expect(mapped).toHaveLength(54);
    expect(MATRIX).toHaveLength(54);
  });

  it.each(MATRIX)('%s → %s.%s (%s)', (op, tool, action, cls) => {
    const e = ENDPOINTS.get(op as never);
    expect(e, op).toBeDefined();
    expect(e!.mapping).toEqual({ tool, action });
    expect(classOf(e!)).toBe(cls);
  });

  it('cached and CDN endpoints never declare user auth; every uncached endpoint does (AUTH V2 user_token_required)', () => {
    for (const e of ENDPOINTS.values()) {
      if (e.rateClass === 'cached' || e.rateClass === 'cdn') expect(e.auth, endpointKey(e)).toBe('none');
      else if ('tool' in e.mapping) expect(e.auth, endpointKey(e)).toBe('user');
    }
  });

  it('every operation the spec documents as user_token_required is a user-auth endpoint', () => {
    const documented = Object.entries(spec.paths).flatMap(([path, item]) =>
      ['get', 'post', 'delete'].filter(m => m in item && JSON.stringify(item[m]).includes('user_token_required')).map(m => `${m.toUpperCase()} ${path}`),
    );
    expect(documented.length).toBeGreaterThan(10);
    for (const op of documented) expect(ENDPOINTS.get(op as never)?.auth, op).toBe('user');
  });

  it('the read tools are exactly the tools the read operations map to', () => {
    const reads = [...ENDPOINTS.values()].filter(e => 'tool' in e.mapping && e.semantics === 'read');
    expect(Object.keys(readTools({} as never)).filter(name => !name.startsWith('simkl_show_') && name !== 'simkl_get_watch_history').sort()).toEqual([...new Set(reads.map(e => (e.mapping as { tool: string }).tool))].sort());
  });
});
