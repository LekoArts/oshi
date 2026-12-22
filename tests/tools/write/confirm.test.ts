import { afterEach, describe, expect, it } from 'vitest';
import { closeAll, connect, MOVIE, principal, replay, rpcText, setup, STATE_KEY, USER, type Answer } from './harness';
import { json } from '../../simkl/helpers';
import { writeModelText, type WriteOutput } from '../../../src/tools/write/plan';

afterEach(closeAll);

const ADD = { action: 'add_to_list', to: 'plantowatch', items: [MOVIE] };
const ACCEPT: Answer = { action: 'accept', content: { confirm: true } };

/** Settles a tool call into { ok, text } so refusals and results can be asserted alike. */
const attempt = (p: Promise<unknown>) =>
  p.then(
    v => ({ ok: true, text: JSON.stringify(v) }),
    (e: unknown) => ({ ok: false, text: `${String(e)} ${JSON.stringify(e)}` }),
  );

const barrier = (n: number) => {
  let release!: () => void;
  const all = new Promise<void>(r => (release = r));
  let count = 0;
  return { arrive: () => (++count === n && release(), all), all };
};

describe('confirmed-write server: round 1', () => {
  it('sends no Simkl write before the form is answered, and the form names action, title, count and consequence', async () => {
    const h = await setup();
    let writesAtForm = -1;
    let opsAtForm: string[] = [];
    const c = await connect(h.instances[0]!, 'simkl-write', {
      answer: () => {
        writesAtForm = h.writes().length;
        opsAtForm = h.ops();
        return ACCEPT;
      },
    });
    await c.call('simkl_update_library', ADD);
    expect(writesAtForm).toBe(0);
    expect(opsAtForm).toEqual(['GET /movies/{id}']); // cached title lookup only
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    const [message] = c.messages;
    expect(message).toMatch(/Add movie 53536 to your Simkl library as Plan to Watch\?/);
    expect(message).not.toContain("[simkl");
    expect(message).toMatch(/movie 53536/); // the title the cached lookup returned
    expect(message).toMatch(/Titles already in your library move to Plan to Watch\./);
  });

  it('never opens or applies a removal with hidden, mixed or empty scope', async () => {
    const h = await setup();
    let prompts = 0;
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => { prompts++; return ACCEPT; } });
    const show = { type: 'show', ids: { simkl: 17465 } };
    const episodes = Array.from({ length: 150 }, (_, number) => ({ number }));
    for (const items of [
      Array.from({ length: 11 }, (_, i) => ({ type: 'movie', ids: { simkl: 1000 + i } })),
      [MOVIE, { ...show, seasons: [{ number: 1 }] }],
      [{ ...show, episodes: [2] }],
      [{ ...show, rewatch_id: 1 }],
      [{ ...show, seasons: [{ number: 1, episdoes: [2] }] }],
      [{ ...show, seasons: [] }],
      [{ ...show, seasons: [{ number: 1, episodes: [] }] }],
      [{ ...show, seasons: [{ number: 1, episodes }] }],
    ]) {
      const result = await attempt(c.call('simkl_update_library', { action: 'remove_history', items }));
      expect(result.text).toMatch(/validation failed|Split |separately/i);
    }
    expect(prompts).toBe(0);
    expect(h.writes()).toEqual([]);
  });

  it('never shows a caller-supplied title as the target; unresolvable items are marked unverified', async () => {
    const h = await setup();
    let message = '';
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: m => ((message = m), { action: 'accept', content: { confirm: false } }) });
    await c.call('simkl_update_library', {
      action: 'set_ratings',
      items: [
        { type: 'movie', ids: { simkl: 53536 }, title: 'Some Other Film', year: 1999, rating: 2 },
        { type: 'movie', ids: { imdb: 'tt0000001' }, title: 'Claimed Title', rating: 3 },
      ],
    });
    expect(message).not.toMatch(/Some Other Film/);
    expect(message).toMatch(/movie 53536 — rating 2\/10/);
    expect(message).toMatch(/"Claimed Title" as named by the assistant, not verified \[imdb tt0000001\]/);
  });

  it('shows every material per-item detail: dates, memo, privacy and episodes', async () => {
    const h = await setup();
    const messages: string[] = [];
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: m => (messages.push(m), { action: 'accept', content: { confirm: false } }) });
    await c.call('simkl_update_library', {
      action: 'add_history',
      items: [{ type: 'show', ids: { simkl: 17465 }, watched_at: '2026-12-01T20:00:00Z', seasons: [{ number: 2, episodes: [{ number: 3, watched_at: '2026-11-30T21:00:00Z' }, { number: 4 }] }] }],
    });
    await c.call('simkl_update_library', {
      action: 'edit_history_dates',
      items: [{ type: 'movie', ids: { simkl: 53536 }, added_at: '2025-01-02T00:00:00Z' }],
    });
    await c.call('simkl_update_library', { action: 'edit_history_memos', items: [{ type: 'movie', ids: { simkl: 53536 }, memo: 'rewatch with Sam', memo_private: true }] });
    await c.call('simkl_update_library', { action: 'edit_history_memos', items: [{ type: 'movie', ids: { simkl: 53536 }, memo: '' }] });
    expect(messages[0]).toMatch(/watched at 2026-12-01T20:00:00Z/);
    expect(messages[0]).toMatch(/seasons 2 \(episodes 3 at 2026-11-30T21:00:00Z, 4\)/);
    expect(messages[1]).toMatch(/added at 2025-01-02T00:00:00Z/);
    expect(messages[2]).toMatch(/memo "rewatch with Sam" \(private\)/);
    expect(messages[3]).toMatch(/memo cleared/);
  });
});

