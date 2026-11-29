import type { AddressInfo } from 'node:net';

import { ok, strictEqual, throws } from 'node:assert';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import type { AnyHandler, Route } from '../../../src/ohne/index.ts';

import { runWithEvent } from '../../../src/ohne/http/use-event.ts';
import {
  createRouter,
  createServer,
  defineHandler,
  useIdleSince,
} from '../../../src/ohne/index.ts';
import { sleep } from '../../../src/utils/index.ts';

function makeRoute(pattern: string, handler: AnyHandler): Route {
  return { method: 'GET', pattern, file: `${pattern}.ts`, layer: 'test', handler };
}

async function withServer(routes: Route[], run: (base: string) => Promise<void>): Promise<void> {
  const { server } = createServer(createRouter(routes));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function idleSince(base: string): Promise<number | null> {
  return ((await (await fetch(`${base}/health`)).json()) as { idleSince: number | null }).idleSince;
}

describe('useIdleSince', () => {
  it('reads idle from the server start before any request', async () => {
    const start = Date.now();
    await withServer(
      [
        makeRoute(
          '/health',
          defineHandler(() => ({ idleSince: useIdleSince() })),
        ),
      ],
      async (base) => {
        const since = await idleSince(base);
        ok(since !== null && since <= start + 50);
      },
    );
  });

  it('moves with each finished request but not with the request that reads it', async () => {
    const routes = [
      makeRoute(
        '/health',
        defineHandler(() => ({ idleSince: useIdleSince() })),
      ),
      makeRoute(
        '/tavern',
        defineHandler(() => 'ale'),
      ),
    ];
    await withServer(routes, async (base) => {
      await sleep(20);
      const before = Date.now();
      await (await fetch(`${base}/tavern`)).text();
      const after = Date.now();
      const first = await idleSince(base);
      await sleep(20);
      const second = await idleSince(base);
      ok(first !== null && first >= before && first <= after);
      strictEqual(second, first);
    });
  });

  it('is null while another request is in flight', async () => {
    const { promise: held, resolve: free } = Promise.withResolvers<void>();
    const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
    const routes = [
      makeRoute(
        '/health',
        defineHandler(() => ({ idleSince: useIdleSince() })),
      ),
      makeRoute(
        '/raid',
        defineHandler(async () => {
          enter();
          await held;
          return 'loot';
        }),
      ),
    ];
    await withServer(routes, async (base) => {
      const raid = fetch(`${base}/raid`).then((res) => res.text());
      await entered;
      strictEqual(await idleSince(base), null);
      free();
      await raid;
      ok((await idleSince(base)) !== null);
    });
  });

  it('throws for a request no server serves', () => {
    const event = { request: new Request('http://localhost/') } as Parameters<
      typeof runWithEvent
    >[0];
    throws(() => runWithEvent(event, useIdleSince), /needs a request served by `createServer`/);
  });
});
