/**
 * Every operation in the Simkl OpenAPI spec, classified for the client.
 *
 * Source: Simkl's published OpenAPI spec (openapi.json on the documentation host), downloaded 2026-12-20,
 * 1,674,272 bytes, sha256 139f9e56e1564c24b83e96f51f056857700db602275c6eb33ded3668459b2de5
 * (copy at tests/fixtures/simkl-openapi.json). 66 operations: 54 mapped to tool actions,
 * 4 excluded as scrobble (out of scope: this server does not scrobble) and 8 excluded as OAuth/PIN transport.
 */

type HttpMethod = 'GET' | 'POST' | 'DELETE';
/** get/post: counted against Simkl's 10 GET/s and 1 POST/s; cached/cdn: exempt, never sent Authorization. */
type RateClass = 'get' | 'post' | 'cached' | 'cdn';
type AuthMode = 'none' | 'user';
type Semantics = 'read' | 'write';
/** safe: read; idem: write that sets state (retryable); once: non-idempotent write (never retried after it may have reached Simkl). */
type RetryClass = 'safe' | 'idem' | 'once';
export type Host = 'api' | 'cdn' | 'web';

type ToolName =
  | 'simkl_search'
  | 'simkl_get_item'
  | 'simkl_discover'
  | 'simkl_calendar'
  | 'simkl_get_library'
  | 'simkl_get_lists'
  | 'simkl_get_profile'
  | 'simkl_update_library'
  | 'simkl_manage_lists';

type Mapping = { tool: ToolName; action: string } | { excluded: 'scrobble' | 'auth' };

export interface Endpoint {
  method: HttpMethod;
  path: string;
  host: Host;
  rateClass: RateClass;
  auth: AuthMode;
  semantics: Semantics;
  retry: RetryClass;
  mapping: Mapping;
  /** Trailing path params that may be omitted (the segment is dropped). */
  optionalSegments?: string[];
  /** The endpoint answers with a redirect whose Location is the result. */
  redirect?: true;
}

type Opts = Partial<Pick<Endpoint, 'host' | 'auth' | 'optionalSegments' | 'redirect'>>;

const map = (tool: ToolName, action: string): Mapping => ({ tool, action });

const read = (method: HttpMethod, path: string, rateClass: RateClass, mapping: Mapping, opts: Opts = {}): Endpoint => ({
  method,
  path,
  host: rateClass === 'cdn' ? 'cdn' : 'api',
  rateClass,
  // AUTH V2 client IDs need the user's token on every uncached request (401 user_token_required otherwise);
  // only cached endpoints and CDN files are anonymous, and must stay so to remain cacheable.
  auth: rateClass === 'cached' || rateClass === 'cdn' ? 'none' : 'user',
  semantics: 'read',
  retry: 'safe',
  mapping,
  ...opts,
});

const write = (method: HttpMethod, path: string, retry: 'idem' | 'once', mapping: Mapping): Endpoint => ({
  method,
  path,
  host: 'api',
  rateClass: 'post',
  auth: 'user',
  semantics: 'write',
  retry,
  mapping,
});

const excluded = (method: HttpMethod, path: string, why: 'scrobble' | 'auth', opts: Opts = {}): Endpoint => ({
  method,
  path,
  host: 'api',
  rateClass: method === 'GET' ? 'get' : 'post',
  auth: why === 'scrobble' ? 'user' : 'none',
  semantics: method === 'GET' ? 'read' : 'write',
  retry: method === 'GET' ? 'safe' : 'once',
  mapping: { excluded: why },
  ...opts,
});