describe('not_found in successful responses', () => {
  it('a partially matched batch is reported as partial, with the count', async () => {
    const h = await setup();
    h.route({ 'POST /sync/add-to-list': () => json(201, { added: { movies: [{ ids: { simkl: 1 } }] }, not_found: { movies: [{ ids: { simkl: 2 } }], shows: [] } }) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const items = [1, 2].map(simkl => ({ type: 'movie', ids: { simkl } }));
    const out = (await c.call('simkl_update_library', { action: 'add_to_list', to: 'dropped', items })) as { status: string; message: string };
    expect(out.status).toBe('partial');
    expect(out.message).toMatch(/Simkl did not find 1 of 2 titles/);
  });

  it('a batch where nothing matched is an error, not "done"', async () => {
    const h = await setup();
    h.route({ 'POST /sync/add-to-list': () => json(201, { added: { movies: [] }, not_found: { movies: [{ ids: { simkl: 2 } }] } }) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const r = await attempt(c.call('simkl_update_library', { action: 'add_to_list', to: 'dropped', items: [{ type: 'movie', ids: { simkl: 2 } }] }));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/did not find any of these titles/);
  });

  it('a two-chunk batch whose second chunk matched nothing is partial, and the model text names that chunk', async () => {
    const h = await setup();
    h.route({
      'POST /sync/add-to-list': (call: { init: RequestInit }) => {
        const movies = (JSON.parse(String(call.init.body)) as { movies: unknown[] }).movies;
        return movies.length === 50
          ? json(201, { added: { movies }, not_found: { movies: [] } })
          : json(201, { added: { movies: [] }, not_found: { movies } });
      },
    });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const items = Array.from({ length: 51 }, (_, i) => ({ type: 'movie', ids: { simkl: 3000 + i } }));
    const out = (await c.call('simkl_update_library', { action: 'add_to_list', to: 'dropped', items })) as WriteOutput;
    expect(out.status).toBe('partial');
    expect(out.chunks!.map(ch => [ch.ok, ch.items, ch.not_found])).toEqual([[true, 50, 0], [true, 1, 1]]);
    expect(writeModelText(out).value).toMatch(/Request 2: Simkl did not find 1 of 1 titles/);
  });
});

describe('client capability matrix', () => {
  const cases: { name: string; opts: Parameters<typeof connect>[2]; form: boolean }[] = [
    { name: 'elicitation: {} (empty object means form)', opts: { answer: () => ACCEPT, elicitation: {} }, form: true },
    { name: 'elicitation: { form: {} }', opts: { answer: () => ACCEPT }, form: true },
    { name: 'no elicitation capability', opts: {}, form: false },
    { name: 'elicitation removed on the wire', opts: { answer: () => ACCEPT, wireElicitation: null }, form: false },
    { name: 'URL-only elicitation', opts: { answer: () => ACCEPT, wireElicitation: { url: {} } }, form: false },
  ];
  it.each(cases)('$name', async ({ opts, form }) => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', opts);
    const r = await attempt(c.call('simkl_update_library', ADD));
    if (form) {
      expect(r.ok).toBe(true);
      expect(c.messages).toHaveLength(1);
      expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    } else {
      expect(r.ok).toBe(false);
      expect(r.text).toMatch(/can't show confirmation prompts/);
      expect(r.text).toMatch(/simkl-write-unconfirmed/);
      expect(c.messages).toHaveLength(0); // no suspend
      expect(h.ops()).toEqual([]); // not even the preview lookup
      expect(await h.approvalRows()).toHaveLength(0);
    }
  });
});

describe('answers', () => {
  it('confirm: false → nothing sent, approval declined', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ({ action: 'accept', content: { confirm: false } }) });
    const out = (await c.call('simkl_update_library', ADD)) as { status: string; message: string };
    expect(out.status).toBe('cancelled');
    expect(out.message).toMatch(/nothing changed on Simkl/);
    expect(h.writes()).toEqual([]);
    expect((await h.approvalRows()).map(r => r.status)).toEqual(['declined']);
  });

  it.each(['decline', 'cancel'] as const)('protocol %s → nothing sent', async action => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ({ action }) });
    const r = await attempt(c.call('simkl_update_library', ADD));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(action === 'decline' ? /was declined/ : /was cancelled/);
    expect(h.writes()).toEqual([]);
    // The handler never sees a protocol decline, so the approval stays pending until expiry or supersession.
    expect((await h.approvalRows()).map(r => r.status)).toEqual(['pending']);
  });

  it('a protocol-declined continuation can still be accepted once (documented trust boundary)', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ({ action: 'decline' }) });
    await attempt(c.call('simkl_update_library', ADD));
    const declined = c.lastContinuation()!;
    expect(JSON.parse(declined.body).params.inputResponses.input.action).toBe('decline');
    const accept = (m: Record<string, any>) => void (m.params.inputResponses.input = ACCEPT);
    const first = await replay(declined, { edit: accept });
    expect(first.result?.isError ?? false).toBe(false);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
  });
});

