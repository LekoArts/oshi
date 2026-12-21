import { it, expect } from 'vitest';
import { ListCache } from '../../src/simkl/list-cache';
import { migrate, openDb } from '../../src/auth/store';
import { tempDbUrl } from '../helpers/temp-db';

it('isolates private names, expires them and fences invalidated list fills', async () => {
  const db = openDb(tempDbUrl());
  try {
    await migrate(db);
    let now = Date.now();
    const cache = new ListCache(db, () => now);
    const load = async () => ({ id: 5, name: 'Private' });
    await cache.read(1, 5, '{}', false, load);
    expect(await cache.identity(1, 5)).toMatchObject({ name: 'Private' });
    expect(await cache.identity(2, 5)).toBeUndefined();
    now += 900000;
    expect(await cache.identity(1, 5)).toBeUndefined();
    await expect(cache.read(1, 5, '{}', false, async () => {
      await cache.invalidate(1, [5]);
      return load();
    })).rejects.toThrow('changed during refresh');
    expect(await cache.identity(1, 5)).toBeUndefined();
  } finally { db.close(); }
});

it('removes other viewers’ affected pages but preserves unrelated list details', async () => {
  const db = openDb(tempDbUrl());
  try {
    await migrate(db);
    const cache = new ListCache(db);
    const list = { id: 5, name: 'Collaborative' };
    await cache.read(2, 0, '{}', false, async () => ({ lists: [list] }));
    await cache.read(3, 5, '{}', false, async () => list);
    await cache.read(2, 8, '{}', false, async () => ({ id: 8, name: 'Other' }));
    await cache.invalidate(1, [5]);
    expect(await cache.identity(2, 5)).toBeUndefined();
    expect(await cache.identity(3, 5)).toBeUndefined();
    expect(await cache.identity(2, 8)).toMatchObject({ name: 'Other' });
  } finally { db.close(); }
});

it('expires all pages of a reordered directory but not unrelated owners', async () => {
  const db = openDb(tempDbUrl());
  try {
    await migrate(db);
    const cache = new ListCache(db);
    const page = (userId: number, page: number, id: number) => cache.read(2, 0, JSON.stringify({ userId, page }), false,
      async () => ({ lists: [{ id, name: `List ${id}` }] }));
    await page(3, 1, 4);
    await page(3, 2, 5);
    await page(6, 1, 7);
    await cache.invalidate(1, [5]);
    expect(await cache.identity(2, 4)).toBeUndefined();
    expect(await cache.identity(2, 5)).toBeUndefined();
    expect(await cache.identity(2, 7)).toMatchObject({ name: 'List 7' });
  } finally { db.close(); }
});

it('expires a first page when a collaborator updates an uncached list of unknown ownership', async () => {
  const db = openDb(tempDbUrl());
  try {
    await migrate(db);
    const cache = new ListCache(db);
    await cache.read(2, 0, JSON.stringify({ userId: 3, page: 1 }), false,
      async () => ({ lists: [{ id: 4, name: 'Visible' }], next_page: 2 }));
    await cache.invalidate(1, [5]);
    expect(await cache.identity(2, 4)).toBeUndefined();
  } finally { db.close(); }
});
