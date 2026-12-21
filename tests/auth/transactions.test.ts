import { describe, expect, it } from 'vitest';
import { readBody } from '../../src/auth/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { appDatabaseUrl, openDb, storeDatabaseUrl, writeTransaction } from '../../src/auth/store';
import { createSimklStub } from '../helpers/simkl-stub';
import { authorizeUrl, challengeOf, newVerifier, openConsent, REDIRECT_URI, register, simklCallback, submitConsent, tokenRequest } from '../helpers/oauth-flow';
import { BASE, createHarness, fileDb, RES, type Harness } from './harness';

/** Runs the flow up to (not including) the code exchange and returns what the exchange needs. */
async function toCode(h: Harness, resource = RES.read, simklCode = 'read-5') {
  const clientId = (await register(h.send, BASE)).json.client_id!;
  const verifier = newVerifier();
  const consent = await openConsent(h.send, authorizeUrl(BASE, { clientId, resource, challenge: challengeOf(verifier) }));
  const approved = await submitConsent(h.send, BASE, consent);
  const state = new URL(approved.headers.get('location')!).searchParams.get('state')!;
  const cb = await simklCallback(h.send, BASE, { cookie: consent.cookie, state, code: simklCode });
  const code = new URL(cb.headers.get('location')!).searchParams.get('code')!;
  const exchange = (send = h.send) =>
    tokenRequest(send, BASE, { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier, resource });
  return { clientId, exchange };
}

const count = async (h: Harness, sql: string) => Number((await h.db.execute(sql)).rows[0]![0]);

describe('atomic issuance', () => {
  it('a failure inside the issuing transaction rolls back: the code is not burnt and no token exists', async () => {
    const h = await createHarness();
    const { exchange } = await toCode(h);
    h.server.beforeCommit = async () => {
      throw new Error('crash before commit');
    };
    await expect(exchange()).rejects.toThrow(/crash before commit/);
    expect(await count(h, 'SELECT COUNT(*) FROM access_tokens')).toBe(0);
    expect(await count(h, 'SELECT COUNT(*) FROM refresh_tokens')).toBe(0);
    expect(await count(h, 'SELECT COUNT(*) FROM auth_codes WHERE used_at IS NOT NULL')).toBe(0);
    h.server.beforeCommit = undefined;
    const ok = await exchange();
    expect(ok.res.status).toBe(200);
    expect(await h.server.authenticate(ok.json.access_token, RES.read)).not.toBeNull();
  });

  it('a failure while rotating a refresh token rolls back: the old token stays valid and nothing new survives', async () => {
    const h = await createHarness();
    const { clientId, exchange } = await toCode(h);
    const first = await exchange();
    const refresh = () =>
      tokenRequest(h.send, BASE, { grant_type: 'refresh_token', refresh_token: first.json.refresh_token, client_id: clientId, resource: RES.read });
    h.server.beforeCommit = async () => {
      throw new Error('crash before commit');
    };
    await expect(refresh()).rejects.toThrow(/crash before commit/);
    const old = (await h.db.execute('SELECT rotated_at, replaced_by FROM refresh_tokens')).rows;
    expect(old).toHaveLength(1);
    expect(old[0]!.rotated_at).toBeNull();
    expect(old[0]!.replaced_by).toBeNull();
    expect(await count(h, 'SELECT COUNT(*) FROM access_tokens')).toBe(1);
    h.server.beforeCommit = undefined;
    const ok = await refresh();
    expect(ok.res.status).toBe(200);
    expect(await h.server.authenticate(ok.json.access_token, RES.read)).not.toBeNull();
  });

  it('a revocation from another connection during issuance ends up revoking the tokens just issued', async () => {
    const [dbA, dbB] = fileDb(2);
    const stub = createSimklStub();
    const a = await createHarness({ db: dbA, stub });
    const b = await createHarness({ db: dbB, stub });
    const { exchange } = await toCode(a);
    const grantId = String((await a.db.execute('SELECT id FROM grants')).rows[0]!.id);

    let release!: () => void;
    let entered!: () => void;
    const inTx = new Promise<void>(r => (entered = r));
    a.server.beforeCommit = () => {
      entered();
      return new Promise<void>(r => (release = r));
    };
    const issuing = exchange();
    await inTx;
    const revoking = b.server.revokeGrant(grantId); // blocked on A's write lock until A commits
    await new Promise(r => setTimeout(r, 50));
    release();
    const issued = await issuing;
    await revoking;

    expect(issued.res.status).toBe(200);
    expect(await a.server.authenticate(issued.json.access_token, RES.read)).toBeNull();
    expect(await count(a, "SELECT COUNT(*) FROM refresh_tokens WHERE revoked = 0")).toBe(0);
    expect(await count(a, "SELECT COUNT(*) FROM grants WHERE status = 'revoked' AND simkl_refresh_enc = ''")).toBe(1);
  });

  it('a grant revoked on another connection before the exchange issues nothing', async () => {
    const [dbA, dbB] = fileDb(2);
    const stub = createSimklStub();
    const a = await createHarness({ db: dbA, stub });
    const b = await createHarness({ db: dbB, stub });
    const { exchange } = await toCode(a);
    await b.server.revokeGrant(String((await a.db.execute('SELECT id FROM grants')).rows[0]!.id));
    const r = await exchange();
    expect(r.res.status).toBe(400);
    expect(r.json.error).toBe('invalid_grant');
    expect(await count(a, 'SELECT COUNT(*) FROM access_tokens')).toBe(0);
  });
});