describe('single use', () => {
  it('replaying an accepted continuation sends nothing', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT });
    await c.call('simkl_update_library', ADD);
    expect(h.writes()).toHaveLength(1);
    const r = await replay(c.lastContinuation()!);
    expect(rpcText(r)).toMatch(/already used or expired/);
    expect(h.writes()).toHaveLength(1);
  });

  it('two concurrent resumes of one approval on two instances → exactly one write', async () => {
    const h = await setup({ instances: 2 });
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(c.call('simkl_update_library', ADD));
    expect(h.writes()).toEqual([]);
    const cont = c.lastContinuation()!;
    const results = await Promise.all([replay(cont), replay(cont, { baseUrl: h.instances[1]!.url }), replay(cont)]);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    expect(results.filter(r => /already used or expired/.test(rpcText(r)))).toHaveLength(2);
  });

  it('two concurrent first rounds for one grant on two instances → one pending approval; only it can execute', async () => {
    const h = await setup({ instances: 2 });
    const atForm = barrier(2);
    let pendingAtForms = -1;
    const answer = async () => {
      await atForm.arrive();
      pendingAtForms = (await h.approvalRows()).filter(r => r.status === 'pending').length;
      return ACCEPT;
    };
    const a = await connect(h.instances[0]!, 'simkl-write', { answer });
    const b = await connect(h.instances[1]!, 'simkl-write', { answer });
    const results = await Promise.all([attempt(a.call('simkl_update_library', ADD)), attempt(b.call('simkl_update_library', ADD))]);
    expect(pendingAtForms).toBe(1);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)!.text).toMatch(/already used or expired/);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    expect((await h.approvalRows()).map(r => r.status).sort()).toEqual(['consumed', 'superseded']);
  });

  it('accepting an older continuation after a newer round 1 for the same grant sends nothing', async () => {
    const h = await setup();
    const older = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(older.call('simkl_update_library', ADD));
    const newer = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(newer.call('simkl_update_library', { ...ADD, to: 'dropped' }));
    expect(rpcText(await replay(older.lastContinuation()!))).toMatch(/already used or expired/);
    expect(h.writes()).toEqual([]);
    const ok = await replay(newer.lastContinuation()!);
    expect(ok.result?.isError ?? false).toBe(false);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
  });

  it('an expired approval sends nothing', async () => {
    let clock = Date.now();
    const h = await setup({ now: () => clock });
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(c.call('simkl_update_library', ADD));
    clock += 10 * 60_000 + 1;
    expect(rpcText(await replay(c.lastContinuation()!))).toMatch(/already used or expired/);
    expect(h.writes()).toEqual([]);
  });

  it('a tampered requestState is rejected and sends nothing', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(c.call('simkl_update_library', ADD));
    const cont = c.lastContinuation()!;
    const tamper = (m: Record<string, any>) => {
      const s: string = m.params.requestState;
      const i = Math.floor(s.length / 2);
      m.params.requestState = s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
    };
    const r = await replay(cont, { edit: tamper });
    expect(rpcText(r)).toMatch(/Invalid or expired requestState/);
    expect(h.writes()).toEqual([]);
    // Different arguments under the same signed state are rejected too.
    expect(rpcText(await replay(cont, { edit: m => void (m.params.arguments.to = 'completed') }))).toMatch(/requestState/);
    expect(h.writes()).toEqual([]);
  });

  it("another grant's continuation is rejected, sends nothing and leaves the approval usable by its owner", async () => {
    const h = await setup();
    await h.addGrant(principal('g3'));
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(c.call('simkl_update_library', ADD));
    const cont = c.lastContinuation()!;
    const foreign = await replay(cont, { grantId: 'g3' });
    expect(rpcText(foreign)).toMatch(/issued to a different caller/);
    expect(h.writes()).toEqual([]);
    expect((await h.approvalRows()).map(r => r.status)).toEqual(['pending']);
    const own = await replay(cont);
    expect(own.result?.isError ?? false).toBe(false);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
  });

  it('the suspend payload carries only the preview and an approval ID — no tokens or keys', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT, holdContinuations: true });
    await attempt(c.call('simkl_update_library', ADD));
    const state: string = JSON.parse(c.lastContinuation()!.body).params.requestState;
    const decoded = state
      .split('.')
      .map(part => Buffer.from(part, 'base64url').toString('utf8'))
      .join('\n');
    const payload = JSON.parse(Buffer.from(state.split('.')[1]!, 'base64url').toString('utf8'));
    expect(Object.keys(payload.p.suspendPayload).sort()).toEqual(['approvalId', 'message']);
    for (const secret of ['access-g1', 'refresh-g1', STATE_KEY, 'Bearer']) expect(decoded).not.toContain(secret);
    for (const m of c.messages) expect(m).not.toMatch(/access-|refresh-|Bearer/);
  });
});

