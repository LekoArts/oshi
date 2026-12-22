import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENDPOINTS, endpointKey, type EndpointKey } from '../../../src/simkl/endpoints';
import { closeAll, connect, MOVIE, setup, type Harness } from './harness';
import { updateLibraryPlan } from '../../../src/tools/write/update-library';
import { dateText } from '../../../src/tools/write/plan';

const SHOW = { type: 'show', ids: { simkl: 17465 } } as const;

/** One row per concrete write operation: the tool input that reaches it on the unconfirmed server. */
const ROWS: { op: EndpointKey; tool: string; args: Record<string, unknown> }[] = [
  { op: 'POST /sync/add-to-list', tool: 'simkl_update_library', args: { action: 'add_to_list', to: 'plantowatch', items: [MOVIE] } },
  { op: 'POST /sync/history', tool: 'simkl_update_library', args: { action: 'add_history', items: [MOVIE] } },
  { op: 'POST /sync/history/remove', tool: 'simkl_update_library', args: { action: 'remove_history', items: [MOVIE] } },
  { op: 'POST /sync/history/edit-dates', tool: 'simkl_update_library', args: { action: 'edit_history_dates', items: [{ ...MOVIE, watched_at: '2026-01-02T00:00:00Z' }] } },
  { op: 'POST /sync/history/edit-memos', tool: 'simkl_update_library', args: { action: 'edit_history_memos', items: [{ ...MOVIE, memo: 'great' }] } },
  { op: 'POST /sync/ratings', tool: 'simkl_update_library', args: { action: 'set_ratings', items: [{ ...MOVIE, rating: 9 }] } },
  { op: 'POST /sync/ratings/remove', tool: 'simkl_update_library', args: { action: 'remove_ratings', items: [SHOW] } },
  { op: 'DELETE /sync/playback/{id}', tool: 'simkl_update_library', args: { action: 'remove_playback', playback_id: 77 } },
  { op: 'POST /lists', tool: 'simkl_manage_lists', args: { action: 'create', name: 'Weekend', privacy: 'private' } },
  { op: 'POST /lists/{id}', tool: 'simkl_manage_lists', args: { action: 'update', list_id: 12, name: 'Renamed' } },
  { op: 'DELETE /lists/{id}', tool: 'simkl_manage_lists', args: { action: 'delete', list_id: 12 } },
  { op: 'POST /lists/{id}/items', tool: 'simkl_manage_lists', args: { action: 'add_items', list_id: 12, items: [MOVIE] } },
  { op: 'POST /lists/{id}/items/remove', tool: 'simkl_manage_lists', args: { action: 'remove_items', list_id: 12, items: [MOVIE] } },
  { op: 'POST /lists/favorites', tool: 'simkl_manage_lists', args: { action: 'add_favorites', items: [MOVIE] } },
  { op: 'POST /lists/favorites/remove', tool: 'simkl_manage_lists', args: { action: 'remove_favorites', items: [SHOW] } },
];

const WRITE_OPS = [...ENDPOINTS.values()].filter(e => 'tool' in e.mapping && e.semantics === 'write').map(endpointKey);

