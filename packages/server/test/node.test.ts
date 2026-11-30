import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toNodeListener } from '../src/node.js';
import { batch, setup } from './helpers.js';

describe('quiet-analytics/node', () => {
  const keys: string[] = [];
  const { ingest, storage } = setup({ rateLimit: { consume: (key) => keys.push(key) > 0 } });
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer(toNodeListener(ingest));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/events`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('serves the handler over node:http and passes the socket IP', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch({ name: 'app_open', hour: '2026-11-29T20' })),
    });
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ accepted: 1, rejected: 0 });
    expect(storage.counters.size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers 405 for GET', async () => {
    expect((await fetch(url)).status).toBe(405);
  });

  it('answers 413 for an oversize chunked body', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(8 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 5) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
  });
});

describe('quiet-analytics/node as Express middleware', () => {
  it('passes errors to next, e.g. when a body parser ran first', async () => {
    const { ingest } = setup();
    const listener = toNodeListener(ingest);
    const errors: unknown[] = [];
    const server = createServer((req, res) => {
      // Like express.json(): read the whole body, then call the route.
      req.resume();
      req.on('end', () =>
        listener(req, res, (error) => {
          errors.push(error);
          res.statusCode = 500;
          res.end();
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/v1/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(batch({ name: 'app_open', hour: '2026-11-29T20' })),
      });
      expect(res.status).toBe(500);
      expect(String(errors[0])).toMatch(/body parser/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