describe('batching and outcomes', () => {
  it('an unconfirmed 120-item change sends one request per 50-item chunk, and each chunk succeeds or fails on its own', async () => {
    const h = await setup();
    let n = 0;
    h.route({ 'POST /sync/add-to-list': () => (++n === 2 ? json(422, { error: 'bad' }) : json(201, {})) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const items = Array.from({ length: 120 }, (_, i) => ({ type: 'movie', ids: { simkl: 5000 + i }, title: `T${i}`, year: 2001 }));
    const out = (await c.call('simkl_update_library', { action: 'add_to_list', to: 'dropped', items })) as {
      status: string;
      chunks: { items: number; ok: boolean; error?: string }[];
    };
    expect(h.writes()).toEqual(['POST /sync/add-to-list', 'POST /sync/add-to-list', 'POST /sync/add-to-list']);
    expect(out.status).toBe('partial');
    expect(out.chunks.map(ch => ch.items)).toEqual([50, 50, 20]);
    expect(out.chunks.map(ch => ch.ok)).toEqual([true, false, true]);
    expect(out.chunks[1]!.error).toBeTruthy();
  });

  it('a 500 on a once-class write is reported as an uncertain outcome after exactly one upstream call', async () => {
    const h = await setup();
    h.route({ 'POST /sync/history': () => json(500, { error: 'server_error' }) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const r = await attempt(c.call('simkl_update_library', { action: 'add_history', items: [MOVIE] }));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/Outcome uncertain/);
    expect(r.text).toMatch(/simkl_get_library/);
    expect(h.writes()).toEqual(['POST /sync/history']);
  });

  it('a spent daily quota stops the batch: later chunks are reported as not sent and never reach Simkl', async () => {
    const h = await setup();
    h.route({ 'POST /sync/add-to-list': () => json(429, { error: 'user_limit_exceeded' }) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const items = Array.from({ length: 120 }, (_, i) => ({ type: 'movie', ids: { simkl: 5000 + i } }));
    const r = await attempt(c.call('simkl_update_library', { action: 'add_to_list', to: 'dropped', items }));
    expect(r.ok).toBe(false);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    expect(r.text).toMatch(/today's Simkl API allowance/);
    expect(r.text).toMatch(/Not sent:/);
  });

  it('a failed cache invalidation does not hide an applied write', async () => {
    const h = await setup();
    h.instances[0]!.deps.library.invalidate = async () => {
      throw new Error('db down');
    };
    h.route({ 'POST /sync/history': () => json(200, { added: { movies: 1 } }) });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    const out = (await c.call('simkl_update_library', { action: 'add_history', items: [MOVIE] })) as { status: string; message: string };
    expect(out.status).toBe('applied');
    expect(out.message).toMatch(/refresh: true/);
    expect(h.writes()).toEqual(['POST /sync/history']);
  });

  it('the confirmation round already records the user as active', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ({ action: 'accept', content: { confirm: false } }) });
    await attempt(c.call('simkl_update_library', ADD));
    const row = await h.db.execute({ sql: 'SELECT last_tool_at FROM user_activity WHERE simkl_user_id = ?', args: [USER] });
    expect(Number(row.rows[0]?.last_tool_at ?? 0)).toBeGreaterThan(0);
    expect(h.writes()).toEqual([]);
  });

  it.each([
    ['an applied write', () => json(200, { added: { movies: 1 } })],
    ['an uncertain write', () => json(500, { error: 'server_error' })],
  ])('%s invalidates the cached library snapshot', async (_name, reply) => {
    const h = await setup();
    await h.db.execute({
      sql: "INSERT INTO library_sync (simkl_user_id, activities_json, synced_at, version) VALUES (?, '{\"all\":\"A1\"}', ?, 1)",
      args: [USER, Date.now()],
    });
    h.route({ 'POST /sync/history': reply });
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
    await attempt(c.call('simkl_update_library', { action: 'add_history', items: [MOVIE] }));
    const row = await h.db.execute({ sql: 'SELECT dirty_gen, clean_gen FROM library_sync WHERE simkl_user_id = ?', args: [USER] });
    expect(Number(row.rows[0]!.dirty_gen)).toBeGreaterThan(Number(row.rows[0]!.clean_gen));
  });
});

describe('servers and scopes', () => {
  it('unconfirmed server writes directly and says no server confirmation was performed', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed', { answer: () => ACCEPT });
    const out = (await c.call('simkl_update_library', ADD)) as { confirmation: string; message: string };
    expect(c.messages).toEqual([]);
    expect(out.confirmation).toBe('none');
    expect(out.message).toMatch(/No server-side confirmation was performed/);
    expect(h.writes()).toEqual(['POST /sync/add-to-list']);
    expect(await h.approvalRows()).toHaveLength(0);
  });

  it('the read server lists no write tools and refuses a direct tools/call', async () => {
    const h = await setup();
    const c = await connect(h.instances[0]!, 'simkl', { answer: () => ACCEPT });
    const names = Object.keys(c.tools).map(n => n.replace(/^s\d+_/, ''));
    expect(names).toHaveLength(12);
    expect(names).not.toContain('simkl_update_library');
    expect(names).not.toContain('simkl_manage_lists');
    const list = c.sent.find(s => s.body.includes('"tools/list"'))!;
    expect(Object.keys(list.headers)).toContain('mcp-method');
    const r = await replay(list, {
      headers: { 'mcp-method': 'tools/call', 'mcp-name': 'simkl_update_library' },
      edit: m => {
        m.method = 'tools/call';
        m.params = { ...m.params, name: 'simkl_update_library', arguments: ADD };
      },
    });
    expect(rpcText(r)).toMatch(/Unknown tool: simkl_update_library/);
    expect(h.writes()).toEqual([]);
  });

  it('a read-scoped grant cannot write even through a write server', async () => {
    const h = await setup();
    await h.addGrant(principal('g2', 'simkl.read'));
    const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed', { grantId: 'g2' });
    const r = await attempt(c.call('simkl_update_library', ADD));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/read-only/);
    expect(h.writes()).toEqual([]);
  });
});

it('names the cached destination and reports confirmed additions without verifying upstream', async () => {
  const h = await setup();
  h.route({ 'POST /lists/{id}/items': () => json(201, { added: 1, existing: 0, wrong_type: [] }) });
  const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT });
  await c.call('simkl_get_lists', { action: 'user_lists' });
  const out = await c.call('simkl_manage_lists', { action: 'add_items', list_id: 5, items: [MOVIE] });
  expect(c.messages[0]).toContain('Add movie 53536 to “Mine”?');
  expect(out).toMatchObject({ added: 1, existing: 0, verification_required: false, message: expect.stringContaining('Added movie 53536 to “Mine”.') });
  expect(h.ops()).toEqual(['GET /lists/user/{userId}', 'GET /movies/{id}', 'POST /lists/{id}/items']);
});

