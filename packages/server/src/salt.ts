import { randomHex } from './crypto.js';
import { DAY_MS, endOfDay } from './protocol.js';
import type { Day } from './types.js';

/** The shortest salt taken from a storage; the ones made here have 64 characters. */
const MIN_SALT_LENGTH = 32;

/**
 * How long a request waits for the storage's salt. Its events are counted by
 * then, so a client that gives up waiting would send them, and count them, again.
 */
const SALT_TIMEOUT_MS = 5000;

/** Rejects when `promise` takes longer than `SALT_TIMEOUT_MS`. */
async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`quiet-analytics: no daily salt after ${SALT_TIMEOUT_MS} ms`)),
      SALT_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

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
 * forgotten nobody can recompute or link that day's hashes.
 *
 * This is the default because a salt kept in a database can outlive its day
 * in replication logs and backups. The price is that every process counts
 * with its own salt; an app that can't pay it opts in to {@link storageSalt}.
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

/**
 * Returns the salt of `day` that all instances share through the storage's
 * `dailySalt`, so a visitor hashes alike on each of them and after a restart.
 * Like {@link memorySalt}, a day that is over (by `now`), or older than one
 * already seen, gives `undefined`: its salt may be deleted by then, and asking
 * for it would create another one.
 *
 * The promise is cached, not the value, so parallel requests ask the storage
 * once. It is dropped when it fails or takes too long, so the next request
 * asks again, and when its day ends, so this process doesn't outlive the storage's own deletion.
 */
export function storageSalt(
  dailySalt: (day: Day, candidate: string) => Promise<string>,
  now: () => number = Date.now,
): (day: Day) => Promise<string | undefined> {
  let current: { day: Day; salt: Promise<string> | undefined } | undefined;

  async function load(day: Day): Promise<string> {
    const salt: unknown = await withTimeout(dailySalt(day, randomHex(32)));
    // Hashes under a missing or short salt could be reversed by anyone.
    if (typeof salt !== 'string' || salt.length < MIN_SALT_LENGTH) {
      throw new TypeError(
        `quiet-analytics: the storage's dailySalt must return a string of at least ${MIN_SALT_LENGTH} characters`,
      );
    }
    return salt;
  }

  return async (day) => {
    if (endOfDay(day).getTime() <= now() || (current && day < current.day)) return undefined;
    let salt = current?.day === day ? current.salt : undefined;
    if (!salt) {
      salt = load(day);
      const fresh: NonNullable<typeof current> = { day, salt };
      current = fresh;
      const drop = () => {
        fresh.salt = undefined;
      };
      // The timer starts on success only, so a failing storage doesn't pile
      // them up. A failure reaches the callers through the `await` below.
      salt.then(() => forgetAtEndOf(day, now(), drop), drop);
    }
    const value = await salt;
    // The day may have ended while the storage answered.
    return endOfDay(day).getTime() <= now() ? undefined : value;
  };
}
