import { MCPClient } from '@mastra/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBuiltServer, type BuiltServer } from '../helpers/built-server';
import { authorizeUrl, challengeOf, newVerifier, openConsent, register } from '../helpers/oauth-flow';

const manual = (req: Request) => fetch(req, { redirect: 'manual' });

const TOOL_CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'simkl_get_profile', arguments: { action: 'settings' } } };

function mcpPost(server: BuiltServer, id: string, token: string, body: unknown = TOOL_CALL) {
  return fetch(`${server.baseUrl}/api/mcp/${id}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('per-grant MCP rate limit (default 60/min)', () => {
  let server: BuiltServer;
  let tokenA: string;
  let tokenB: string;
  let tokenC: string;
  let tokenD: string;
  beforeAll(async () => {
    server = await startBuiltServer();
    tokenA = await server.issueToken('simkl');
    tokenB = await server.issueToken('simkl');
    tokenC = await server.issueToken('simkl');
    tokenD = await server.issueToken('simkl');
  });
  afterAll(async () => {
    await server?.stop();
  });

  it('rejects the 61st call in a minute for one grant with a JSON-RPC error; another grant is unaffected', async () => {
    for (let i = 1; i <= 60; i++) {
      const res = await mcpPost(server, 'simkl', tokenA);
      await res.body?.cancel();
      expect(res.status, `call ${i}`).not.toBe(429);
    }
    const limited = await mcpPost(server, 'simkl', tokenA);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = (await limited.json()) as { jsonrpc: string; error: { code: number; message: string; data: { retryAfterSeconds: number } } };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.message).toMatch(/Retry in \d+ s/);
    expect(body.error.data.retryAfterSeconds).toBeGreaterThan(0);

    // The other grant still gets a full MCP session (initialize + tools/list) through a real client.
    const client = new MCPClient({
      id: `hardening-${Date.now()}`,
      registerProcessHooks: false,
      servers: { s: { url: new URL(`${server.baseUrl}/api/mcp/simkl/mcp`), requestInit: { headers: { Authorization: `Bearer ${tokenB}` } } } },
    });
    try {
      const toolsets = await client.listToolsets();
      expect(Object.keys(toolsets.s ?? {})).toContain('simkl_get_profile');
    } finally {
      await client.disconnect();
    }
    // ...and grant A is still limited afterwards.
    expect((await mcpPost(server, 'simkl', tokenA)).status).toBe(429);
  });

  it('does not meter handshake, listing or notification traffic, only calls that can reach Simkl', async () => {
    const unmetered = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
    ];
    for (let i = 0; i < 100; i++) {
      const res = await mcpPost(server, 'simkl', tokenC, unmetered[i % unmetered.length]);
      await res.body?.cancel();
      expect(res.status, `request ${i}`).not.toBe(429);
    }
    for (let i = 1; i <= 60; i++) {
      const method = i % 2 ? 'tools/call' : 'events/poll';
      const res = await mcpPost(server, 'simkl', tokenC, { ...TOOL_CALL, method });
      await res.body?.cancel();
      expect(res.status, `metered ${i}`).not.toBe(429);
    }
    expect((await mcpPost(server, 'simkl', tokenC)).status).toBe(429);
  });

  it('meters unreadable bodies and batches containing a call (fails closed)', async () => {
    for (let i = 1; i <= 30; i++) (await mcpPost(server, 'simkl', tokenD, '{not json')).body?.cancel();
    for (let i = 1; i <= 30; i++) (await mcpPost(server, 'simkl', tokenD, [{ jsonrpc: '2.0', method: 'notifications/initialized' }, TOOL_CALL])).body?.cancel();
    expect((await mcpPost(server, 'simkl', tokenD, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} })).status).not.toBe(429);
    expect((await mcpPost(server, 'simkl', tokenD)).status).toBe(429);
  });

  it('does not count invalid tokens against anyone (they get the 401 challenge)', async () => {
    const res = await mcpPost(server, 'simkl', 'not-a-real-token');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});

describe('ENABLED_MODES=read', () => {
  let server: BuiltServer;
  beforeAll(async () => {
    server = await startBuiltServer({ ENABLED_MODES: 'read' });
  });
  afterAll(async () => {
    await server?.stop();
  });

  it.each(['simkl-write', 'simkl-write-unconfirmed'])('makes %s, its PRM and its authorization 404/rejected', async id => {
    const resource = `${server.baseUrl}/api/mcp/${id}/mcp`;
    expect((await fetch(resource, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/${id}/mcp`)).status).toBe(404);

    const clientId = (await register(manual, server.baseUrl)).json.client_id!;
    const consent = await openConsent(manual, authorizeUrl(server.baseUrl, { clientId, resource, challenge: challengeOf(newVerifier()) }));
    expect(consent.res.status).not.toBe(200);
    expect(consent.requestId).toBe('');
    expect(consent.html).not.toContain('name="csrf"');
  });

  it('still authorizes the read resource', async () => {
    const clientId = (await register(manual, server.baseUrl)).json.client_id!;
    const resource = `${server.baseUrl}/api/mcp/simkl/mcp`;
    const consent = await openConsent(manual, authorizeUrl(server.baseUrl, { clientId, resource, challenge: challengeOf(newVerifier()) }));
    expect(consent.res.status).toBe(200);
    expect(consent.requestId).not.toBe('');
  });
});
