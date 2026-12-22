import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { required, type ToolDeps } from '../shared';
import { confirmSchema, runWrite, type WriteOptions } from './confirm';
import { itemSchema, needItems, syncBody, WRITE_ANNOTATIONS, writeModelText, writeOutputSchema, type Field, type WritePlan } from './plan';

const STATUS_LABEL = { watching: 'Watching', plantowatch: 'Plan to Watch', hold: 'On Hold', completed: 'Completed', dropped: 'Dropped' } as const;
const IRREVERSIBLE = 'This cannot be undone.';

const updateLibraryInput = z.strictObject({
  action: z
    .enum(['add_to_list', 'add_history', 'remove_history', 'edit_history_dates', 'edit_history_memos', 'set_ratings', 'remove_ratings', 'remove_playback'])
    .describe(
      'add_to_list: put titles in a library status (needs `to`). add_history: log watches (movies, or shows/anime episodes via seasons). ' +
        'remove_history: remove titles (or seasons/episodes) from your library and history. edit_history_dates / edit_history_memos: change dates or memos. ' +
        'set_ratings / remove_ratings: rate 1-10 or clear ratings. remove_playback: delete a saved playback position (needs playback_id from simkl_get_library playback).',
    ),
  items: z.array(itemSchema).max(500).optional().describe('The titles to change (all actions except remove_playback).'),
  to: z.enum(['watching', 'plantowatch', 'hold', 'completed', 'dropped']).optional().describe('add_to_list: the target library status. Movies accept only plantowatch, completed or dropped.'),
  playback_id: z.number().int().positive().optional().describe('remove_playback: the playback entry ID.'),
});
type UpdateLibraryInput = z.infer<typeof updateLibraryInput>;

