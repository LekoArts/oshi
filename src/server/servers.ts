import { MCPServer } from '@mastra/mcp';
import { appResources, logoPng } from '../apps/resources';
import { episodeAiringEvent, EPISODE_AIRING } from '../events/episode-airing';
import { libraryChangedEvent, LIBRARY_CHANGED, type EventDeps } from '../events/library-changed';
import { calendarTool } from '../tools/read/calendar';
import { discoverTool } from '../tools/read/discover';
import { getItemTool } from '../tools/read/get-item';
import { historyTool } from '../tools/read/history';
import { libraryTool } from '../tools/read/library';
import { listsTool, profileTool } from '../tools/read/lists-profile';
import { searchTool } from '../tools/read/search';
import type { ToolDeps } from '../tools/shared';
import type { Approvals, WriteOptions } from '../tools/write/confirm';
import { manageListsTool } from '../tools/write/manage-lists';
import { updateLibraryTool } from '../tools/write/update-library';
import { MODES, type Mode } from './modes';

const VERSION = '1.0.0';
const REQUEST_STATE_TTL_SECONDS = 600;

interface ServerDeps extends EventDeps {
  publicBaseUrl?: string;
  approvals: Approvals;
  /** Shared HMAC key for input_required continuations (MCP_REQUEST_STATE_KEY). */
  requestStateKey: string;
  /** The unconfirmed-write MCP URL, offered to clients that can't show confirmation forms (when that mode is enabled). */
  unconfirmedUrl?: string;
}

export function readTools(deps: ToolDeps, writeConnection = false) {
  return {
    simkl_show_calendar: calendarTool(deps, true),
    simkl_show_item: getItemTool(deps, true),
    simkl_show_library: libraryTool(deps, writeConnection, true),
    simkl_show_list: listsTool(deps, true),
    simkl_search: searchTool(deps),
    simkl_get_item: getItemTool(deps),
    simkl_discover: discoverTool(deps),
    simkl_calendar: calendarTool(deps),
    simkl_get_watch_history: historyTool(deps),
    simkl_get_library: libraryTool(deps, writeConnection),
    simkl_get_lists: listsTool(deps),
    simkl_get_profile: profileTool(deps),
  };
}

export function writeTools(deps: ToolDeps, opts: WriteOptions) {
  return {
    simkl_update_library: updateLibraryTool(deps, opts),
    simkl_manage_lists: manageListsTool(deps, opts),
  };
}

function toolsFor(mode: Mode, deps: ServerDeps) {
  if (mode === 'read') return readTools(deps);
  const opts: WriteOptions = {
    approvals: mode === 'write' ? deps.approvals : undefined,
    noFormHint: deps.unconfirmedUrl ? `connect to ${deps.unconfirmedUrl}` : "use this server's unconfirmed-write URL",
  };
  return { ...readTools(deps, true), ...writeTools(deps, opts) };
}

export function createSimklServer(mode: Mode, deps: ServerDeps): MCPServer {
  const { serverId } = MODES[mode];
  return new MCPServer({
    id: serverId,
    name: serverId,
    version: VERSION,
    icons: [{
      src: deps.publicBaseUrl?.startsWith('https:') ? `${deps.publicBaseUrl}/logo.png` : `data:image/png;base64,${logoPng.toString('base64')}`,
      mimeType: 'image/png',
      sizes: ['90x90'],
    }],
    description: `Simkl (${MODES[mode].label})`,
    tools: toolsFor(mode, deps),
    toolResult: {
      modelOutput: true,
      transform: ({ result }) => {
        if (!result.structuredContent || result.isError) return;
        const json = JSON.stringify(result.structuredContent);
        const content = result.content.filter(part => {
          if (part.type !== 'text' || !part.text.trimStart().startsWith('{')) return true;
          try { return JSON.stringify(JSON.parse(part.text)) !== json; } catch { return true; }
        });
        if (content.length && content.length !== result.content.length) return { ...result, content };
      },
    },
    requestState: { key: deps.requestStateKey, ttlSeconds: REQUEST_STATE_TTL_SECONDS },
    appResources: appResources(),
    appsRequireClientSupport: true,
    events: {
      [LIBRARY_CHANGED]: libraryChangedEvent(deps),
      [EPISODE_AIRING]: episodeAiringEvent(deps),
    },
  });
}
