import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBuiltServer, type BuiltServer } from '../helpers/built-server';

/**
 * One representative per built-in route group of @mastra/server 1.91.0 (SERVER_ROUTES), plus every route Mastra
 * marks `requiresAuth: false` (the /api/auth/* routes and the MCP server card), Studio, and OpenAPI.
 */
const BUILT_IN: Array<[string, string]> = [
  ['GET', '/'],
  ['GET', '/index.html'],
  ['GET', '/assets/index.js'],
  ['GET', '/api'],
  ['GET', '/api/openapi.json'],
  ['GET', '/openapi.json'],
  ['GET', '/swagger-ui'],
  ['GET', '/api/agents'],
  ['POST', '/api/agents/x/generate'],
  ['GET', '/api/workflows'],
  ['GET', '/api/tools'],
  ['POST', '/api/tools/x/execute'],
  ['GET', '/api/memory/threads'],
  ['GET', '/api/memory/status'],
  ['GET', '/api/conversations'],
  ['POST', '/api/responses'],
  ['GET', '/api/scores'],
  ['GET', '/api/observability/traces'],
  ['GET', '/api/datasets'],
  ['GET', '/api/schedules'],
  ['GET', '/api/channels'],
  ['GET', '/api/.well-known/x/agent-card.json'],
  ['POST', '/api/a2a/x'],
  ['GET', '/api/stored/agents'],
  ['GET', '/api/editor/agents'],
  ['GET', '/api/agent-builder'],
  ['GET', '/api/system/packages'],
  ['GET', '/api/logs'],
  ['GET', '/api/telemetry'],
  ['GET', '/api/networks'],
  ['GET', '/api/vector/x/indexes'],
  ['GET', '/api/agents/x/voice/speakers'],
  ['GET', '/api/mcp'],
  ['POST', '/api/mcp'],
  ['GET', '/api/mcp/server-card'],
  ['GET', '/api/mcp/v0/servers'],
  ['GET', '/api/mcp/v0/servers/simkl'],
  ['GET', '/api/auth/capabilities'],
  ['GET', '/api/auth/me'],
  ['GET', '/api/auth/sso/login'],
  ['GET', '/api/auth/sso/callback?code=x&state=y'],
  ['POST', '/api/auth/logout'],
  ['POST', '/api/auth/refresh'],
  ['POST', '/api/auth/credentials/sign-in'],
  ['POST', '/api/auth/credentials/sign-up'],
  ['PUT', '/api/auth/me'],
  ['GET', '/.well-known/oauth-protected-resource'],
  ['GET', '/.well-known/oauth-protected-resource/api/mcp'],
  ['GET', '/.well-known/mcp/server-card'],
  ['PUT', '/api/mcp/simkl/mcp'],
];
for (const id of ['simkl', 'simkl-write', 'simkl-write-unconfirmed']) {
  BUILT_IN.push(
    ['GET', `/api/mcp/${id}/tools`],
    ['GET', `/api/mcp/${id}/tools/simkl_get_profile`],
    ['POST', `/api/mcp/${id}/tools/simkl_get_profile/execute`],
    ['POST', `/api/mcp/${id}/tools/simkl_update_library/execute`],
    ['GET', `/api/mcp/${id}/resources`],
    ['GET', `/api/mcp/${id}/events`],
    ['GET', `/api/mcp/${id}/sse`],
    ['POST', `/api/mcp/${id}/messages`],
  );
}

