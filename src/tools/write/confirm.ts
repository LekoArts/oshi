import type { Client } from '@libsql/client';
import type { ToolExecutionContext } from '@mastra/core/tools';
import { z } from 'zod';
import { randomToken } from '../../auth/crypto';
import { writeTransaction } from '../../auth/store';
import { isObj, principalOf, quotaText, userCaller, type ToolDeps } from '../shared';
import { argsHash, perform, previewMessage, type WriteOutput, type WritePlan } from './plan';

const APPROVAL_TTL_MS = 10 * 60_000;
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

/**
 * Single-use write approvals. `requestState` continuations are signed but never consumed, so a replayed acceptance
 * would re-run the handler; only the request that atomically consumes the approval row may call Simkl.
 */
export class Approvals {
  constructor(private readonly o: { db: Client; now?: () => number; ready?: () => Promise<void> }) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  /** Opens an approval for this call, superseding the grant's older pending ones in the same transaction. */
  async open(grantId: string, tool: string, hash: string): Promise<string> {
    await this.o.ready?.();
    const id = randomToken(18);
    for (let attempt = 0; ; attempt++) {
      try {
        await writeTransaction(this.o.db, async tx => {
          const now = this.now();
          await tx.execute({ sql: "UPDATE write_approvals SET status='superseded' WHERE grant_id=? AND status='pending'", args: [grantId] });
          await tx.execute({
            sql: "INSERT INTO write_approvals (id, grant_id, tool, args_hash, status, expires_at, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
            args: [id, grantId, tool, hash, now + APPROVAL_TTL_MS, now],
          });
          await tx.commit();
        });
        return id;
      } catch (err) {
        // one_pending_per_grant: a concurrent first round won the race; supersede it and retry once.
        if (attempt === 0 && /UNIQUE constraint failed/i.test(String((err as Error)?.message))) continue;
        throw err;
      }
    }
  }

  /** True only for the one request that moves this approval from pending to consumed. */
  async consume(id: string, grantId: string, tool: string, hash: string): Promise<boolean> {
    await this.o.ready?.();
    const rs = await this.o.db.execute({
      sql: "UPDATE write_approvals SET status='consumed' WHERE id=? AND grant_id=? AND tool=? AND args_hash=? AND status='pending' AND expires_at>? RETURNING id",
      args: [id, grantId, tool, hash, this.now()],
    });
    return rs.rows.length === 1;
  }

  async decline(id: string, grantId: string): Promise<void> {
    await this.o.ready?.();
    await this.o.db.execute({ sql: "UPDATE write_approvals SET status='declined' WHERE id=? AND grant_id=? AND status='pending'", args: [id, grantId] });
  }
}

type AnyContext = ToolExecutionContext<unknown, unknown, unknown> | undefined;

/**
 * Form elicitation support as the client declared it on this request. An empty `elicitation` object means form
 * support (MCP 2026-07-28 backwards compatibility); a URL-only declaration does not.
 */
function supportsFormElicitation(context: AnyContext): boolean {
  const extra = context?.mcp?.extra as { _meta?: Record<string, unknown>; mcpReq?: { envelope?: Record<string, unknown> } } | undefined;
  const caps = extra?.mcpReq?.envelope?.[CAPABILITIES_KEY] ?? extra?._meta?.[CAPABILITIES_KEY];
  const elicitation = isObj(caps) ? caps.elicitation : undefined;
  return isObj(elicitation) && (Object.keys(elicitation).length === 0 || 'form' in elicitation);
}

export const confirmSchema = z.object({ confirm: z.boolean().describe('Approve this change on Simkl?') });

export interface WriteOptions {
  /** Server-side confirmation (the simkl-write URL). Without it writes run directly (simkl-write-unconfirmed). */
  approvals?: Approvals;
  /** Where to point a client that can't show forms, e.g. the unconfirmed-write URL. */
  noFormHint: string;
}

const NOTHING_CHANGED = 'nothing changed on Simkl';