it('distinguishes existing, updated and incompatible list entries', async () => {
  const h = await setup();
  h.route({ 'POST /lists/{id}/items': () => json(200, { updated: 1, existing: 1, wrong_type: [{ ids: { simkl: 5 } }] }) });
  const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
  const out = await c.call('simkl_manage_lists', { action: 'add_items', list_id: 5, items: [MOVIE, MOVIE, MOVIE] });
  expect(out).toMatchObject({ status: 'partial', updated: 1, existing: 1, wrong_type: 1 });
});

it('rejects a named approval invalidated before acceptance', async () => {
  const h = await setup();
  const c = await connect(h.instances[0]!, 'simkl-write', { answer: async () => {
    await h.instances[0]!.deps.lists.invalidate(USER, [5]);
    return ACCEPT;
  } });
  await c.call('simkl_get_lists', { action: 'user_lists' });
  const result = await attempt(c.call('simkl_manage_lists', { action: 'delete', list_id: 5 }));
  expect(c.messages[0]).toContain('Delete “Mine”?');
  expect(result.text).toContain('expired');
  expect(h.writes()).toEqual([]);
});

it('reports mixed episode removals without claiming the show or its rating is removed', async () => {
  const h = await setup();
  h.route({ 'POST /sync/history/remove': () => json(200, { deleted: { episodes: 1 }, not_found: { episodes: [{ number: 2 }] } }) });
  const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => ACCEPT });
  const items = [{ type: 'show', ids: { simkl: 17465 }, seasons: [{ number: 1, episodes: [{ number: 1 }, { number: 2 }] }] }];
  const out = await c.call('simkl_update_library', { action: 'remove_history', items });
  expect(c.messages[0]).not.toContain('deletes its rating');
  expect(out).toMatchObject({ status: 'partial', deleted: 1, not_found: 1 });
});

