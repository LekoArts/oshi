import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fullFlow } from './oauth-flow';
import { createSimklStub } from './simkl-stub';

export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
export const TEST_REQUEST_STATE_KEY = Buffer.alloc(32, 5).toString('base64');
export const TEST_SIMKL_SECRET = 'test-simkl-client-secret-0123456789';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === 'object' && addr ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });
}

export type BuiltServer = {
  baseUrl: string;
  dbPath: string;
  stub: ReturnType<typeof createSimklStub>;
  /** Runs the real OAuth flow against the server (Simkl stubbed) and returns an MCP access token for `serverId`. */
  issueToken: (serverId: string, simklCode?: string) => Promise<string>;
  /** Everything the server wrote to stdout/stderr so far. */
  log: () => string;
  stop: () => Promise<void>;
};

const manual = (req: Request) => fetch(req, { redirect: 'manual' });

/** Starts `.mastra/output/index.mjs` (built by tests/global-setup.ts) on a free port with a temp-file DB. */
export async function startBuiltServer(env: Record<string, string> = {}): Promise<BuiltServer> {
  // freePort() can race with parallel test workers (and probes IPv4 while the server binds ::); retry on a fresh port.
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(env);
    } catch (e) {
      if (attempt >= 3 || !String(e).includes('EADDRINUSE')) throw e;
    }
  }
}

async function startOnce(env: Record<string, string>): Promise<BuiltServer> {
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'oshi-test-'));
  const dbPath = join(dir, 'test.db');
  const stub = createSimklStub();
  const stubServer = await stub.listen();
  let log = '';
  const child: ChildProcess = spawn(process.execPath, ['.mastra/output/index.mjs'], {
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      PORT: String(port),
      PUBLIC_BASE_URL: baseUrl,
      SIMKL_CLIENT_ID: 'test-simkl-client',
      SIMKL_CLIENT_SECRET: TEST_SIMKL_SECRET,
      SIMKL_API_BASE_URL: stubServer.url,
      TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      MCP_REQUEST_STATE_KEY: TEST_REQUEST_STATE_KEY,
      TURSO_DATABASE_URL: `file:${dbPath}`,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', d => (log += d));
  child.stderr?.on('data', d => (log += d));

  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    }
    await stubServer.close();
    rmSync(dir, { recursive: true, force: true });
  };

  const issueToken = async (serverId: string, simklCode?: string) => {
    const code = simklCode ?? (serverId === 'simkl' ? 'read-4242' : 'write-4242');
    const flow = await fullFlow(manual, baseUrl, { resource: `${baseUrl}/api/mcp/${serverId}/mcp`, simklCode: code });
    const token = flow.token.json.access_token;
    if (typeof token !== 'string') throw new Error(`token flow failed: ${flow.token.res.status} ${JSON.stringify(flow.token.json)}`);
    return token;
  };

  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) return { baseUrl, dbPath, stub, issueToken, log: () => log, stop };
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  await stop();
  throw new Error(`server did not start:\n${log.slice(-3000)}`);
}
