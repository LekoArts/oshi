import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { required, type ToolDeps } from '../shared';
import { confirmSchema, runWrite, type WriteOptions } from './confirm';
import { itemSchema, needItems, syncBody, WRITE_ANNOTATIONS, writeModelText, writeOutputSchema, type Field, type WritePlan } from './plan';

const manageListsInput = z.object({
  action: z
    .enum(['create', 'update', 'delete', 'add_items', 'remove_items', 'add_favorites', 'remove_favorites'])
    .describe(
      'create: a new custom list (needs name). update: rename or change a list (needs list_id). delete: delete a list (needs list_id). ' +
        'add_items / remove_items: change a list\'s titles (needs list_id and items). add_favorites / remove_favorites: change your favorites.',
    ),
  list_id: z.number().int().positive().optional().describe('The numeric list ID (from simkl_get_lists).'),
  name: z.string().min(1).max(255).optional().describe('create / update: the list name.'),
  media_type: z.enum(['movies', 'tv', 'anime']).optional().describe('create / update: what the list holds.'),
  privacy: z.enum(['public', 'unlisted', 'private']).optional().describe('create / update: who can see the list.'),
  note: z.string().max(2000).optional().describe('create / update: the list description.'),
  items: z.array(itemSchema).max(500).optional().describe('add_items / remove_items / add_favorites / remove_favorites: the titles.'),
});
type ManageListsInput = z.infer<typeof manageListsInput>;

function listFields(input: ManageListsInput) {
  const out: Record<string, string> = {};
  for (const k of ['name', 'media_type', 'privacy', 'note'] as const) if (input[k] !== undefined) out[k] = input[k];
  return out;
}

function manageListsPlan(input: ManageListsInput): WritePlan {
  switch (input.action) {
    case 'create': {
      required(input.name, 'name', input.action);
      const fields = listFields(input);
      return {
        call: { key: 'POST /lists', body: fields },
        summary: 'Create a new Simkl list',
        items: [],
        target: Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(', '),
        consequences: ['Each confirmation creates one list; asking again would create another.'],
      };
    }
    case 'update': {
      const id = required(input.list_id, 'list_id', input.action);
      const fields = listFields(input);
      if (!Object.keys(fields).length) throw new Error('Give at least one of name, media_type, privacy or note to update.');
      return {
        call: { key: 'POST /lists/{id}', params: { id }, body: fields },
        summary: 'Change {list}',
        items: [],
        target: `Set ${Object.entries(fields)
          .map(([k, v]) => `${k} = "${v}"`)
          .join(', ')}`,
        consequences: ['The current values are overwritten.'],
      };
    }
    case 'delete': {
      const id = required(input.list_id, 'list_id', input.action);
      return {
        call: { key: 'DELETE /lists/{id}', params: { id } },
        summary: 'Delete {list}',
        items: [],
        consequences: ['The list and its entries are deleted for everyone who follows it.', 'This cannot be undone.'],
      };
    }
    case 'add_items':
    case 'remove_items': {
      const id = required(input.list_id, 'list_id', input.action);
      const fields: Field[] = ['title', 'year'];
      const items = needItems(input, fields);
      const add = input.action === 'add_items';
      return {
        call: { key: add ? 'POST /lists/{id}/items' : 'POST /lists/{id}/items/remove', params: { id }, body: syncBody(items, fields), batched: true },
        summary: add ? 'Add {titles} to {list}' : 'Remove {titles} from {list}',
        items,
        consequences: [add ? (items.length === 1 ? 'If it’s already on the list, nothing will change.' : 'Existing titles keep their position.') : 'Their position and notes on the list are lost.'],
      };
    }
    case 'add_favorites':
    case 'remove_favorites': {
      const fields: Field[] = ['title', 'year'];
      const items = needItems(input, fields);
      const add = input.action === 'add_favorites';
      return {
        call: { key: add ? 'POST /lists/favorites' : 'POST /lists/favorites/remove', body: syncBody(items, fields), batched: true },
        summary: add ? 'Add {titles} to your Simkl favorites' : 'Remove {titles} from your Simkl favorites',
        items,
        consequences: [add ? 'Your favorites are visible on your Simkl profile.' : 'Their position in your favorites is lost.'],
      };
    }
  }
}

export function manageListsTool(deps: ToolDeps, opts: WriteOptions) {
  return createTool({
    id: 'simkl_manage_lists',
    title: 'Manage Simkl lists',
    description:
      'Create, change and delete the signed-in user\'s Simkl custom lists and favorites. ' +
      'Do not retry premium_only refusals. Check known membership before adding; skip existing entries. ' +
      'Use Simkl’s returned counts. Do not fetch again to verify success unless the user asks or the outcome is uncertain. ' +
      (opts.approvals ? 'The user confirms each change in a form before anything is sent to Simkl.' : 'Changes are applied immediately.'),
    inputSchema: manageListsInput,
    outputSchema: writeOutputSchema,
    resumeSchema: confirmSchema,
    mcp: { annotations: { ...WRITE_ANNOTATIONS, title: 'Manage Simkl lists' } },
    toModelOutput: writeModelText,
    execute: async (input, context) => runWrite(deps, opts, 'simkl_manage_lists', input, context, manageListsPlan(input)),
  });
}
