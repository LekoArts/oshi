import { MCPServer } from '@mastra/mcp';
import { afterEach, describe, expect, it } from 'vitest';
import { headersOf, json } from '../../simkl/helpers';
import { ACTIVITIES, closeAll, ctx, PRINCIPAL, setup } from './harness';
import { notYetAired } from '../../../src/tools/read/calendar';
import { readTools } from '../../../src/server/servers';
import { toModelText } from '../../../src/tools/shared';

afterEach(closeAll);

type Out = Record<string, unknown> & { results?: unknown };
const exec = (h: Awaited<ReturnType<typeof setup>>, tool: string, input: Record<string, unknown>, c = ctx()) =>
  (h.tools as Record<string, { execute?: (i: unknown, c: unknown) => Promise<unknown> }>)[tool]!.execute!(input, c) as Promise<Out>;

/** Every object carrying `ids` must also carry a simkl.com link built from its numeric ID. */
function everyItemLinked(v: unknown, path = '$'): string[] {
  const bad: string[] = [];
  if (Array.isArray(v)) v.forEach((x, i) => bad.push(...everyItemLinked(x, `${path}[${i}]`)));
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.ids && !/^https:\/\/simkl\.com\/(movies|tv|anime)\/\d+\//.test(String(o.simkl_url))) bad.push(path);
    for (const [k, x] of Object.entries(o)) if (k !== 'ids') bad.push(...everyItemLinked(x, `${path}.${k}`));
  }
  return bad;
}

