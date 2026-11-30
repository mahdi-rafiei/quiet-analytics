import { randomHex } from './crypto.js';
import { DAY_MS, endOfDay } from './protocol.js';
import type { Day } from './types.js';

/**
 * Calls `forget` when `day` ends, so a salt held in memory doesn't outlive
 * its day even without traffic. The timer doesn't keep the process alive.
 */
function forgetAtEndOf(day: Day, now: number, forget: () => void): void {
  const delay = endOfDay(day).getTime() - now;
  // Only today's salt needs it; a later day comes from a skewed clock.
  if (delay > DAY_MS) return;
  const timer: unknown = setTimeout(forget, delay);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * Keeps one random salt, for the current UTC day only, in process memory,
 * and returns the salt of `day`. A new day replaces it and the old one is
 * forgotten when its day ends, so a day that is over (by `now`) gives
 * `undefined`, and no salt is ever made for one. The salt is
 * never written anywhere (not to storage, a file or a log), so once it is
 * forgotten nobody can recompute or link that day's hashes. There is no
 * shared salt store on purpose: a salt kept in a database outlives its day
 * in replication logs and backups.
 */
export function memorySalt(now: () => number = Date.now): (day: Day) => string | undefined {
  let current: { day: Day; salt: string | undefined } | undefined;
  return (day) => {
    const time = now();
    if (endOfDay(day).getTime() <= time) return undefined;
    if (!current || day > current.day) {
      const fresh = { day, salt: randomHex(32) as string | undefined };
      current = fresh;
      forgetAtEndOf(day, time, () => {
        fresh.salt = undefined;
      });
    }
    return day === current.day ? current.salt : undefined;
  };
}
