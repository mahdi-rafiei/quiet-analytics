import type { CounterIncrement, StoredPropValue } from './types.js';

/** Props sorted by key, so the same props always give the same counter. */
function sortProps(props: Record<string, StoredPropValue>): Record<string, StoredPropValue> {
  const sorted: Record<string, StoredPropValue> = {};
  for (const key of Object.keys(props).sort()) sorted[key] = props[key] as StoredPropValue;
  return sorted;
}

function counterKey(c: Omit<CounterIncrement, 'key' | 'count'>): string {
  return JSON.stringify([c.day, c.hour ?? null, c.event, c.appVersion ?? null, sortProps(c.props)]);
}

/** Merges identical counters by summing their counts. */
export class CounterBatch {
  readonly #byKey = new Map<string, CounterIncrement>();

  /** Adds 1 to the counter. */
  add(c: Omit<CounterIncrement, 'key' | 'count'>): void {
    const key = counterKey(c);
    const existing = this.#byKey.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    const counter: CounterIncrement = {
      key,
      day: c.day,
      event: c.event,
      props: sortProps(c.props),
      count: 1,
    };
    if (c.hour !== undefined) counter.hour = c.hour;
    if (c.appVersion !== undefined) counter.appVersion = c.appVersion;
    this.#byKey.set(key, counter);
  }

  get size(): number {
    return this.#byKey.size;
  }

  toArray(): CounterIncrement[] {
    return [...this.#byKey.values()];
  }
}

/** Event name under which daily unique counts are stored. */
export const UNIQUE_EVENT = '$unique';
/** Scope of app-wide daily uniques. */
export const ALL_SCOPE = '$all';
