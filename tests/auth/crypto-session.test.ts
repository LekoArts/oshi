import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, parseEncryptionKey, requireStrongKey, safeEqual } from '../../src/auth/crypto';
import { encrypt as enc } from '../../src/auth/crypto';
import { GrantInactiveError, REFRESH_AHEAD_MS, SimklSessions } from '../../src/auth/simkl-session';
import { migrate } from '../../src/auth/store';
import { createSimklStub } from '../helpers/simkl-stub';
import { fileDb, KEY } from './harness';

describe('crypto', () => {
  it('round-trips with a versioned format and a fresh IV each time', () => {
    const a = encrypt(KEY, 'secret-token');
    const b = encrypt(KEY, 'secret-token');
    expect(a).toMatch(/^v1:/);
    expect(a).not.toBe(b);
    expect(decrypt(KEY, a)).toBe('secret-token');
  });

  it('fails on tampered ciphertext, tag, or the wrong key', () => {
    const p = encrypt(KEY, 'secret-token').split(':');
    const flip = (s: string) => Buffer.from(Buffer.from(s, 'base64url').map((x, i) => (i === 0 ? x ^ 1 : x))).toString('base64url');
    expect(() => decrypt(KEY, [p[0], p[1], flip(p[2]!), p[3]].join(':'))).toThrow();
    expect(() => decrypt(KEY, [p[0], p[1], p[2], flip(p[3]!)].join(':'))).toThrow();
    expect(() => decrypt(Buffer.alloc(32, 1), p.join(':'))).toThrow();
  });

  it('requires a 32-byte key and a strong request-state key', () => {
    expect(() => parseEncryptionKey(undefined)).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => parseEncryptionKey(Buffer.alloc(16).toString('base64'))).toThrow();
    expect(parseEncryptionKey(Buffer.alloc(32, 3).toString('base64'))).toHaveLength(32);
    expect(() => requireStrongKey('short', 'MCP_REQUEST_STATE_KEY')).toThrow(/MCP_REQUEST_STATE_KEY/);
  });

  it('safeEqual compares strings of any length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('Simkl sessions', () => {
  let t = 1_800_000_000_000;
  async function setup(expiresInMs: number, instances = 1) {
    t = 1_800_000_000_000;
    const dbs = fileDb(instances);
    await migrate(dbs[0]!);
    const stub = createSimklStub();
    await dbs[0]!.execute({
      sql: `INSERT INTO grants (id, simkl_user_id, client_id, resource, scope, simkl_access_enc, simkl_refresh_enc, simkl_scope, simkl_expires_at, status, refreshing_until, created_at)
            VALUES ('g1', 12, 'c', 'r', 'simkl.read', ?, ?, 'media:read', ?, 'active', 0, ?)`,
      args: [enc(KEY, 'at-12-0'), enc(KEY, 'rt-12'), t + expiresInMs, t],
    });
    const sessions = dbs.map(
      db => new SimklSessions({ db, key: KEY, simkl: { clientId: 'cid', clientSecret: 's', apiBaseUrl: 'http://stub', fetch: stub.fetch }, now: () => t, sleep: async ms => void (t += ms) }),
    );
    return { db: dbs[0]!, stub, sessions };
  }
  const grant = async (db: Awaited<ReturnType<typeof setup>>['db']) => (await db.execute("SELECT * FROM grants WHERE id='g1'")).rows[0]!;

  it('uses the stored token while more than a day remains', async () => {
    const { stub, sessions } = await setup(REFRESH_AHEAD_MS + 60_000);
    expect((await sessions[0]!.get('g1')).accessToken).toBe('at-12-0');
    expect(stub.calls).toHaveLength(0);
  });

  it('refreshes inside the last day: access token updated, refresh string unchanged (non-rotating)', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    const before = await grant(db);
    const s = await sessions[0]!.get('g1');
    expect(s.accessToken).toMatch(/^at-12-\d+$/);
    expect(s.accessToken).not.toBe('at-12-0');
    const after = await grant(db);
    expect(after.simkl_refresh_enc).toBe(before.simkl_refresh_enc);
    expect(Number(after.simkl_expires_at)).toBeGreaterThan(t + REFRESH_AHEAD_MS);
    const call = stub.calls.find(c => c.path === '/oauth2/token')!;
    expect(call.form?.get('grant_type')).toBe('refresh_token');
    expect(call.form?.get('refresh_token')).toBe('rt-12');
  });

  it('two instances refreshing concurrently make one upstream refresh', async () => {
    const { stub, sessions } = await setup(REFRESH_AHEAD_MS - 1, 2);
    const [a, b] = await Promise.all([sessions[0]!.get('g1'), sessions[1]!.get('g1')]);
    expect(a.accessToken).toBe(b.accessToken);
    expect(stub.calls.filter(c => c.path === '/oauth2/token')).toHaveLength(1);
  });

  it('invalid_grant after another instance already refreshed does not kill the grant', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    const stale = String((await grant(db)).simkl_access_enc);
    // another instance refreshed: the stored token changed
    await db.execute({ sql: "UPDATE grants SET simkl_access_enc = ?, simkl_expires_at = ? WHERE id='g1'", args: [enc(KEY, 'at-12-99'), t + 7 * 86_400_000] });
    stub.state.refresh = 'invalid_grant';
    const s = await sessions[0]!.refresh('g1', stale);
    expect(s.accessToken).toBe('at-12-99');
    expect((await grant(db)).status).toBe('active');
  });

  it('invalid_grant with an unchanged token marks the grant dead', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    stub.state.refresh = 'invalid_grant';
    await expect(sessions[0]!.get('g1')).rejects.toBeInstanceOf(GrantInactiveError);
    expect((await grant(db)).status).toBe('dead');
  });
  it('a refresh whose claim was taken over cannot commit: the newer holder keeps its claim and the stored token', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    const before = await grant(db);
    stub.state.onToken = async () => {
      // our claim expired mid-refresh and another instance took over
      await db.execute("UPDATE grants SET refresh_holder = 'other', refreshing_until = 9e15 WHERE id = 'g1'");
    };
    await sessions[0]!.get('g1');
    const after = await grant(db);
    expect(after.simkl_access_enc).toBe(before.simkl_access_enc);
    expect(after.refresh_holder).toBe('other');
    expect(after.status).toBe('active');
  });

  it('a stale holder seeing invalid_grant does not kill a grant another instance took over', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    stub.state.refresh = 'invalid_grant';
    stub.state.onToken = async () => {
      await db.execute("UPDATE grants SET refresh_holder = 'other', refreshing_until = 9e15 WHERE id = 'g1'");
    };
    await sessions[0]!.get('g1'); // the stored token is still valid for a few hours, so it is served
    expect((await grant(db)).status).toBe('active');
  });

  it('a stale holder seeing invalid_grant after its token expired serves the winner\'s refreshed token', async () => {
    const { db, stub, sessions } = await setup(-1); // stored token already expired
    stub.state.refresh = 'invalid_grant';
    stub.state.onToken = async () => {
      await db.execute({
        sql: "UPDATE grants SET refresh_holder = NULL, refreshing_until = 0, simkl_access_enc = ?, simkl_expires_at = ? WHERE id = 'g1'",
        args: [enc(KEY, 'at-winner'), t + 7 * 86_400_000],
      });
    };
    const s = await sessions[0]!.get('g1');
    expect(s.accessToken).toBe('at-winner');
    expect((await grant(db)).status).toBe('active');
  });

  it('a refresh answered with a non-positive lifetime is not stored; the still-valid token keeps being served', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1, 2);
    stub.state.expiresIn = 0;
    const [a, b] = await Promise.all([sessions[0]!.get('g1'), sessions[1]!.get('g1')]);
    expect(a.accessToken).toBe('at-12-0');
    expect(b.accessToken).toBe('at-12-0');
    const row = await grant(db);
    expect(row.status).toBe('active');
    expect(row.refresh_holder).toBeNull();
  });

  it('with an expired stored token, a non-positive lifetime fails for every caller instead of serving an expired token', async () => {
    const { stub, sessions } = await setup(-1, 2);
    stub.state.expiresIn = 0;
    const results = await Promise.allSettled([sessions[0]!.get('g1'), sessions[1]!.get('g1')]);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
  });

  it('a waiter polling refresh() never takes a replacement token that is already expired', async () => {
    const { sessions } = await setup(-1); // the "replacement" in the row is itself expired
    await expect(sessions[0]!.refresh('g1', 'an-older-version')).rejects.toThrow(/taking too long/);
  });

  it('a fenced-out holder never takes a replaced token that is already expired (e.g. a slow database commit)', async () => {
    const { db, stub, sessions } = await setup(-1);
    stub.state.onToken = async () => {
      await db.execute({ sql: "UPDATE grants SET refresh_holder = NULL, refreshing_until = 0, simkl_access_enc = ?, simkl_expires_at = ? WHERE id = 'g1'", args: [enc(KEY, 'at-stale'), t - 1] });
    };
    stub.state.refresh = 'invalid_grant';
    await expect(sessions[0]!.get('g1')).rejects.toThrow();
  });

  it('a refresh that changes what the grant may do (read grant gets media:write) kills the grant and erases it', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    stub.state.refreshScope.set('rt-12', 'media:read media:write');
    await expect(sessions[0]!.get('g1')).rejects.toBeInstanceOf(GrantInactiveError);
    const row = await grant(db);
    expect(row.status).toBe('dead');
    expect(row.simkl_access_enc).toBe('');
    expect(row.simkl_refresh_enc).toBe('');
    expect(stub.calls.some(c => c.path === '/oauth2/revoke')).toBe(true);
  });

  it('a stale holder whose refresh comes back with the wrong scope neither kills nor revokes the grant', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    stub.state.refreshScope.set('rt-12', 'media:read media:write');
    stub.state.onToken = async () => {
      await db.execute("UPDATE grants SET refresh_holder = 'other', refreshing_until = 9e15 WHERE id = 'g1'");
    };
    // The stored token is still valid (inside its last day), so the caller gets it instead of a re-auth demand.
    expect((await sessions[0]!.get('g1')).accessToken).toBe('at-12-0');
    const row = await grant(db);
    expect(row.status).toBe('active');
    expect(row.refresh_holder).toBe('other');
    expect(stub.calls.some(c => c.path === '/oauth2/revoke')).toBe(false);
  });

  it('a fenced-out refresh never hands out an already expired token', async () => {
    const { db, stub, sessions } = await setup(-1); // stored token already expired
    stub.state.onToken = async () => {
      await db.execute("UPDATE grants SET refresh_holder = 'other', refreshing_until = 9e15 WHERE id = 'g1'");
    };
    const err = await sessions[0]!.get('g1').then(() => null, e => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GrantInactiveError);
    expect(String(err?.message)).toMatch(/refresh is in progress/);
  });

  it('stores the refreshed expiry from when Simkl answered, not from before a slow refresh', async () => {
    const { db, stub, sessions } = await setup(REFRESH_AHEAD_MS - 1);
    stub.state.onToken = () => void (t += 15_000);
    const before = t;
    await sessions[0]!.get('g1');
    expect(Number((await grant(db)).simkl_expires_at)).toBe(before + 15_000 + stub.state.expiresIn * 1000);
  });
});

describe('schema migration', () => {
  it('adds columns introduced after a table first shipped (grants.refresh_holder) and is idempotent', async () => {
    const [db] = fileDb(1);
    await db!.execute(`CREATE TABLE grants (id TEXT PRIMARY KEY, simkl_user_id INTEGER NOT NULL, client_id TEXT NOT NULL, resource TEXT NOT NULL,
      scope TEXT NOT NULL, simkl_access_enc TEXT NOT NULL, simkl_refresh_enc TEXT NOT NULL, simkl_scope TEXT NOT NULL,
      simkl_expires_at INTEGER NOT NULL, status TEXT NOT NULL, refreshing_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
    await migrate(db!);
    await migrate(db!);
    const cols = (await db!.execute('PRAGMA table_info(grants)')).rows.map(r => String(r.name));
    expect(cols).toContain('refresh_holder');
  });
});
