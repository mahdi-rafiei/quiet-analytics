import { ALL_SCOPE, UNIQUE_EVENT } from './counters.js';
import { checkEvent, checkGroupBy, checkRange, checkWhere, sortRows } from './query.js';
import type {
  AnalyticsReader,
  CounterIncrement,
  CountsRow,
  StorageAdapter,
  StoredPropValue,
  UniqueRecord,
} from './types.js';

export interface MemoryStorage extends StorageAdapter, AnalyticsReader {
  recordUniques(records: UniqueRecord[]): Promise<UniqueRecord[]>;
  purgeUniquesBefore(day: string): Promise<void>;
  dailySalt(day: string, candidate: string): Promise<string>;
  /** Stored counters, for tests. */
  readonly counters: ReadonlyMap<string, Readonly<CounterIncrement>>;
  /** Stored unique hashes (`day:scope:hash`), for tests. */
  readonly uniques: ReadonlySet<string>;
}

/** Keeps everything in process memory. Meant for tests and local development. */
export function createMemoryStorage(): MemoryStorage {
  const counters = new Map<string, CounterIncrement>();
  const uniques = new Map<string, UniqueRecord>();
  const salts = new Map<string, string>();

  function inRange(c: CounterIncrement, from: string, to: string) {
    return c.day >= from && c.day <= to;
  }

  // Own properties only, like the grouping below.
  function matches(c: CounterIncrement, prop: string, values: StoredPropValue[]) {
    return Object.hasOwn(c.props, prop) && values.includes(c.props[prop] as StoredPropValue);
  }

  return {
    counters,
    get uniques() {
      return new Set(uniques.keys());
    },

    async increment(batch) {
      for (const c of batch) {
        const existing = counters.get(c.key);
        if (existing) existing.count += c.count;
        else counters.set(c.key, structuredClone(c));
      }
    },

    async recordUniques(records) {
      const fresh: UniqueRecord[] = [];
      for (const r of records) {
        const id = `${r.day}:${r.scope}:${r.hash}`;
        if (uniques.has(id)) continue;
        uniques.set(id, { ...r });
        fresh.push(r);
      }
      return fresh;
    },

    async purgeUniquesBefore(day) {
      for (const [id, r] of uniques) if (r.day < day) uniques.delete(id);
      for (const saltDay of salts.keys()) if (saltDay < day) salts.delete(saltDay);
    },

    async dailySalt(day, candidate) {
      const salt = salts.get(day) ?? candidate;
      salts.set(day, salt);
      return salt;
    },

    async counts(query) {
      checkRange(query);
      checkEvent(query.event);
      const fields = checkGroupBy(query.groupBy);
      const where = checkWhere(query.where);
      const groups = new Map<string, CountsRow>();
      for (const c of counters.values()) {
        if (c.event === UNIQUE_EVENT || !inRange(c, query.from, query.to)) continue;
        if (query.event !== undefined && c.event !== query.event) continue;
        if (!where.every(([field, values]) => matches(c, field.slice(6), values))) continue;
        const row: CountsRow = { count: 0 };
        for (const field of fields) {
          const [source, key]: [object, string] = field.startsWith('props.')
            ? [c.props, field.slice(6)]
            : [c, field];
          // Own properties only, so `props.constructor` groups as null, as in MongoDB.
          const value = Object.hasOwn(source, key)
            ? (source as Record<string, unknown>)[key]
            : null;
          row[field] = (value ?? null) as CountsRow[string];
        }
        const id = JSON.stringify(fields.map((f) => row[f]));
        const group = groups.get(id) ?? row;
        group.count += c.count;
        groups.set(id, group);
      }
      return sortRows([...groups.values()], fields);
    },

    async dailyUniques(query) {
      checkRange(query);
      checkEvent(query.event);
      const byDay = new Map<string, number>();
      for (const c of counters.values()) {
        if (c.event !== UNIQUE_EVENT || !inRange(c, query.from, query.to)) continue;
        const scope = (c.props.event as string | undefined) ?? ALL_SCOPE;
        if (scope !== (query.event ?? ALL_SCOPE)) continue;
        byDay.set(c.day, (byDay.get(c.day) ?? 0) + c.count);
      }
      return sortRows(
        [...byDay].map(([day, count]) => ({ day, count })),
        ['day'],
      );
    },

    async events(query) {
      checkRange(query);
      const totals = new Map<string, number>();
      for (const c of counters.values()) {
        if (c.event === UNIQUE_EVENT || !inRange(c, query.from, query.to)) continue;
        totals.set(c.event, (totals.get(c.event) ?? 0) + c.count);
      }
      return (
        [...totals]
          .map(([event, count]) => ({ event, count }))
          // Ties in binary order, like MongoDB's.
          .sort((a, b) => b.count - a.count || (a.event < b.event ? -1 : 1))
      );
    },
  };
}
