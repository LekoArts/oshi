import type { Client } from '@libsql/client';
import { RequestContext } from '@mastra/core/request-context';
import type { GrantPrincipal } from '../../src/auth/server';
import { migrate, openDb } from '../../src/auth/store';
import { episodeAiringEvent } from '../../src/events/episode-airing';
import { libraryChangedEvent, type EventDeps } from '../../src/events/library-changed';
import { EventLog } from '../../src/events/log';
import type { EndpointKey } from '../../src/simkl/endpoints';
import { LibrarySync } from '../../src/simkl/library-sync';
import { json, stubFetch, type Call } from '../simkl/helpers';
import { operationOf } from '../tools/read/harness';
import { createSimklServer } from '../../src/server/servers';
import { Approvals } from '../../src/tools/write/confirm';
import { tempDbUrl } from '../helpers/temp-db';
import { insertGrant, simklDeps } from '../helpers/simkl-deps';

export const USER = 4242;
export const OTHER = 5151;
export const T0 = Date.parse('2026-12-20T12:00:00Z');
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export const principal = (grantId = 'g1', simklUserId = USER): GrantPrincipal => ({
  id: grantId,
  grantId,
  simklUserId,
  scope: 'simkl.read',
  resource: 'http://localhost:4111/api/mcp/simkl/mcp',
  clientId: 'c1',
});

type Json = Record<string, any>;
const media = (kind: 'movie' | 'show' | 'anime', id: number) => ({ title: `${kind} ${id}`, ids: { simkl: id, slug: `${kind}-${id}` } });

/** Mutable upstream state of one Simkl user, served by the stub. */
export class Upstream {
  activities: Json = { all: 'A0', tv_shows: { all: 'S0' }, movies: { all: 'M0', plantowatch: 'M0' }, anime: { all: 'N0' } };
  library: { shows: Json[]; movies: Json[]; anime: Json[] } = { shows: [], movies: [], anime: [] };
  calendar: { tv: Json[]; anime: Json[] } = { tv: [], anime: [] };
  /** Bumps a type's activity timestamps (and `all`), as a change on simkl.com would. */
  touch(key: 'movies' | 'tv_shows' | 'anime', fields: string[], at: string) {
    for (const f of [...fields, 'all']) this.activities[key][f] = at;
    this.activities.all = at;
  }
  watch(kind: 'show' | 'anime', id: number) {
    const list = kind === 'show' ? this.library.shows : this.library.anime;
    list.push({ [kind]: media(kind, id), status: 'watching' });
  }
  airing(kind: 'tv' | 'anime', id: number, at: number, season: number, episode: number) {
    this.calendar[kind].push({ simkl_id: id, date: new Date(at).toISOString(), episode: { season, episode, url: `https://simkl.com/tv/${id}/s/season-${season}/episode-${episode}/` }, title: `show ${id}` });
  }
}

export type Override = (op: EndpointKey, c: Call) => Response | undefined | Promise<Response | undefined>;

