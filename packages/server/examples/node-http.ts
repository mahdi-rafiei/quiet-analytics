// Run: npx tsx examples/node-http.ts, then POST a batch to http://localhost:3000/v1/events
import { createServer } from 'node:http';
import {
  createIngestHandler,
  createMemoryStorage,
  defineEvents,
  memoryRateLimiter,
} from '../src/index.js';
import { toNodeListener } from '../src/node.js';

const storage = createMemoryStorage();
const ingest = toNodeListener(
  createIngestHandler({
    events: defineEvents({ app_open: {}, note_created: { props: { kind: ['audio', 'text'] } } }),
    storage,
    appCheck: false, // local demo only
    rateLimit: memoryRateLimiter({ perMinute: 60, burst: 20 }),
    dailyUniques: true,
  }),
);

createServer((req, res) => {
  if (req.url === '/v1/events') return ingest(req, res);
  res.statusCode = 404;
  res.end();
}).listen(3000);