describe('revocation is crash-safe', () => {
  it('credentials are erased in the same transaction that ends the grant, before Simkl is called', async () => {
    const h = await createHarness();
    const { exchange } = await toCode(h);
    await exchange();
    const grantId = String((await h.db.execute('SELECT id FROM grants')).rows[0]!.id);
    let release!: () => void;
    let calledSimkl!: () => void;
    const atSimkl = new Promise<void>(r => (calledSimkl = r));
    h.stub.state.onRevoke = () => {
      calledSimkl();
      return new Promise<void>(r => (release = r)); // Simkl hangs (or the process dies here)
    };
    const revoking = h.server.revokeGrant(grantId);
    await atSimkl;
    const row = (await h.db.execute({ sql: 'SELECT status, simkl_access_enc, simkl_refresh_enc FROM grants WHERE id = ?', args: [grantId] })).rows[0]!;
    expect(row.status).toBe('revoked');
    expect(row.simkl_access_enc).toBe('');
    expect(row.simkl_refresh_enc).toBe('');
    release();
    await revoking;
  });

  it('a failing Simkl revoke still leaves the grant revoked and erased', async () => {
    const h = await createHarness();
    const { exchange } = await toCode(h);
    await exchange();
    h.stub.state.onRevoke = () => {
      throw new Error('simkl down');
    };
    await h.server.revokeGrant(String((await h.db.execute('SELECT id FROM grants')).rows[0]!.id));
    expect(await count(h, "SELECT COUNT(*) FROM grants WHERE status = 'revoked' AND simkl_access_enc = '' AND simkl_refresh_enc = ''")).toBe(1);
  });

  it('sweeping erases credentials left on any ended grant', async () => {
    const h = await createHarness();
    const { exchange } = await toCode(h);
    await exchange();
    await h.db.execute("UPDATE grants SET status = 'dead'"); // e.g. an older version crashed mid-cleanup
    await h.server.sweep();
    expect(await count(h, "SELECT COUNT(*) FROM grants WHERE simkl_access_enc != '' OR simkl_refresh_enc != ''")).toBe(0);
  });
});

describe('opportunistic sweeping', () => {
  it('never blocks the request that triggered it, and runs one sweep at a time', async () => {
    let sweeps = 0;
    let release!: () => void;
    const h = await createHarness({ extra: { random: () => 0 } }); // every request triggers a sweep
    const original = h.server.sweep.bind(h.server);
    let finished!: () => void;
    const firstDone = new Promise<void>(r => (finished = r));
    h.server.sweep = async () => {
      sweeps += 1;
      await new Promise<void>(r => (release = r)); // a sweep stuck on a slow Simkl revoke
      await original();
      finished();
    };
    const started = Date.now();
    const r1 = await register(h.send, BASE);
    const r2 = await register(h.send, BASE);
    expect(r1.res.status).toBe(201);
    expect(r2.res.status).toBe(201);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(sweeps).toBe(1);
    release();
    await firstDone;
    await new Promise(r => setImmediate(r)); // let the sweep's own settlement run
    let started2!: () => void;
    const second = new Promise<void>(r => (started2 = r));
    h.server.sweep = async () => {
      sweeps += 1;
      started2();
    };
    await register(h.send, BASE);
    await second;
    expect(sweeps).toBe(2); // a finished sweep does not block the next one
  });
});

