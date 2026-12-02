import { strictEqual } from 'node:assert';
import { describe, it } from 'node:test';

import { collectionSegment } from '../../../../src/ai/dashboard/components/_collection-route.ts';

describe('collectionSegment', () => {
  it('names the collection of every shipped collections route', () => {
    for (const route of [
      'GET /collections/items',
      'POST /collections/items',
      'POST /collections/items/query',
      'POST /collections/items/verdicts',
      'GET /collections/items/[uuid]',
      'PATCH /collections/items/[uuid]',
      'DELETE /collections/items/[uuid]',
      'POST /collections/items/[uuid]/duplicate',
      'GET /collections/items/[uuid]/translations',
      'DELETE /collections/items/[uuid]/translations',
      'POST /collections/items/[uuid]/translations/copy',
    ]) {
      strictEqual(collectionSegment(route), 'items', route);
    }
  });

  it("leaves an app's own route under `/collections/` an app route", () => {
    strictEqual(collectionSegment('DELETE /collections/items/purge'), undefined);
    strictEqual(collectionSegment('POST /collections/stats/[id]/rebuild'), undefined);
    strictEqual(collectionSegment('POST /search'), undefined);
  });

  it('leaves a shipped path under another method an app route', () => {
    strictEqual(collectionSegment('PUT /collections/items/[uuid]'), undefined);
    strictEqual(collectionSegment('POST /collections/items/[uuid]'), undefined);
    strictEqual(collectionSegment('GET /collections/items/query'), undefined);
  });
});
