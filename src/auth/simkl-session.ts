import type { Client } from '@libsql/client';
import { MODES } from '../server/modes';
import { decrypt, encrypt, randomToken } from './crypto';
import { hasWriteScope, refreshSimklToken, revokeSimklToken, SimklOAuthError, type SimklOAuthConfig } from './simkl-oauth';

export const REFRESH_AHEAD_MS = 24 * 60 * 60_000;
const REFRESH_CLAIM_MS = 30_000;
const REFRESH_WAIT_MS = 10_000;
const POLL_MS = 250;

export class GrantInactiveError extends Error {
  constructor() {
    super('Your Simkl sign-in is no longer valid. Reconnect this MCP server to sign in again.');
    this.name = 'GrantInactiveError';
  }
}

type SimklSession = { accessToken: string; simklUserId: number; scope: string; /** opaque version for refresh-after-401 */ version: string };

/**
 * Per-grant Simkl tokens. Refreshing replaces the Simkl access token on that grant (the old one stops working), so
 * exactly one instance refreshes at a time: it claims the grant row, the others wait and re-read (Simkl's "one owner").
 * Simkl refresh tokens are non-rotating, so only the access token and its expiry change.
 */
export class SimklSessions {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly o: {
      db: Client;
      key: Buffer;
      simkl: SimklOAuthConfig;
      ready?: () => Promise<void>;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  }

  private async read(grantId: string) {
    const rs = await this.o.db.execute({ sql: 'SELECT * FROM grants WHERE id = ?', args: [grantId] });
    return rs.rows[0];
  }

  private session(row: NonNullable<Awaited<ReturnType<SimklSessions['read']>>>): SimklSession {
    return {
      accessToken: decrypt(this.o.key, String(row.simkl_access_enc)),
      simklUserId: Number(row.simkl_user_id),
      scope: String(row.simkl_scope),
      version: String(row.simkl_access_enc),
    };
  }

  /** The grant's Simkl access token, refreshed first when less than a day remains. */
  async get(grantId: string): Promise<SimklSession> {
    await this.o.ready?.();
    const row = await this.read(grantId);
    if (!row || row.status !== 'active') throw new GrantInactiveError();
    if (Number(row.simkl_expires_at) - this.now() > REFRESH_AHEAD_MS) return this.session(row);
    return this.refresh(grantId, String(row.simkl_access_enc));
  }

  /** Refreshes unless another instance already replaced `staleVersion`. Use after a Simkl 401 with the version that failed. */
  async refresh(grantId: string, staleVersion: string): Promise<SimklSession> {
    const deadline = this.now() + REFRESH_WAIT_MS;
    for (;;) {
      const now = this.now();
      const holder = randomToken(12);
      const claimed = await this.o.db.execute({
        sql: `UPDATE grants SET refreshing_until = ?, refresh_holder = ?
              WHERE id = ? AND status = 'active' AND simkl_access_enc = ? AND refreshing_until < ?
              RETURNING simkl_refresh_enc, scope`,
        args: [now + REFRESH_CLAIM_MS, holder, grantId, staleVersion, now],
      });
      const c = claimed.rows[0];
      if (c) return this.refreshClaimed(grantId, holder, String(c.simkl_refresh_enc), String(c.scope));

      const row = await this.read(grantId);
      if (!row || row.status !== 'active') throw new GrantInactiveError();
      if (String(row.simkl_access_enc) !== staleVersion && Number(row.simkl_expires_at) > this.now()) return this.session(row);
      if (this.now() >= deadline) {
        if (Number(row.simkl_expires_at) > this.now()) return this.session(row);
        throw new Error('Simkl sign-in refresh is taking too long; try again');
      }
      await this.sleep(POLL_MS);
    }
  }

  /**
   * Every write here is fenced on `holder`: if this claim expired and another instance took over, nothing this
   * (stale) refresh does — committing, killing the grant, or releasing the claim — can touch the newer refresh.
   */
  private async refreshClaimed(grantId: string, holder: string, refreshEnc: string, grantScope: string): Promise<SimklSession> {
    const markDead = () =>
      this.o.db.execute({
        sql: "UPDATE grants SET status = 'dead', simkl_access_enc = '', simkl_refresh_enc = '', refreshing_until = 0, refresh_holder = NULL WHERE id = ? AND refresh_holder = ? AND status = 'active'",
        args: [grantId, holder],
      });
    let t;
    let receivedAt = 0;
    try {
      t = await refreshSimklToken(this.o.simkl, decrypt(this.o.key, refreshEnc));
      receivedAt = this.now();
    } catch (err) {
      if (err instanceof SimklOAuthError && err.code === 'invalid_grant') {
        // Fenced: if another instance took over and refreshed meanwhile, this matches nothing and the grant lives on.
        if ((await markDead()).rowsAffected === 1) throw new GrantInactiveError();
        return this.afterFencedOut(grantId); // another instance owns the grant now; its refresh decides
      }
      await this.o.db.execute({ sql: 'UPDATE grants SET refreshing_until = 0, refresh_holder = NULL WHERE id = ? AND refresh_holder = ?', args: [grantId, holder] });
      const row = await this.read(grantId);
      if (row && row.status === 'active' && Number(row.simkl_expires_at) > this.now()) return this.session(row);
      throw err;
    }
    // A refresh must not change what the connection may do: write grants keep media:write, read grants stay read-only.
    if (hasWriteScope(t.scope) !== (grantScope === MODES.write.scope)) {
      // Revoking at Simkl ends the whole Simkl grant, so only the holder that still owns the claim may do it.
      if ((await markDead()).rowsAffected === 1) {
        await revokeSimklToken(this.o.simkl, t.accessToken);
        throw new GrantInactiveError();
      }
      // Fenced out: a newer refresh owns the grant, so this stale answer says nothing about it. Serve the winner's token.
      return this.afterFencedOut(grantId);
    }
    const rs = await this.o.db.execute({
      sql: `UPDATE grants SET simkl_access_enc = ?, simkl_expires_at = ?, simkl_scope = ?, refreshing_until = 0, refresh_holder = NULL
            WHERE id = ? AND refresh_holder = ? AND status = 'active' RETURNING *`,
      args: [encrypt(this.o.key, t.accessToken), receivedAt + t.expiresIn * 1000, t.scope, grantId, holder],
    });
    const row = rs.rows[0];
    if (!row) return this.afterFencedOut(grantId);
    if (Number(row.simkl_expires_at) <= this.now()) throw new Error('Simkl returned an already expired token; try again');
    return this.session(row);
  }

  /** The current session once another refresh took over; never an expired token while the newer refresh is running. */
  private async afterFencedOut(grantId: string): Promise<SimklSession> {
    const row = await this.read(grantId);
    if (!row || row.status !== 'active') throw new GrantInactiveError();
    if (Number(row.simkl_expires_at) <= this.now()) throw new Error('Simkl sign-in refresh is in progress; try again');
    return this.session(row);
  }
}
