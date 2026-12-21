import { MastraAuthProvider } from '@mastra/core/server';
import type { MastraAuthRequest } from '@mastra/core/server';
import type { GrantPrincipal, OAuthServer } from './server';

function requestPath(request: MastraAuthRequest): string | undefined {
  const r = request as { url?: string; path?: string; raw?: Request };
  if (typeof r.path === 'string') return r.path;
  const url = r.raw?.url ?? r.url;
  if (!url) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/**
 * Validates our own OAuth access tokens. Audience-bound: the token's resource must equal the MCP URL being called,
 * so a read token on a write URL fails with 401 (the allowlist adds that URL's resource_metadata challenge).
 */
export class SimklMcpAuthProvider extends MastraAuthProvider<GrantPrincipal> {
  constructor(
    private readonly oauth: OAuthServer,
    private readonly publicBaseUrl: string,
  ) {
    super({ name: 'oshi', public: ['/health', '/.well-known/*', '/oauth/*'] });
  }

  async authenticateToken(token: string, request: MastraAuthRequest): Promise<GrantPrincipal | null> {
    const path = requestPath(request);
    if (!token || !path) return null;
    return this.oauth.authenticate(token.replace(/^Bearer\s+/i, ''), `${this.publicBaseUrl}${path}`);
  }

  async authorizeUser(user: GrantPrincipal): Promise<boolean> {
    return Boolean(user?.grantId);
  }
}
