import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIngestHandler } from '../src/index.js';
import { createMongoStorage } from '../src/mongodb/index.js';
import { batch, events, NOW, post, silentLogger } from './helpers.js';
import { storageConformance } from './storage-conformance.js';

const collections = { counters: 'counters', uniques: 'uniques' };
// A replica set, like Atlas, so the tests can read the oplog.
let server: MongoMemoryReplSet | undefined;
let client: MongoClient;
let run = 0;

async function startMongo(): Promise<string | undefined> {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  try {
    server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    return server.getUri();
  } catch (error) {
    // CI must run these; a sandbox without the mongod download may not.
    if (process.env.CI) throw error;
    console.warn('mongodb tests skipped: no MONGODB_URI and mongod could not be downloaded');
    return undefined;
  }
}

const uri = await startMongo();
const freshDb = () => client.db(`qa_test_${process.pid}_${run++}`);

(uri ? describe : describe.skip)('quiet-analytics/mongodb', () => {
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
  });
  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  storageConformance('mongodb', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    return { storage: storage as Required<typeof storage>, reader: storage };
  });

  it('requires every collection name it uses', () => {
    const db = freshDb();
    // biome-ignore lint/suspicious/noExplicitAny: missing on purpose
    expect(() => createMongoStorage({ db, collections: {} as any })).toThrow(
      /collections.counters/,
    );
    expect(() => createMongoStorage({ db, collections: { counters: '' } })).toThrow(/counters/);
    expect(() => createMongoStorage({ db, collections: { counters: 'c', uniques: ' ' } })).toThrow(
      /uniques/,
    );
    // biome-ignore lint/suspicious/noExplicitAny: missing on purpose
    expect(() => createMongoStorage({ db: undefined as any, collections })).toThrow(/db/);
  });

  it('only offers uniques when their collection is set', () => {
    const storage = createMongoStorage({ db: freshDb(), collections: { counters: 'c' } });
    expect(storage.recordUniques).toBeUndefined();
    expect(storage.purgeUniquesBefore).toBeUndefined();
  });

  it('creates idempotent indexes with TTLs', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    await storage.ensureIndexes();
    const ttl = (await db.collection('uniques').indexes()).find((i) => i.key.expireAt);
    expect(ttl?.expireAfterSeconds).toBe(0);
    expect((await db.collection('counters').indexes()).some((i) => i.key.day && i.key.event)).toBe(
      true,
    );
  });

  it('stores uniques with no write time, expiring at the end of their day', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    const day = '2026-11-29';
    await storage.recordUniques?.([
      { day, scope: '$all', hash: 'a'.repeat(64) },
      { day, scope: 'app_open', hash: 'b'.repeat(64) },
    ]);
    const docs = await db.collection('uniques').find().toArray();
    expect(docs).toHaveLength(2);
    for (const doc of docs) {
      expect(Object.keys(doc).sort()).toEqual(['_id', 'day', 'expireAt']);
      expect(doc.expireAt).toEqual(new Date('2026-11-30T00:00:00Z'));
    }
  });

  it('purges earlier days through the expireAt index', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    const record = (day: string, hash: string) => ({ day, scope: '$all', hash });
    await storage.recordUniques?.([record('2026-11-28', 'a'), record('2026-11-29', 'b')]);
    await storage.purgeUniquesBefore?.('2026-11-29');
    expect((await db.collection('uniques').find().toArray()).map((d) => d.day)).toEqual([
      '2026-11-29',
    ]);
    const plan = await db
      .collection('uniques')
      .find({ expireAt: { $lte: new Date('2026-11-29T00:00:00Z') } })
      .explain();
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('IXSCAN');
  });

  it('filters props through the { day, event } index', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    await storage.increment([
      {
        key: 'k',
        day: '2026-11-29',
        hour: 1,
        event: 'note_created',
        props: { kind: 'audio' },
        count: 2,
      },
    ]);
    const pipelines: Record<string, unknown>[][] = [];
    const spy = {
      collection: (name: string) => ({
        aggregate: (pipeline: Record<string, unknown>[]) => {
          pipelines.push(pipeline);
          return db.collection(name).aggregate(pipeline);
        },
      }),
    };
    const reader = createMongoStorage({ db: spy, collections: { counters: 'counters' } });
    const query = { from: '2026-11-29', to: '2026-11-29', where: { 'props.kind': ['audio'] } };
    expect(await reader.counts(query)).toEqual([{ count: 2 }]);
    const plan = await db.collection('counters').aggregate(pipelines[0]).explain();
    expect(JSON.stringify(plan)).toContain('IXSCAN');
  });

  it('reads with only the counters collection, as a read-only user would', async () => {
    const db = freshDb();
    await createMongoStorage({ db, collections }).increment([
      { key: 'k', day: '2026-11-29', hour: 1, event: 'app_open', props: {}, count: 2 },
    ]);
    const reader = createMongoStorage({ db, collections: { counters: 'counters' } });
    expect(await reader.events({ from: '2026-11-29', to: '2026-11-29' })).toEqual([
      { event: 'app_open', count: 2 },
    ]);
  });

  it('survives concurrent upserts of the same new counter', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    const counter = {
      key: 'k',
      day: '2026-11-29',
      hour: 1,
      event: 'app_open',
      props: {},
      count: 1,
    };
    await Promise.all(Array.from({ length: 20 }, () => storage.increment([{ ...counter }])));
    expect((await db.collection('counters').findOne({ _id: 'k' as never }))?.count).toBe(20);
  });

  it('runs end to end behind the ingest handler', async () => {
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    const ingest = createIngestHandler({
      events,
      storage,
      appCheck: false,
      rateLimit: false,
      dailyUniques: true,
      logger: silentLogger(),
      now: () => NOW,
    });
    const open = { name: 'app_open', hour: '2026-11-29T20' };
    expect((await ingest(post(batch(open, open)), { ip: '1.1.1.1' })).status).toBe(202);
    expect((await ingest(post(batch(open)), { ip: '1.1.1.1' })).status).toBe(202);
    const range = { from: '2026-11-29', to: '2026-11-29' };
    expect(await storage.counts(range)).toEqual([{ count: 3 }]);
    expect(await storage.dailyUniques(range)).toEqual([{ day: '2026-11-29', count: 1 }]);
    const stored = await db.collection('counters').find({ event: 'app_open' }).toArray();
    expect(Object.keys(stored[0] ?? {}).sort()).toEqual([
      '_id',
      'count',
      'day',
      'event',
      'hour',
      'props',
    ]);
  });

  it('writes no salt to the database or its oplog', async () => {
    const hello = await client.db('admin').command({ hello: 1 });
    if (!hello.setName) return; // MONGODB_URI is a standalone server: no oplog.
    const db = freshDb();
    const storage = createMongoStorage({ db, collections });
    await storage.ensureIndexes();
    let now = new Date('2026-11-29T20:30:00Z');
    const ingest = createIngestHandler({
      events,
      storage,
      appCheck: false,
      rateLimit: false,
      dailyUniques: { perEvent: true },
      logger: silentLogger(),
      now: () => now,
    });
    const send = (hour: string) =>
      ingest(post(batch({ name: 'app_open', hour })), { ip: '203.0.113.7' });
    expect((await send('2026-11-29T20')).status).toBe(202);
    now = new Date('2026-11-30T00:30:00Z');
    expect((await send('2026-11-30T00')).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100)); // the background purge

    expect((await db.listCollections().toArray()).map((c) => c.name).sort()).toEqual([
      'counters',
      'uniques',
    ]);
    // Batched writes come as applyOps entries, so those are unpacked.
    const entries = await client.db('local').collection('oplog.rs').find().toArray();
    const writes = entries
      .flatMap((e) => (e.o?.applyOps as typeof entries | undefined) ?? [e])
      .filter((w) => w.ns?.startsWith(`${db.databaseName}.`) && ['i', 'u', 'd'].includes(w.op));
    expect(new Set(writes.map((w) => w.ns))).toEqual(
      new Set([`${db.databaseName}.counters`, `${db.databaseName}.uniques`]),
    );
    // Unique records hold a hash under a salt that only lived in memory.
    for (const w of writes.filter((w) => w.ns.endsWith('.uniques') && w.op === 'i')) {
      expect(Object.keys(w.o).sort()).toEqual(['_id', 'day', 'expireAt']);
    }
    expect(await db.collection('uniques').countDocuments({ day: '2026-11-29' })).toBe(0);
  });
});

