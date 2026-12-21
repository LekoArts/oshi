import { readFileSync } from 'node:fs';
import { MCPClient } from '@mastra/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBuiltServer, type BuiltServer } from '../helpers/built-server';

const READ_TOOLS = ['simkl_calendar', 'simkl_discover', 'simkl_get_item', 'simkl_get_library', 'simkl_get_lists', 'simkl_get_profile', 'simkl_get_watch_history', 'simkl_search', 'simkl_show_calendar', 'simkl_show_item', 'simkl_show_library', 'simkl_show_list'];

const SERVERS = [
  { id: 'simkl', scope: 'simkl.read' },
  { id: 'simkl-write', scope: 'simkl.write' },
  { id: 'simkl-write-unconfirmed', scope: 'simkl.write' },
] as const;

let server: BuiltServer;
beforeAll(async () => {
  server = await startBuiltServer();
});
afterAll(async () => {
  await server?.stop();
});

it('serves the public Prism PNG without a bearer token', async () => {
  const url = `${server.baseUrl}/logo.png`;
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(readFileSync('logo.png'));
  expect((await fetch(url, { method: 'HEAD' })).status).toBe(200);
  expect((await fetch(url, { method: 'POST' })).status).toBe(404);
});

describe.each(SERVERS)('MCP server $id', ({ id, scope }) => {
  const mcpUrl = () => `${server.baseUrl}/api/mcp/${id}/mcp`;
  const prmUrl = () => `${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/${id}/mcp`;

  it('serves protected-resource metadata for its exact URL', async () => {
    const res = await fetch(prmUrl());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: mcpUrl(),
      authorization_servers: [server.baseUrl],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    });
  });

  it.each([
    ['no token', {}],
    ['an invalid token', { authorization: 'Bearer not-the-token' }],
  ])('answers 401 with a resource_metadata challenge for %s', async (_label, headers) => {
    const res = await fetch(mcpUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${prmUrl()}"`);
  });

  it('lists its mode\'s tools (write tools only on write servers) and calls simkl_get_profile through MCPClient with an OAuth access token', async () => {
    const token = await server.issueToken(id);
    const client = new MCPClient({
      id: `routing-${id}`,
      registerProcessHooks: false,
      servers: {
        s: { url: new URL(mcpUrl()), requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      },
    });
    try {
      const toolsets = await client.listToolsets();
      expect(client.getServerInfo().s?.icons).toEqual([{
        src: `data:image/png;base64,${readFileSync('logo.png', 'base64')}`,
        mimeType: 'image/png', sizes: ['90x90'],
      }]);
      expect(Object.keys(toolsets.s ?? {}).sort()).toEqual(
        id === 'simkl' ? READ_TOOLS : [...READ_TOOLS, 'simkl_manage_lists', 'simkl_update_library'].sort(),
      );
      const result = await toolsets.s!.simkl_get_profile!.execute!({ action: 'settings' }, {} as never);
      expect(result).toMatchObject({ action: 'settings', results: { account: { id: 4242 } } });
    } finally {
      await client.disconnect();
    }
  });
});

it('rejects a token issued for another MCP URL with 401 and that URL\'s challenge (audience binding)', async () => {
  const readToken = await server.issueToken('simkl');
  const writeUrl = `${server.baseUrl}/api/mcp/simkl-write/mcp`;
  const res = await fetch(writeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${readToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(res.status).toBe(401);
  expect(res.headers.get('www-authenticate')).toBe(
    `Bearer resource_metadata="${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/simkl-write/mcp"`,
  );
});

it('returns 404 PRM for unknown server ids', async () => {
  const res = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp/nope/mcp`);
  expect(res.status).toBe(404);
});
