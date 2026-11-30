import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createIngestHandler,
  createMemoryStorage,
  defineEvents,
  type IngestOptions,
  type Logger,
} from '../src/index.js';

export const PROTOCOL_DIR = fileURLToPath(new URL('../../../protocol/', import.meta.url));

export function readFixtures(kind: 'valid' | 'invalid'): { name: string; body: string }[] {
  const dir = join(PROTOCOL_DIR, 'fixtures', kind);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((name) => ({ name, body: readFileSync(join(dir, name), 'utf8') }));
}

/** The fixtures are dated 2026-11-29T20; the tests' clock sits inside that hour. */
export const NOW = new Date('2026-11-29T20:30:00Z');

export const events = defineEvents({
  app_open: {},
  note_created: { props: { kind: ['audio', 'text'] } },
  session_length: { props: { seconds: { type: 'number', buckets: [10, 60, 300, 1800] } } },
  paywall_shown: { props: { trial: { type: 'boolean' } } },
  emoji_picked: { props: { emoji: ['😀'.repeat(128)] } },
  settings_changed: {
    props: Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k) => [k, ['x', 'y']])),
  },
});

export function silentLogger(): Logger & { warnings: string[]; errors: unknown[] } {
  const warnings: string[] = [];
  const errors: unknown[] = [];
  return {
    warnings,
    errors,
    warn: (m) => warnings.push(m),
    error: (_m, e) => errors.push(e),
  };
}

export function setup(overrides: Partial<IngestOptions> = {}) {
  const storage = createMemoryStorage();
  const logger = silentLogger();
  const ingest = createIngestHandler({
    events,
    storage,
    appCheck: false,
    rateLimit: false,
    logger,
    now: () => NOW,
    ...overrides,
  });
  return { ingest, storage, logger };
}

export function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://test/v1/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export function batch(...evts: object[]) {
  return { v: 1, events: evts };
}