describe('quiet-analytics/mongodb without a server', () => {
  const record = (day: string, hash: string) => ({ day, scope: '$all', hash });
  const withBulkWriteError = (error: unknown) =>
    createMongoStorage({
      db: { collection: () => ({ bulkWrite: () => Promise.reject(error) }) },
      collections: { counters: 'c', uniques: 'u' },
    });

  it.each([
    ['a list', [{ index: 1, code: 11000 }]],
    ['a single object', { index: 1, code: 11000 }],
  ])('returns only the new uniques when duplicates come as %s', async (_, writeErrors) => {
    const storage = withBulkWriteError(Object.assign(new Error('E11000'), { writeErrors }));
    const records = [record('2026-11-29', 'a'), record('2026-11-29', 'b')];
    expect(await storage.recordUniques?.(records)).toEqual([records[0]]);
  });

  it('rethrows any other write error', async () => {
    const error = Object.assign(new Error('E121'), { writeErrors: [{ index: 0, code: 121 }] });
    const storage = withBulkWriteError(error);
    await expect(storage.recordUniques?.([record('2026-11-29', 'a')])).rejects.toBe(error);
    const down = new Error('connection closed');
    await expect(
      withBulkWriteError(down).recordUniques?.([record('2026-11-29', 'a')]),
    ).rejects.toBe(down);
  });
});
