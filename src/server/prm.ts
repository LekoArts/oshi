import { registerApiRoute } from '@mastra/core/server';
import { createRouteGuard, type AllowlistOptions } from './allowlist';
import { MODES, mcpPath, modeForServerId } from './modes';

/** RFC 9728 protected-resource metadata, one document per MCP URL. */
export function prmRoute(opts: AllowlistOptions) {
  return registerApiRoute('/.well-known/oauth-protected-resource/api/mcp/:serverId/mcp', {
    method: 'GET',
    requiresAuth: false,
    middleware: [createRouteGuard(opts)],
    handler: async c => {
      const mode = modeForServerId(c.req.param('serverId'));
      if (!mode || !opts.enabledModes.includes(mode)) return c.json({ error: 'Not Found' }, 404);
      return c.json({
        resource: `${opts.publicBaseUrl}${mcpPath(MODES[mode].serverId)}`,
        authorization_servers: [opts.publicBaseUrl],
        scopes_supported: [MODES[mode].scope],
        bearer_methods_supported: ['header'],
      });
    },
  });
}
