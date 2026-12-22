import { recordQuery } from '../../server/metrics';
import { CUSTOM_LIST_URI } from '../../apps/resources';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { RedirectResult } from '../../simkl/client';
import { SIMKL_WEB_BASE } from '../../simkl/client';
import { isObj, syncedAt, readResult, detailInput, nextPageFromBody, READ_ANNOTATIONS, readOutputSchema, required, toModelText, userCaller, withLinks, type ReadOutput, type ToolDeps } from '../shared';

const listsInput = z.strictObject({
  detail: detailInput,
  refresh: z.boolean().optional().describe('Refresh this page now instead of using the 15-minute list cache.'),
  action: z.enum(['user_lists', 'list']).describe("user_lists: a user's custom lists (default: the signed-in user's). list: the items of one list."),
  user_id: z.number().int().positive().optional().describe("user_lists: whose lists (numeric Simkl user ID only, ask if unknown; never substitute self for a friend; default: the signed-in user)."),
  list_id: z.number().int().positive().optional().describe('list: the numeric list ID (from user_lists).'),
  sort: z.string().max(30).optional().describe('Sort: updated|created|name|likes|followers|items|popularity (user_lists), or a list sort.'),
  direction: z.enum(['asc', 'desc']).optional(),
  followed: z.boolean().optional().describe('user_lists: lists the user follows instead of owns.'),
  collaborants: z.boolean().optional().describe('user_lists: lists the user collaborates on.'),
  page: z.number().int().min(1).optional().describe('Page number (from next_page).'),
  limit: z.number().int().min(1).max(100).optional(),
});

export function listsTool(deps: ToolDeps, show = false) {
  return createTool({
    id: show ? 'simkl_show_list' : 'simkl_get_lists',
    title: show ? 'Show Simkl custom list view' : 'Look up custom lists',
    description: show ? 'Open the interactive custom list view only when explicitly requested. Never use for research or ordinary questions.' : "Read Simkl custom lists: a user's lists, or the items in one list (each with its simkl_url).",
    inputSchema: listsInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: show ? 'Show Simkl custom list view' : 'Look up custom lists' }, _meta: show ? { ui: { resourceUri: CUSTOM_LIST_URI } } : undefined },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        const user = await userCaller(deps, context);
        const directory = input.action === 'user_lists';
        const id = directory ? 0 : required(input.list_id, 'list_id', input.action);
        const userId = input.user_id ?? user.simklUserId;
        const paging = { page: input.page ?? 1, limit: input.limit ?? 50, sort: input.sort ?? (directory ? 'updated' : undefined), direction: input.direction };
        const params = directory
          ? { ...paging, userId, followed: input.followed ? 'true' : undefined, collaborants: input.collaborants ? 'true' : undefined }
          : { ...paging, id, extended: 'full' };
        const endpoint = directory ? 'GET /lists/user/{userId}' : 'GET /lists/{id}';
        const { body, syncedAt: time } = await deps.lists.read(user.simklUserId, id, JSON.stringify(params), !!input.refresh,
          () => user.call(endpoint, { params }), context?.tracingContext?.currentSpan);
        return {
          action: input.action, heading: directory ? `Simkl lists of user ${userId}` : `Simkl list ${id}`,
          ...withLinks(body ?? (directory ? [] : {}), 'tv'), next_page: nextPageFromBody(body), ...syncedAt(time),
        };
      });
    },
  });
}

const profileInput = z.strictObject({
  detail: detailInput,
  action: z
    .enum(['settings', 'stats', 'recent_cover', 'recent'])
    .describe("settings: the signed-in user's account and profile. stats: watch statistics. recent: latest title on a public profile. recent_cover: image of the title the user watched most recently."),
  user_id: z.number().int().positive().optional().describe('stats/recent/recent_cover: numeric Simkl user ID (default: the signed-in user).'),
  image: z.enum(['poster', 'fanart']).optional().describe('recent_cover: image kind (default poster).'),
});

export function profileTool(deps: ToolDeps) {
  return createTool({
    id: 'simkl_get_profile',
    title: 'Get Simkl profile',
    description: "Use settings only for the signed-in user. Public profiles support stats, recent (latest title, not full history) and recent_cover. For friends ask for their numeric Simkl user_id or extract it from their profile URL. Username lookup, following feeds and friend history are unsupported. Never substitute your own data.",
    inputSchema: profileInput,
    outputSchema: readOutputSchema,
    mcp: { annotations: { ...READ_ANNOTATIONS, title: 'Get Simkl profile' } },
    toModelOutput: toModelText,
    execute: async (input, context): Promise<ReadOutput> => {
      recordQuery(context?.tracingContext?.currentSpan, input);
      return readResult(deps, input.detail, async () => {
        const user = await userCaller(deps, context);
        if (input.action === 'settings' && input.user_id !== undefined) throw new Error('Settings are only available for the signed-in account. Use stats or recent for public profiles.');
        const userId = input.user_id ?? user.simklUserId;
        if (input.action === 'settings') {
          const body = await user.call('GET /users/settings');
          return { action: input.action, heading: 'Your Simkl profile', results: body, ...(user.quota ? { quota: user.quota } : {}) };
        }
        if (input.action === 'stats') {
          const body = await user.call('GET /users/{user_id}/stats', { params: { user_id: userId } });
          return { action: input.action, heading: `Simkl watch stats of user ${userId}`, results: body, ...(user.quota ? { quota: user.quota } : {}) };
        }
        if (input.action === 'recent') {
          const body = await user.call('GET /users/recently-watched-background/{user_id}', { params: { user_id: userId } });
          if (!isObj(body) || typeof body.title !== 'string' || !body.title.trim())
            return { action: input.action, heading: `No recent title available for user ${userId}`, results: null };
          const url = typeof body.url === 'string' && /^https:\/\/simkl\.com\/(movies|tv|anime)\/\d+(?:\/|$)/.test(body.url) ? body.url : undefined;
          return { action: input.action, heading: `Latest title for user ${userId} (not a viewing history)`,
            results: { id: body.id, title: body.title, poster: body.poster, fanart: body.fanart, simkl_url: url } };
        }
        const res = await user.call<RedirectResult>('GET /users/recently-watched-background/{user_id}', {
          params: { user_id: userId, image: input.image ?? 'poster' },
        });
        const url = res.location ? new URL(res.location, SIMKL_WEB_BASE).toString() : null;
        return {
          action: input.action,
          heading: url ? `Recently watched cover of user ${userId}: ${url}` : `User ${userId} has no recent cover`,
          results: url ? { image_url: url, profile_url: `${SIMKL_WEB_BASE}/${userId}/` } : null,
        };
      });
    },
  });
}
