import { ListCache } from '../simkl/list-cache';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { parseEncryptionKey, requireStrongKey } from '../auth/crypto';
import { SimklMcpAuthProvider } from '../auth/provider';
import { oauthRoutes } from '../auth/routes';
import { OAuthServer } from '../auth/server';
import { SimklSessions } from '../auth/simkl-session';
import { migrator, openDb, storeDatabaseUrl } from '../auth/store';
import { trustProxyHeaders } from '../server/proxy';
import { WindowLimiter } from '../auth/rate-limit';
import { createAllowlistMiddleware, parseRateLimitPerMin, shadowAuthRoutes } from '../server/allowlist';
import { mcpPath, MODES, parseEnabledModes, requirePublicBaseUrl } from '../server/modes';
import { createObservability } from '../server/observability';
import { prmRoute } from '../server/prm';
import { RedactingLogger } from '../server/redact';
import { createSimklServer } from '../server/servers';
import { SimklClient } from '../simkl/client';
import { LibrarySync } from '../simkl/library-sync';
import { Approvals } from '../tools/write/confirm';
import { EventLog } from '../events/log';

const publicBaseUrl = requirePublicBaseUrl(process.env.PUBLIC_BASE_URL);
const enabledModes = parseEnabledModes(process.env.ENABLED_MODES);
const key = parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY);
const requestStateKey = requireStrongKey(process.env.MCP_REQUEST_STATE_KEY, 'MCP_REQUEST_STATE_KEY');
const simklClientId = process.env.SIMKL_CLIENT_ID;
const simklClientSecret = process.env.SIMKL_CLIENT_SECRET;
if (!simklClientId || !simklClientSecret) throw new Error('SIMKL_CLIENT_ID and SIMKL_CLIENT_SECRET are required');
const routeOptions = { publicBaseUrl, enabledModes, trustProxy: trustProxyHeaders(publicBaseUrl) };

const logger = new RedactingLogger({ name: 'oshi', level: 'info' });
const onError = (where: string, err: unknown) =>
  logger.warn(`${where} failed`, { error: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error' });

const db = openDb();
const ready = migrator(db);
const simkl = { clientId: simklClientId, clientSecret: simklClientSecret, apiBaseUrl: process.env.SIMKL_API_BASE_URL, publicBaseUrl };
const simklClient = new SimklClient({
  clientId: simklClientId,
  db,
  publicBaseUrl,
  apiBaseUrl: process.env.SIMKL_API_BASE_URL,
  onQuotaPersistFailure: err => onError('remembering a Simkl quota block', err),
});
const oauth = new OAuthServer({ db, key, publicBaseUrl, enabledModes, simkl, simklClient, ready, onError });
const sessions = new SimklSessions({ db, key, simkl, ready });
const library = new LibrarySync({ db });
const approvals = new Approvals({ db, ready });
const log = new EventLog({ db, ready });
const unconfirmedUrl = enabledModes.includes('write-unconfirmed') ? publicBaseUrl + mcpPath(MODES['write-unconfirmed'].serverId) : undefined;
const mcpRateLimit = {
  limiter: new WindowLimiter(parseRateLimitPerMin(process.env.MCP_RATE_LIMIT_PER_MIN)),
  grantFor: async (token: string, resource: string) => (await oauth.authenticate(token, resource))?.grantId ?? null,
};
const serverDeps = { publicBaseUrl, sessions, client: simklClient, library, lists: new ListCache(db), log, onError, approvals, requestStateKey, unconfirmedUrl };

const mcpServers = Object.fromEntries(enabledModes.map(mode => [MODES[mode].serverId, createSimklServer(mode, serverDeps)]));

export const mastra = new Mastra({
  mcpServers,
  storage: new LibSQLStore({
    id: 'oshi-storage',
    url: storeDatabaseUrl(process.env.TURSO_DATABASE_URL),
    authToken: process.env.TURSO_AUTH_TOKEN || undefined,
  }),
  observability: createObservability(),
  logger,
  server: {
    auth: new SimklMcpAuthProvider(oauth, publicBaseUrl),
    middleware: [createAllowlistMiddleware({ ...routeOptions, mcpRateLimit })],
    apiRoutes: [prmRoute(routeOptions), ...oauthRoutes(oauth, routeOptions), ...shadowAuthRoutes],
    cors: { origin: publicBaseUrl, exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'] },
    mcp: { enabled: false, card: false },
    mcpOptions: {
      setRequestAuth: (req, requestContext) => {
        const user = requestContext.get('user') as { grantId?: string; clientId?: string; scope?: string } | undefined;
        if (!user?.grantId) return;
        (req as typeof req & { auth?: unknown }).auth = {
          token: '',
          clientId: user.clientId ?? '',
          scopes: user.scope ? [user.scope] : [],
          // The grant is the continuation principal, so one user's input_required rounds can't be resumed under another grant.
          extra: { user, sub: user.grantId },
        };
      },
    },
  },
});