/**
 * Runs a write tool call. On the confirmed server: round 1 opens an approval and suspends with the preview; the
 * resumed round consumes the approval atomically, and only then is any Simkl write sent.
 */
export async function runWrite(deps: ToolDeps, opts: WriteOptions, tool: string, input: { action: string }, context: AnyContext, plan: WritePlan): Promise<WriteOutput | undefined> {
  const principal = principalOf(context);
  if (principal.scope !== 'simkl.write') throw new Error('This connection is read-only; nothing changed on Simkl.');
  const approvals = opts.approvals;
  // Resolves the grant's Simkl session and records the user as active (event cadence), on every round.
  const user = await userCaller(deps, context);
  if (approvals) {
    if (!supportsFormElicitation(context))
      throw new Error(`This client can't show confirmation prompts, so ${NOTHING_CHANGED}. Use a client that supports MCP elicitation forms, or ${opts.noFormHint} to rely on your client's own approval.`);
    const hash = argsHash(tool, input);
    const resume = context?.resumeData as { confirm?: unknown } | undefined;
    if (resume === undefined || resume === null) {
      const message = await previewMessage(deps, plan);
      const approvalId = await approvals.open(principal.grantId, tool, hash);
      await context?.suspend?.({ message, approvalId });
      return undefined;
    }
    const payload = context?.suspendPayload as { approvalId?: unknown } | undefined;
    const approvalId = typeof payload?.approvalId === 'string' ? payload.approvalId : '';
    if (resume.confirm !== true) {
      if (approvalId) await approvals.decline(approvalId, principal.grantId);
      return { action: input.action, status: 'cancelled', confirmation: 'server', message: `Cancelled — ${NOTHING_CHANGED}.` };
    }
    if (!approvalId || !(await approvals.consume(approvalId, principal.grantId, tool, hash)))
      throw new Error(`This approval was already used or expired; ${NOTHING_CHANGED}. Ask again to get a new confirmation.`);
  }

  const chunks = await perform(plan, (key, o) => user.call(key, o), err => quotaText(deps, err));
  // Whatever happened (applied, partial or uncertain), the next library read checks Simkl instead of the cache. A
  // failure here must not hide what Simkl did, so it is reported alongside the outcome instead of thrown.
  const invalidated = await deps.library.invalidate(user.simklUserId).then(
    () => true,
    () => false,
  );
  const staleNote = invalidated ? '' : ' Your cached library could not be marked out of date; pass refresh: true to simkl_get_library to see this change.';
  const failed = chunks.filter(c => !c.ok);
  const confirmation = approvals ? 'server' : 'none';
  const how = approvals ? 'You approved this change.' : 'No server-side confirmation was performed (unconfirmed-write connection).';
  if (failed.length === chunks.length) {
    throw new Error(`${plan.summary} failed: ${failed.map(c => (c.ok ? '' : c.error)).join(' | ')}${staleNote}`);
  }
  const succeeded = chunks.filter(c => c.ok);
  const notFound = succeeded.reduce((n, c) => n + c.not_found, 0);
  const sentItems = succeeded.reduce((n, c) => n + c.items, 0);
  if (!failed.length && notFound > 0 && notFound >= sentItems) {
    throw new Error(`${plan.summary}: Simkl did not find any of these titles; ${NOTHING_CHANGED}. Check the IDs with simkl_search.`);
  }
  const problems: string[] = [];
  if (failed.length) problems.push(`${chunks.length - failed.length} of ${chunks.length} requests succeeded`);
  if (notFound) problems.push(`Simkl did not find ${notFound} of ${sentItems} titles, so nothing changed for those`);
  return {
    action: input.action,
    status: problems.length ? 'partial' : 'applied',
    confirmation,
    message: (problems.length ? `${plan.summary}: ${problems.join('; ')}. ${how}` : `${plan.summary}: done. ${how}`) + staleNote,
    chunks,
  };
}
