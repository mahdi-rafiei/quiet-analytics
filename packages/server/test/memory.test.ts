import { createMemoryStorage } from '../src/index.js';
import { storageConformance } from './storage-conformance.js';

storageConformance('memory', async () => {
  const storage = createMemoryStorage();
  return { storage, reader: storage };
});
