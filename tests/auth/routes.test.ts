import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBuiltServer, type BuiltServer } from '../helpers/built-server';

let server: BuiltServer;
beforeAll(async () => {
  server = await startBuiltServer();
});
afterAll(async () => {
  await server?.stop();
});

describe('OAuth routes on the built server', () => {
  it('serves AS metadata publicly with the PUBLIC_BASE_URL issuer', async () => {
    const res = await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { issuer: string }).issuer).toBe(server.baseUrl);
  });

  it('runs the whole flow over HTTP (consent page, Simkl stub, token)', async () => {
    expect(await server.issueToken('simkl-write')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('abuse limit: the 11th registration in a minute from one IP gets 429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await fetch(`${server.baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:1/cb'] }),
      });
      statuses.push(res.status);
    }
    // issueToken above registered once already in this minute
    expect(statuses.filter(s => s === 201).length).toBeLessThanOrEqual(10);
    expect(statuses.at(-1)).toBe(429);
  });

  it('keeps OAuth query strings and secrets out of the server log', async () => {
    const log = server.log();
    expect(log).not.toMatch(/code=|code_verifier=|state=[A-Za-z0-9]/);
    expect(log).not.toContain('test-simkl-client-secret');
  });
});