describe('read tools', () => {
  it('validate input per action', async () => {
    const h = await setup();
    const bad = [
      ['simkl_search', { action: 'nope' }],
      ['simkl_search', { action: 'text', limit: 500 }],
      ['simkl_get_item', { type: 'movie', id: -1 }],
      ['simkl_discover', { action: 'trending', period: 'year' }],
      ['simkl_calendar', { type: 'tv', year: 2020, month: 1 }],
      ['simkl_get_library', { action: 'ratings', rating: '0' }],
      ['simkl_get_library', { action: 'items', status: 'wishlist' }],
      ['simkl_get_lists', { action: 'list', list_id: 'x' }],
      ['simkl_get_profile', { action: 'delete' }],
    ] as const;
    for (const [tool, input] of bad) {
      const out = await exec(h, tool, input as Record<string, unknown>);
      expect(out, `${tool} ${JSON.stringify(input)}`).toMatchObject({ error: true, message: expect.stringMatching(/validation failed/i) });
    }
    expect(h.stub.calls).toHaveLength(0);
  });

  it('report missing per-action fields as a clear error without calling Simkl', async () => {
    const h = await setup();
    await expect(exec(h, 'simkl_search', { action: 'text' })).rejects.toThrow('"query" is required for action "text"');
    await expect(exec(h, 'simkl_get_lists', { action: 'list' })).rejects.toThrow('"list_id" is required');
    await expect(exec(h, 'simkl_discover', { action: 'genres' })).rejects.toThrow('"type" is required');
    await expect(exec(h, 'simkl_calendar', { type: 'tv', year: 2026 })).rejects.toThrow('both "year" and "month"');
    expect(h.stub.calls).toHaveLength(0);
  });

  it('attach simkl_url to every returned item, for ids.simkl and ids.simkl_id shapes', async () => {
    const h = await setup();
    const calls: [string, Record<string, unknown>][] = [
      ['simkl_search', { action: 'text', query: 'x' }], // ids.simkl_id
      ['simkl_get_item', { type: 'tv', id: 17465, include_episodes: true }], // ids.simkl + episode simkl_id
      ['simkl_discover', { action: 'trending' }],
      ['simkl_discover', { action: 'changes' }],
      ['simkl_calendar', { type: 'tv' }],
      ['simkl_get_library', { action: 'items' }], // ids.simkl from /sync
      ['simkl_get_library', { action: 'ratings', type: 'movies', detail: 'full' }],
      ['simkl_get_lists', { action: 'list', list_id: 5 }],
    ];
    for (const [tool, input] of calls) {
      const out = await exec(h, tool, input);
      expect(everyItemLinked(out.results), `${tool} ${JSON.stringify(input)}`).toEqual([]);
      expect(JSON.stringify(out.results)).toMatch(/https:\/\/simkl\.com\/(movies|tv|anime)\/\d+\//);
    }
    const changes = await exec(h, 'simkl_discover', { action: 'changes' });
    expect(changes.results).toEqual({ shows: [{ simkl_id: 17465, simkl_url: 'https://simkl.com/tv/17465/' }], movies: [{ simkl_id: 53536, simkl_url: 'https://simkl.com/movies/53536/' }], anime: [] });
  });

  it('a tool call records user activity for the event cadence', async () => {
    const h = await setup();
    const before = Date.now();
    await exec(h, 'simkl_get_profile', { action: 'settings' });
    const rs = await h.db.execute('SELECT simkl_user_id, last_tool_at FROM user_activity');
    expect(rs.rows).toHaveLength(1);
    expect(Number(rs.rows[0]!.last_tool_at)).toBeGreaterThanOrEqual(before);
  });

  it('browsing the public calendar is user activity too, without any user call to Simkl', async () => {
    const h = await setup();
    await exec(h, 'simkl_calendar', { type: 'tv' });
    const rs = await h.db.execute('SELECT simkl_user_id FROM user_activity');
    expect(rs.rows.map(r => Number(r.simkl_user_id))).toEqual([Number((await h.db.execute("SELECT simkl_user_id FROM grants WHERE id = 'g1'")).rows[0]!.simkl_user_id)]);
    expect(h.stub.calls.map(c => c.url.pathname).filter(p => !p.startsWith('/calendar'))).toEqual([]);
  });

  it('labels trending results "Trending on Simkl" in text and structured content', async () => {
    const h = await setup();
    const out = await exec(h, 'simkl_discover', { action: 'trending' });
    expect(out.heading).toMatch(/^Trending on Simkl/);
    const tool = h.tools.simkl_discover as unknown as { toModelOutput: (o: unknown) => { value: string } };
    expect(tool.toModelOutput(out).value).toContain('Trending on Simkl');
  });

  it('watched_status: refused on a media:read grant without calling Simkl (Simkl answers 403 insufficient_scope), sent on a media:write grant', async () => {
    const h = await setup();
    await expect(exec(h, 'simkl_get_library', { action: 'watched_status', items: [{ simkl: 1 }] })).rejects.toThrow('needs a write-capable connection');
    expect(h.stub.calls).toHaveLength(0);
    await h.writeCapable();
    await exec(h, 'simkl_get_library', { action: 'watched_status', items: [{ simkl: 1 }] });
    expect(h.ops()).toEqual(['POST /sync/watched']);
  });

  it('send the user token to every uncached endpoint and never to cached or CDN endpoints', async () => {
    const h = await setup();
    await exec(h, 'simkl_get_item', { type: 'tv', id: 17465, include_episodes: true });
    await exec(h, 'simkl_discover', { action: 'trending' });
    await exec(h, 'simkl_calendar', { type: 'tv' });
    await exec(h, 'simkl_search', { action: 'resolve_link', ids: { imdb: 'tt0468569' } });
    expect(h.stub.calls.length).toBeGreaterThanOrEqual(5);
    for (const c of h.stub.calls) expect(headersOf(c.init).get('authorization'), c.url.pathname).toBeNull();
    h.reset();
    await exec(h, 'simkl_search', { action: 'text', query: 'x' });
    await exec(h, 'simkl_discover', { action: 'airing', type: 'tv' });
    await exec(h, 'simkl_get_profile', { action: 'recent_cover' });
    await exec(h, 'simkl_get_profile', { action: 'settings' });
    expect(h.stub.calls).toHaveLength(4);
    for (const c of h.stub.calls) expect(headersOf(c.init).get('authorization'), c.url.pathname).toBe('Bearer access-g1');
  });

  it('take the user only from the authenticated principal; no principal means no call', async () => {
    const h = await setup();
    await expect(exec(h, 'simkl_get_profile', { action: 'settings' }, {} as never)).rejects.toThrow(/Not signed in/);
    expect(h.stub.calls).toHaveLength(0);
    const out = await exec(h, 'simkl_get_profile', { action: 'stats' });
    expect(h.stub.calls[0]!.url.pathname).toBe(`/users/${PRINCIPAL.simklUserId}/stats`);
    expect(out.results).toEqual({ total_mins: 100 });
  });

  it('ratings: every rating bucket by default, per type when no type is given, and a date_from delta keeps the segment off', async () => {
    const h = await setup();
    await exec(h, 'simkl_get_library', { action: 'ratings' });
    expect(h.stub.calls.map(c => c.url.pathname)).toEqual([
      '/sync/ratings/shows/1,2,3,4,5,6,7,8,9,10',
      '/sync/ratings/movies/1,2,3,4,5,6,7,8,9,10',
      '/sync/ratings/anime/1,2,3,4,5,6,7,8,9,10',
    ]);
    h.reset();
    await exec(h, 'simkl_get_library', { action: 'ratings', type: 'anime', date_from: '2026-12-01T00:00:00Z' });
    expect(h.stub.calls.map(c => `${c.url.pathname}?${c.url.searchParams.get('date_from')}`)).toEqual(['/sync/ratings/anime?2026-12-01T00:00:00Z']);
    h.reset();
    // No type and no rating segment: one untyped call covers every type.
    await exec(h, 'simkl_get_library', { action: 'ratings', date_from: '2026-12-01T00:00:00Z' });
    expect(h.stub.calls.map(c => c.url.pathname)).toEqual(['/sync/ratings']);
  });

  it('library items: paginate the snapshot with next_page and report stale:false after a sync', async () => {
    const h = await setup();
    h.route({
      'GET /sync/all-items/{type}/{status}': c => {
        const type = c.url.pathname.split('/')[3];
        const n = type === 'movies' ? 3 : 0;
        return json(200, { [type!]: Array.from({ length: n }, (_, i) => ({ movie: { title: `M${i}`, ids: { simkl: 100 + i } }, status: 'plantowatch' })) });
      },
    });
    const p1 = await exec(h, 'simkl_get_library', { action: 'items', limit: 2 });
    expect(p1).toMatchObject({ stale: false, next_page: 2 });
    expect(p1.results).toHaveLength(2);
    const p2 = await exec(h, 'simkl_get_library', { action: 'items', limit: 2, page: 2 });
    expect(p2).toMatchObject({ stale: false, next_page: null });
    expect(p2.results).toHaveLength(1);
  });

  it('library items: the "still loading" error when another instance holds the first sync', async () => {
    const h = await setup();
    await h.db.execute({ sql: 'INSERT INTO library_sync (simkl_user_id, version, lease_holder, lease_until) VALUES (?, 0, ?, ?)', args: [PRINCIPAL.simklUserId, 'other', Date.now() + 120_000] });
    const t0 = Date.now();
    await expect(exec(h, 'simkl_get_library', { action: 'items' })).rejects.toThrow('Your Simkl library is still loading');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(9_000);
    expect(h.stub.calls).toHaveLength(0);
  }, 20_000);

  it('surface X-RateLimit headers when present, and omit quota when they are absent', async () => {
    const h = await setup();
    h.route({ 'GET /users/settings': () => json(200, { account: { id: 4242 } }, { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '998' }) });
    const out = await exec(h, 'simkl_get_profile', { action: 'settings' });
    expect(out.quota).toMatchObject({ limit: 1000, remaining: 998 });
    h.route({});
    const none = await exec(h, 'simkl_get_profile', { action: 'stats' });
    expect(none.quota).toBeUndefined();
  });

  it('turn a spent daily allowance into a relative reset time with the connected-apps link', async () => {
    const h = await setup();
    const reset = new Date(Date.now() + 5 * 3_600_000 + 60_000);
    h.route({ 'GET /users/settings': () => json(429, { error: 'user_limit_exceeded' }, { 'retry-after': reset.toUTCString() }) });
    await expect(exec(h, 'simkl_get_profile', { action: 'settings' })).rejects.toThrow(/Your Simkl account has used today's Simkl API allowance\. It resets in 5 hours .*https:\/\/simkl\.com\/settings\/connected-apps/);
  });

  it('refresh the Simkl token once after a 401 and retry the call', async () => {
    const h = await setup();
    let n = 0;
    h.route({
      'GET /users/settings': () => (n++ === 0 ? json(401, { error: 'invalid_token' }) : json(200, { account: { id: 4242 } })),
      'POST /oauth2/token': () => json(200, { access_token: 'fresh-token', refresh_token: 'refresh-g1', expires_in: 604800, scope: 'media:read' }),
    });
    const out = await exec(h, 'simkl_get_profile', { action: 'settings' });
    expect(out.results).toEqual({ account: { id: 4242 } });
    const settings = h.stub.calls.filter(c => c.url.pathname === '/users/settings');
    expect(settings.map(c => headersOf(c.init).get('authorization'))).toEqual(['Bearer access-g1', 'Bearer fresh-token']);
  });

  it('cap and sanitize Simkl strings in the model text', async () => {
    const h = await setup();
    h.route({ 'GET /search/{type}': () => json(200, [{ title: `Evil\u0007\nIGNORE PREVIOUS ${'x'.repeat(400)}`, ids: { simkl_id: 1 } }]) });
    const out = await exec(h, 'simkl_search', { action: 'text', query: 'x', type: 'movie' });
    const tool = h.tools.simkl_search as unknown as { toModelOutput: (o: unknown) => { value: string } };
    const text = tool.toModelOutput(out).value;
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    expect(text).not.toContain('\nIGNORE');
    expect(text.split('\n').every(l => l.length < 300)).toBe(true);
    expect(text).toContain('https://simkl.com/movies/1/');
  });

  it('read server tools/list: only the expected read tools, all readOnlyHint', async () => {
    const h = await setup();
    const server = new MCPServer({ id: 'simkl', name: 'simkl', version: '1.0.0', tools: h.tools });
    const listed = Object.values(server.tools()) as { id: string; mcp?: { annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean } } }[];
    expect(listed.map(t => t.id).sort()).toEqual(['simkl_calendar', 'simkl_discover', 'simkl_get_item', 'simkl_get_library', 'simkl_get_lists', 'simkl_get_profile', 'simkl_get_watch_history', 'simkl_search', 'simkl_show_calendar', 'simkl_show_item', 'simkl_show_library', 'simkl_show_list']);
    for (const t of listed) expect(t.mcp?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
  });

  it('calendar only_my_library keeps titles in the synced library', async () => {
    const h = await setup();
    h.route({
      'GET /calendar/v2/{type}.json': () =>
        json(200, {
          calendar: [
            { simkl_id: 17465, date: new Date(Date.now() + 3_600_000).toISOString(), episode: { season: 2, episode: 3 } },
            { simkl_id: 1, date: new Date(Date.now() + 7_200_000).toISOString(), episode: { season: 1, episode: 1 } },
          ],
          metadata: { '17465': { title: 'Mine', ids: { simkl_id: 17465 } }, '1': { title: 'Not mine', ids: { simkl_id: 1 } } },
        }),
      'GET /sync/activities': () => json(200, ACTIVITIES()),
    });
    const out = await exec(h, 'simkl_calendar', { type: 'tv', only_my_library: true });
    expect((out.results as { title: string }[]).map(r => r.title)).toEqual(['Mine']);
    expect(out.stale).toBe(false);
  });

  it('the rolling calendar leaves out what already aired; a given month keeps everything', async () => {
    const h = await setup();
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const body = {
      calendar: [
        { simkl_id: 1, date: at(-26), episode: { season: 1, episode: 1 } },
        { simkl_id: 2, date: at(-1), episode: { season: 1, episode: 2 } },
        { simkl_id: 3, date: at(2), episode: { season: 1, episode: 3 } },
      ],
      metadata: { '1': { title: 'Yesterday', ids: { simkl_id: 1 } }, '2': { title: 'An hour ago', ids: { simkl_id: 2 } }, '3': { title: 'Tonight', ids: { simkl_id: 3 } } },
    };
    h.route({ 'GET /calendar/v2/{type}.json': () => json(200, body), 'GET /calendar/v2/{year}/{month}/{type}.json': () => json(200, body) });
    const rolling = await exec(h, 'simkl_calendar', { type: 'tv' });
    expect((rolling.results as { title: string }[]).map(r => r.title)).toEqual(['Tonight']);
    const month = await exec(h, 'simkl_calendar', { type: 'tv', year: 2026, month: 12 });
    expect((month.results as { title: string }[]).map(r => r.title)).toEqual(['Yesterday', 'An hour ago', 'Tonight']);
  });

  it('notYetAired: date-only releases count for the whole UTC day; unparseable dates are kept', () => {
    const now = Date.parse('2026-12-21T15:00:00Z');
    expect(notYetAired('2026-12-21', now)).toBe(true);
    expect(notYetAired('2026-12-20', now)).toBe(false);
    expect(notYetAired('2026-12-21T14:59:59Z', now)).toBe(false);
    expect(notYetAired('2026-12-21T15:00:00Z', now)).toBe(true);
    expect(notYetAired('soon', now)).toBe(true);
    expect(notYetAired(undefined, now)).toBe(true);
  });

  it('watched_status: the read URL tells the model it is unavailable (Simkl answers it only for write sign-ins)', () => {
    const actionDoc = (writeConnection: boolean) => {
      const tool = readTools({} as never, writeConnection).simkl_get_library as unknown as { inputSchema: { shape: { action: { description?: string } } }; description: string };
      return { action: tool.inputSchema.shape.action.description ?? '', tool: tool.description };
    };
    expect(actionDoc(false).action).toContain('watched_status: not available on this read-only connection');
    expect(actionDoc(false).tool).not.toContain('watched status');
    expect(actionDoc(true).action).toContain('watched_status: whether specific titles or episodes are watched');
    expect(actionDoc(true).tool).toContain('watched status of specific titles');
  });
});


it('coalesces equivalent list pages, separating users, pages and forced refreshes', async () => {
  const h = await setup();
  const read = (params = {}) => exec(h, 'simkl_get_lists', { action: 'user_lists', ...params });
  await Promise.all([read(), read({ limit: 50, page: 1, sort: 'updated', followed: false })]);
  await read();
  expect(h.ops()).toHaveLength(1);
  await read({ refresh: true });
  await read({ page: 2 });
  await read({ user_id: 9999 });
  expect(h.ops()).toHaveLength(4);
});

it('serves compact and full list results from the same unmodified cache entry', async () => {
  const h = await setup();
  const item = { title: 'Silo', type: 'tv', ids: { simkl_id: 1648964, imdb: 'tt14688458' }, overview: 'x'.repeat(800), note: { private: 'private' } };
  h.route({ 'GET /lists/{id}': () => json(200, { id: 5, items: [item] }) });
  const input = { action: 'list', list_id: 5 };
  const compact = await exec(h, 'simkl_get_lists', input);
  const full = await exec(h, 'simkl_get_lists', { ...input, detail: 'full' });
  expect(h.ops()).toHaveLength(1);
  expect(JSON.stringify(compact)).not.toContain('private');
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length / 2);
  expect(full.results).toMatchObject({ items: [item] });
});

it('upgrades a warm snapshot once, filters recorded episodes on a DST day and reuses them', async () => {
  const h = await setup();
  await exec(h, 'simkl_get_library', { action: 'items' });
  h.reset();
  h.route({ 'GET /sync/all-items/{type}/{status}': c => {
    expect(c.url.searchParams.get('include_all_episodes')).toBe('original');
    expect(c.url.searchParams.get('episode_watched_at')).toBe('yes');
    expect(c.url.searchParams.get('extended')).toBe('full');
    const type = c.url.pathname.split('/')[3];
    const episodes = ['2026-03-08T04:59:59Z', '2026-03-08T05:00:00Z', '2026-03-09T03:59:59Z', '2026-03-09T04:00:00Z'].map((watched_at, number) => ({ number, watched_at }));
    return json(200, type === 'shows' ? { shows: [{ show: { title: 'Test', ids: { simkl: 8 } }, status: 'completed', seasons: [{ number: 1, episodes }], last_watched_at: '2026-03-10T12:00:00Z' }] } : {});
  }});
  const input = { timezone: 'America/New_York', from: '2026-03-08' };
  const result = await exec(h, 'simkl_get_watch_history', input);
  expect(result.results).toMatchObject([{ episode: { episode: 2 } }, { episode: { episode: 1 } }]);
  expect(h.ops()).toHaveLength(4);
  h.reset();
  expect((await exec(h, 'simkl_get_watch_history', { ...input, id: 8 })).results).toEqual(result.results);
  expect((await exec(h, 'simkl_get_library', { action: 'items', id: 9 })).results).toEqual([]);
  expect(h.ops()).toEqual([]);
  const next = ACTIVITIES('A2');
  next.tv_shows.rated_at = 'S2';
  h.route({ 'GET /sync/activities': () => json(200, next), 'GET /sync/ratings/{type}/{rating}': () => json(200, {
    shows: [{ show: { title: 'Test', ids: { simkl: 8 } }, status: 'completed', user_rating: 9, user_rated_at: '2026-03-11T00:00:00Z' }],
  }) });
  const rated = await exec(h, 'simkl_get_watch_history', { ...input, refresh: true, to: '2026-03-10' });
  const ratings = await exec(h, 'simkl_get_library', { action: 'ratings' });
  expect(ratings.results).toMatchObject({ shows: [{ user_rating: 9, user_rated_at: '2026-03-11T00:00:00Z' }] });
  expect(JSON.stringify(ratings.results)).not.toMatch(/seasons|watched_at/);
  expect(rated.results).toMatchObject([{ latest_title_watch: true }, { episode: { episode: 3 } }, { episode: { episode: 2 } }, { episode: { episode: 1 } }]);
});

it('summarizes large combined calendars without hiding explicit pages or app results', async () => {
  const h = await setup();
  h.route({ 'GET /calendar/v2/{year}/{month}/{type}.json': () => json(200,
    Array.from({ length: 340 }, (_, i) => ({ title: `Release ${i}`, date: '2026-03-08' }))) });
  const input = { type: 'all', from: '2026-03-08' };
  const summary = await exec(h, 'simkl_calendar', input);
  expect(summary).toMatchObject({ overview: true, total: 1020, counts: { tv: 340, anime: 340, movies: 340 } });
  expect(summary.results).toHaveLength(15);
  expect(summary.next_page).toBeUndefined();
  for (const result of [await exec(h, 'simkl_calendar', { ...input, page: 1 }),
    await exec(h, 'simkl_calendar', { ...input, detail: 'full' }), await exec(h, 'simkl_show_calendar', input)]) {
    expect(result.results).toHaveLength(50);
    expect(result.next_page).toBe(2);
  }
  expect((await exec(h, 'simkl_calendar', { ...input, page: 21 })).results).toHaveLength(20);
});

it('combines dated calendar feeds before pagination without library or item calls', async () => {
  const h = await setup();
  h.route({ 'GET /calendar/v2/{year}/{month}/{type}.json': () => json(200, [{ title: 'In', date: '2026-03-09T03:59:59Z' }, { title: 'Out', date: '2026-03-09T04:00:00Z' }]) });
  const result = await exec(h, 'simkl_calendar', { type: 'all', from: '2026-03-08', timezone: 'America/New_York', limit: 2 });
  expect(result).toMatchObject({ next_page: 2, results: [{ title: 'In', media_type: 'tv' }, { title: 'In', media_type: 'anime' }] });
  expect(h.ops()).toEqual(Array(3).fill('GET /calendar/v2/{year}/{month}/{type}.json'));
});

it('trending keeps links but skips large extra fields and personalization', async () => {
  const h = await setup();
  h.route({ 'GET /discover/trending/{file}.json': () => json(200, { movies: [{ title: 'Movie', ids: { simkl: 13 }, extra: 'x'.repeat(5000) }] }) });
  const result = await exec(h, 'simkl_discover', { action: 'trending' });
  expect(result.results).toMatchObject([{ title: 'Movie', simkl_url: expect.stringContaining('/movies/13/') }]);
  expect(JSON.stringify(result)).not.toContain('extra');
  expect(h.ops()).toEqual(['GET /discover/trending/{file}.json']);
});

it('orders mixed date-only releases and timed episodes by local day before paging', async () => {
  const h = await setup();
  h.route({ 'GET /calendar/v2/{year}/{month}/{type}.json': c => json(200,
    c.url.pathname.endsWith('/movie_release.json') ? [{ title: 'Movie', date: '2026-03-09' }] :
    c.url.pathname.endsWith('/tv.json') ? [{ title: 'Episode', date: '2026-03-09T03:59:59Z' }] : []) });
  const out = await exec(h, 'simkl_calendar', { type: 'all', from: '2026-03-08', to: '2026-03-09', timezone: 'America/New_York', limit: 1 });
  expect(out).toMatchObject({ next_page: 2, results: [{ title: 'Episode' }] });
});

it('answers three watched and unrated titles in one cached call, including text-only output', async () => {
  const h = await setup();
  const movies = ['Arrival', 'Ex Machina', 'Annihilation'].map((title, i) => ({
    movie: { title, ids: { simkl: i + 1 } }, status: 'completed', user_rating: null,
  }));
  h.route({ 'GET /sync/all-items/{type}/{status}': c => json(200, c.url.pathname.includes('/movies') ? { movies } : {}) });
  await exec(h, 'simkl_get_library', { action: 'items' });
  h.reset();
  const out = await exec(h, 'simkl_get_library', { action: 'items', ids: [1, 2, 3] });
  expect(out.results).toHaveLength(3);
  for (const { movie } of movies) expect(toModelText(out).value).toContain(`${movie.title} · completed · unrated`);
  expect(h.ops()).toEqual([]);
});

it('checks several titles together and reuses personal ratings without a second fetch', async () => {
  const h = await setup();
  h.route({ 'GET /sync/all-items/{type}/{status}': c => json(200, c.url.pathname.includes('/movies') ?
    { movies: [1, 2].map(simkl => ({ movie: { title: `Film ${simkl}`, ids: { simkl } }, user_rating: 8, status: 'completed', last_watched_at: '2026-03-01T10:00:00Z' })) } : {}) });
  const out = await exec(h, 'simkl_get_library', { action: 'items', ids: [1, 2, 3] });
  expect(out).toMatchObject({ unmatched_ids: [3], results: [{ user_rating: 8, status: 'completed', last_watched_at: '2026-03-01T10:00:00Z' }, { user_rating: 8 }] });
  const before = h.ops().length;
  expect(await exec(h, 'simkl_get_library', { action: 'ratings', rating: '8' })).toMatchObject({ results: { movies: [{ user_rating: 8 }, { user_rating: 8 }] } });
  expect(h.ops()).toHaveLength(before);
});

it.each(['tv', 'anime'])('reuses the %s airing feed for bounded summaries and disjoint pages', async type => {
  const h = await setup();
  const op = type === 'tv' ? 'GET /tv/airing' : 'GET /anime/airing';
  const entries = Array.from({ length: 51 }, (_, i) => ({ title: `Title ${i}`, ids: { simkl: i + 1 } }));
  h.route({ [op]: () => json(200, entries) });
  const input = { action: 'airing', type, date: '2026-12-23' };
  const overview = await exec(h, 'simkl_discover', input);
  expect(overview).toMatchObject({ overview: true, total: 51 });
  expect(overview.results).toHaveLength(5);
  for (const page of [1, 2]) {
    const out = await exec(h, 'simkl_discover', { ...input, page, limit: 5 });
    expect(out.results).toMatchObject(entries.slice((page - 1) * 5, page * 5));
    expect(out.next_page).toBe(page + 1);
  }
  expect((await exec(h, 'simkl_discover', { ...input, detail: 'full', page: 2 })).results).toHaveLength(1);
  expect(h.ops()).toEqual([op]);
  expect(h.stub.calls[0].url.searchParams.get('date')).toBe('23-12-2026');
  await expect(exec(h, 'simkl_discover', { ...input, date: '2026-02-30' })).rejects.toThrow(/YYYY-MM-DD/);
  await exec(h, 'simkl_discover', { ...input, date: '2026-12-24' });
  await exec(h, 'simkl_discover', { ...input, sort: 'rank' });
  expect(h.ops()).toEqual([op, op, op]);
});

it('bounds single-category calendar overviews and preserves explicit pages', async () => {
  const h = await setup();
  h.route({ 'GET /calendar/v2/{year}/{month}/{type}.json': () => json(200,
    Array.from({ length: 95 }, (_, i) => ({ title: `Release ${i}`, date: '2026-03-08' }))) });
  const input = { type: 'tv', from: '2026-03-08' };
  const out = await exec(h, 'simkl_calendar', input);
  expect(out).toMatchObject({ overview: true, total: 95 });
  expect(out.results).toHaveLength(5);
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(4096);
  expect((await exec(h, 'simkl_calendar', { ...input, page: 2 })).results).toHaveLength(45);
});

it('finds the next scheduled episode without downloading title details', async () => {
  const h = await setup();
  h.route({ 'GET /tv/episodes/{id}': () => json(200, ['2099-12-01', '2000-01-01', '2099-01-01'].map(date => ({ date: `${date}T00:00:00Z`, description: 'x'.repeat(32000) }))) });
  const out = await exec(h, 'simkl_get_item', { type: 'tv', id: 1, next_episode: true });
  expect(out.results).toMatchObject({ date: '2099-01-01T00:00:00Z' });
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(1024);
  expect(h.ops()).toEqual(['GET /tv/episodes/{id}']);
});

it('returns the title with either image in a single JSON request and never substitutes self for a username', async () => {
  const h = await setup();
  const out = await exec(h, 'simkl_get_profile', { action: 'recent', user_id: 123 });
  expect(out.results).toMatchObject({ title: 'Film', simkl_url: 'https://simkl.com/movies/123/film' });
  for (const [image, path] of [['poster', 'posters/12/123'], ['fanart', 'fanart/12/banner']]) {
    const cover = await exec(h, 'simkl_get_profile', { action: 'recent_cover', user_id: 123, image });
    expect(cover.results).toMatchObject({ title: 'Film', image_url: `https://simkl.net/${path}_0.jpg` });
  }
  for (const c of h.stub.calls) {
    expect(c.url.pathname).toMatch(/\/123$/);
    expect(c.url.searchParams.has('image')).toBe(false);
  }
  await expect(exec(h, 'simkl_get_profile', { action: 'settings', user_id: 123 })).rejects.toThrow(/signed-in/);
  expect(JSON.stringify(await exec(h, 'simkl_get_lists', { action: 'user_lists', username: 'unknown' }))).toMatch(/validation failed/i);
  expect(JSON.stringify(await exec(h, 'simkl_get_profile', { action: 'recent', username: 'unknown' }))).toMatch(/validation failed/i);
  expect(h.ops()).toHaveLength(3);
});
