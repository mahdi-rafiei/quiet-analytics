import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryRateLimiter } from '../src/index.js';
import { memorySalt, storageSalt } from '../src/salt.js';

describe('memoryRateLimiter', () => {
  it('allows a burst, then refills over time', () => {
    let t = 0;
    const limiter = memoryRateLimiter({ perMinute: 60, burst: 2, now: () => t });
    expect([limiter.consume('a'), limiter.consume('a'), limiter.consume('a')]).toEqual([
      true,
      true,
      false,
    ]);
    t += 1000;
    expect(limiter.consume('a')).toBe(true);
    expect(limiter.consume('a')).toBe(false);
  });

  it('caps the number of keys it holds', () => {
    let t = 0;
    const limiter = memoryRateLimiter({ perMinute: 1, maxKeys: 2, now: () => t });
    limiter.consume('a');
    limiter.consume('b');
    limiter.consume('c'); // evicts "a", the oldest
    t += 1;
    expect(limiter.consume('a')).toBe(true);
  });

  it('drops idle keys before active ones when full', () => {
    let t = 0;
    const limiter = memoryRateLimiter({ perMinute: 60, burst: 1, maxKeys: 2, now: () => t });
    limiter.consume('idle');
    t += 1000; // "idle" has refilled
    limiter.consume('active');
    limiter.consume('new'); // drops "idle", keeps "active"
    expect(limiter.consume('active')).toBe(false);
  });

  it('stays fast when full of active keys', () => {
    const limiter = memoryRateLimiter({ perMinute: 1, maxKeys: 10_000, now: () => 0 });
    const start = performance.now();
    for (let i = 0; i < 40_000; i++) limiter.consume(`k${i}`);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('checks its options', () => {
    expect(() => memoryRateLimiter({ perMinute: 0 })).toThrow();
  });
});

describe('memorySalt', () => {
  it('keeps one salt per day and discards the old one', () => {
    let t = Date.parse('2026-11-29T12:00:00Z');
    const saltOf = memorySalt(() => t);
    const a = saltOf('2026-11-29');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(saltOf('2026-11-29')).toBe(a);
    t = Date.parse('2026-11-30T00:00:00Z');
    const b = saltOf('2026-11-30');
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a);
    expect(saltOf('2026-11-29')).toBeUndefined();
  });

  it('makes no salt for a day that is over', () => {
    const saltOf = memorySalt(() => Date.parse('2026-11-30T00:00:00Z'));
    expect(saltOf('2026-11-29')).toBeUndefined();
    expect(saltOf('2026-11-30')).toMatch(/^[0-9a-f]{64}$/);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('forgets the salt when its day ends, even without traffic', () => {
    vi.useFakeTimers({ now: new Date('2026-11-29T23:59:00Z') });
    const saltOf = memorySalt();
    saltOf('2026-11-29');
    vi.advanceTimersByTime(60_000);
    expect(saltOf('2026-11-29')).toBeUndefined();
    expect(saltOf('2026-11-30')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('storageSalt', () => {
  const noon = Date.parse('2026-11-29T12:00:00Z');
  const midnight = Date.parse('2026-11-30T00:00:00Z');

  afterEach(() => {
    vi.useRealTimers();
  });

  it('offers a random candidate and uses the salt the storage returns', async () => {
    const dailySalt = vi.fn(async (_day: string, _candidate: string) => 's'.repeat(64));
    expect(await storageSalt(dailySalt, () => noon)('2026-11-29')).toBe('s'.repeat(64));
    await storageSalt(dailySalt, () => noon)('2026-11-29');
    const [first, second] = dailySalt.mock.calls;
    expect(first?.[0]).toBe('2026-11-29');
    expect(first?.[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.[1]).not.toBe(first?.[1]);
  });

  it('asks the storage once a day, also for parallel requests', async () => {
    let t = noon;
    const dailySalt = vi.fn(async (_day: string, candidate: string) => candidate);
    const saltOf = storageSalt(dailySalt, () => t);
    const [a, b] = await Promise.all([saltOf('2026-11-29'), saltOf('2026-11-29')]);
    expect(b).toBe(a);
    expect(await saltOf('2026-11-29')).toBe(a);
    expect(dailySalt).toHaveBeenCalledTimes(1);
    t = midnight;
    expect(await saltOf('2026-11-30')).not.toBe(a);
    expect(dailySalt).toHaveBeenCalledTimes(2);
  });

  it('asks for no salt of a day that is over, or older than one already seen', async () => {
    let t = midnight;
    const dailySalt = vi.fn(async (_day: string, candidate: string) => candidate);
    const saltOf = storageSalt(dailySalt, () => t);
    expect(await saltOf('2026-11-29')).toBeUndefined();
    expect(dailySalt).not.toHaveBeenCalled();
    await saltOf('2026-11-30');
    t = noon; // the clock was set back
    expect(await saltOf('2026-11-29')).toBeUndefined();
    expect(dailySalt).toHaveBeenCalledTimes(1);
  });

  it('gives no salt when the day ends while the storage answers', async () => {
    let t = midnight - 1;
    let answer = (_salt: string) => {};
    const saltOf = storageSalt(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      () => t,
    );
    const late = saltOf('2026-11-29');
    t = midnight;
    answer('s'.repeat(64));
    expect(await late).toBeUndefined();
  });

  it('asks again after a failure, which every waiting request gets', async () => {
    let down = true;
    const dailySalt = vi.fn(async (_day: string, candidate: string) => {
      if (down) throw new Error('down');
      return candidate;
    });
    const saltOf = storageSalt(dailySalt, () => noon);
    const results = await Promise.allSettled([saltOf('2026-11-29'), saltOf('2026-11-29')]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(dailySalt).toHaveBeenCalledTimes(1);
    down = false;
    expect(await saltOf('2026-11-29')).toMatch(/^[0-9a-f]{64}$/);
    expect(dailySalt).toHaveBeenCalledTimes(2);
  });

  it.each([[undefined], [''], ['short']])('rejects %j as a salt', async (salt) => {
    const saltOf = storageSalt(
      async () => salt as string,
      () => noon,
    );
    await expect(saltOf('2026-11-29')).rejects.toThrow(/dailySalt must return/);
  });

  it('drops the cached salt when its day ends, even without traffic', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-29T23:59:00Z') });
    const dailySalt = vi.fn(async (_day: string, candidate: string) => candidate);
    // A clock that stays in the day: only a dropped salt is asked for again.
    const clock = Date.now();
    const saltOf = storageSalt(dailySalt, () => clock);
    await saltOf('2026-11-29');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    await saltOf('2026-11-29');
    expect(dailySalt).toHaveBeenCalledTimes(2);
  });

  it('gives up on a storage that never answers, and asks again', async () => {
    vi.useFakeTimers({ now: new Date(noon) });
    let hung = true;
    const dailySalt = vi.fn((_day: string, candidate: string) =>
      hung ? new Promise<string>(() => {}) : Promise.resolve(candidate),
    );
    const saltOf = storageSalt(dailySalt, () => noon);
    const waiting = Promise.allSettled([saltOf('2026-11-29'), saltOf('2026-11-29')]);
    vi.advanceTimersByTime(5000);
    for (const result of await waiting) {
      expect(result.status === 'rejected' && String(result.reason)).toContain('no daily salt');
    }
    expect(vi.getTimerCount()).toBe(0);
    hung = false;
    expect(await saltOf('2026-11-29')).toMatch(/^[0-9a-f]{64}$/);
    expect(dailySalt).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1); // only the one that forgets the salt
  });

  it('leaves no timer behind for a failed request', async () => {
    vi.useFakeTimers({ now: new Date(noon) });
    const saltOf = storageSalt(() => Promise.reject(new Error('down')));
    await expect(saltOf('2026-11-29')).rejects.toThrow('down');
    expect(vi.getTimerCount()).toBe(0);
  });
});
