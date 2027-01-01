/**
 * MongoDB storage for quiet-analytics: counters, daily uniques, and the
 * read helpers for admin APIs. The daily salt is stored here only with
 * `collections.salts` set and `dailyUniques: { salt: 'storage' }`.
 *
 * Works on the app's existing connection: a driver `Db`, or
 * `mongoose.connection.db`. This entry point imports nothing from the
 * `mongodb` package, so it never clashes with the driver version the app
 * (or its Mongoose) already uses. Needs MongoDB 4.2 or later.
 */
import { UNIQUE_EVENT } from '../counters.js';
import { endOfDay, startOfDay } from '../protocol.js';
import { checkEvent, checkGroupBy, checkRange, checkWhere, sortRows } from '../query.js';
import type { AnalyticsReader, CountsRow, Day, StorageAdapter, UniqueRecord } from '../types.js';

// Just the slice of the driver's API this adapter calls.
type Doc = Record<string, unknown>;
interface MongoCollection {
  bulkWrite(operations: Doc[], options?: Doc): Promise<unknown>;
  deleteMany(filter: Doc): Promise<unknown>;
  updateOne(filter: Doc, update: Doc, options?: Doc): Promise<unknown>;
  findOne(filter: Doc, options?: Doc): Promise<Doc | null>;
  createIndex(spec: Doc, options?: Doc): Promise<unknown>;
  aggregate(pipeline: Doc[]): { toArray(): Promise<Doc[]> };
}

/** A driver `Db` or `mongoose.connection.db`. */
export interface MongoDbLike {
  // biome-ignore lint/suspicious/noExplicitAny: accepts any driver version's Db
  collection(name: string): any;
}

export interface MongoCollections {
  /** Counter documents. Required. */
  counters: string;
  /** Daily unique hashes. Required when `dailyUniques` is on. */
  uniques?: string;
  /**
   * The current day's shared salt. Required for `dailyUniques: { salt:
   * 'storage' }`; needs `uniques`, and a name of its own so that access and
   * backups can be set for it alone. Keep it out of backups: see "Salt in
   * storage" in the README.
   */
  salts?: string;
}

export interface MongoStorageOptions {
  db: MongoDbLike;
  /** Collection names. Required, with no defaults. */
  collections: MongoCollections;
}

/** The storage adapter and the read helpers, over the same collections. */
export interface MongoStorage extends StorageAdapter, AnalyticsReader {
  /** Creates the indexes. Idempotent; run it at startup or in a migration. */
  ensureIndexes(): Promise<void>;
}

function requireName(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`quiet-analytics/mongodb: collections.${field} is required`);
  }
  return value;
}

const DUPLICATE_KEY = 11000;

interface BulkWriteErrorLike {
  writeErrors?: { index: number; code: number }[] | { index: number; code: number };
}

/** Indexes of the operations that failed only because the document existed. */
function duplicateIndexes(error: unknown): Set<number> | undefined {
  const raw = (error as BulkWriteErrorLike | undefined)?.writeErrors;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (list.length === 0 || !list.every((w) => w.code === DUPLICATE_KEY)) return undefined;
  return new Set(list.map((w) => w.index));
}

export function createMongoStorage(options: MongoStorageOptions): MongoStorage {
  const db = options?.db;
  if (!db || typeof db.collection !== 'function') {
    throw new TypeError(
      'quiet-analytics/mongodb: createMongoStorage needs `db` (a driver Db or mongoose.connection.db)',
    );
  }
  const names = options.collections;
  if (!names || typeof names !== 'object') {
    throw new TypeError('quiet-analytics/mongodb: collections is required');
  }
  const countersName = requireName(names.counters, 'counters');
  const uniquesName =
    names.uniques === undefined ? undefined : requireName(names.uniques, 'uniques');
  const saltsName = names.salts === undefined ? undefined : requireName(names.salts, 'salts');
  if (saltsName && !uniquesName) {
    throw new TypeError('quiet-analytics/mongodb: collections.salts needs collections.uniques');
  }
  if (saltsName && (saltsName === countersName || saltsName === uniquesName)) {
    throw new TypeError('quiet-analytics/mongodb: collections.salts needs a name of its own');
  }
  const collection = (name: string) => (): MongoCollection => db.collection(name);
  const counters = collection(countersName);

  return {
    // Concurrent upserts of a new counter are safe: since MongoDB 4.2 the
    // server retries an upsert that loses the insert race on `_id`.
    async increment(batch) {
      if (batch.length === 0) return;
      const ops = batch.map((c) => {
        const setOnInsert: Doc = { day: c.day, event: c.event, props: c.props };
        if (c.hour !== undefined) setOnInsert.hour = c.hour;
        if (c.appVersion !== undefined) setOnInsert.appVersion = c.appVersion;
        return {
          updateOne: {
            filter: { _id: c.key },
            update: { $inc: { count: c.count }, $setOnInsert: setOnInsert },
            upsert: true,
          },
        };
      });
      await counters().bulkWrite(ops, { ordered: false });
    },

    async ensureIndexes() {
      await counters().createIndex({ day: 1, event: 1 });
      for (const name of [uniquesName, saltsName]) {
        // Documents carry their own expiry time, so these options never change.
        if (name) await db.collection(name).createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });
      }
    },

    ...counterReader(counters),
    ...(uniquesName
      ? uniqueStorage(collection(uniquesName), saltsName ? collection(saltsName) : undefined)
      : {}),
    ...(saltsName ? saltStorage(collection(saltsName)) : {}),
  };
}