function rawRequest(url: string, method: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { method, headers }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

describe('with all modes enabled', () => {
  let server: BuiltServer;
  let token: string;
  const auth: Record<string, string>[] = [{}];
  beforeAll(async () => {
    server = await startBuiltServer();
    for (const id of ['simkl', 'simkl-write', 'simkl-write-unconfirmed']) auth.push({ authorization: `Bearer ${await server.issueToken(id)}` });
    token = auth[1]!.authorization!.slice('Bearer '.length);
  });
  afterAll(async () => {
    await server?.stop();
  });

  it.each(BUILT_IN)('%s %s is 404 anonymously and with each mode\'s valid bearer', async (method, path) => {
    for (const headers of auth) {
      const res = await fetch(`${server.baseUrl}${path}`, {
        method,
        redirect: 'manual',
        headers: { 'content-type': 'application/json', ...headers },
        body: method === 'POST' || method === 'PUT' ? '{}' : undefined,
      });
      expect(res.status, `${method} ${path} ${JSON.stringify(Object.keys(headers))}`).toBe(404);
    }
  });

  it('keeps /health reachable', async () => {
    expect((await fetch(`${server.baseUrl}/health`)).status).toBe(200);
  });

  it('rejects a foreign Host on an MCP path', async () => {
    const status = await rawRequest(`${server.baseUrl}/api/mcp/simkl/mcp`, 'POST', {
      host: 'evil.example',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    });
    expect(status).toBe(403);
  });

  it('rejects a foreign Host on the PRM route', async () => {
    const status = await rawRequest(
      `${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/simkl/mcp`,
      'GET',
      { host: 'evil.example' },
    );
    expect(status).toBe(403);
  });

  it('rejects a foreign Origin on an MCP path', async () => {
    const res = await fetch(`${server.baseUrl}/api/mcp/simkl/mcp`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(res.status).toBe(403);
  });

  it('ignores x-mastra-public-host on a loopback PUBLIC_BASE_URL', async () => {
    const status = await rawRequest(
      `${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/simkl/mcp`,
      'GET',
      { host: 'evil.example', 'x-mastra-public-host': new URL(server.baseUrl).host },
    );
    expect(status).toBe(403);
  });
});

describe('behind the Mastra Platform edge (public https PUBLIC_BASE_URL, TRUST_PROXY_HEADERS=1)', () => {
  const PUBLIC = 'https://oshi.example.test';
  const INTERNAL = 'oshi-production.internal.example';
  const prm = '/.well-known/oauth-protected-resource/api/mcp/simkl/mcp';
  let server: BuiltServer;
  beforeAll(async () => {
    server = await startBuiltServer({ PUBLIC_BASE_URL: PUBLIC, TRUST_PROXY_HEADERS: '1' });
  });
  afterAll(async () => {
    await server?.stop();
  });

  it('accepts the internal Host when x-mastra-public-host is ours', async () => {
    const headers = { host: INTERNAL, 'x-forwarded-host': INTERNAL, 'x-mastra-public-host': 'oshi.example.test' };
    expect(await rawRequest(`${server.baseUrl}${prm}`, 'GET', headers)).toBe(200);
    expect(
      await rawRequest(`${server.baseUrl}/api/mcp/simkl/mcp`, 'POST', {
        ...headers,
        origin: PUBLIC,
        'content-type': 'application/json',
      }),
    ).toBe(401);
  });

  it('rejects a foreign x-mastra-public-host', async () => {
    expect(
      await rawRequest(`${server.baseUrl}${prm}`, 'GET', { host: INTERNAL, 'x-mastra-public-host': 'evil.example' }),
    ).toBe(403);
  });

  it('rejects the internal Host without x-mastra-public-host', async () => {
    expect(await rawRequest(`${server.baseUrl}${prm}`, 'GET', { host: INTERNAL })).toBe(403);
  });

  it('still rejects a foreign Origin', async () => {
    expect(
      await rawRequest(`${server.baseUrl}/api/mcp/simkl/mcp`, 'POST', {
        host: INTERNAL,
        'x-mastra-public-host': 'oshi.example.test',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      }),
    ).toBe(403);
  });
});

describe('a directly reachable public https server (TRUST_PROXY_HEADERS unset)', () => {
  const PUBLIC = 'https://oshi.example.test';
  const prm = '/.well-known/oauth-protected-resource/api/mcp/simkl/mcp';
  let server: BuiltServer;
  beforeAll(async () => {
    server = await startBuiltServer({ PUBLIC_BASE_URL: PUBLIC });
  });
  afterAll(async () => {
    await server?.stop();
  });

  it('ignores a client-supplied x-mastra-public-host', async () => {
    expect(await rawRequest(`${server.baseUrl}${prm}`, 'GET', { host: 'internal.example', 'x-mastra-public-host': 'oshi.example.test' })).toBe(403);
  });

  it('checks the public host before serving the icon', async () => {
    const url = `${server.baseUrl}/logo.png`;
    expect(await rawRequest(url, 'GET', { host: 'internal.example' })).toBe(403);
    expect(await rawRequest(url, 'GET', { host: 'oshi.example.test' })).toBe(200);
  });

  it('accepts its own Host', async () => {
    expect(await rawRequest(`${server.baseUrl}${prm}`, 'GET', { host: 'oshi.example.test' })).toBe(200);
  });
});
