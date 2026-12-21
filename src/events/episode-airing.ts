import { defineEvent } from '@mastra/mcp';
import { z } from 'zod';
import { fetchCalendar } from '../simkl/cdn';
import { LibraryLoadingError, type SyncRequest } from '../simkl/library-sync';
import { simklUrl, type Section } from '../simkl/links';
import { clean, isObj, type Json } from '../tools/shared';
import { entrySimklId, flatten } from '../tools/read/calendar';
import { parseCursor, type Occurrence } from './log';
import { ACTIVITIES_INTERVAL_MS, authorizeCaller, cadence, callerOf, ingestActivities, UNINITIALIZED_POLL_MS, type EventDeps } from './library-changed';

export const EPISODE_AIRING = 'simkl.episode.airing';
/** Same 15-minute active cadence as every event source. */
const AIRING_INTERVAL_MS = ACTIVITIES_INTERVAL_MS;
const AIRING_WINDOW_MS = 24 * 60 * 60 * 1000;

const SOURCES = [
  { library: 'shows', calendar: 'tv', section: 'tv' },
  { library: 'anime', calendar: 'anime', section: 'anime' },
] as const;

const airingPayload = z.object({
  show: z.object({ title: z.string(), simkl_url: z.string().optional() }),
  season: z.number(),
  episode: z.number(),
  airs_at: z.string(),
  simkl_url: z.string().optional(),
});
type AiringData = z.infer<typeof airingPayload>;

const simklHref = (v: unknown) => (typeof v === 'string' && v.startsWith('https://simkl.com/') ? v : undefined);

/**
 * Episodes of shows/anime the user is watching that air within the next 24 hours, from the CDN rolling calendars
 * (no auth, no quota). The "watching" set comes from the library snapshot, kept current by running the shared
 * `activities` refresh (itself cadence-gated and within the shared freshness window, so usually no upstream call);
 * if that refresh fails, an existing snapshot is still used.
 */
async function computeAiring(deps: EventDeps, simklUserId: number, request: SyncRequest, now: number): Promise<Occurrence[]> {
  try {
    await ingestActivities(deps, simklUserId, request);
  } catch (err) {
    if (!(await deps.library.activities(simklUserId))) throw err;
    deps.onError?.(`${EPISODE_AIRING} library refresh`, err);
  }
  if (!(await deps.library.activities(simklUserId))) throw new LibraryLoadingError();
  const rows = (await deps.library.items(simklUserId)).filter(r => r.status === 'watching');
  const out: Occurrence[] = [];
  for (const src of SOURCES) {
    const watching = new Map(rows.filter(r => r.type === src.library).map(r => [r.simkl_id, r.item]));
    if (!watching.size) continue;
    const entries = flatten(await fetchCalendar(deps.client, { type: src.calendar, version: 'v2' }));
    for (const e of entries) {
      const id = entrySimklId(e);
      if (id === undefined || !watching.has(id)) continue;
      const airs = Date.parse(String(e.date));
      if (!Number.isFinite(airs) || airs < now || airs >= now + AIRING_WINDOW_MS) continue;
      const ep = isObj(e.episode) ? e.episode : {};
      const season = Number.isInteger(ep.season) ? Number(ep.season) : 0;
      const episode = Number(ep.episode);
      if (!Number.isInteger(episode)) continue;
      const libItem = watching.get(id) as Json;
      const libShow = isObj(libItem.show) ? libItem.show : isObj(libItem.anime) ? libItem.anime : {};
      const ids = (isObj(e.ids) ? e.ids : { simkl_id: id }) as Json;
      const showUrl = simklUrl(src.section as Section, ids);
      const episodeUrl = simklHref(ep.url) ?? showUrl;
      const data: AiringData = {
        show: { title: clean(e.title ?? libShow.title) || `#${id}`, ...(showUrl ? { simkl_url: showUrl } : {}) },
        season,
        episode,
        airs_at: new Date(airs).toISOString(),
        ...(episodeUrl ? { simkl_url: episodeUrl } : {}),
      };
      out.push({ eventName: EPISODE_AIRING, eventId: `airing:${simklUserId}:${id}:${season}:${episode}`, data });
    }
  }
  return out;
}

export function episodeAiringEvent(deps: EventDeps) {
  const now = deps.now ?? Date.now;
  return defineEvent({
    description:
      'An episode of a show or anime the signed-in user is watching airs within the next 24 hours. ' +
      'A null cursor first delivers the episodes already in that window, then only newly entering ones.',
    inputSchema: z.object({}),
    payloadSchema: airingPayload,
    authorize: ({ requestContext }) => authorizeCaller(deps, requestContext),
    poll: async ({ cursor, maxEvents, maxAgeMs, requestContext }) => {
      const user = await callerOf(deps, requestContext);
      const uid = user.simklUserId;
      try {
        await deps.log.ingest(uid, 'airing', await cadence(deps, uid, AIRING_INTERVAL_MS), async () => {
          const at = now();
          return { value: String(at), occurrences: await computeAiring(deps, uid, user.call, at) };
        });
      } catch (err) {
        deps.onError?.(`${EPISODE_AIRING} refresh`, err);
      }
      if (cursor === null && (await deps.log.sourceValue(uid, 'airing')) === null) {
        return { events: [], cursor: null, nextPollMs: UNINITIALIZED_POLL_MS };
      }
      // Resolved after ingesting: a new subscriber gets the retained episodes that haven't aired yet.
      const start = cursor === null ? Math.max(await deps.log.deletedThrough(uid, EPISODE_AIRING), 0) : parseCursor(cursor);
      const r = await deps.log.read({
        simklUserId: uid,
        eventName: EPISODE_AIRING,
        cursor: start,
        maxEvents,
        maxAgeMs,
        keep: (data, t) => Date.parse(String(data.airs_at)) >= t,
      });
      return {
        events: r.events as { eventId: string; data: AiringData; timestamp: Date }[],
        cursor: String(r.cursor),
        nextPollMs: await cadence(deps, uid, AIRING_INTERVAL_MS),
        ...(r.hasMore ? { hasMore: true } : {}),
        ...(r.truncated ? { truncated: true } : {}),
      };
    },
  });
}