export function updateLibraryPlan(input: UpdateLibraryInput): WritePlan {
  switch (input.action) {
    case 'add_to_list': {
      const fields: Field[] = ['title', 'year'];
      const items = needItems(input, fields);
      const to = required(input.to, 'to', input.action);
      // Simkl silently rewrites a movie's "watching" to "completed"; refuse instead of confirming a status that won't be stored.
      if ((to === 'watching' || to === 'hold') && items.some(i => i.type === 'movie'))
        throw new Error(`Movies can't be "${to}" on Simkl (a movie is either planned, completed or dropped). Use plantowatch, completed or dropped for movies.`);
      const consequences = [`Titles already in your library move to ${STATUS_LABEL[to]}.`];
      if (to === 'completed' && items.some(i => i.type !== 'movie'))
        consequences.push('Shows that are still airing or not yet released are stored as Watching or Plan to Watch instead.');
      if (to === 'completed') consequences.push('Marking as Completed also adds them to your watch history.');
      return {
        call: { key: 'POST /sync/add-to-list', body: syncBody(items, fields, { to }), batched: true },
        targetStatus: to,
        summary: `Add {titles} to your Simkl library as ${STATUS_LABEL[to]}`,
        items,
        consequences,
      };
    }
    case 'add_history': {
      const fields: Field[] = ['title', 'year', 'watched_at', 'seasons'];
      const items = needItems(input, fields);
      return {
        call: { key: 'POST /sync/history', body: syncBody(items, fields), batched: true },
        summary: 'Log {titles} as watched in your Simkl history',
        items,
        consequences: [
          'Titles not yet in your library are added to it.',
          'Anything already in your watch history stays as it is; this does not log a rewatch.',
        ],
      };
    }
    case 'remove_history': {
      const fields: Field[] = ['title', 'year', 'seasons'];
      const items = needItems(input, fields);
      const scoped = items.some(i => i.seasons?.length);
      if (scoped && items.some(i => !i.seasons)) throw new Error('Remove whole titles separately from selected seasons or episodes.');
      return {
        call: { key: 'POST /sync/history/remove', body: syncBody(items, fields), batched: true },
        summary: scoped ? 'Remove selected watch history for {titles}' : 'Remove {titles} from your Simkl library and watch history',
        items,
        consequences: [
          ...(scoped ? ['Removing selected episodes keeps the show in your library.'] : []),
          ...(items.some(i => !i.seasons?.length) ? ['Removing a title from your library also deletes its rating.'] : []),
          IRREVERSIBLE,
        ],
      };
    }
    case 'edit_history_dates': {
      const fields: Field[] = ['title', 'year', 'added_at', 'watched_at', 'seasons'];
      const items = needItems(input, fields);
      for (const item of items) {
        if (item.type !== 'movie' && item.watched_at) throw new Error('Correct show and anime watch dates on individual episodes.');
        if (item.seasons?.some(s => !s.episodes?.length || s.episodes.some(e => !e.watched_at)))
          throw new Error('Provide a watched_at timestamp for every selected episode.');
        const dates = [item.added_at, item.watched_at, ...(item.seasons ?? []).flatMap(s => s.episodes?.map(e => e.watched_at) ?? [])];
        if (!dates.some(Boolean)) throw new Error('Provide an added_at or watched_at timestamp for each date correction.');
        if (dates.some(d => d && Date.parse(d) > Date.now())) throw new Error('Date corrections cannot be in the future.');
      }
      return {
        call: { key: 'POST /sync/history/edit-dates', body: syncBody(items, fields), batched: true },
        summary: 'Change the added/watched dates for {titles}',
        items,
        consequences: ['The current dates are overwritten.'],
      };
    }
    case 'edit_history_memos': {
      const fields: Field[] = ['title', 'year', 'memo'];
      const items = needItems(input, fields);
      for (const item of items) if (item.memo === undefined) throw new Error('Every item needs "memo" for action "edit_history_memos".');
      return {
        call: { key: 'POST /sync/history/edit-memos', body: syncBody(items, fields), batched: true },
        summary: 'Change the memos for {titles}',
        items,
        consequences: ['The current memos are overwritten (an empty memo clears it).'],
      };
    }
    case 'set_ratings': {
      const fields: Field[] = ['rating'];
      const items = needItems(input, fields);
      for (const item of items) if (item.rating === undefined) throw new Error('Every item needs "rating" (1-10) for action "set_ratings".');
      return {
        call: { key: 'POST /sync/ratings', body: syncBody(items, fields), batched: true },
        summary: 'Rate {titles} on Simkl',
        items,
        consequences: [
          'Any existing rating is replaced. Rating a planned movie can move it to Completed (watched). Clearing the rating does not restore Plan to Watch.',
          'Titles not yet in your library are added to it (released movies as Completed, others by airing status).',
        ],
      };
    }
    case 'remove_ratings': {
      const fields: Field[] = ['title', 'year'];
      const items = needItems(input, fields);
      return {
        call: { key: 'POST /sync/ratings/remove', body: syncBody(items, fields), batched: true },
        summary: 'Delete your Simkl ratings for {titles}',
        items,
        consequences: ['Clearing a rating does not undo watched status.', IRREVERSIBLE],
      };
    }
    case 'remove_playback': {
      const id = required(input.playback_id, 'playback_id', input.action);
      return {
        call: { key: 'DELETE /sync/playback/{id}', params: { id } },
        summary: 'Delete a saved Simkl playback position',
        items: [],
        target: `Playback entry ${id}`,
        consequences: ['Resuming from that position will no longer be possible.', IRREVERSIBLE],
      };
    }
  }
}

export function updateLibraryTool(deps: ToolDeps, opts: WriteOptions) {
  return createTool({
    id: 'simkl_update_library',
    title: 'Update Simkl library',
    description:
      'Change the signed-in user\'s Simkl library: statuses, watch history, dates, memos, ratings and playback positions. ' +
      'For a past watch, resolve the requested local date and timezone first and include watched_at with offset in add_history (otherwise Simkl uses now). Ask if ambiguous. Use edit_history_dates only for existing watches. ' +
      'Skip known duplicates. Use Simkl’s returned counts. Do not fetch again to verify success unless the user asks or the outcome is uncertain. ' +
      (opts.approvals ? 'The user confirms each change in a form before anything is sent to Simkl.' : 'Changes are applied immediately.'),
    inputSchema: updateLibraryInput,
    outputSchema: writeOutputSchema,
    resumeSchema: confirmSchema,
    mcp: { annotations: { ...WRITE_ANNOTATIONS, title: 'Update Simkl library' } },
    toModelOutput: writeModelText,
    execute: async (input, context) => runWrite(deps, opts, 'simkl_update_library', input, context, updateLibraryPlan(input)),
  });
}
