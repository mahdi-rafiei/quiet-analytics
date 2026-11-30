import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryRateLimiter } from '../src/index.js';
import { memorySalt } from '../src/salt.js';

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