const list: Endpoint[] = [
  // simkl_search
  read('GET', '/search/{type}', 'get', map('simkl_search', 'text')),
  read('GET', '/search/id', 'get', map('simkl_search', 'by_id')),
  read('POST', '/search/file', 'post', map('simkl_search', 'by_file')),
  read('POST', '/search/random', 'post', map('simkl_search', 'random')),
  read('GET', '/redirect', 'cached', map('simkl_search', 'resolve_link'), { redirect: true }),
  // simkl_get_item
  read('GET', '/movies/{id}', 'cached', map('simkl_get_item', 'get')),
  read('GET', '/tv/{id}', 'cached', map('simkl_get_item', 'get')),
  read('GET', '/anime/{id}', 'cached', map('simkl_get_item', 'get')),
  read('GET', '/tv/episodes/{id}', 'cached', map('simkl_get_item', 'include_episodes')),
  read('GET', '/anime/episodes/{id}', 'cached', map('simkl_get_item', 'include_episodes')),
  // simkl_discover
  read('GET', '/discover/trending/{file}.json', 'cdn', map('simkl_discover', 'trending')),
  read('GET', '/discover/trending/{type}/{file}.json', 'cdn', map('simkl_discover', 'trending')),
  read('GET', '/discover/dvd/{file}.json', 'cdn', map('simkl_discover', 'dvd')),
  read('GET', '/tv/best/{filter}', 'get', map('simkl_discover', 'best')),
  read('GET', '/anime/best/{filter}', 'get', map('simkl_discover', 'best')),
  read('GET', '/tv/premieres/{param}', 'get', map('simkl_discover', 'premieres')),
  read('GET', '/anime/premieres/{param}', 'get', map('simkl_discover', 'premieres')),
  read('GET', '/tv/airing', 'get', map('simkl_discover', 'airing')),
  read('GET', '/anime/airing', 'get', map('simkl_discover', 'airing')),
  read('GET', '/movies/genres/{genre}/{type}/{country}/{year}/{sort}', 'get', map('simkl_discover', 'genres')),
  read('GET', '/tv/genres/{genre}/{type}/{country}/{network}/{year}/{sort}', 'get', map('simkl_discover', 'genres')),
  read('GET', '/anime/genres/{genre}/{type}/{network}/{year}/{sort}', 'get', map('simkl_discover', 'genres')),
  read('GET', '/changes', 'get', map('simkl_discover', 'changes')),
  // simkl_calendar
  read('GET', '/calendar/v2/{type}.json', 'cdn', map('simkl_calendar', 'calendar')),
  read('GET', '/calendar/v2/{year}/{month}/{type}.json', 'cdn', map('simkl_calendar', 'calendar')),
  read('GET', '/calendar/{type}.json', 'cdn', map('simkl_calendar', 'calendar')),
  read('GET', '/calendar/{year}/{month}/{type}.json', 'cdn', map('simkl_calendar', 'calendar')),
  // simkl_get_library
  // The sync guide documents /sync/all-items?date_from=… (all types) and /sync/all-items/{type}; both segments are optional.
  read('GET', '/sync/all-items/{type}/{status}', 'get', map('simkl_get_library', 'items'), {
    optionalSegments: ['type', 'status'],
  }),
  read('GET', '/sync/activities', 'get', map('simkl_get_library', 'activities')),
  read('GET', '/sync/ratings/{type}/{rating}', 'get', map('simkl_get_library', 'ratings'), {
    optionalSegments: ['type', 'rating'],
  }),
  read('GET', '/sync/playback', 'get', map('simkl_get_library', 'playback')),
  read('GET', '/sync/playback/{type}', 'get', map('simkl_get_library', 'playback')),
  // A watched-status lookup: read semantics, but a POST and subject to Simkl's write lock.
  read('POST', '/sync/watched', 'post', map('simkl_get_library', 'watched_status')),
  read('GET', '/ratings/{type}', 'get', map('simkl_get_library', 'community_ratings')),
  // simkl_get_lists
  read('GET', '/lists/user/{userId}', 'get', map('simkl_get_lists', 'user_lists')),
  read('GET', '/lists/{id}', 'get', map('simkl_get_lists', 'list')),
  // simkl_get_profile
  read('GET', '/users/settings', 'get', map('simkl_get_profile', 'settings')),
  read('GET', '/users/{user_id}/stats', 'get', map('simkl_get_profile', 'stats')),
  read('GET', '/users/recently-watched-background/{user_id}', 'get', map('simkl_get_profile', 'recent_cover'), {
    redirect: true,
  }),
  // simkl_update_library
  write('POST', '/sync/add-to-list', 'idem', map('simkl_update_library', 'add_to_list')),
  write('POST', '/sync/history', 'once', map('simkl_update_library', 'add_history')),
  write('POST', '/sync/history/remove', 'idem', map('simkl_update_library', 'remove_history')),
  write('POST', '/sync/history/edit-dates', 'idem', map('simkl_update_library', 'edit_history_dates')),
  write('POST', '/sync/history/edit-memos', 'idem', map('simkl_update_library', 'edit_history_memos')),
  write('POST', '/sync/ratings', 'idem', map('simkl_update_library', 'set_ratings')),
  write('POST', '/sync/ratings/remove', 'idem', map('simkl_update_library', 'remove_ratings')),
  write('DELETE', '/sync/playback/{id}', 'idem', map('simkl_update_library', 'remove_playback')),
  // simkl_manage_lists
  write('POST', '/lists', 'once', map('simkl_manage_lists', 'create')),
  write('POST', '/lists/{id}', 'idem', map('simkl_manage_lists', 'update')),
  write('DELETE', '/lists/{id}', 'idem', map('simkl_manage_lists', 'delete')),
  write('POST', '/lists/{id}/items', 'idem', map('simkl_manage_lists', 'add_items')),
  write('POST', '/lists/{id}/items/remove', 'idem', map('simkl_manage_lists', 'remove_items')),
  write('POST', '/lists/favorites', 'idem', map('simkl_manage_lists', 'add_favorites')),
  write('POST', '/lists/favorites/remove', 'idem', map('simkl_manage_lists', 'remove_favorites')),
  // Excluded: scrobbling is out of scope. These entries exist only so coverage is provable; the client refuses them.
  excluded('POST', '/scrobble/start', 'scrobble'),
  excluded('POST', '/scrobble/pause', 'scrobble'),
  excluded('POST', '/scrobble/stop', 'scrobble'),
  excluded('POST', '/scrobble/checkin', 'scrobble'),
  // Excluded: OAuth/PIN transport, used by the auth layer rather than by tools.
  excluded('GET', '/oauth/authorize', 'auth', { host: 'web' }),
  excluded('GET', '/oauth/pin', 'auth'),
  excluded('GET', '/oauth/pin/{user_code}', 'auth'),
  excluded('POST', '/oauth/token', 'auth'),
  excluded('GET', '/oauth2/authorize', 'auth', { host: 'web' }),
  excluded('POST', '/oauth2/token', 'auth'),
  excluded('POST', '/oauth2/device', 'auth'),
  excluded('POST', '/oauth2/revoke', 'auth'),
];

export type EndpointKey = `${HttpMethod} ${string}`;

export const endpointKey = (e: Pick<Endpoint, 'method' | 'path'>): EndpointKey => `${e.method} ${e.path}`;

export const ENDPOINTS: ReadonlyMap<EndpointKey, Endpoint> = new Map(list.map(e => [endpointKey(e), e]));

if (ENDPOINTS.size !== list.length) throw new Error('duplicate endpoint in endpoints table');

export function getEndpoint(key: EndpointKey): Endpoint {
  const e = ENDPOINTS.get(key);
  if (!e) throw new Error(`Unknown Simkl endpoint: ${key}`);
  return e;
}