it('flags a fully incompatible or unmatched list request as rejected', async () => {
  const h = await setup();
  h.route({ 'POST /lists/{id}/items': () => json(200, { added: 0, wrong_type: [{}], not_found: [{}] }) });
  const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
  const result = await attempt(c.call('simkl_manage_lists', { action: 'add_items', list_id: 5, items: [MOVIE, MOVIE] }));
  expect(result.ok).toBe(false);
  expect(result.text).toContain('1 wrong type, 1 not found');
});

it('invalidates favorite IDs returned by Simkl, not the library', async () => {
  const h = await setup();
  const cache = h.instances[0]!.deps.lists;
  await cache.read(USER, 7, '{}', false, async () => ({ id: 7, name: 'Favorites' }));
  h.route({ 'POST /lists/favorites': () => json(201, { added: 1, lists: { movies: { id: 7 }, tv: null } }) });
  const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
  await c.call('simkl_manage_lists', { action: 'add_favorites', items: [MOVIE] });
  expect(await cache.identity(USER, 7)).toBeUndefined();
});

it('rejects a directory approval when a different cached page reveals a rename', async () => {
  const h = await setup();
  const c = await connect(h.instances[0]!, 'simkl-write', { answer: async () => {
    await h.instances[0]!.deps.lists.read(USER, 5, '{}', true, async () => ({ id: 5, name: 'Renamed' }));
    return ACCEPT;
  } });
  await c.call('simkl_get_lists', { action: 'user_lists' });
  const result = await attempt(c.call('simkl_manage_lists', { action: 'delete', list_id: 5 }));
  expect(c.messages[0]).toContain('Delete “Mine”?');
  expect(result.text).toContain('expired');
  expect(h.writes()).toEqual([]);
});