export async function setup(opts: { instances?: number } = {}) {
  const url = tempDbUrl();
  const clock = { t: T0 };
  const users = new Map<number, Upstream>([
    [USER, new Upstream()],
    [OTHER, new Upstream()],
  ]);
  let override: Override | undefined;
  const stub = stubFetch(async c => {
    const op = operationOf(c);
    const forced = await override?.(op, c);
    if (forced) return forced;
    const auth = new Headers(c.init.headers).get('authorization') ?? '';
    const grant = auth.replace(/^Bearer access-/, '');
    const up = users.get(grant === 'g2' ? OTHER : USER)!;
    switch (op) {
      case 'GET /sync/activities':
        return json(200, up.activities);
      case 'GET /sync/all-items/{type}/{status}': {
        const type = c.url.pathname.split('/')[3] as 'shows' | 'movies' | 'anime' | undefined;
        return json(200, type ? { [type]: up.library[type] } : up.library);
      }
      case 'GET /sync/ratings/{type}/{rating}':
        return json(200, {});
      case 'GET /calendar/v2/{type}.json': {
        const kind = c.url.pathname.endsWith('/anime.json') ? 'anime' : 'tv';
        // Both users share the public CDN file: merge.
        const all = [...users.values()].flatMap(u => u.calendar[kind]);
        return json(200, { calendar: all.map(({ title, ...rest }) => rest), metadata: Object.fromEntries(all.map(e => [String(e.simkl_id), { title: e.title, ids: { simkl_id: e.simkl_id, slug: `show-${e.simkl_id}` } }])) });
      }
      default:
        throw new Error(`unexpected upstream call ${op}`);
    }
  });

  // Users count as active (a tool used just now) unless a test sets `activity.idle`.
  const activity = { idle: false };
  const dbs: Client[] = [];
  const instances: { db: Client; deps: EventDeps; library: ReturnType<typeof libraryChangedEvent>; airing: ReturnType<typeof episodeAiringEvent> }[] = [];
  const errors: unknown[] = [];
  for (let i = 0; i < (opts.instances ?? 1); i++) {
    const db = openDb(url);
    dbs.push(db);
    if (i === 0) await migrate(db);
    const { client, sessions, lists } = simklDeps(db, stub.fetch);
    const deps: EventDeps = {
      client,
      sessions,
      // Shares the test clock, so freshness windows follow simulated time (a wait advances it).
      lists, library: new LibrarySync({ db, now: () => clock.t, sleep: async ms => void (clock.t += ms) }),
      log: new EventLog({ db, now: () => clock.t }),
      now: () => clock.t,
      onError: (_w, err) => errors.push(err),
    };
    deps.library.lastActive = async () => (activity.idle ? 0 : clock.t);
    instances.push({ db, deps, library: libraryChangedEvent(deps), airing: episodeAiringEvent(deps) });
  }
  const db = dbs[0]!;
  for (const [grantId, uid] of [
    ['g1', USER],
    ['g2', OTHER],
  ] as const) {
    await insertGrant(db, { id: grantId, simklUserId: uid, resource: principal().resource, scope: 'simkl.read' });
  }

  const requestContext = (p: GrantPrincipal | null) => {
    const rc = new RequestContext();
    if (p) rc.set('authInfo', { token: '', clientId: p.clientId, scopes: [p.scope], extra: { user: p, sub: p.grantId } });
    return rc;
  };

  type PollArgs = { cursor?: string | null; maxEvents?: number; maxAgeMs?: number; instance?: number; grant?: GrantPrincipal };
  const pollWith = (which: 'library' | 'airing') => (a: PollArgs = {}): Promise<unknown> =>
    instances[a.instance ?? 0]![which].poll!({
      arguments: {},
      cursor: a.cursor === undefined ? null : a.cursor,
      maxEvents: a.maxEvents ?? 100,
      maxAgeMs: a.maxAgeMs,
      requestContext: requestContext(a.grant ?? principal()),
      signal: new AbortController().signal,
    });

  /** A fresh read-mode MCPServer over instance `i`'s deps; polls go through its events/poll code path (incl. authorize). */
  const server = (i = 0) => {
    const s = createSimklServer('read', { ...instances[i]!.deps, approvals: new Approvals({ db: dbs[i]! }), requestStateKey: 'k'.repeat(32) });
    const inspector = s.getEventsInspector()!;
    return {
      server: s,
      poll: (name: string, cursor: string | null, grant: GrantPrincipal | null = principal(), maxEvents?: number) =>
        inspector.poll(name, { arguments: {}, cursor, ...(maxEvents ? { maxEvents } : {}) }, { requestContext: requestContext(grant) }),
    };
  };

  return {
    activity,
    db,
    dbs,
    server,
    clock,
    stub,
    errors,
    instances,
    up: users.get(USER)!,
    other: users.get(OTHER)!,
    requestContext,
    override: (o: Override | undefined) => void (override = o),
    ops: () => stub.calls.map(operationOf),
    reset: () => void stub.calls.splice(0),
    pollLibrary: pollWith('library'),
    pollAiring: pollWith('airing'),
    close: () => dbs.forEach(d => d.close()),
  };
}

export type Harness = Awaited<ReturnType<typeof setup>>;
