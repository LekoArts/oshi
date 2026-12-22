import type { Client } from '@libsql/client';
import type { ToolExecutionContext } from '@mastra/core/tools';
import { z } from 'zod';
import { randomToken } from '../../auth/crypto';
import { ListCache } from '../../simkl/list-cache';
import { writeTransaction } from '../../auth/store';
import { isObj, principalOf, quotaText, userCaller, type ToolDeps } from '../shared';
import { argsHash, mutationCounts, perform, previewMessage, type WriteOutput, type WritePlan } from './plan';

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
  async consume(id: string, grantId: string, tool: string, hash: string, named?: { user: number; list: number; revision: string }): Promise<boolean> {
    await this.o.ready?.();
    return writeTransaction(this.o.db, async tx => {
      if (named) {
        const current = await ListCache.lookup(tx, named.user, named.list, this.now());
        if (current?.revision !== named.revision) {
          await tx.rollback();
          return false;
        }
      }
      const rs = await tx.execute({
        sql: "UPDATE write_approvals SET status='consumed' WHERE id=? AND grant_id=? AND tool=? AND args_hash=? AND status='pending' AND expires_at>? RETURNING id",
        args: [id, grantId, tool, hash, this.now()],
      });
      await tx.commit();
      return rs.rows.length === 1;
    });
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

export const confirmSchema = z.object({ confirm: z.boolean().describe('Confirm change') });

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
  if (plan.targetStatus && !context?.resumeData && plan.items.every(i => typeof i.ids.simkl === 'number' && Object.keys(i.ids).length === 1)) {
    const fresh = await deps.library.freshAt(user.simklUserId);
    if (fresh) {
      const rows = await deps.library.items(user.simklUserId, { status: plan.targetStatus, ids: plan.items.map(i => Number(i.ids.simkl)) });
      if (plan.items.every(i => rows.some(r => r.simkl_id === i.ids.simkl && r.type === (i.type === 'anime' ? 'anime' : `${i.type}s`))))
        return { action: input.action, status: 'unchanged', confirmation: 'none', existing: plan.items.length, verification_required: false,
          message: `Already in ${plan.targetStatus} as of ${new Date(fresh).toISOString()}. No request sent. Refresh the library if this looks wrong.` };
    }
  }
  let subject: string | undefined;
  let destination: string | undefined;
  if (approvals) {
    if (!supportsFormElicitation(context))
      throw new Error(`This client can't show confirmation prompts, so ${NOTHING_CHANGED}. Use a client that supports MCP elicitation forms, or ${opts.noFormHint} to rely on your client's own approval.`);
    const hash = argsHash(tool, input);
    const resume = context?.resumeData as { confirm?: unknown } | undefined;
    if (resume === undefined || resume === null) {
      const preview = await previewMessage(deps, plan, user.simklUserId, context?.tracingContext);
      const approvalId = await approvals.open(principal.grantId, tool, hash);
      await context?.suspend?.({ ...preview, approvalId });
      return undefined;
    }
    const payload = context?.suspendPayload as { approvalId?: unknown; revision?: string; subject?: string; destination?: string } | undefined;
    subject = payload?.subject;
    destination = payload?.destination;
    const approvalId = typeof payload?.approvalId === 'string' ? payload.approvalId : '';
    if (resume.confirm !== true) {
      if (approvalId) await approvals.decline(approvalId, principal.grantId);
      return { action: input.action, status: 'cancelled', confirmation: 'server', message: `Cancelled — ${NOTHING_CHANGED}.` };
    }
    const named = payload?.revision
      ? { user: user.simklUserId, list: Number(plan.call.params?.id), revision: payload.revision }
      : undefined;
    if (!approvalId || !(await approvals.consume(approvalId, principal.grantId, tool, hash, named)))
      throw new Error(`This approval was already used or expired; ${NOTHING_CHANGED}. Ask again to get a new confirmation.`);
  }

  const chunks = await perform(plan, (key, o) => user.call(key, o), err => quotaText(deps, err));
  // Even an uncertain write can have changed Simkl. Never mask the outcome with a cache error.
  const custom = tool === 'simkl_manage_lists';
  const ids = new Set<number>();
  if (custom && plan.call.params?.id) ids.add(Number(plan.call.params.id));
  const favorites = input.action.endsWith('_favorites');
  let unknownFavorites = false;
  if (favorites) for (const chunk of chunks) {
    if (!chunk.ok || !isObj(chunk.result) || !isObj(chunk.result.lists)) {
      unknownFavorites = true;
      continue;
    }
    for (const list of Object.values(chunk.result.lists)) if (isObj(list) && typeof list.id === 'number') ids.add(list.id);
  }
  const invalidation = custom
    ? deps.lists.invalidate(user.simklUserId, [...ids], unknownFavorites)
    : deps.library.invalidate(user.simklUserId);
  const invalidated = await invalidation.then(() => true, () => false);
  const staleNote = invalidated ? '' : custom
    ? ' Your cached lists could not be marked out of date; pass refresh: true to simkl_get_lists.'
    : ' Your cached library could not be marked out of date; pass refresh: true to simkl_get_library to see this change.';
  const summary = plan.summary.replace('{titles}', plan.items.length === 1 ? 'this title' : `${plan.items.length} titles`).replace('{list}', () => destination ?? `list ${plan.call.params?.id}`);
  const counts = mutationCounts(chunks);
  const failed = chunks.filter(c => !c.ok);
  const confirmation = approvals ? 'server' : 'none';
  const how = approvals ? 'You approved this change.' : 'No server-side confirmation was performed (unconfirmed-write connection).';
  if (failed.length === chunks.length) {
    throw new Error(`${summary} failed: ${failed.map(c => (c.ok ? '' : c.error)).join(' | ')}${staleNote}`);
  }
  const succeeded = chunks.filter(c => c.ok);
  const notFound = succeeded.reduce((n, c) => n + c.not_found, 0);
  const sentItems = succeeded.reduce((n, c) => n + c.items, 0);
  const scoped = plan.items.some(i => i.seasons?.length);
  const changed = counts.added || counts.updated || counts.deleted || counts.removed || counts.existing;
  if ((!scoped || input.action === 'edit_history_dates') && !changed && !failed.length && sentItems && notFound + (counts.wrong_type ?? 0) >= sentItems) {
    if (counts.wrong_type) throw new Error(`Simkl rejected all titles (${counts.wrong_type} wrong type, ${notFound} not found); ${NOTHING_CHANGED}.`);
    throw new Error(`${summary}: Simkl did not find any of these titles; ${NOTHING_CHANGED}. Check the IDs with simkl_search.`);
  }
  const problems: string[] = [];
  if (counts.refused) {
    const incomplete = succeeded.some(c => isObj(c.result) && Array.isArray(c.result.errors) &&
      c.result.errors.some(e => isObj(e) && isObj(e.error) && e.error.code === 'not_completed'));
    const refusal = `Simkl refused ${counts.refused} entries${incomplete ? ': watch dates require completed movies (not_completed)' : ''}`;
    if (!changed && !failed.length) throw new Error(`${refusal}. ${NOTHING_CHANGED}.`);
    problems.push(refusal);
  }
  if (counts.wrong_type) problems.push(`Simkl rejected ${counts.wrong_type} because the media type does not match the list`);
  if (failed.length) problems.push(`${chunks.length - failed.length} of ${chunks.length} requests succeeded`);
  if (notFound) problems.push(scoped ? `Simkl reported ${notFound} unmatched entries` : `Simkl did not find ${notFound} of ${sentItems} titles, so nothing changed for those`);
  const report = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${k.replace('_', ' ')}: ${n}`).join(', ');
  let result = report ? `Simkl reported ${report}.` : `Simkl accepted the request.`;
  if (!problems.length && subject && destination) {
    if (counts.added === 1) result = `Added ${subject} to ${destination}.`;
    else if (counts.existing === 1) result = `${subject} was already on ${destination}.`;
    else if (counts.deleted === 1) result = `Removed ${subject} from ${destination}.`;
  }
  return {
    ...counts,
    verification_required: failed.some(c => c.error.startsWith('Outcome uncertain:')),
    action: input.action,
    status: problems.length ? 'partial' : 'applied',
    confirmation,
    message: (problems.length ? `${summary}: ${problems.join('; ')}. ${report ? result + ' ' : ''}${how}` : `${result} ${how}`) + staleNote,
    chunks,
  };
}
