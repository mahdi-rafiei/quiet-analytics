import { describe, expect, it } from 'vitest';
import { type CountsRow, suppressSmallCells } from '../src/index.js';

const day = '2026-11-29';
const kind = (value: string | null, count: number, d = day): CountsRow => ({
  day: d,
  'props.kind': value,
  count,
});
const folded = (count: number | null, d = day) => ({
  day: d,
  'props.kind': '$other',
  count,
  folded: true,
});

describe('suppressSmallCells', () => {
  it('keeps days with no small cells as they are', () => {
    const rows = [kind('audio', 5), kind('text', 9)];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual(rows);
    expect(suppressSmallCells([], { threshold: 5 })).toEqual([]);
  });

  it('folds small cells into one row per day', () => {
    const rows = [kind('audio', 40), kind('text', 3), kind('video', 2), kind(null, 1)];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual([kind('audio', 40), folded(6)]);
  });

  it('folds the whole day when the small cells add up to less than the threshold', () => {
    // Otherwise the day's total (43) minus the shown rows would give the hidden 3.
    const rows = [kind('audio', 30), kind('text', 3), kind('video', 10)];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual([folded(43)]);
  });

  it('folds the whole day when the small cells would all be at 1 or at threshold - 1', () => {
    const atTop = [kind('audio', 9), kind('text', 4), kind('video', 4)];
    expect(suppressSmallCells(atTop, { threshold: 5 })).toEqual([folded(17)]);
    const ones = ['a', 'b', 'c', 'd', 'e'].map((k) => kind(k, 1));
    expect(suppressSmallCells([kind('audio', 9), ...ones], { threshold: 5 })).toEqual([folded(14)]);
  });

  it('hides the count when the whole day is below the threshold', () => {
    const rows = [kind('audio', 2), kind('text', 1)];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual([folded(null)]);
  });

  it('decides per day, from the counts alone, whatever the row order', () => {
    const rows = [
      kind('audio', 6),
      kind('text', 4),
      kind('video', 2),
      kind('audio', 7, '2026-11-30'),
    ];
    const expected = [kind('audio', 6), folded(6), kind('audio', 7, '2026-11-30')];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual(expected);
    const [a, b, c, d] = rows as [CountsRow, CountsRow, CountsRow, CountsRow];
    expect(suppressSmallCells([c, d, b, a], { threshold: 5 })).toEqual(
      expect.arrayContaining(expected),
    );
  });

  it('never pins a hidden cell, and narrows it only as documented', () => {
    // Every day of three values from 0 to 12: no output may fix a hidden cell's count.
    const threshold = 5;
    const kinds = ['a', 'b', 'c'];
    const worlds = new Map<string, number[][]>();
    for (let n = 0; n < 13 ** 3; n++) {
      const counts = [n % 13, Math.floor(n / 13) % 13, Math.floor(n / 169)];
      const rows = kinds.map((k, i) => kind(k, counts[i] as number)).filter((r) => r.count > 0);
      const key = JSON.stringify(suppressSmallCells(rows, { threshold }));
      worlds.set(key, [...(worlds.get(key) ?? []), counts]);
    }
    for (const [key, counts] of worlds) {
      const shown = JSON.parse(key) as { 'props.kind': string; count: number | null }[];
      const fold = shown.find((r) => r['props.kind'] === '$other');
      if ((fold?.count ?? 0) > 12) continue; // its other splits lie outside the range tried
      const missing = kinds.filter((k) => !shown.some((r) => r['props.kind'] === k));
      kinds.forEach((k, i) => {
        if (!missing.includes(k)) return;
        const values = [...new Set(counts.map((c) => c[i] as number))];
        expect(values.length > 1 || values.includes(0), `${k} in ${key}`).toBe(true);
        if (shown.length === 1 || !fold?.count) return; // a whole-day fold
        const low = Math.max(0, fold.count - (missing.length - 1) * (threshold - 1));
        expect(Math.min(...values), `${k} in ${key}`).toBeGreaterThanOrEqual(low);
        expect(Math.max(...values), `${k} in ${key}`).toBeLessThan(threshold);
      });
    }
  });

  it('takes its threshold and other value from the caller', () => {
    const rows = [
      { day, event: 'a', hour: 1, count: 9 },
      { day, event: 'a', hour: 2, count: 4 },
      { day, event: 'b', hour: 1, count: 12 },
      { day, event: 'b', hour: 2, count: 4 },
    ];
    expect(suppressSmallCells(rows, { threshold: 10, other: 'Andere' })).toEqual([
      { day, event: 'b', hour: 1, count: 12 },
      { day, event: 'Andere', hour: 'Andere', count: 17, folded: true },
    ]);
  });

  it('hides small daily uniques', () => {
    const rows = [
      { day, count: 3 },
      { day: '2026-11-30', count: 8 },
    ];
    expect(suppressSmallCells(rows, { threshold: 5 })).toEqual([
      { day, count: null, folded: true },
      { day: '2026-11-30', count: 8 },
    ]);
  });

  it('needs a day on every row and a threshold of at least 3', () => {
    expect(() => suppressSmallCells([{ count: 3 }], { threshold: 5 })).toThrow(/group by day/);
    for (const threshold of [2, 3.5, Number.NaN]) {
      expect(() => suppressSmallCells([], { threshold })).toThrow(/at least 3/);
    }
    // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
    expect(() => suppressSmallCells([], undefined as any)).toThrow(/threshold/);
    // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
    expect(() => suppressSmallCells([], { threshold: 5, other: 1 as any })).toThrow(/other/);
  });
});
