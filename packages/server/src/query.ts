import { NAME_PATTERN } from './protocol.js';
import type { CountsQuery, DayRange, GroupByField, StoredPropValue } from './types.js';

const DAY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PLAIN_FIELDS = new Set(['day', 'hour', 'event', 'appVersion']);

/** Throws on a malformed range, so readers never build queries from bad input. */
export function checkRange(query: DayRange): void {
  if (!query || !DAY_PATTERN.test(query.from) || !DAY_PATTERN.test(query.to)) {
    throw new TypeError('reader: from and to must be YYYY-MM-DD');
  }
  if (query.from > query.to) throw new TypeError('reader: from is after to');
}

export function checkEvent(event: string | undefined): void {
  if (event !== undefined && !NAME_PATTERN.test(event)) {
    throw new TypeError(`reader: invalid event name "${event}"`);
  }
}

const isStoredValue = (value: unknown) => typeof value === 'string' || typeof value === 'boolean';
const isPropField = (field: string) =>
  field.startsWith('props.') && NAME_PATTERN.test(field.slice(6));

/** Validates groupBy fields; prop names must be snake_case, like in defineEvents. */
export function checkGroupBy(groupBy: CountsQuery['groupBy']): GroupByField[] {
  const fields = groupBy ?? [];
  for (const field of fields) {
    if (PLAIN_FIELDS.has(field) || isPropField(field)) continue;
    throw new TypeError(`reader: cannot group by "${field}"`);
  }
  return [...new Set(fields)];
}

/**
 * Validates a where filter, as `[field, values]` pairs: snake_case prop
 * names, each with a non-empty list of strings or booleans, as props are stored.
 */
export function checkWhere(where: CountsQuery['where']): [string, StoredPropValue[]][] {
  if (where === undefined) return [];
  if (where === null || typeof where !== 'object' || Array.isArray(where)) {
    throw new TypeError('reader: where must be an object');
  }
  return Object.entries(where).map(([field, values]) => {
    if (!isPropField(field)) throw new TypeError(`reader: cannot filter by "${field}"`);
    // Array.from visits holes, which `every` would skip.
    if (!Array.isArray(values) || values.length === 0 || !Array.from(values).every(isStoredValue)) {
      throw new TypeError(`reader: where "${field}" needs a non-empty list of strings or booleans`);
    }
    return [field, [...new Set(values)]];
  });
}

/** Sorts rows by their group fields, in groupBy order. */
export function sortRows<T extends Record<string, unknown>>(rows: T[], fields: string[]): T[] {
  return rows.sort((a, b) => {
    for (const field of fields) {
      const x = a[field] ?? null;
      const y = b[field] ?? null;
      if (x === y) continue;
      if (x === null) return -1;
      if (y === null) return 1;
      return String(x).localeCompare(String(y), 'en', { numeric: true });
    }
    return 0;
  });
}
