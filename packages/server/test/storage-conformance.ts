import { beforeEach, describe, expect, it } from 'vitest';
import { CounterBatch, UNIQUE_EVENT } from '../src/counters.js';
import type { AnalyticsReader, StorageAdapter } from '../src/index.js';

export interface Subject {
  storage: Required<
    Pick<StorageAdapter, 'increment' | 'recordUniques' | 'purgeUniquesBefore' | 'dailySalt'>
  >;
  reader: AnalyticsReader;
}

/** The behavior every storage adapter and reader must share. */
export function storageConformance(name: string, make: () => Promise<Subject>) {
  describe(`${name}: storage and reader conformance`, () => {
    let storage: Subject['storage'];
    let reader: AnalyticsReader;

    beforeEach(async () => {
      ({ storage, reader } = await make());
      const batch = new CounterBatch();
      const add = (
        day: string,
        hour: number,
        event: string,
        props = {},
        count = 1,
        appVersion?: string,
      ) => {
        for (let i = 0; i < count; i++) {
          batch.add({ day, hour, event, props, ...(appVersion ? { appVersion } : {}) });
        }
      };
      add('2026-11-28', 9, 'app_open', {}, 3, '1.3.0');
      add('2026-11-29', 9, 'app_open', {}, 2, '1.4.0');
      add('2026-11-29', 20, 'app_open', {}, 1, '1.4.0');
      add('2026-11-29', 20, 'note_created', { kind: 'audio' }, 4);
      add('2026-11-29', 21, 'note_created', { kind: 'text' }, 1);
      add('2026-11-30', 1, 'note_created', { kind: 'audio' }, 7);
      for (let i = 0; i < 5; i++) batch.add({ day: '2026-11-29', event: UNIQUE_EVENT, props: {} });
      for (let i = 0; i < 2; i++) {
        batch.add({ day: '2026-11-29', event: UNIQUE_EVENT, props: { event: 'note_created' } });
      }
      await storage.increment(batch.toArray());
    });

    it('adds to existing counters', async () => {
      const again = new CounterBatch();
      for (let i = 0; i < 6; i++) {
        again.add({ day: '2026-11-29', hour: 20, event: 'note_created', props: { kind: 'audio' } });
      }
      await storage.increment(again.toArray());
      await storage.increment([]);
      expect(
        await reader.counts({
          from: '2026-11-29',
          to: '2026-11-29',
          event: 'note_created',
          groupBy: ['props.kind'],
        }),
      ).toEqual([
        { 'props.kind': 'audio', count: 10 },
        { 'props.kind': 'text', count: 1 },
      ]);
    });

    it('counts totals, by day and by several fields, without uniques', async () => {
      expect(await reader.counts({ from: '2026-11-28', to: '2026-11-30' })).toEqual([
        { count: 18 },
      ]);
      expect(
        await reader.counts({ from: '2026-11-29', to: '2026-11-29', groupBy: ['event', 'hour'] }),
      ).toEqual([
        { event: 'app_open', hour: 9, count: 2 },
        { event: 'app_open', hour: 20, count: 1 },
        { event: 'note_created', hour: 20, count: 4 },
        { event: 'note_created', hour: 21, count: 1 },
      ]);
      expect(
        await reader.counts({
          from: '2026-11-28',
          to: '2026-11-30',
          event: 'app_open',
          groupBy: ['appVersion'],
        }),
      ).toEqual([
        { appVersion: '1.3.0', count: 3 },
        { appVersion: '1.4.0', count: 3 },
      ]);
      expect(
        await reader.counts({ from: '2026-11-29', to: '2026-11-29', groupBy: ['props.kind'] }),
      ).toEqual([
        { 'props.kind': null, count: 3 },
        { 'props.kind': 'audio', count: 4 },
        { 'props.kind': 'text', count: 1 },
      ]);
      expect(await reader.counts({ from: '2026-12-01', to: '2026-12-31' })).toEqual([]);
    });

    it('lists events with totals, largest first, ties in binary order', async () => {
      expect(await reader.events({ from: '2026-11-28', to: '2026-11-30' })).toEqual([
        { event: 'note_created', count: 12 },
        { event: 'app_open', count: 6 },
      ]);
      const ties = new CounterBatch();
      for (const event of ['a_', 'a1', 'b'])
        ties.add({ day: '2026-12-01', hour: 0, event, props: {} });
      await storage.increment(ties.toArray());
      expect(await reader.events({ from: '2026-12-01', to: '2026-12-01' })).toEqual([
        { event: 'a1', count: 1 },
        { event: 'a_', count: 1 },
        { event: 'b', count: 1 },
      ]);
    });

    it('groups a prop named like an Object method as null', async () => {
      expect(
        await reader.counts({
          from: '2026-11-30',
          to: '2026-11-30',
          groupBy: ['props.constructor'],
        }),
      ).toEqual([{ 'props.constructor': null, count: 7 }]);
    });

    it('filters counts by prop values', async () => {
      const range = { from: '2026-11-28', to: '2026-11-30' };
      expect(await reader.counts({ ...range, where: { 'props.kind': ['audio'] } })).toEqual([
        { count: 11 },
      ]);
      expect(
        await reader.counts({
          ...range,
          event: 'note_created',
          groupBy: ['day', 'props.kind'],
          where: { 'props.kind': ['audio', 'text', 'video'] },
        }),
      ).toEqual([
        { day: '2026-11-29', 'props.kind': 'audio', count: 4 },
        { day: '2026-11-29', 'props.kind': 'text', count: 1 },
        { day: '2026-11-30', 'props.kind': 'audio', count: 7 },
      ]);
      expect(await reader.counts({ ...range, where: {} })).toEqual([{ count: 18 }]);
      expect(await reader.counts({ ...range, where: { 'props.constructor': ['x'] } })).toEqual([]);
    });

    it('matches filtered values by type, and every filtered prop', async () => {
      const day = '2026-12-01';
      const more = new CounterBatch();
      for (const props of [
        { trial: true, plan: 'year' },
        { trial: true, plan: 'month' },
        { trial: false, plan: 'year' },
        { trial: 'true', plan: 'year' },
      ]) {
        more.add({ day, hour: 0, event: 'paywall_shown', props });
      }
      await storage.increment(more.toArray());
      const range = { from: day, to: day, groupBy: ['props.plan' as const] };
      expect(await reader.counts({ ...range, where: { 'props.trial': [true] } })).toEqual([
        { 'props.plan': 'month', count: 1 },
        { 'props.plan': 'year', count: 1 },
      ]);
      expect(
        await reader.counts({
          ...range,
          where: { 'props.trial': [true, 'true'], 'props.plan': ['year'] },
        }),
      ).toEqual([{ 'props.plan': 'year', count: 2 }]);
    });

    it('rejects where filters that are not plain prop values', async () => {
      const range = { from: '2026-11-01', to: '2026-11-30' };
      // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
      const where = (filter: unknown) => reader.counts({ ...range, where: filter as any });
      for (const field of ['props.$where', 'props.kind.x', 'day', 'event', '$or']) {
        await expect(where({ [field]: ['a'] })).rejects.toThrow(/cannot filter by/);
      }
      for (const values of [
        [{ $ne: null }],
        [1],
        [null],
        new Array(2).fill('audio', 1), // a hole, then 'audio'
        [],
        'audio',
        { $in: ['a'] },
      ]) {
        await expect(where({ 'props.kind': values })).rejects.toThrow(/strings or booleans/);
      }
      for (const filter of [null, [], 'props.kind']) {
        await expect(where(filter)).rejects.toThrow(/where must be an object/);
      }
    });

    it('reads daily uniques, app-wide and per event', async () => {
      expect(await reader.dailyUniques({ from: '2026-11-28', to: '2026-11-30' })).toEqual([
        { day: '2026-11-29', count: 5 },
      ]);
      expect(
        await reader.dailyUniques({ from: '2026-11-28', to: '2026-11-30', event: 'note_created' }),
      ).toEqual([{ day: '2026-11-29', count: 2 }]);
    });

    it('rejects malformed queries', async () => {
      await expect(reader.counts({ from: '2026-11-30', to: '2026-11-01' })).rejects.toThrow(
        /after/,
      );
      await expect(reader.counts({ from: '29.11.2026', to: '2026-11-30' })).rejects.toThrow(
        /YYYY-MM-DD/,
      );
      await expect(
        // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
        reader.counts({ from: '2026-11-01', to: '2026-11-30', groupBy: ['props.$where' as any] }),
      ).rejects.toThrow(/group by/);
      await expect(reader.events({ from: '2026-11-01', to: 'x' })).rejects.toThrow();
      // biome-ignore lint/suspicious/noExplicitAny: an operator instead of a name, on purpose
      const operator = { $ne: null } as any;
      const range = { from: '2026-11-01', to: '2026-11-30', event: operator };
      await expect(reader.counts(range)).rejects.toThrow(/invalid event name/);
      await expect(reader.dailyUniques(range)).rejects.toThrow(/invalid event name/);
    });

    it('records each unique once and purges earlier days', async () => {
      const a = { day: '2026-11-29', scope: '$all', hash: 'a'.repeat(64) };
      const b = { day: '2026-11-29', scope: '$all', hash: 'b'.repeat(64) };
      const c = { day: '2026-11-30', scope: '$all', hash: 'a'.repeat(64) };
      expect(await storage.recordUniques([a])).toEqual([a]);
      expect(await storage.recordUniques([a, b])).toEqual([b]);
      await storage.purgeUniquesBefore('2026-11-30');
      expect(await storage.recordUniques([a, c])).toEqual([a, c]);
      expect(await storage.recordUniques([])).toEqual([]);
    });

    // Days in the future: MongoDB's TTL monitor may delete a past day's salt mid-test.
    it('keeps the first salt of each day', async () => {
      expect(await storage.dailySalt('2999-11-29', 'a'.repeat(64))).toBe('a'.repeat(64));
      expect(await storage.dailySalt('2999-11-29', 'b'.repeat(64))).toBe('a'.repeat(64));
      expect(await storage.dailySalt('2999-11-30', 'c'.repeat(64))).toBe('c'.repeat(64));
    });

    it('gives parallel callers the same salt', async () => {
      const candidates = Array.from({ length: 20 }, (_, i) => String(i).padStart(64, '0'));
      const salts = await Promise.all(candidates.map((c) => storage.dailySalt('2999-11-29', c)));
      expect(new Set(salts).size).toBe(1);
      expect(candidates).toContain(salts[0]);
    });

    it('purges the salts of earlier days with their uniques', async () => {
      await storage.dailySalt('2999-11-29', 'a'.repeat(64));
      await storage.dailySalt('2999-11-30', 'b'.repeat(64));
      await storage.purgeUniquesBefore('2999-11-30');
      expect(await storage.dailySalt('2999-11-30', 'c'.repeat(64))).toBe('b'.repeat(64));
      expect(await storage.dailySalt('2999-11-29', 'd'.repeat(64))).toBe('d'.repeat(64));
    });
  });
}
