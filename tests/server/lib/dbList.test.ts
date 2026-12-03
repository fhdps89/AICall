import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { MeteredDb, RequestMeter } from '../../../server/lib/firestore.js';
import { InMemoryDb } from '../../../server/lib/inMemoryDb.js';

async function seed(): Promise<InMemoryDb> {
  const db = new InMemoryDb();
  await db.set('c/b', { n: 2, t: Timestamp.fromMillis(2000), s: 'x' });
  await db.set('c/a', { n: 1, t: Timestamp.fromMillis(1000), s: 'x' });
  await db.set('c/c', { n: 3, t: null, s: 'y' });
  await db.set('c/d', { n: 4 });
  await db.set('c/a/sub/z', { n: 9, t: Timestamp.fromMillis(1) });
  await db.set('other/a', { n: 1 });
  return db;
}

describe('Db.list', () => {
  it('lists direct children in id order, not sub-collections or other collections', async () => {
    const db = await seed();
    expect((await db.list('c')).map((doc) => doc.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(await db.list('empty')).toEqual([]);
  });

  it('filters by equality', async () => {
    const db = await seed();
    expect((await db.list('c', { field: 's', op: '==', value: 'x' })).map((doc) => doc.id)).toEqual(['a', 'b']);
    expect((await db.list('c', { field: 't', op: '==', value: null })).map((doc) => doc.id)).toEqual(['c']);
  });

  it('range filters compare timestamps by time and skip null or missing fields', async () => {
    const db = await seed();
    expect((await db.list('c', { field: 't', op: '<=', value: Timestamp.fromMillis(1000) })).map((doc) => doc.id)).toEqual(['a']);
    expect((await db.list('c', { field: 't', op: '>=', value: Timestamp.fromMillis(1000) })).map((doc) => doc.id)).toEqual(['a', 'b']);
    expect((await db.list('c', { field: 'n', op: '>=', value: 3 })).map((doc) => doc.id)).toEqual(['c', 'd']);
  });

  it('returns copies', async () => {
    const db = await seed();
    const [first] = await db.list('c');
    (first?.data as Record<string, unknown>).n = 99;
    expect((await db.list('c'))[0]?.data.n).toBe(1);
  });

  it('MeteredDb counts one read per returned document, at least one', async () => {
    const meter = new RequestMeter('POST');
    const db = new MeteredDb(await seed(), meter);
    await db.list('c');
    expect(meter.fs_reads).toBe(4);
    await db.list('empty');
    expect(meter.fs_reads).toBe(5);
    const getMeter = new RequestMeter('GET');
    await new MeteredDb(await seed(), getMeter).list('c', { field: 's', op: '==', value: 'x' });
    expect(getMeter.fs_reads).toBe(2);
    expect(getMeter.fs_writes).toBe(0);
  });
});
