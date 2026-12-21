import type { RequestContext } from '@mastra/core/request-context';
import { defineEvent } from '@mastra/mcp';
import { z } from 'zod';
import { LibraryLoadingError, type SyncRequest } from '../simkl/library-sync';
import { userCaller, isObj, type Json, type ToolDeps } from '../tools/shared';
import { parseCursor, type EventLog, type Occurrence } from './log';

export const LIBRARY_CHANGED = 'simkl.library.changed';
/** Event sources refresh at most every 15 minutes while the user is active. */
export const ACTIVITIES_INTERVAL_MS = 15 * 60 * 1000;
/** A source that never refreshed successfully returns no cursor yet; poll again soon. */
export const UNINITIALIZED_POLL_MS = 5000;
/** A user who used a tool within this window is active; events then refresh at their normal interval. */
const ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;
/** An idle user's sources are refreshed at most once a day (api-rules §7, guides/sync "When to actually run sync"). */
export const IDLE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The refresh interval for a source: its own while the user is active, once a day while idle. */
export async function cadence(deps: EventDeps, simklUserId: number, activeMs: number): Promise<number> {
  const last = await deps.library.lastActive(simklUserId);
  return (deps.now?.() ?? Date.now()) - last < ACTIVE_WINDOW_MS ? activeMs : IDLE_INTERVAL_MS;
}

export interface EventDeps extends ToolDeps {
  log: EventLog;
  onError?: (where: string, err: unknown) => void;
}

/** The caller's grant and Simkl user, from the authenticated request only (never from subscription arguments). */
export function callerOf(deps: EventDeps, requestContext: RequestContext) {
  return userCaller(deps, { mcp: { extra: { authInfo: requestContext.get('authInfo') } } }, { activity: false });
}

/** The caller must hold an active grant. */
export async function authorizeCaller(deps: EventDeps, requestContext: RequestContext): Promise<boolean> {
  const authInfo = requestContext.get('authInfo') as { extra?: { user?: { grantId?: string } } } | undefined;
  const grantId = authInfo?.extra?.user?.grantId;
  if (!grantId) return false;
  try {
    await deps.sessions.get(grantId);
    return true;
  } catch {
    return false;
  }
}

const TYPES = [
  ['movies', 'movies'],
  ['tv_shows', 'tv'],
  ['anime', 'anime'],
] as const;
type Changed = 'watchlist' | 'removed' | 'ratings' | 'playback';
const CATEGORY: Record<string, Changed> = { rated_at: 'ratings', playback: 'playback', removed_from_list: 'removed' };

/** One occurrence per library type whose /sync/activities timestamps moved since the previous watermark. */
function diffActivities(simklUserId: number, prev: Json, next: Json): Occurrence[] {
  const out: Occurrence[] = [];
  for (const [key, type] of TYPES) {
    const before = isObj(prev[key]) ? (prev[key] as Json) : {};
    const after = isObj(next[key]) ? (next[key] as Json) : {};
    const moved: string[] = [];
    const changed = new Set<Changed>();
    for (const [field, value] of Object.entries(after)) {
      if (typeof value !== 'string' || value === before[field]) continue;
      moved.push(value);
      if (field !== 'all') changed.add(CATEGORY[field] ?? 'watchlist');
    }
    if (!moved.length) continue;
    if (!changed.size) changed.add('watchlist');
    const at = moved.sort().at(-1)!;
    out.push({
      eventName: LIBRARY_CHANGED,
      eventId: `library:${simklUserId}:${type}:${at}`,
      data: { type, changed: [...changed].sort(), at },
    });
  }
  return out;
}

/**
 * The shared per-user `activities` refresh: brings the library snapshot up to date through the shared 15-minute
 * freshness window (no extra /sync/activities call if a tool or write-invalidated sync just confirmed it) and
 * turns moved activity timestamps into library-change occurrences. The first refresh only records the baseline.
 */
export async function ingestActivities(deps: EventDeps, simklUserId: number, request: SyncRequest) {
  const interval = await cadence(deps, simklUserId, ACTIVITIES_INTERVAL_MS);
  return deps.log.ingest(simklUserId, 'activities', interval, async prev => {
    await deps.library.sync(simklUserId, request);
    const activities = await deps.library.activities(simklUserId);
    if (!activities) throw new LibraryLoadingError();
    const occurrences = prev === null ? [] : diffActivities(simklUserId, JSON.parse(prev) as Json, activities);
    return { value: JSON.stringify(activities), occurrences };
  });
}

const libraryPayload = z.object({
  type: z.enum(['movies', 'tv', 'anime']),
  changed: z.array(z.enum(['watchlist', 'removed', 'ratings', 'playback'])),
  at: z.string(),
});

export function libraryChangedEvent(deps: EventDeps) {
  return defineEvent({
    description:
      "The signed-in user's Simkl library changed (watchlist status, removals, ratings or playback), per media type. " +
      'Checked at most every 15 minutes while the user is active (used a tool in the last 2 hours), otherwise once a day; a null cursor starts from now.',
    inputSchema: z.object({}),
    payloadSchema: libraryPayload,
    authorize: ({ requestContext }) => authorizeCaller(deps, requestContext),
    poll: async ({ cursor, maxEvents, maxAgeMs, requestContext }) => {
      const user = await callerOf(deps, requestContext);
      const uid = user.simklUserId;
      // Start from now: resolved before ingesting, so whatever this poll's refresh finds is delivered.
      const start =
        cursor === null
          ? Math.max(await deps.log.maxSeq(uid, LIBRARY_CHANGED), await deps.log.deletedThrough(uid, LIBRARY_CHANGED), 0)
          : parseCursor(cursor);
      try {
        await ingestActivities(deps, uid, user.call);
      } catch (err) {
        deps.onError?.(`${LIBRARY_CHANGED} refresh`, err);
      }
      if (cursor === null && (await deps.log.sourceValue(uid, 'activities')) === null) {
        return { events: [], cursor: null, nextPollMs: UNINITIALIZED_POLL_MS };
      }
      const r = await deps.log.read({ simklUserId: uid, eventName: LIBRARY_CHANGED, cursor: start, maxEvents, maxAgeMs });
      return {
        events: r.events as { eventId: string; data: z.infer<typeof libraryPayload>; timestamp: Date }[],
        cursor: String(r.cursor),
        nextPollMs: await cadence(deps, uid, ACTIVITIES_INTERVAL_MS),
        ...(r.hasMore ? { hasMore: true } : {}),
        ...(r.truncated ? { truncated: true } : {}),
      };
    },
  });
}
