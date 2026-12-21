import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Client } from '@libsql/client';
import { MCPClient, type MastraMCPServerDefinition } from '@mastra/mcp';
import type { GrantPrincipal } from '../../../src/auth/server';
import { migrate, openDb } from '../../../src/auth/store';
import { MODES, type Mode } from '../../../src/server/modes';
import { createSimklServer } from '../../../src/server/servers';
import type { EndpointKey } from '../../../src/simkl/endpoints';
import { LibrarySync } from '../../../src/simkl/library-sync';
import type { ToolDeps } from '../../../src/tools/shared';
import { Approvals } from '../../../src/tools/write/confirm';
import { EventLog } from '../../../src/events/log';
import { stubFetch, type Call } from '../../simkl/helpers';
import { defaultResponse, operationOf, USER } from '../read/harness';
import { tempDbUrl } from '../../helpers/temp-db';
import { insertGrant, simklDeps } from '../../helpers/simkl-deps';

export { operationOf, USER };

export const STATE_KEY = Buffer.alloc(32, 3).toString('base64');

export const principal = (grantId = 'g1', scope: 'simkl.read' | 'simkl.write' = 'simkl.write', simklUserId = USER): GrantPrincipal => ({
  id: grantId,
  grantId,
  simklUserId,
  scope,
  resource: 'http://localhost/api/mcp/simkl-write/mcp',
  clientId: 'c1',
});

export type Routes = Partial<Record<EndpointKey, (c: Call) => Response>>;

const dbs: Client[] = [];
const servers: Server[] = [];
const clients: MCPClient[] = [];

export async function closeAll() {
  await Promise.all(clients.splice(0).map(c => c.disconnect().catch(() => {})));
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))));
  for (const d of dbs.splice(0)) d.close();
}

export interface Instance {
  db: Client;
  deps: ToolDeps;
  approvals: Approvals;
  /** Base URL of this instance's MCP endpoints: `${url}/<serverId>`. */
  url: string;
}

/**
 * One or more server instances sharing one temp-file DB and one stubbed Simkl. Each instance serves all three modes over
 * real Streamable HTTP; `Authorization: Bearer <grantId>` selects the authenticated grant (as the OAuth provider would).
 */
