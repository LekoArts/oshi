import { recordQuery } from '../../src/server/metrics';
import { fetchCalendar } from '../../src/simkl/cdn';
import { createClient } from '@libsql/client';
import { SpanType, type TracingEvent } from '@mastra/core/observability';
import { MCPClient } from '@mastra/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createObservability } from '../../src/server/observability';
import { SimklClient } from '../../src/simkl/client';
import { json, memoryDb, stubFetch } from '../simkl/helpers';
import { startBuiltServer, type BuiltServer } from '../helpers/built-server';

const SIMKL_TOKEN = 'simkl-access-token-SEEDED-7f3a9c';

function capture() {
  const ended: Record<string, unknown>[] = [];
  const exporter = {
    name: 'capture',
    async exportTracingEvent(event: TracingEvent) {
      if (event.type === 'span_ended') ended.push(JSON.parse(JSON.stringify(event.exportedSpan)));
    },
    async flush() {},
    async shutdown() {},
  };
  return { exporter, ended };
}

describe('Simkl request spans', () => {
  it('exports operational counts instead of private MCP inputs and results', async () => {
    const { exporter, ended } = capture();
    const instance = createObservability([exporter]).getDefaultInstance()!;
    const root = instance.startSpan({ type: SpanType.MCP_SERVER_REQUEST, name: 'tools/call simkl_get_lists',
      input: { arguments: { note: 'PRIVATE' } }, metadata: { note: 'PRIVATE' } });
    const { fetch } = stubFetch(() => json(200, { movies: [] }));
    const client = new SimklClient({ clientId: 'cid-1', db: memoryDb(), fetch });
    await client.request('GET /sync/activities', { accessToken: SIMKL_TOKEN, simklUserId: 42, tracingContext: { currentSpan: root } });
    root.end({ output: { structuredContent: { action: 'list', results: { items: ['PRIVATE'] } } } });
    await instance.shutdown();
    expect(JSON.stringify(ended)).not.toContain('PRIVATE');
    expect(ended.find(s => s.name === 'tools/call simkl_get_lists')?.metadata).toMatchObject({ upstreamRequests: 1, resultCount: 1, action: 'list', responseBytes: expect.any(Number) });
  });

  it('counts CDN fetches and cache hits without exporting dates or identifiers', async () => {
    const { exporter, ended } = capture();
    const instance = createObservability([exporter]).getDefaultInstance()!;
    const root = instance.startSpan({ type: SpanType.MCP_SERVER_REQUEST, name: 'tools/call simkl_calendar' });
    const { fetch } = stubFetch(() => json(200, []));
    const client = new SimklClient({ clientId: 'cid-1', db: memoryDb(), fetch });
    recordQuery(root, { from: 'PRIVATE', ids: ['PRIVATE', 'PRIVATE'], status: 'plantowatch', type: 'movies', user_id: 'PRIVATE', page: 2, refresh: true });
    for (let i = 0; i < 2; i++) await fetchCalendar(client, { type: 'tv' }, { currentSpan: root });
    root.end();
    await instance.shutdown();
    expect(JSON.stringify(ended)).not.toContain('PRIVATE');
    expect(ended.find(s => s.name === 'tools/call simkl_calendar')?.metadata).toMatchObject({ upstreamRequests: 1, cdnRequests: 1, cacheHits: 1, cacheMisses: 1, page: 2, forceCheck: 1, dateFilter: 1, idFilter: 1, titleCount: 2, status_plantowatch: 1, type_movies: 1, targetProfile: 1, explicitPage: 1 });
  });

  it('distinguishes a date and limit from an explicit page without storing the date', async () => {
    const { exporter, ended } = capture();
    const instance = createObservability([exporter]).getDefaultInstance()!;
    const root = instance.startSpan({ type: SpanType.MCP_SERVER_REQUEST, name: 'tools/call simkl_discover' });
    recordQuery(root, { date: 'PRIVATE', limit: 5 });
    root.end();
    await instance.shutdown();
    expect(JSON.stringify(ended)).not.toContain('PRIVATE');
    expect(ended.find(s => s.name === 'tools/call simkl_discover')?.metadata).toMatchObject({ dateFilter: 1, singleDate: 1, explicitPage: 0, page: 1, requestedLimit: 5 });
  });

  it('records a child span per upstream request with non-secret attributes only', async () => {
    const { exporter, ended } = capture();
    const obs = createObservability([exporter]);
    const instance = obs.getDefaultInstance()!;
    const root = instance.startSpan({ type: SpanType.GENERIC, name: 'tool', input: { access_token: SIMKL_TOKEN, code: 'auth-code-x' } });

    const { fetch, calls } = stubFetch(() => json(200, { movies: [] }));
    const client = new SimklClient({ clientId: 'cid-1', db: memoryDb(), fetch });
    await client.request('GET /sync/activities', { accessToken: SIMKL_TOKEN, simklUserId: 42, tracingContext: { currentSpan: root } });
    root.end();
    await instance.shutdown();

    expect(calls).toHaveLength(1);
    const child = ended.find(s => s.name === 'simkl GET /sync/activities');
    expect(child).toBeDefined();
    expect(child!.parentSpanId).toBe(root.id);
    expect(child!.input).toEqual({ method: 'GET', path: '/sync/activities', rateClass: 'get', retry: 'safe', userScoped: true });
    expect(child!.output).toMatchObject({ attempts: 1, status: 200, cached: false });
    const parent = ended.find(s => s.name === 'tool');
    expect(parent!.input).toEqual({ access_token: '[REDACTED]', code: '[REDACTED]' });

    const all = JSON.stringify(ended);
    expect(all).not.toContain(SIMKL_TOKEN);
    expect(all).not.toContain('auth-code-x');
    expect(all).not.toContain('cid-1');
  });

  it('marks the span as errored with the error code on failure', async () => {
    const { exporter, ended } = capture();
    const obs = createObservability([exporter]);
    const instance = obs.getDefaultInstance()!;
    const root = instance.startSpan({ type: SpanType.GENERIC, name: 'tool' });
    const { fetch } = stubFetch(() => json(412, { error: 'client_id_failed' }));
    const client = new SimklClient({ clientId: 'cid-1', db: memoryDb(), fetch });
    await expect(client.request('GET /users/settings', { accessToken: SIMKL_TOKEN, tracingContext: { currentSpan: root } })).rejects.toThrow();
    root.end();
    await instance.shutdown();
    const child = ended.find(s => s.name === 'simkl GET /users/settings')!;
    expect(child.errorInfo).toBeDefined();
    expect(child.metadata).toMatchObject({ status: 412, errorCode: 'client_id_failed', errorName: 'SimklClientIdError' });
    expect(JSON.stringify(ended)).not.toContain(SIMKL_TOKEN);
  });
});

