import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  APP_VERSION_PATTERN,
  HOUR_PATTERN,
  MAX_EVENTS_PER_BATCH,
  MAX_PROPS,
  MAX_STRING_PROP_LENGTH,
  NAME_PATTERN,
  parseEnvelope,
  parseEvent,
} from '../src/protocol.js';
import { batch, PROTOCOL_DIR, post, readFixtures, setup } from './helpers.js';

const schema = JSON.parse(readFileSync(join(PROTOCOL_DIR, 'batch.v1.schema.json'), 'utf8'));
const validate = new Ajv2020({ strict: true }).compile(schema);

/** What the server's own parser thinks of a body, without the allowlist. */
function serverAccepts(body: unknown): boolean {
  const envelope = parseEnvelope(body);
  return envelope.ok && envelope.batch.events.every((e) => parseEvent(e) !== null);
}

describe('schema and server rules', () => {
  it('use the same patterns and limits', () => {
    const event = schema.$defs.event;
    expect(schema.properties.appVersion.pattern).toBe(APP_VERSION_PATTERN.source);
    expect(event.properties.hour.pattern).toBe(HOUR_PATTERN.source);
    expect(schema.$defs.name.pattern).toBe(NAME_PATTERN.source);
    expect(schema.properties.events.maxItems).toBe(MAX_EVENTS_PER_BATCH);
    expect(event.properties.props.maxProperties).toBe(MAX_PROPS);
    expect(event.properties.props.additionalProperties.oneOf[0].maxLength).toBe(
      MAX_STRING_PROP_LENGTH,
    );
  });

  const event = (hour: string, props?: object) => ({ v: 1, events: [{ name: 'a', hour, props }] });
  it.each([
    ['128 emoji', event('2026-11-29T20', { k: '😀'.repeat(128) }), true],
    ['129 emoji', event('2026-11-29T20', { k: '😀'.repeat(129) }), false],
    ['Feb 29 of a leap year', event('2028-02-29T20'), true],
    ['Feb 29 of 2000', event('2000-02-29T20'), true],
    ['Feb 29 of 2100', event('2100-02-29T20'), false],
    ['Feb 30', event('2026-02-30T20'), false],
    ['Apr 31', event('2026-04-31T20'), false],
    ['appVersion 0.0.1', { ...event('2026-11-29T20'), appVersion: '0.0.1' }, true],
    [
      'appVersion 9999.9999.9999',
      { ...event('2026-11-29T20'), appVersion: '9999.9999.9999' },
      true,
    ],
    ['appVersion 1.4', { ...event('2026-11-29T20'), appVersion: '1.4' }, false],
    ['appVersion 01.4.0', { ...event('2026-11-29T20'), appVersion: '01.4.0' }, false],
    ['appVersion 1.4.0-beta', { ...event('2026-11-29T20'), appVersion: '1.4.0-beta' }, false],
  ])('agree on %s', (_, body, verdict) => {
    expect(validate(body)).toBe(verdict);
    expect(serverAccepts(body)).toBe(verdict);
  });

  it('reject a number beyond double range, which JSON.parse reads as Infinity', async () => {
    // Ajv rejects it through strictNumbers, which strict mode turns on; a
    // validator that allows non-finite numbers would not. Dart's jsonEncode
    // can't write one, and the server counts the event as rejected.
    const body =
      '{"v":1,"events":[{"name":"session_length","hour":"2026-11-29T20","props":{"seconds":1e400}}]}';
    expect(validate(JSON.parse(body))).toBe(false);
    expect(serverAccepts(JSON.parse(body))).toBe(false);
    const res = await setup().ingest(post(body));
    expect(await res.json()).toEqual({ accepted: 0, rejected: 1 });
  });

  it('accept exactly the real calendar days', () => {
    for (const year of [1900, 2000, 2024, 2026, 2100, 2400]) {
      for (let month = 1; month <= 12; month++) {
        for (let day = 1; day <= 31; day++) {
          const date = new Date(Date.UTC(year, month - 1, day));
          const real = date.getUTCMonth() === month - 1;
          const hour = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T23`;
          expect(HOUR_PATTERN.test(hour), hour).toBe(real);
        }
      }
    }
    expect(HOUR_PATTERN.test('2026-11-29T24')).toBe(false);
    expect(HOUR_PATTERN.test('2026-11-29 20')).toBe(false);
  });
});

describe('protocol fixtures', () => {
  it.each(readFixtures('valid'))('valid/$name passes the schema and the parser', ({ body }) => {
    const parsed = JSON.parse(body);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
    expect(serverAccepts(parsed)).toBe(true);
  });

  it.each(readFixtures('invalid'))('invalid/$name fails the schema and the parser', ({ body }) => {
    const parsed = JSON.parse(body);
    expect(validate(parsed)).toBe(false);
    expect(serverAccepts(parsed)).toBe(false);
  });

  it.each(readFixtures('valid'))(
    'valid/$name is fully accepted by the handler',
    async ({ body }) => {
      const { ingest } = setup();
      const res = await ingest(post(body));
      expect(res.status).toBe(202);
      const n = JSON.parse(body).events.length;
      expect(await res.json()).toEqual({ accepted: n, rejected: 0 });
    },
  );

  it.each(readFixtures('invalid'))('invalid/$name stores nothing', async ({ body }) => {
    const { ingest, storage } = setup({ dailyUniques: { perEvent: true } });
    const res = await ingest(post(body), { ip: '203.0.113.7' });
    if (res.status === 202) {
      const out = (await res.json()) as { accepted: number };
      expect(out.accepted).toBe(0);
    } else {
      expect(res.status).toBe(400);
    }
    expect(storage.counters.size).toBe(0);
    expect(storage.uniques.size).toBe(0);
  });
});

describe('parseEnvelope', () => {
  it('rejects non-objects and arrays', () => {
    expect(parseEnvelope(null).ok).toBe(false);
    expect(parseEnvelope([batch()]).ok).toBe(false);
    expect(parseEnvelope('x').ok).toBe(false);
  });
});