export async function setup(opts: { instances?: number; now?: () => number } = {}) {
  const url = tempDbUrl();
  let routes: Routes = {};
  const stub = stubFetch(c => {
    const op = operationOf(c);
    return (routes[op] ?? (call => defaultResponse(op, call)))(c);
  });
  const grants = new Map<string, GrantPrincipal>();
  const instances: Instance[] = [];
  for (let i = 0; i < (opts.instances ?? 1); i++) {
    const db = openDb(url);
    dbs.push(db);
    if (i === 0) await migrate(db);
    const { client, sessions, lists } = simklDeps(db, stub.fetch);
    const deps: ToolDeps = { client, sessions, lists, library: new LibrarySync({ db }), now: opts.now };
    const approvals = new Approvals({ db, now: opts.now });
    const mcp = Object.fromEntries(
      (Object.keys(MODES) as Mode[]).map(mode => [
        MODES[mode].serverId,
        createSimklServer(mode, { ...deps, publicBaseUrl: 'https://oshi.example.test', log: new EventLog({ db, now: opts.now }), approvals, requestStateKey: STATE_KEY, unconfirmedUrl: 'http://localhost/api/mcp/simkl-write-unconfirmed/mcp' }),
      ]),
    );
    const http = createServer(async (req, res) => {
      const serverId = (req.url ?? '').split('/')[1] ?? '';
      const server = mcp[serverId];
      const grant = grants.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (!server || !grant) {
        res.writeHead(server ? 401 : 404).end();
        return;
      }
      (req as IncomingMessage & { auth?: unknown }).auth = { token: grant.grantId, clientId: grant.clientId, scopes: [grant.scope], extra: { user: grant, sub: grant.grantId } };
      await server.startHTTP({ url: new URL(req.url ?? '/', 'http://localhost'), httpPath: `/${serverId}/mcp`, req, res });
    });
    await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
    servers.push(http);
    const addr = http.address();
    instances.push({ db, deps, approvals, url: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}` });
  }

  const db = instances[0]!.db;
  const addGrant = async (p: GrantPrincipal) => {
    grants.set(p.grantId, p);
    await insertGrant(db, { id: p.grantId, simklUserId: p.simklUserId, resource: p.resource, scope: p.scope });
  };
  await addGrant(principal());

  return {
    db,
    stub,
    instances,
    addGrant,
    route: (r: Routes) => void (routes = r),
    ops: () => stub.calls.map(operationOf),
    /** Upstream calls that are Simkl writes (POST/DELETE other than lookups). */
    writes: () => stub.calls.map(operationOf).filter(op => /^(POST|DELETE) /.test(op) && op !== 'POST /sync/watched' && !op.startsWith('POST /search/')),
    approvalRows: async () => (await db.execute('SELECT id, grant_id, tool, status FROM write_approvals ORDER BY created_at')).rows,
    reset: () => void stub.calls.splice(0),
  };
}

export type Harness = Awaited<ReturnType<typeof setup>>;

export type Answer = { action: 'accept'; content: { confirm: boolean } } | { action: 'decline' } | { action: 'cancel' };

/** A recorded HTTP request the client sent, so tests can replay it verbatim. */
export interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * An MCPClient against one instance and mode. `answer` is the form handler (omit for a client without form support);
 * `elicitation` overrides the declared capability. Every request body is recorded for replay.
 */
export async function connect(
  inst: Instance,
  serverId: string,
  opts: {
    grantId?: string;
    answer?: (message: string) => Answer | Promise<Answer>;
    elicitation?: Record<string, unknown>;
    /** Rewrites the declared `elicitation` capability on every request (null removes it), for clients MCPClient can't model. */
    wireElicitation?: Record<string, unknown> | null;
    /** Records continuations (requests carrying requestState) without sending them; the call then fails. */
    holdContinuations?: boolean;
  } = {},
) {
  const sent: Sent[] = [];
  const messages: string[] = [];
  const name = `s${clients.length}`;
  const client = new MCPClient({
    id: `write-test-${clients.length}-${Math.random()}`,
    servers: {
      [name]: ({
        url: new URL(`${inst.url}/${serverId}/mcp`),
        protocolVersion: '2026-07-28',
        fetch: async (input, init) => {
          const headers = Object.fromEntries(new Headers(init?.headers).entries());
          headers.authorization = `Bearer ${opts.grantId ?? 'g1'}`;
          let body = init?.body;
          if (typeof body === 'string' && opts.wireElicitation !== undefined) {
            const msg = JSON.parse(body);
            const caps = msg.params?._meta?.[CAPS];
            if (caps) {
              if (opts.wireElicitation === null) delete caps.elicitation;
              else caps.elicitation = opts.wireElicitation;
              body = JSON.stringify(msg);
            }
          }
          if (typeof body === 'string') {
            sent.push({ url: String(input), headers, body });
            if (opts.holdContinuations && body.includes('"requestState"')) return new Response('held by test', { status: 503 });
          }
          return fetch(input, { ...init, headers, body });
        },
        ...(opts.answer
          ? {
              inputRequests: async ({ params }: { params: { message?: string } }) => {
                messages.push(String(params.message ?? ''));
                return opts.answer!(String(params.message ?? ''));
              },
            }
          : {}),
        ...(opts.elicitation ? { capabilities: { elicitation: opts.elicitation } } : {}),
      }) as MastraMCPServerDefinition,
    },
  });
  clients.push(client);
  const tools = await client.listTools();
  const call = async (tool: string, args: Record<string, unknown>) => {
    const t = tools[`${name}_${tool}`];
    if (!t) throw new Error(`tool ${tool} not listed on ${serverId}`);
    return t.execute!(args as never, {} as never);
  };
  /** The last tools/call that carried a continuation (requestState + inputResponses). */
  const lastContinuation = () => [...sent].reverse().find(s => s.body.includes('"tools/call"') && s.body.includes('"requestState"'));
  return { client, tools, call, sent, messages, lastContinuation };
}

const CAPS = 'io.modelcontextprotocol/clientCapabilities';

export interface RpcResponse {
  result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: Record<string, unknown>; resultType?: string };
  error?: { message: string };
}

/** The error or result text of a JSON-RPC response, for assertions. */
export const rpcText = (r: RpcResponse) => r.error?.message ?? (r.result?.content ?? []).map(c => c.text ?? '').join('\n');

/**
 * Sends a recorded request again (optionally to another instance, as another grant, or with an edited body) and returns
 * the parsed JSON-RPC response (JSON or SSE).
 */
export async function replay(s: Sent, o: { baseUrl?: string; grantId?: string; headers?: Record<string, string>; edit?: (msg: Record<string, any>) => void } = {}): Promise<RpcResponse> {
  const url = o.baseUrl ? s.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, o.baseUrl) : s.url;
  const headers = { ...s.headers, ...o.headers, ...(o.grantId ? { authorization: `Bearer ${o.grantId}` } : {}) };
  let body = s.body;
  if (o.edit) {
    const msg = JSON.parse(body);
    o.edit(msg);
    body = JSON.stringify(msg);
  }
  const res = await fetch(url, { method: 'POST', headers, body });
  const text = await res.text();
  const data = text.trim().startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).pop() ?? '{}';
  return JSON.parse(data);
}

export const MOVIE = { type: 'movie', ids: { simkl: 53536 } } as const;
