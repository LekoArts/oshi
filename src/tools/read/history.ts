import { recordQuery } from '../../server/metrics';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { simklUrl } from '../../simkl/links';
import { isObj, paginate, READ_ANNOTATIONS, readOutputSchema, readResult, refreshInput, syncedAt, toModelText, userCaller, type Json, type ToolDeps } from '../shared';
import { localDay, shiftDay, timezone } from './dates';

const inputSchema = z.strictObject({
  timezone: timezone.describe('User’s IANA timezone. Ask if unknown; do not assume UTC.'),
  period: z.enum(['today', 'yesterday', 'last_7_days', 'last_month', 'all']).optional().describe('Defaults to today. For exact dates use from/to instead.'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional().describe('Inclusive; defaults to from.'),
  type: z.enum(['movies', 'tv', 'anime']).optional(),
  id: z.number().int().positive().optional(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  refresh: refreshInput,
});

export function historyTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_get_watch_history', title: 'Check viewing history',
    description: 'For what the user watched today, yesterday or over a date range, call once without type to include movies, TV and anime together. Set refresh only for an explicit recheck. Newest first. Recorded episode dates and latest title watches only; not a complete rewatch log. Do not reconstruct history from library pages, playback or item details.',
    inputSchema, outputSchema: readOutputSchema, mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Check viewing history' } },
    toModelOutput: toModelText,
    execute: async (input, context) => readResult(deps, undefined, async () => {
      recordQuery(context?.tracingContext?.currentSpan, input);
      const day = localDay(input.timezone);
      const today = day((deps.now ?? Date.now)());
      if ((input.period && input.from) || (input.to && (!input.from || input.to < input.from))) throw new Error('Use a period or an inclusive from/to range in order.');
      let from = input.from ?? today;
      let to = input.to ?? from;
      switch (input.period) {
        case 'yesterday': from = to = shiftDay(today, -1); break;
        case 'last_7_days': from = shiftDay(today, -6); break;
        case 'last_month': to = shiftDay(today.slice(0, 8) + '01', -1); from = to.slice(0, 8) + '01'; break;
        case 'all': from = '0001-01-01'; break;
      }
      const user = await userCaller(deps, context);
      const sync = await deps.library.sync(user.simklUserId, user.call, { tracingContext: context?.tracingContext, episodeDates: input.type !== 'movies', maxAgeMs: input.refresh ? 0 : undefined });
      const rows = await deps.library.items(user.simklUserId, { type: input.type === 'tv' ? 'shows' : input.type, id: input.id });
      const watches: (Json & { watched_at: string })[] = [];
      for (const { item, type, simkl_id } of rows) {
        const media = item.movie ?? item.show ?? item.anime;
        const section = type === 'shows' ? 'tv' : type;
        const title = isObj(media) && typeof media.title === 'string' ? media.title : `Simkl #${simkl_id}`;
        const add = (value: unknown, episode?: Json) => {
          if (typeof value !== 'string' || value.startsWith('1970-01-01') || !/T.*(Z|[+-]\d\d:\d\d)$/.test(value)) return;
          const time = Date.parse(value);
          if (!Number.isFinite(time)) return;
          const date = day(time);
          if (date < from || date > to) return;
          watches.push({ title, type: section, simkl_id, simkl_url: simklUrl(section, { simkl_id }), date, watched_at: new Date(time).toISOString(),
            ...(episode ? { episode } : { latest_title_watch: true }) });
        };
        const before = watches.length;
        if (Array.isArray(item.seasons)) for (const season of item.seasons) {
          if (!isObj(season) || !Array.isArray(season.episodes)) continue;
          for (const ep of season.episodes) if (isObj(ep)) add(ep.watched_at, { season: season.number, episode: ep.number });
        }
        const latest = item.last_watched_at;
        if (typeof latest === 'string' && !watches.slice(before).some(w => Date.parse(w.watched_at) === Date.parse(latest))) add(latest);
      }
      watches.sort((a, b) => b.watched_at.localeCompare(a.watched_at));
      const page = paginate(watches, input.page ?? 1, input.limit ?? 50);
      return { action: 'watch_history', heading: `${watches.length} records · ${input.period === 'all' ? 'all dates' : from === to ? from : `${from} to ${to}`} (${input.timezone}). Recorded episodes or latest title watches only; missing dates and repeat viewings may be absent.`,
        results: page.page, next_page: page.next_page, stale: sync.stale, ...syncedAt(sync.syncedAt) };
    }),
  });
}