describe('write dispatch (one row per concrete write operation)', () => {
  let h: Harness;
  let c: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    h = await setup();
    c = await connect(h.instances[0]!, 'simkl-write-unconfirmed');
  });
  afterAll(closeAll);

  it('covers exactly the write operations in endpoints.ts (15)', () => {
    expect(ROWS).toHaveLength(15);
    expect(new Set(ROWS.map(r => r.op))).toEqual(new Set(WRITE_OPS));
  });

  it.each(ROWS)('$op', async row => {
    h.reset();
    const mapping = ENDPOINTS.get(row.op)!.mapping;
    expect('tool' in mapping && mapping.tool).toBe(row.tool);
    expect('tool' in mapping && mapping.action).toBe(row.args.action);
    const out = (await c.call(row.tool, row.args)) as { status?: string; confirmation?: string };
    expect(out.status).toBe('applied');
    expect(out.confirmation).toBe('none');
    // Exactly the target operation; no other upstream request at all on the unconfirmed path.
    expect(h.ops()).toEqual([row.op]);
  });

  it('add_to_list puts the target status on every item (Simkl rejects a top-level `to` with 400 empty_field)', async () => {
    h.reset();
    await c.call('simkl_update_library', { action: 'add_to_list', to: 'plantowatch', items: [MOVIE, SHOW] });
    const body = JSON.parse(String(h.stub.calls[0]!.init?.body));
    expect(body).toEqual({ movies: [{ to: 'plantowatch', ids: MOVIE.ids }], shows: [{ to: 'plantowatch', ids: SHOW.ids }] });
  });
});

describe('Simkl write semantics in plans and previews', () => {
  it('refuses watching/hold for movies (Simkl would silently store another status) but allows them for shows', () => {
    for (const to of ['watching', 'hold'] as const)
      expect(() => updateLibraryPlan({ action: 'add_to_list', to, items: [{ type: 'movie', ids: { simkl: 1 } }] })).toThrow(/Movies can't be/);
    expect(updateLibraryPlan({ action: 'add_to_list', to: 'watching', items: [{ type: 'show', ids: { simkl: 1 } }] }).call.key).toBe('POST /sync/add-to-list');
  });
  it('discloses auto-add on history and ratings, and does not promise a rewatch', () => {
    const history = updateLibraryPlan({ action: 'add_history', items: [{ type: 'movie', ids: { simkl: 1 } }] }).consequences.join(' ');
    expect(history).toMatch(/added to it/);
    expect(history).toMatch(/does not log a rewatch/);
    expect(history).not.toMatch(/log another/);
    expect(updateLibraryPlan({ action: 'set_ratings', items: [{ type: 'movie', ids: { simkl: 1 }, rating: 8 }] }).consequences.join(' ')).toMatch(/added to it/);
  });
  it('refuses details the action would not send, so the confirmation never previews a change that will not happen', () => {
    const movie = { type: 'movie' as const, ids: { simkl: 1 } };
    expect(() => updateLibraryPlan({ action: 'set_ratings', items: [{ ...movie, rating: 8, memo: 'great' }] })).toThrow(/does not use "memo"/);
    expect(() => updateLibraryPlan({ action: 'add_to_list', to: 'dropped', items: [{ ...movie, watched_at: '2026-01-01T00:00:00Z' }] })).toThrow(/does not use "watched_at"/);
    expect(() => updateLibraryPlan({ action: 'add_history', items: [{ ...movie, seasons: [{ number: 1 }] }] })).toThrow(/movies have no seasons/);
    expect(updateLibraryPlan({ action: 'edit_history_memos', items: [{ ...movie, memo: 'x', memo_private: true }] }).call.key).toBe('POST /sync/history/edit-memos');
    expect(updateLibraryPlan({ action: 'add_history', items: [{ type: 'show', ids: { simkl: 2 }, seasons: [{ number: 1 }] }] }).call.key).toBe('POST /sync/history');
  });
  it('renders the 1970 placeholder as an unknown date', () => {
    expect(dateText('1970-01-01T00:00:01Z')).toBe('a very long time ago (date unknown)');
    expect(dateText('2026-12-01T00:00:00Z')).toBe('at 2026-12-01T00:00:00Z');
  });
});

it('pins the first watch to the requested instant and rejects empty corrections', () => {
  const watched_at = '2026-03-08T01:15:00-05:00';
  const plan = updateLibraryPlan({ action: 'add_history', items: [{ ...MOVIE, watched_at }] });
  expect(plan.call.body).toMatchObject({ movies: [{ watched_at }] });
  expect(() => updateLibraryPlan({ action: 'edit_history_dates', items: [MOVIE] })).toThrow(/timestamp/);
});