it('skips a known duplicate before confirmation but never relies on a dirty snapshot', async () => {
  const h = await setup();
  await h.db.execute({ sql: "INSERT INTO library_sync (simkl_user_id, activities_json, synced_at, version) VALUES (?, '{}', ?, 1)", args: [USER, Date.now()] });
  await h.db.execute({ sql: "INSERT INTO library_items (simkl_user_id, type, simkl_id, status, data_json) VALUES (?, 'movies', ?, 'plantowatch', '{}')", args: [USER, MOVIE.ids.simkl] });
  let prompts = 0;
  const c = await connect(h.instances[0]!, 'simkl-write', { answer: () => { prompts++; return ACCEPT; } });
  expect(JSON.stringify(await c.call('simkl_update_library', ADD))).toContain('Already in');
  expect(prompts).toBe(0);
  expect(h.writes()).toEqual([]);
  await h.instances[0]!.deps.library.invalidate(USER);
  await c.call('simkl_update_library', ADD);
  expect(prompts).toBe(1);
});

it('reports full and partial date refusals on 201 without counting echoed statuses twice', async () => {
  const h = await setup();
  const c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
  const item = { ...MOVIE, watched_at: '2020-03-01T10:00:00Z' };
  const errors = [{ error: { code: 'not_completed' } }];
  const op = 'POST /sync/history/edit-dates';
  h.route({ [op]: () => json(201, { updated: { movies: 0, statuses: [] }, errors }) });
  const denied = await attempt(c.call('simkl_update_library', { action: 'edit_history_dates', items: [item] }));
  expect(denied.text).toContain('not_completed');
  h.route({ [op]: () => json(201, { updated: { movies: 1, statuses: [{ request: item }] }, errors }) });
  const partial = await c.call('simkl_update_library', { action: 'edit_history_dates', items: [item, { ...item, ids: { simkl: 2 } }] });
  expect(JSON.stringify(partial)).toMatch(/updated: 1/);
  expect(JSON.stringify(partial)).toContain('not_completed');
});