describe('request body limits', () => {
  it('cancels an unknown-length stream as soon as it passes the limit, without reading the rest', async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const req = new Request(`${BASE}/oauth/register`, { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect(req.headers.get('content-length')).toBeNull();
    expect(await readBody(req, 4 * 1024)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(8);
  });

  it('rejects a declared oversize body without reading it', async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    }, { highWaterMark: 0 });
    const req = new Request(`${BASE}/oauth/register`, { method: 'POST', body, headers: { 'content-length': '999999' }, duplex: 'half' } as RequestInit);
    expect(await readBody(req, 1024)).toBeNull();
    expect(pulled).toBe(false);
  });
});

describe('local database gate', () => {
  it('refuses a client call made inside writeTransaction instead of deadlocking on its own gate', async () => {
    const [db] = fileDb(1);
    await db!.execute('CREATE TABLE t (x)');
    await expect(writeTransaction(db!, async () => db!.execute('SELECT 1'))).rejects.toThrow(/inside writeTransaction/);
    expect((await db!.execute('SELECT COUNT(*) FROM t')).rows[0]![0]).toBe(0); // gate released afterwards
  });

  it('releases the gate however a transaction ends (commit, rollback, close, failed callback)', async () => {
    const [db, other] = fileDb(2);
    await db!.execute('CREATE TABLE t (x)');
    const otherRead = () => other!.execute('SELECT COUNT(*) FROM t'); // would hang if the gate were still held
    let tx = await db!.transaction('write');
    await tx.execute('INSERT INTO t VALUES (1)');
    await tx.commit();
    expect((await otherRead()).rows[0]![0]).toBe(1); // released by commit, before close
    tx.close();
    tx = await db!.transaction('write');
    await tx.rollback();
    expect((await otherRead()).rows[0]![0]).toBe(1); // released by rollback, before close
    tx.close();
    tx = await db!.transaction('write');
    tx.close();
    await expect(writeTransaction(db!, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await other!.execute('INSERT INTO t VALUES (2)');
    expect((await other!.execute('SELECT COUNT(*) FROM t')).rows[0]![0]).toBe(2);
  });

  it('two clients for one file under different spellings share the gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'simkl-gate-'));
    const abs = join(dir, 'db.sqlite');
    const a = openDb(`file:${abs}`);
    const b = openDb(`file:${relative(process.cwd(), abs)}`);
    try {
      await a.execute('CREATE TABLE t (x)');
      const order: string[] = [];
      const txA = await a.transaction('write');
      await txA.execute('INSERT INTO t VALUES (1)');
      const bDone = writeTransaction(b, async tx => {
        order.push('b-begin');
        await tx.execute('INSERT INTO t VALUES (2)');
        await tx.commit();
      });
      await new Promise(r => setTimeout(r, 30));
      order.push('a-commit');
      await txA.commit();
      txA.close();
      await bDone;
      expect(order).toEqual(['a-commit', 'b-begin']);
      expect((await a.execute('SELECT COUNT(*) FROM t')).rows[0]![0]).toBe(2);
    } finally {
      a.close();
      b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the app tables apart from Mastra\'s store locally, shares Turso, and treats an empty variable as unset', () => {
    expect(storeDatabaseUrl('')).toBe('file:./mastra.db');
    expect(appDatabaseUrl('')).toBe('file:./mastra.oshi.db');
    expect(appDatabaseUrl(undefined)).toBe('file:./mastra.oshi.db');
    expect(appDatabaseUrl('file:/tmp/x/test.db')).toBe('file:/tmp/x/test.oshi.db');
    expect(appDatabaseUrl('file:/tmp/x/data')).toBe('file:/tmp/x/data.oshi');
    expect(appDatabaseUrl('file:./a.db?mode=rwc')).toBe('file:./a.oshi.db?mode=rwc');
    expect(appDatabaseUrl('libsql://db.turso.io')).toBe('libsql://db.turso.io');
  });
});