function uniqueStorage(
  uniques: () => MongoCollection,
  salts: (() => MongoCollection) | undefined,
): Required<Pick<StorageAdapter, 'recordUniques' | 'purgeUniquesBefore'>> {
  return {
    async recordUniques(records: UniqueRecord[]) {
      if (records.length === 0) return [];
      // No write time in the documents: every record of a day expires at the
      // same moment. The oplog still records when they were written.
      const ops = records.map((r) => ({
        insertOne: {
          document: { _id: `${r.day}:${r.scope}:${r.hash}`, day: r.day, expireAt: endOfDay(r.day) },
        },
      }));
      try {
        await uniques().bulkWrite(ops, { ordered: false });
        return records;
      } catch (error) {
        const existing = duplicateIndexes(error);
        if (!existing) throw error;
        return records.filter((_, i) => !existing.has(i));
      }
    },

    async purgeUniquesBefore(day: Day) {
      // Through the TTL index: a record of an earlier day expires by `day`'s start.
      const ended = { expireAt: { $lte: startOfDay(day) } };
      // The salts go with them, not only through the TTL index: that one runs
      // once a minute at best, and only if ensureIndexes was called.
      await Promise.all([uniques().deleteMany(ended), salts?.().deleteMany(ended)]);
    },
  };
}

function saltStorage(salts: () => MongoCollection): Required<Pick<StorageAdapter, 'dailySalt'>> {
  return {
    async dailySalt(day, candidate) {
      try {
        // `$setOnInsert` never replaces the salt another instance stored first.
        await salts().updateOne(
          { _id: day },
          { $setOnInsert: { salt: candidate, expireAt: endOfDay(day) } },
          { upsert: true },
        );
      } catch (error) {
        // Another instance won the insert race: its salt is read below.
        if ((error as { code?: unknown } | undefined)?.code !== DUPLICATE_KEY) throw error;
      }
      // From the primary, whatever the app's default: a secondary may not have it yet.
      const doc = await salts().findOne({ _id: day }, { readPreference: 'primary' });
      if (!doc) throw new Error(`quiet-analytics/mongodb: the salt of ${day} was deleted`);
      return doc.salt as string; // checked by the ingest handler
    },
  };
}

/** Read-only queries over the counters, for admin APIs. */
function counterReader(counters: () => MongoCollection): AnalyticsReader {
  return {
    async counts(query) {
      checkRange(query);
      checkEvent(query.event);
      const fields = checkGroupBy(query.groupBy);
      const match: Doc = {
        day: { $gte: query.from, $lte: query.to },
        event: query.event ?? { $ne: UNIQUE_EVENT },
      };
      // In the same stage, so the `{ day, event }` index still narrows the scan.
      for (const [field, values] of checkWhere(query.where)) match[field] = { $in: values };
      // Group keys can't contain dots, so they are numbered and mapped back.
      const id: Doc = {};
      fields.forEach((field, i) => {
        id[`f${i}`] = `$${field}`;
      });
      const rows = await counters()
        .aggregate([{ $match: match }, { $group: { _id: id, count: { $sum: '$count' } } }])
        .toArray();
      const out = rows.map((row) => {
        const key = (row._id ?? {}) as Doc;
        const result: CountsRow = { count: row.count as number };
        fields.forEach((field, i) => {
          result[field] = (key[`f${i}`] ?? null) as CountsRow[string];
        });
        return result;
      });
      return sortRows(out, fields);
    },

    async dailyUniques(query) {
      checkRange(query);
      checkEvent(query.event);
      const match: Doc = {
        day: { $gte: query.from, $lte: query.to },
        event: UNIQUE_EVENT,
        'props.event': query.event ?? { $exists: false },
      };
      const rows = await counters()
        .aggregate([
          { $match: match },
          { $group: { _id: '$day', count: { $sum: '$count' } } },
          { $sort: { _id: 1 } },
        ])
        .toArray();
      return rows.map((r) => ({ day: r._id as string, count: r.count as number }));
    },

    async events(query) {
      checkRange(query);
      const rows = await counters()
        .aggregate([
          { $match: { day: { $gte: query.from, $lte: query.to }, event: { $ne: UNIQUE_EVENT } } },
          { $group: { _id: '$event', count: { $sum: '$count' } } },
          { $sort: { count: -1, _id: 1 } },
        ])
        .toArray();
      return rows.map((r) => ({ event: r._id as string, count: r.count as number }));
    },
  };
}
