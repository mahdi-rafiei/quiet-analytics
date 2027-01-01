/**
 * Plain data types and interfaces shared by the core, the storage adapters
 * and the readers. Nothing in here depends on a database or a runtime.
 */

/** A UTC day, `YYYY-MM-DD`. */
export type Day = string;

/** Normalized property values as they are stored. */
export type StoredPropValue = string | boolean;

/** One counter to add to. Identical counters in a batch are merged first. */
export interface CounterIncrement {
  /** Stable identity of the counter (day, hour, event, props, appVersion). */
  key: string;
  day: Day;
  /** UTC hour of day, 0-23. Absent on daily unique counters. */
  hour?: number;
  event: string;
  props: Record<string, StoredPropValue>;
  appVersion?: string;
  count: number;
}

/** One salted daily visitor hash. */
export interface UniqueRecord {
  day: Day;
  /** `$all` for app-wide uniques, or an event name for per-event uniques. */
  scope: string;
  /** Hex HMAC of the visitor under that day's salt. */
  hash: string;
}

/** Where counters (and, when daily uniques are on, the day's hashes and an optional shared salt) go. */
export interface StorageAdapter {
  increment(counters: CounterIncrement[]): Promise<void>;
  /** Stores the records and returns only the ones that were not there yet. */
  recordUniques?(records: UniqueRecord[]): Promise<UniqueRecord[]>;
  /** Deletes every unique record, and every daily salt, of a day before `day`. */
  purgeUniquesBefore?(day: Day): Promise<void>;
  /**
   * Returns the salt stored for `day`, first storing `candidate` if there is
   * none. Must be atomic: parallel calls from any number of instances all get
   * the same salt, or one visitor counts more than once. The salt must be
   * deleted when `day` ends, since it can reverse that day's hashes. Only
   * needed for `dailyUniques: { salt: 'storage' }`.
   */
  dailySalt?(day: Day, candidate: string): Promise<string>;
}

/** Returns `true` when the request may go on. */
export interface RateLimiter {
  consume(key: string): boolean | Promise<boolean>;
}

/** Returns `true` when the App Check token is valid. */
export type AppCheckVerifier = (token: string) => Promise<boolean>;

/** Fields a counts query can group by. */
export type GroupByField = 'day' | 'hour' | 'event' | 'appVersion' | `props.${string}`;

export interface DayRange {
  /** First day, inclusive, `YYYY-MM-DD`. */
  from: Day;
  /** Last day, inclusive, `YYYY-MM-DD`. */
  to: Day;
}

/** Props to filter by: each listed prop must equal one of its values. */
export type CountsWhere = { [field: `props.${string}`]: readonly StoredPropValue[] };

export interface CountsQuery extends DayRange {
  event?: string;
  groupBy?: GroupByField[];
  /** Only counters whose props match; several props must all match. */
  where?: CountsWhere;
}

export type CountsRow = { count: number } & Record<string, string | number | boolean | null>;

export interface DailyUniquesQuery extends DayRange {
  /** Per-event uniques; omit for app-wide uniques. */
  event?: string;
}

export interface DailyUniquesRow {
  day: Day;
  count: number;
}

export interface EventTotalRow {
  event: string;
  count: number;
}

/** Read-only queries for admin dashboards. */
export interface AnalyticsReader {
  counts(query: CountsQuery): Promise<CountsRow[]>;
  dailyUniques(query: DailyUniquesQuery): Promise<DailyUniquesRow[]>;
  events(query: DayRange): Promise<EventTotalRow[]>;
}

export interface Logger {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}
