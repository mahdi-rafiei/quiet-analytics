import { describe, expect, it } from 'vitest';
import { bucketLabel, compiledEvents, normalizeProps } from '../src/events.js';
import { defineEvents, type EventDefinitions, eventCatalog } from '../src/index.js';
import { events as definitions } from './helpers.js';

const events = compiledEvents(definitions) ?? new Map();

describe('defineEvents', () => {
  it('rejects bad definitions at startup', () => {
    expect(() => defineEvents({})).toThrow(/at least one/);
    expect(() => defineEvents({ 'App Open': {} })).toThrow(/invalid event name/);
    expect(() => defineEvents({ $unique: {} })).toThrow(/invalid event name/);
    expect(() => defineEvents({ a: { props: { Kind: ['x'] } } })).toThrow(/invalid prop name/);
    expect(() => defineEvents({ a: { props: { k: [] } } })).toThrow(/non-empty/);
    expect(() =>
      defineEvents({ a: { props: { k: { type: 'number', buckets: [10, 5] } } } }),
    ).toThrow(/ascending/);
    expect(() =>
      defineEvents({
        a: { props: Object.fromEntries('abcdefghi'.split('').map((k) => [k, ['x']])) },
      }),
    ).toThrow(/more than 8/);
    // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
    expect(() => defineEvents({ a: { props: { k: { type: 'date' } as any } } })).toThrow(
      /unknown prop spec/,
    );
  });
});

describe('eventCatalog', () => {
  const definitions = defineEvents({
    playback_started: {
      label: 'Wiedergabe gestartet',
      description: 'Wenn eine Wiedergabe beginnt.',
      props: {
        source: { type: 'enum', values: ['feed', 'search'], label: 'Quelle' },
        seconds: { type: 'number', buckets: [10, 60], description: 'Position' },
        offline: { type: 'boolean' },
      },
    },
    app_open: {},
  });

  it('lists events, text, props and every stored value, in declaration order', () => {
    expect(eventCatalog(definitions)).toEqual([
      {
        name: 'playback_started',
        label: 'Wiedergabe gestartet',
        description: 'Wenn eine Wiedergabe beginnt.',
        props: [
          { name: 'source', label: 'Quelle', type: 'enum', values: ['feed', 'search'] },
          {
            name: 'seconds',
            description: 'Position',
            type: 'number',
            buckets: [10, 60],
            values: ['<10', '10-60', '60+'],
          },
          { name: 'offline', type: 'boolean', values: [false, true] },
        ],
      },
      { name: 'app_open', props: [] },
    ]);
  });

  it('checks an enum given in the object spelling', () => {
    const compiled = compiledEvents(
      defineEvents({ a: { props: { k: { type: 'enum', values: ['x'] } } } }),
    );
    expect(normalizeProps(compiled ?? new Map(), 'a', { k: 'x' })).toEqual({ k: 'x' });
    expect(normalizeProps(compiled ?? new Map(), 'a', { k: 'y' })).toBeNull();
  });

  it('returns a copy, and only for definitions from defineEvents', () => {
    const first = eventCatalog(definitions);
    first[0]?.props.pop();
    expect(eventCatalog(definitions)[0]?.props).toHaveLength(3);
    expect(() => eventCatalog({} as EventDefinitions)).toThrow(/defineEvents/);
  });

  it('rejects text that is not a string', () => {
    // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
    expect(() => defineEvents({ a: { label: 1 as any } })).toThrow(/"a" label must be a string/);
    expect(() =>
      // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
      defineEvents({ a: { props: { k: { type: 'boolean', description: {} as any } } } }),
    ).toThrow(/"a.k" description/);
  });
});

describe('bucketLabel', () => {
  const buckets = [10, 60, 300, 1800];
  it.each([
    [0, '<10'],
    [9.9, '<10'],
    [10, '10-60'],
    [75, '60-300'],
    [299, '60-300'],
    [1800, '1800+'],
    [99999, '1800+'],
  ])('%d → %s', (value, label) => {
    expect(bucketLabel(value, buckets)).toBe(label);
  });
});

describe('normalizeProps', () => {
  it('keeps enum strings and booleans and buckets numbers', () => {
    expect(normalizeProps(events, 'note_created', { kind: 'audio' })).toEqual({ kind: 'audio' });
    expect(normalizeProps(events, 'paywall_shown', { trial: false })).toEqual({ trial: false });
    expect(normalizeProps(events, 'session_length', { seconds: 75 })).toEqual({
      seconds: '60-300',
    });
    expect(normalizeProps(events, 'app_open', undefined)).toEqual({});
  });

  it('rejects unknown events, unknown props and wrong values', () => {
    expect(normalizeProps(events, 'nope', {})).toBeNull();
    expect(normalizeProps(events, 'app_open', { extra: 'x' })).toBeNull();
    expect(normalizeProps(events, 'note_created', { kind: 'video' })).toBeNull();
    expect(normalizeProps(events, 'note_created', { kind: 1 })).toBeNull();
    expect(normalizeProps(events, 'paywall_shown', { trial: 'yes' })).toBeNull();
    expect(normalizeProps(events, 'session_length', { seconds: '75' })).toBeNull();
  });
});