describe('MCP request spans from the built server', () => {
  let server: BuiltServer;
  beforeAll(async () => {
    server = await startBuiltServer();
  });
  afterAll(async () => {
    await server.stop();
  });

  it('stores an MCP_SERVER_REQUEST span for a tool call with serviceName oshi and no bearer', async () => {
    const token = await server.issueToken('simkl');
    const client = new MCPClient({
      id: 'obs-test',
      registerProcessHooks: false,
      servers: {
        s: { url: new URL(`${server.baseUrl}/api/mcp/simkl/mcp`), requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      },
    });
    try {
      const toolsets = await client.listToolsets();
      await toolsets.s!.simkl_get_profile!.execute!({ action: 'settings' }, {} as never);
    } finally {
      await client.disconnect();
    }

    const db = createClient({ url: `file:${server.dbPath}` });
    let rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 60 && !rows.some(r => String(r.name).includes('simkl_get_profile') && r.endedAt); i++) {
      await new Promise(r => setTimeout(r, 250));
      try {
        rows = (await db.execute("SELECT *, json_extract(metadata, '$.upstreamRequests') AS requests FROM mastra_ai_spans")).rows as unknown as Record<string, unknown>[];
      } catch {}
    }
    db.close();
    const span = rows.find(r => r.name === 'tools/call simkl_get_profile');
    expect(span, `span names: ${rows.map(r => r.name).join(', ')}`).toBeDefined();
    expect(span!.spanType).toBe('mcp_server_request');
    expect(span!.serviceName).toBe('oshi');
    const stored = JSON.stringify(rows, (_, v) => v instanceof ArrayBuffer ? Buffer.from(v).toString() : v);
    expect(stored).not.toContain('structuredContent');
    expect(span!.input).toBeNull();
    expect(span!.output).toBeNull();
    expect(span!.requests).toBe(1);
    expect(span!.entityId).toBe('simkl');
    expect(stored).not.toContain(token);
    expect(stored).not.toMatch(/at-4242-|rt-4242/);
  });
});

it('never exports arbitrary upstream error values or MCP error payloads', async () => {
  const { exporter, ended } = capture();
  const instance = createObservability([exporter]).getDefaultInstance()!;
  const root = instance.startSpan({ type: SpanType.MCP_SERVER_REQUEST, name: 'tools/call simkl_get_lists' });
  const { fetch } = stubFetch(() => json(400, { error: 'PRIVATE_SENTINEL' }));
  const client = new SimklClient({ clientId: 'cid-1', db: memoryDb(), fetch });
  await expect(client.request('GET /users/settings', { accessToken: SIMKL_TOKEN, tracingContext: { currentSpan: root } })).rejects.toThrow();
  root.error({ error: new Error('PRIVATE_SENTINEL') });
  await instance.shutdown();
  expect(JSON.stringify(ended)).not.toContain('PRIVATE_SENTINEL');
  expect(ended.find(s => s.name === 'tools/call simkl_get_lists')?.metadata).toMatchObject({ outcome: 'error' });
});

it.each(['declined', 'cancelled'])('distinguishes a wire-visible %s form from tool failures', async outcome => {
  const { exporter, ended } = capture();
  const instance = createObservability([exporter]).getDefaultInstance()!;
  const root = instance.startSpan({ type: SpanType.MCP_SERVER_REQUEST, name: 'tools/call simkl_update_library' });
  root.end({ output: { isError: true, content: [{ type: 'text', text: `Tool 'simkl_update_library' was ${outcome}` }] } });
  await instance.shutdown();
  expect(ended[0]?.metadata).toMatchObject({ outcome });
});
