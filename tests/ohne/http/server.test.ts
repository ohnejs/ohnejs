import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, before, describe, it } from 'node:test';

import type { AnyHandler, CreateServerOptions, Route } from '../../../src/ohne/index.ts';
import type { Gate, HTTPMethod } from '../../../src/utils/index.ts';

import {
  conflict,
  cors,
  createRouter,
  createServer,
  defineHandler,
  hook,
  matchPath,
  matchesPath,
  notFound,
  readRawBody,
  readTextBody,
  unauthorized,
  useEvent,
  useHooks,
  useMiddleware,
  usePrinter,
  useRequest,
  waitUntil,
} from '../../../src/ohne/index.ts';
import { busyError } from '../../../src/ohne/query/write/busy.ts';
import { validationError } from '../../../src/ohne/query/write/errors.ts';
import { isUndefined, sleep } from '../../../src/utils/index.ts';
import { collectGarbage } from './_gc.ts';

function makeRoute(method: HTTPMethod | null, pattern: string, handler: AnyHandler): Route {
  return { method, pattern, file: `${pattern}.ts`, layer: 'test', handler };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(5);
}

async function withServer(
  routes: Route[],
  run: (base: string, gate: Gate, server: Server) => Promise<void>,
  options: CreateServerOptions = {},
): Promise<void> {
  const { server, gate } = createServer(createRouter(routes), options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, gate, server);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function statusWithHost(base: string, host: string): Promise<number> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ port, path: '/', headers: { host, connection: 'close' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

function statusOf(base: string, method: string, path: string): Promise<number> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ port, method, path, headers: { connection: 'close' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

function statusWithHeaderOf(base: string, size: number): Promise<number> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const headers = { 'x-big': 'a'.repeat(size), connection: 'close' };
    const req = request({ port, path: '/', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

function optionsRequest(
  base: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request(
      { port, path, method: 'OPTIONS', headers: { ...headers, connection: 'close' } },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Posts `body` with `Expect: 100-continue`, sending it only once the server answers `100 Continue`.
 */
function sendExpecting(
  base: string,
  path: string,
  body: Uint8Array,
): Promise<{ status: number; continued: boolean; connection?: string; text: string }> {
  const { port } = new URL(base);
  const headers = { expect: '100-continue', 'content-length': String(body.byteLength) };
  return new Promise((resolve, reject) => {
    let continued = false;
    const req = request({ port, path, method: 'POST', headers }, async (res) => {
      res.setEncoding('utf8');
      const text = (await Array.fromAsync(res)).join('');
      resolve({ status: res.statusCode ?? 0, continued, connection: res.headers.connection, text });
      req.destroy();
    });
    req.on('continue', () => {
      continued = true;
      req.end(body);
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

before(() => {
  usePrinter().configure({ stream: { write() {} } });
});

afterEach(() => {
  useMiddleware().clear();
  useHooks().clear();
});

describe('createServer', () => {
  it('serializes a matched handler return', async () => {
    await withServer(
      [makeRoute('GET', '/users/[id]', () => ({ id: useEvent().params.id }))],
      async (base) => {
        const res = await fetch(`${base}/users/42`);
        strictEqual(res.status, 200);
        strictEqual(((await res.json()) as { id: string }).id, '42');
      },
    );
  });

  it('answers an unmatched path with 404', async () => {
    await withServer([makeRoute('GET', '/', () => 'home')], async (base) => {
      const res = await fetch(`${base}/nope`);
      strictEqual(res.status, 404);
      await res.body?.cancel();
    });
  });

  it('answers a wrong method with 405 and an Allow header', async () => {
    await withServer([makeRoute('GET', '/users', () => [])], async (base) => {
      const res = await fetch(`${base}/users`, { method: 'DELETE' });
      strictEqual(res.status, 405);
      strictEqual(res.headers.get('allow'), 'GET, HEAD');
      await res.body?.cancel();
    });
  });

  it('answers OPTIONS to a route with no OPTIONS handler with 204 and Allow', async () => {
    await withServer([makeRoute('GET', '/users', () => [])], async (base) => {
      const { status, headers } = await optionsRequest(base, '/users', {});
      strictEqual(status, 204);
      strictEqual(headers['allow'], 'GET, HEAD, OPTIONS');
    });
  });

  it('runs global middleware for auto-OPTIONS so cors answers a preflight', async () => {
    useMiddleware().registerGlobal('global-cors', cors({ origin: 'https://app.example.com' }));
    await withServer([makeRoute('GET', '/data', () => ({ ok: true }))], async (base) => {
      const { status, headers } = await optionsRequest(base, '/data', {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      });
      strictEqual(status, 204);
      strictEqual(headers['access-control-allow-origin'], 'https://app.example.com');
      strictEqual(headers['access-control-allow-methods'], 'GET, HEAD, PUT, PATCH, POST, DELETE');
      strictEqual(headers['vary'], 'Origin');
    });
  });

  it('answers a TRACE with 501 on any path, printing nothing', async () => {
    const printed: string[] = [];
    usePrinter().configure({ stream: { write: (chunk) => void printed.push(chunk) } });
    const routes = [makeRoute('GET', '/users', () => []), makeRoute(null, '/any', () => 'ok')];
    try {
      await withServer(routes, async (base) => {
        for (const path of ['/users', '/any', '/nope']) {
          strictEqual(await statusOf(base, 'TRACE', path), 501);
        }
      });
    } finally {
      usePrinter().configure({ stream: { write() {} } });
    }
    deepStrictEqual(printed, []);
  });

  it('serves a HEAD from the GET route with headers but no body', async () => {
    await withServer([makeRoute('GET', '/page', () => '<h1>hi</h1>')], async (base) => {
      const res = await fetch(`${base}/page`, { method: 'HEAD' });
      strictEqual(res.status, 200);
      strictEqual(res.headers.get('content-type'), 'text/html; charset=utf-8');
      strictEqual(await res.text(), '');
    });
  });

  it('bounds the wait for headers by a requestTimeout given alone', () => {
    const { server } = createServer(createRouter([]), { requestTimeout: '5s' });
    deepStrictEqual([server.headersTimeout, server.requestTimeout], [5000, 5000]);
  });

  it('refuses a request with 503 and Connection close while the gate is closing', async () => {
    await withServer([makeRoute('GET', '/', () => 'ok')], async (base, gate) => {
      await gate.close();
      const { port } = new URL(base);
      const req = request({ port, method: 'GET' });
      req.end();
      const [res] = await once(req, 'response');
      strictEqual(res.statusCode, 503);
      strictEqual(res.headers.connection, 'close');
      res.resume();
    });
  });

  it('holds the gate ticket until waitUntil settles', async () => {
    let resolveWork!: () => void;
    const work = new Promise<void>((resolve) => (resolveWork = resolve));
    const route = makeRoute('GET', '/bg', () => {
      waitUntil(work);
      return 'ok';
    });

    await withServer([route], async (base, gate) => {
      const res = await fetch(`${base}/bg`);
      strictEqual(await res.text(), 'ok');
      strictEqual(gate.pending, 1);

      resolveWork();
      await waitFor(() => gate.pending === 0);
      strictEqual(gate.pending, 0);
    });
  });

  it('fires request:complete only after background work drains', async () => {
    let resolveWork!: () => void;
    const work = new Promise<void>((resolve) => (resolveWork = resolve));
    let completed = false;
    let path = '';
    hook('request:complete', (event) => {
      completed = true;
      path = event.url.pathname;
    });
    const route = makeRoute('GET', '/bg', () => {
      waitUntil(work);
      return 'ok';
    });

    await withServer([route], async (base) => {
      const res = await fetch(`${base}/bg`);
      strictEqual(await res.text(), 'ok');
      strictEqual(completed, false);

      resolveWork();
      await waitFor(() => completed);
      strictEqual(completed, true);
      strictEqual(path, '/bg');
    });
  });

  it('releases the gate when a request:complete hook throws', async () => {
    hook('request:complete', () => {
      throw new Error('boom');
    });
    await withServer([makeRoute('GET', '/x', () => 'ok')], async (base, gate) => {
      const res = await fetch(`${base}/x`);
      strictEqual(await res.text(), 'ok');
      await waitFor(() => gate.pending === 0);
      strictEqual(gate.pending, 0);
    });
  });

  it('trusts X-Forwarded headers from a peer in the configured proxy CIDR', async () => {
    await withServer(
      [makeRoute('GET', '/p', () => useEvent().url.href)],
      async (base) => {
        const res = await fetch(`${base}/p`, {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com' },
        });
        strictEqual(await res.text(), 'https://example.com/p');
      },
      { trustProxy: ['127.0.0.1', '::1'] },
    );
  });

  it('exposes the resolved client IP on event.ip', async () => {
    await withServer(
      [makeRoute('GET', '/ip', () => useEvent().ip)],
      async (base) => {
        const res = await fetch(`${base}/ip`, {
          headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
        });
        strictEqual(await res.text(), '203.0.113.9');
      },
      { trustProxy: ['10.0.0.0/8', '127.0.0.1', '::1'] },
    );
  });

  it('serves nothing to a TCP peer that reset before its requests were handled', async () => {
    const ips: string[] = [];
    await withServer(
      [makeRoute('GET', '/ip', () => void ips.push(useEvent().ip))],
      async (base) => {
        const socket = connect(Number(new URL(base).port));
        socket.on('error', () => {});
        await once(socket, 'connect');
        socket.write('GET /ip HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(3), () =>
          socket.resetAndDestroy(),
        );
        await once(socket, 'close');
        await sleep(50);
        await (await fetch(`${base}/ip`)).text();
      },
    );
    deepStrictEqual(ips, ['127.0.0.1']);
  });
});

describe('per-route limits', () => {
  it('lets a route maxBodySize override loosen past the global cap', async () => {
    await withServer(
      [
        makeRoute(
          'POST',
          '/tight',
          defineHandler(() => 'ok'),
        ),
        makeRoute(
          'POST',
          '/loose',
          defineHandler(() => 'ok', { maxBodySize: '1kb' }),
        ),
      ],
      async (base) => {
        const body = 'x'.repeat(64);

        const tight = await fetch(`${base}/tight`, { method: 'POST', body });
        strictEqual(tight.status, 413);
        await tight.body?.cancel();

        const loose = await fetch(`${base}/loose`, { method: 'POST', body });
        strictEqual(await loose.text(), 'ok');
      },
      { maxBodySize: 8 },
    );
  });

  it('lets a route maxBodySize override tighten below the default', async () => {
    await withServer(
      [
        makeRoute(
          'POST',
          '/login',
          defineHandler(() => 'ok', { maxBodySize: 8 }),
        ),
      ],
      async (base) => {
        const res = await fetch(`${base}/login`, { method: 'POST', body: 'x'.repeat(64) });
        strictEqual(res.status, 413);
        await res.body?.cancel();
      },
    );
  });

  it('answers an over-cap body with 413 carrying the cors policy headers', async () => {
    useMiddleware().registerGlobal(
      'global-cors',
      cors({ origin: 'https://app.example.com', credentials: true }),
    );
    await withServer(
      [
        makeRoute(
          'POST',
          '/upload',
          defineHandler(() => 'ok', { maxBodySize: 8 }),
        ),
      ],
      async (base) => {
        const res = await fetch(`${base}/upload`, {
          method: 'POST',
          headers: { origin: 'https://app.example.com' },
          body: 'x'.repeat(64),
        });
        strictEqual(res.status, 413);
        strictEqual(res.headers.get('access-control-allow-origin'), 'https://app.example.com');
        strictEqual(res.headers.get('access-control-allow-credentials'), 'true');
        await res.body?.cancel();
      },
    );
  });

  it('lets a route handlerTimeout override opt out of the global deadline', async () => {
    await withServer(
      [
        makeRoute(
          'GET',
          '/slow',
          defineHandler(async () => {
            await sleep(60);
            return 'done';
          }),
        ),
        makeRoute(
          'GET',
          '/patient',
          defineHandler(
            async () => {
              await sleep(60);
              return 'done';
            },
            { handlerTimeout: false },
          ),
        ),
      ],
      async (base) => {
        const timed = await fetch(`${base}/slow`);
        strictEqual(timed.status, 503);
        await timed.body?.cancel();

        const patient = await fetch(`${base}/patient`);
        strictEqual(await patient.text(), 'done');
      },
      { handlerTimeout: 20 },
    );
  });
});

describe('allowed hosts', () => {
  it('refuses a Host outside the allowlist with 400, allowing the apex and subdomains', async () => {
    await withServer(
      [makeRoute('GET', '/', () => 'ok')],
      async (base) => {
        strictEqual(await statusWithHost(base, 'example.com'), 200);
        strictEqual(await statusWithHost(base, 'api.example.com'), 200);
        strictEqual(await statusWithHost(base, 'a.b.example.com'), 200);
        strictEqual(await statusWithHost(base, 'evil.com'), 400);
      },
      { allowedHosts: ['example.com', '*.example.com'] },
    );
  });

  it('answers any host when the allowlist is empty', async () => {
    await withServer([makeRoute('GET', '/', () => 'ok')], async (base) => {
      strictEqual(await statusWithHost(base, 'anything.test'), 200);
    });
  });

  it('refuses a malformed Host with 400', async () => {
    await withServer([makeRoute('GET', '/', () => 'ok')], async (base) => {
      strictEqual(await statusWithHost(base, '[zz]'), 400);
      strictEqual(await statusWithHost(base, 'localhost:99999'), 400);
    });
  });
});

describe('header size limit', () => {
  it('refuses an oversized request header block with 431', async () => {
    await withServer(
      [makeRoute('GET', '/', () => 'ok')],
      async (base) => {
        strictEqual(await statusWithHeaderOf(base, 100), 200);
        strictEqual(await statusWithHeaderOf(base, 8000), 431);
      },
      { maxHeaderSize: 2048 },
    );
  });
});

describe('base path', () => {
  it('mounts routes under the prefix and strips it before the handler', async () => {
    await withServer(
      [
        makeRoute('GET', '/users/[id]', () => ({
          id: useEvent().params.id,
          seen: useEvent().url.pathname,
        })),
      ],
      async (base) => {
        const res = await fetch(`${base}/api/users/42`);
        strictEqual(res.status, 200);
        deepStrictEqual(await res.json(), { id: '42', seen: '/users/42' });
      },
      { basePath: '/api' },
    );
  });

  it('answers a request outside the prefix with 404', async () => {
    await withServer(
      [makeRoute('GET', '/users', () => 'ok')],
      async (base) => {
        const res = await fetch(`${base}/users`);
        strictEqual(res.status, 404);
        await res.body?.cancel();
      },
      { basePath: '/api' },
    );
  });

  it('serves the mount root at the bare prefix', async () => {
    await withServer(
      [makeRoute('GET', '/', () => 'home')],
      async (base) => {
        strictEqual(await (await fetch(`${base}/api`)).text(), 'home');
      },
      { basePath: '/api' },
    );
  });

  it('accepts any slash variant of the configured prefix', async () => {
    await withServer(
      [makeRoute('GET', '/ping', () => 'pong')],
      async (base) => {
        strictEqual(await (await fetch(`${base}/api/ping`)).text(), 'pong');
      },
      { basePath: 'api/' },
    );
  });

  it('matches a prefix configured in any escape spelling', async () => {
    await withServer(
      [makeRoute('GET', '/ping', () => 'pong')],
      async (base) => {
        strictEqual(await (await fetch(`${base}/caf%c3%a9/ping`)).text(), 'pong');
        strictEqual(await (await fetch(`${base}/caf%C3%A9/ping`)).text(), 'pong');
      },
      { basePath: '/caf%c3%a9' },
    );
  });
});

describe('canonical path', () => {
  it('routes an escaped unreserved character as the character', async () => {
    await withServer(
      [
        makeRoute('GET', '/public/[file]', () => ({
          seen: useEvent().url.pathname,
          public: matchPath('/public/**'),
        })),
      ],
      async (base) => {
        const res = await fetch(`${base}/%70ublic/x`);
        strictEqual(res.status, 200);
        deepStrictEqual(await res.json(), { seen: '/public/x', public: true });
      },
    );
  });

  it('fires a deny-list guard for an escaped value a param captures', async () => {
    useMiddleware().registerGlobal('global-guard', () =>
      matchPath('/files/secret') ? unauthorized() : undefined,
    );
    await withServer(
      [makeRoute('GET', '/files/[name]', () => useEvent().params.name)],
      async (base) => {
        const res = await fetch(`${base}/files/%73ecret`);
        strictEqual(res.status, 401);
        await res.body?.cancel();
      },
    );
  });

  it('answers an encoded slash with the router 404, running no middleware', async () => {
    let ran = false;
    useMiddleware().registerGlobal('global-probe', () => {
      ran = true;
    });
    await withServer([makeRoute('GET', '/files/[name]', () => 'file')], async (base) => {
      const miss = await fetch(`${base}/nope`);
      const res = await fetch(`${base}/files/a%2Fb`);
      strictEqual(res.status, 404);
      strictEqual(await res.text(), await miss.text());
      strictEqual(ran, false);
    });
  });

  it('strips a base path spelled with escapes', async () => {
    await withServer(
      [makeRoute('GET', '/x', () => 'x')],
      async (base) => {
        const res = await fetch(`${base}/%61pi/x`);
        strictEqual(res.status, 200);
        strictEqual(await res.text(), 'x');
      },
      { basePath: '/api' },
    );
  });

  it('skips a middleware:resolve allow-listed global only on the real public path', async () => {
    const sessions: string[] = [];
    useMiddleware().registerGlobal('global-session', (event) => {
      sessions.push(event.url.pathname);
    });
    hook('middleware:resolve', (names, event) =>
      matchesPath(event.url.pathname, '/public/**')
        ? names.filter((name) => name !== 'global-session')
        : names,
    );
    await withServer(
      [
        makeRoute('GET', '/public/[file]', () => 'public'),
        makeRoute('GET', '/[section]/[file]', () => 'section'),
      ],
      async (base) => {
        strictEqual(await (await fetch(`${base}/%70ublic/x`)).text(), 'public');
        strictEqual(await (await fetch(`${base}/%73ecret/x`)).text(), 'section');
        deepStrictEqual(sessions, ['/secret/x']);
      },
    );
  });
});

describe('Expect: 100-continue', () => {
  it('sends 100 Continue once the handler reads the body, keeping the connection', async () => {
    const route = makeRoute('POST', '/scroll', async () => ({
      length: (await readRawBody())?.byteLength,
    }));
    await withServer([route], async (base) => {
      const answer = await sendExpecting(base, '/scroll', new Uint8Array(65536));
      strictEqual(answer.status, 200);
      strictEqual(answer.continued, true);
      strictEqual(answer.connection, 'keep-alive');
      deepStrictEqual(JSON.parse(answer.text), { length: 65536 });
    });
  });

  it('answers before 100 Continue when the handler refuses unread, closing the connection', async () => {
    const route = makeRoute('POST', '/scroll', () => {
      throw conflict();
    });
    await withServer([route], async (base) => {
      const answer = await sendExpecting(base, '/scroll', new Uint8Array(65536));
      strictEqual(answer.status, 409);
      strictEqual(answer.continued, false);
      strictEqual(answer.connection, 'close');
    });
  });

  it('refuses an over-cap Content-Length with 413 before 100 Continue', async () => {
    const route = makeRoute(
      'POST',
      '/scroll',
      defineHandler(async () => readRawBody(), { maxBodySize: 10 }),
    );
    await withServer([route], async (base) => {
      const answer = await sendExpecting(base, '/scroll', new Uint8Array(100));
      strictEqual(answer.status, 413);
      strictEqual(answer.continued, false);
    });
  });

  it('reads a body first pulled after the head went out, with no 100 Continue', async () => {
    const route = makeRoute('POST', '/scroll', () => {
      const request = useRequest();
      const echo = async function* (): AsyncGenerator<Uint8Array> {
        yield new TextEncoder().encode('Khadgar ');
        yield await request.bytes();
      };
      return new Response(ReadableStream.from(echo()));
    });
    await withServer([route], async (base) => {
      const { port } = new URL(base);
      const headers = { expect: '100-continue', 'content-length': '6' };
      const req = request({ port, path: '/scroll', method: 'POST', headers });
      let continued = false;
      req.on('continue', () => (continued = true));
      req.flushHeaders();
      const [res] = (await once(req, 'response')) as [IncomingMessage];
      req.end('Medivh');
      res.setEncoding('utf8');
      strictEqual((await Array.fromAsync(res)).join(''), 'Khadgar Medivh');
      strictEqual(continued, false);
    });
  });

  it('sends no 1xx to a request without Expect', async () => {
    const route = makeRoute('POST', '/scroll', async () => readTextBody());
    await withServer([route], async (base) => {
      const { port } = new URL(base);
      let informed = 0;
      const req = request({ port, path: '/scroll', method: 'POST' });
      req.on('information', () => informed++);
      req.end('Medivh');
      const [res] = (await once(req, 'response')) as [IncomingMessage];
      res.setEncoding('utf8');
      strictEqual((await Array.fromAsync(res)).join(''), 'Medivh');
      strictEqual(res.statusCode, 200);
      strictEqual(informed, 0);
    });
  });
});

describe('keep-alive', () => {
  it('answers the next request on the connection after a small body went unread', async () => {
    const routes = [
      makeRoute('POST', '/scroll', () => {
        throw unauthorized();
      }),
      makeRoute('GET', '/tome', () => 'Medivh'),
    ];
    await withServer(
      routes,
      async (base) => {
        const body = 'a'.repeat(64 * 1024);
        const socket = connect(Number(new URL(base).port));
        socket.write(
          `POST /scroll HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
        socket.write('GET /tome HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        const answer = (await Array.fromAsync(socket)).join('');
        deepStrictEqual(answer.match(/^HTTP\/1\.1 \d+/gm), ['HTTP/1.1 401', 'HTTP/1.1 200']);
      },
      { keepAliveTimeout: '1s' },
    );
  });

  it('announces the close and serves nothing more after refusing a large unread body', async () => {
    const printed: string[] = [];
    usePrinter().configure({ stream: { write: (chunk) => void printed.push(chunk) } });
    let served = 0;
    const routes = [
      makeRoute('POST', '/scroll', () => {
        throw unauthorized();
      }),
      makeRoute('GET', '/tome', () => `Medivh ${++served}`),
    ];
    try {
      await withServer(routes, async (base) => {
        const body = 'a'.repeat(1 << 20);
        const socket = connect(Number(new URL(base).port));
        socket.write(
          `POST /scroll HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
        socket.write('GET /tome HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        const answer = (await Array.fromAsync(socket)).join('');
        deepStrictEqual(answer.match(/^HTTP\/1\.1 \d+/gm), ['HTTP/1.1 401']);
        ok(/^connection: close$/im.test(answer));
        await sleep(300);
      });
    } finally {
      usePrinter().configure({ stream: { write() {} } });
    }
    deepStrictEqual({ printed, served }, { printed: [], served: 0 });
  });

  it('keeps reading a refused upload the client goes on sending, so its answer is not reset', async () => {
    const routes = [
      makeRoute('POST', '/scroll', () => {
        throw conflict();
      }),
    ];
    const cases = {
      'unanswered Expect': 'Expect: 100-continue\r\n',
      'the closing gate': '',
    };
    for (const [name, extra] of Object.entries(cases)) {
      await withServer(routes, async (base, gate) => {
        if (name === 'the closing gate') await gate.close();
        const socket = connect({ port: Number(new URL(base).port), allowHalfOpen: true });
        const errors: string[] = [];
        socket.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? 'error'));
        const closed = new Promise<boolean>((resolve) => socket.once('close', resolve));
        let answer = '';
        let ended = false;
        socket.on('data', (chunk: Buffer) => (answer += chunk.toString('latin1')));
        socket.on('end', () => (ended = true));
        socket.write(
          `POST /scroll HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${8 << 20}\r\n${extra}\r\n`,
        );
        await waitFor(() => ended);
        for (let sent = 0; sent < 2 << 20; sent += 1 << 16) socket.write(new Uint8Array(1 << 16));
        await sleep(300);
        socket.end();
        const hadError = await closed;
        deepStrictEqual(
          { name, status: answer.match(/^HTTP\/1\.1 \d+/gm), errors, hadError },
          {
            name,
            status: [name === 'the closing gate' ? 'HTTP/1.1 503' : 'HTTP/1.1 409'],
            errors: [],
            hadError: false,
          },
        );
      });
    }
  });
});

describe('request signal', () => {
  it('aborts `useRequest().signal` when the client goes away mid-request', async () => {
    let entered!: (chunk: string) => void;
    const reading = new Promise<string>((resolve) => (entered = resolve));
    let reason: unknown;
    const route = makeRoute('POST', '/upload', async () => {
      const { body, signal } = useRequest();
      const { value } = await body!.getReader().read();
      entered(new TextDecoder().decode(value));
      await once(signal, 'abort');
      reason = signal.reason;
      return null;
    });

    await withServer([route], async (base) => {
      const req = request(`${base}/upload`, { method: 'POST' }).on('error', () => {});
      req.write('Thrall');
      strictEqual(await reading, 'Thrall');
      req.destroy();
      await waitFor(() => !isUndefined(reason));
      strictEqual((reason as DOMException).name, 'AbortError');
    });
  });

  it('finds `useRequest().signal` aborted when first read after the client went away', async () => {
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    let gone!: () => void;
    const left = new Promise<void>((resolve) => (gone = resolve));
    let aborted: boolean | undefined;
    const route = makeRoute('POST', '/late-read', async () => {
      const { body } = useRequest();
      await body!.getReader().read();
      entered();
      await left;
      aborted = useRequest().signal.aborted;
      return null;
    });

    await withServer([route], async (base, _gate, server) => {
      server.on('request', (_req, res: ServerResponse) => res.once('close', () => gone()));
      const req = request(`${base}/late-read`, { method: 'POST' }).on('error', () => {});
      req.write('Varian');
      await reading;
      req.destroy();
      await waitFor(() => !isUndefined(aborted));
      strictEqual(aborted, true);
    });
  });

  it('leaves `useRequest().signal` unaborted once the response finished', async () => {
    let signal: AbortSignal | undefined;
    const route = makeRoute('GET', '/done', () => {
      signal = useRequest().signal;
      return 'ok';
    });

    await withServer([route], async (base, _gate, server) => {
      let closed = false;
      server.on('request', (_req, res: ServerResponse) => res.once('close', () => (closed = true)));
      const res = await fetch(`${base}/done`);
      strictEqual(await res.text(), 'ok');
      await waitFor(() => closed);
      strictEqual(closed, true);
      strictEqual(signal?.aborted, false);
    });
  });

  it('drops the answer to a client that already left, printing nothing', async () => {
    const printed: string[] = [];
    usePrinter().configure({ stream: { write: (chunk) => void printed.push(chunk) } });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const route = makeRoute('GET', '/late', async () => {
      const { signal } = useRequest();
      entered();
      await once(signal, 'abort');
      return { hero: 'Jaina' };
    });

    try {
      await withServer([route], async (base, gate) => {
        const req = request(`${base}/late`).on('error', () => {});
        req.end();
        await waiting;
        req.destroy();
        await waitFor(() => gate.pending === 0);
        strictEqual(gate.pending, 0);
      });
    } finally {
      usePrinter().configure({ stream: { write() {} } });
    }
    deepStrictEqual(printed, []);
  });

  it('prints nothing for work the request signal aborted after the client left', async () => {
    const printed: string[] = [];
    usePrinter().configure({ stream: { write: (chunk) => void printed.push(chunk) } });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const route = makeRoute('GET', '/report', async () => {
      const { signal } = useRequest();
      entered();
      await once(signal, 'abort');
      signal.throwIfAborted();
      return null;
    });

    try {
      await withServer([route], async (base, gate) => {
        const req = request(`${base}/report`).on('error', () => {});
        req.end();
        await waiting;
        req.destroy();
        await waitFor(() => gate.pending === 0);
        strictEqual(gate.pending, 0);
      });
    } finally {
      usePrinter().configure({ stream: { write() {} } });
    }
    deepStrictEqual(printed, []);
  });

  it('releases a request parked only on its signal once its client leaves after a garbage collection', async () => {
    const route = makeRoute('GET', '/vigil', async () => {
      await new Promise((resolve) => useRequest().signal.addEventListener('abort', resolve));
      return 'Jaina';
    });

    await withServer([route], async (base, gate) => {
      const client = new AbortController();
      const inflight = fetch(`${base}/vigil`, { signal: client.signal }).catch((error) => error);
      await waitFor(() => gate.pending === 1);
      await collectGarbage();
      client.abort();
      await inflight;
      await waitFor(() => gate.pending === 0);
      strictEqual(gate.pending, 0);
    });
  });

  it('lets a finished request collect once its ticket released', async () => {
    let ref: WeakRef<Request> | undefined;
    const route = makeRoute('GET', '/done', () => {
      ref = new WeakRef(useRequest());
      return 'ok';
    });

    await withServer([route], async (base, gate) => {
      strictEqual(await (await fetch(`${base}/done`)).text(), 'ok');
      await waitFor(() => gate.pending === 0);
      await collectGarbage();
      strictEqual(ref?.deref(), undefined);
    });
  });
});

describe('errors after the answer started', () => {
  /**
   * Runs `send` against routes with a captured printer and returns what was printed.
   */
  async function printedBy(
    routes: Route[],
    send: (base: string) => Promise<unknown>,
    options: CreateServerOptions = {},
    debug = false,
  ): Promise<string> {
    const printed: string[] = [];
    usePrinter().configure({ debug, stream: { write: (chunk) => void printed.push(chunk) } });
    try {
      await withServer(routes, (base) => send(base).then(() => sleep(50)), options);
    } finally {
      usePrinter().configure({ debug: false, stream: { write() {} } });
    }
    return printed.join('');
  }

  /**
   * Requests `path` and resolves once the response ends or is cut off, with its status.
   */
  function cutOff(base: string, path: string, body?: string): Promise<number> {
    const { port } = new URL(base);
    return new Promise((resolve, reject) => {
      const method = isUndefined(body) ? 'GET' : 'POST';
      const req = request({ port, path, method, headers: { connection: 'close' } }, (res) => {
        res.on('error', () => {}).resume();
        res.once('close', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  /**
   * A route that streams one chunk, then fails with `failure` once the chunk went out.
   */
  const failing = (pattern: string, failure: () => unknown): Route =>
    makeRoute('GET', pattern, () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('Jaina'));
        },
        async pull(controller) {
          await sleep(20);
          controller.error(failure());
        },
      });
      return new Response(body);
    });

  it('logs nothing for a failure the pipeline answers, which only cuts the body short', async () => {
    const routes = [
      failing('/missing', () => notFound()),
      failing('/invalid', () => validationError({ name: 'required' })),
      failing('/busy', () => busyError()),
    ];
    const printed = await printedBy(routes, async (base) => {
      for (const path of ['/missing', '/invalid', '/busy'])
        strictEqual(await cutOff(base, path), 200);
    });
    strictEqual(printed, '');
  });

  it('logs nothing when a client overruns maxBodySize into a streamed answer', async () => {
    const echo = makeRoute(
      'POST',
      '/echo',
      defineHandler(() => new Response(useRequest().body), { maxBodySize: 16 }),
    );
    let answer = '';
    const printed = await printedBy([echo], async (base) => {
      const socket = connect(Number(new URL(base).port));
      socket.on('error', () => {});
      socket.on('data', (chunk: Buffer) => (answer += chunk.toString('latin1')));
      socket.write(
        'POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nJaina\r\n',
      );
      await waitFor(() => answer.includes('Jaina'));
      const chunk = 'x'.repeat(65536);
      socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
      await new Promise((resolve) => socket.once('close', resolve));
    });
    deepStrictEqual(
      { status: answer.slice(0, 12), printed },
      { status: 'HTTP/1.1 200', printed: '' },
    );
  });

  it('logs a bug thrown after the headers by its route, with the stack under DEBUG', async () => {
    const routes = [failing('/bug', () => new Error('Arthas'))];
    const quiet = await printedBy(routes, (base) => cutOff(base, '/bug'));
    const loud = await printedBy(routes, (base) => cutOff(base, '/bug'), {}, true);
    ok(quiet.includes('Unhandled error in') && quiet.includes('GET /bug'), quiet);
    ok(quiet.includes('Arthas') && !quiet.includes('    at '), quiet);
    ok(loud.includes('    at '), loud);
  });

  it('answers 500 and logs once when sending a refusal fails', async () => {
    hook('response:headers', () => {
      throw new Error('Kel’Thuzad');
    });
    let status = 0;
    const printed = await printedBy(
      [makeRoute('GET', '/', () => 'ok')],
      async (base) => {
        status = await statusWithHost(base, 'evil.test');
      },
      { allowedHosts: ['ohne.test'] },
    );
    strictEqual(status, 500);
    strictEqual(printed.split('Unhandled error in').length, 2, printed);
  });
});
