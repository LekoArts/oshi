import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { CUSTOM_LIST_URI, CALENDAR_URI, ITEM_CARD_URI, LIBRARY_BOARD_URI } from '../../src/apps/resources';
import { closeAll, connect, replay, setup, type Sent } from '../tools/write/harness';

const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const UI = 'io.modelcontextprotocol/ui';
const URIS = [CUSTOM_LIST_URI, ITEM_CARD_URI, LIBRARY_BOARD_URI, CALENDAR_URI];
const LINKS: Record<string, string> = { simkl_show_list: CUSTOM_LIST_URI, simkl_show_item: ITEM_CARD_URI, simkl_show_library: LIBRARY_BOARD_URI, simkl_show_calendar: CALENDAR_URI };
const FILES = ['item-card.html', 'library-board.html', 'calendar.html'];

afterEach(closeAll);

type Msg = Record<string, any>;

/** Sends `method` reusing a recorded request's envelope (auth, protocol headers, client capabilities). */
function rpc(base: Sent, method: string, params: Msg = {}, opts: { withoutApps?: boolean } = {}) {
  return replay(base, {
    // SEP-2243 routing headers must agree with the body.
    headers: { 'mcp-method': method, ...(typeof params.uri === 'string' ? { 'mcp-name': params.uri } : {}) },
    edit: msg => {
      const meta = msg.params?._meta;
      msg.method = method;
      msg.params = { ...params, _meta: meta };
      if (opts.withoutApps) {
        const caps = meta?.[CAPS];
        if (caps?.extensions) delete caps.extensions[UI];
      }
    },
  }) as Promise<{ result?: Msg; error?: { message: string } }>;
}

async function envelope(serverId: string) {
  const h = await setup();
  const c = await connect(h.instances[0]!, serverId);
  const list = c.sent.find(s => s.body.includes('"tools/list"'));
  if (!list) throw new Error('no tools/list recorded');
  return list;
}

it('announces the configured HTTPS icon in modern discovery', async () => {
  const h = await setup();
  const { client } = await connect(h.instances[0]!, 'simkl');
  expect(Object.values(client.getServerInfo())[0]?.icons).toEqual([
    { src: 'https://oshi.example.test/logo.png', mimeType: 'image/png', sizes: ['90x90'] },
  ]);
});

describe('MCP Apps', () => {
  for (const serverId of ['simkl', 'simkl-write', 'simkl-write-unconfirmed']) {
    it(`${serverId}: resources/list has the 4 ui:// apps with the MCP App MIME type and image CSP`, async () => {
      const base = await envelope(serverId);
      const r = await rpc(base, 'resources/list');
      const apps = (r.result?.resources ?? []).filter((x: Msg) => String(x.uri).startsWith('ui://'));
      expect(apps.map((a: Msg) => a.uri).sort()).toEqual([...URIS].sort());
      for (const a of apps) {
        expect(a.mimeType).toBe('text/html;profile=mcp-app');
        expect(a._meta.ui.csp.resourceDomains).toEqual(['https://wsrv.nl', 'https://simkl.in']);
      }
    });

    it(`${serverId}: each linked tool's resourceUri resolves via resources/read`, async () => {
      const base = await envelope(serverId);
      const tools = (await rpc(base, 'tools/list')).result?.tools as Msg[];
      for (const [name, uri] of Object.entries(LINKS)) {
        const tool = tools.find(t => t.name === name);
        expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
        const read = await rpc(base, 'resources/read', { uri });
        const content = read.result?.contents?.[0];
        expect(content?.mimeType).toBe('text/html;profile=mcp-app');
        expect(content?.text).toContain('<meta http-equiv="Content-Security-Policy"');
      }
      for (const name of ['simkl_get_library', 'simkl_get_watch_history', 'simkl_discover', 'simkl_get_item', 'simkl_calendar', 'simkl_get_lists'])
        expect(tools.some(t => t.name === name), name).toBe(true);
      for (const t of tools) if (!(t.name in LINKS)) expect(t._meta?.ui, t.name).toBeUndefined();
    });
  }

  it('a client without the apps extension sees no app resources or links', async () => {
    const base = await envelope('simkl');
    const resources = (await rpc(base, 'resources/list', {}, { withoutApps: true })).result?.resources ?? [];
    expect(resources.filter((x: Msg) => String(x.uri).startsWith('ui://'))).toEqual([]);
    const tools = (await rpc(base, 'tools/list', {}, { withoutApps: true })).result?.tools as Msg[];
    expect(tools.length).toBe(12);
    for (const t of tools) expect(t._meta?.ui?.resourceUri, t.name).toBeUndefined();
    const read = await rpc(base, 'resources/read', { uri: ITEM_CARD_URI }, { withoutApps: true });
    expect(read.result?.contents).toBeUndefined();
  });

  for (const f of FILES) {
    it(`${f}: restrictive CSP, host-only messages, no innerHTML, only simkl.com links, Simkl attribution`, () => {
      const html = readFileSync(new URL(`../../src/mastra/public/apps/${f}`, import.meta.url), 'utf8');
      expect(html).toContain(
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://wsrv.nl https://simkl.in">`,
      );
      expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(html).toContain('if (e.source !== host) return;');
      expect(html).toContain("/^https:\\/\\/simkl\\.com\\//");
      expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
      // Simkl's API rules ask for its brand mark and a link back.
      expect(html).toContain('https://us.simkl.in/img_favicon/');
      expect(html).toContain("'Powered by Simkl'");
    });
  }
});

it('keeps readable list names and IDs without a second JSON dump in MCP text', async () => {
  const h = await setup();
  const c = await connect(h.instances[0]!, 'simkl');
  await c.call('simkl_get_lists', { action: 'user_lists' });
  const sent = c.sent.find(s => s.body.includes('"tools/call"'))!;
  const result = (await replay(sent)).result!;
  expect(result.structuredContent?.results).toMatchObject({ lists: [{ id: 5, name: 'Mine' }] });
  expect(result.content?.map(c => c.text).join(' ')).toContain('Mine · list ID 5');
  expect(result.content?.map(c => c.text).join(' ')).not.toContain('"lists"');
});
