import type { IncomingMessage, Server, ServerOptions, ServerResponse } from 'node:http';

import { createServer as createNodeServer } from 'node:http';

import type { Gate, HTTPMethod } from '../../utils/index.ts';
import type { Route } from '../routes/route.ts';
import type { Event } from './event.ts';
import type { RouteMatch, Router } from './router.ts';

import {
  canonicalPath,
  createGate,
  errorMessage,
  isEmpty,
  isNull,
  isUndefined,
  normalizeBasePath,
  parseBytes,
  parseDuration,
  stripBasePath,
} from '../../utils/index.ts';
import { createCIDRMatcher, createHostMatcher } from '../../utils/net/index.ts';
import { applyHook } from '../hooks/apply-hook.ts';
import { useHooks } from '../hooks/use-hooks.ts';
import { usePrinter } from '../printer/use-printer.ts';
import { endEventStreams } from './_event-streams.ts';
import { createIdleClock, type IdleClock, holdBusy } from './_idle-clock.ts';
import { releaseConnection } from './_request-body.ts';
import { isAnswered, logUnhandled, routeTarget } from './_unhandled.ts';
import { clientIP, sendResponse, toRequest, toURL } from './adapter.ts';
import { dispatch } from './dispatch.ts';
import { HTTPError } from './http-error.ts';
import { routeLimits } from './route-limits.ts';
import { toResponse } from './to-response.ts';
import { translate } from './translate.ts';
import { useResponse } from './use-response.ts';

declare module 'ohnejs' {
  interface Hooks {
    /**
     * Fires once a dispatched request finishes: the response written and all `waitUntil` work drained.
     * Receives the request `Event`, so a trace can read its params, context, and resolved IP after the fact.
     * Reach for it when a span must cover background work, not close when the response is sent.
     * It runs outside the request context, so read the passed `event`, not the composables.
     * A router miss, a refused host, and an off-prefix path never dispatch, so none of them fire it.
     * It is an action: any return value is ignored.
     */
    'request:complete': (event: Event) => void | Promise<void>;
  }
}

/**
 * A built HTTP server: the Node transport and the drain gate it admits requests through.
 */
export interface HTTPServer {
  /**
   * The Node server.
   * Call `listen` to start accepting; pass it and `gate` to `shutdownServer` to drain.
   */
  server: Server;

  /**
   * The drain gate, one ticket per in-flight request.
   * A request holds its ticket until the response is written and its handler and `waitUntil` work settle.
   */
  gate: Gate;
}

/**
 * Transport-level limits for `createServer`.
 * An omitted field keeps Node's own default.
 */
export interface CreateServerOptions {
  /**
   * How long the server waits for the complete request headers, in milliseconds or as a string like `'10s'`.
   * It must not exceed `requestTimeout`.
   * Omitted keeps Node's default of 60 seconds, or `requestTimeout` when that is shorter.
   *
   * @example
   * ```ts
   * 10000   // 10 seconds, as raw milliseconds
   * '10s'   // 10 seconds
   * '500ms' // half a second
   * ```
   */
  headersTimeout?: number | string;

  /**
   * How long the server allows for the entire request, headers and body.
   * It takes milliseconds or a string like `'30s'`.
   * Omitted keeps Node's default of 5 minutes.
   *
   * @example
   * ```ts
   * 30000 // 30 seconds, as raw milliseconds
   * '30s' // 30 seconds
   * '1m'  // one minute
   * ```
   */
  requestTimeout?: number | string;

  /**
   * How long an idle keep-alive socket is held open between requests.
   * It takes milliseconds or a string like `'5s'`.
   * Omitted keeps Node's default of 5 seconds.
   *
   * @example
   * ```ts
   * 5000    // 5 seconds, as raw milliseconds
   * '5s'    // 5 seconds
   * '500ms' // half a second
   * ```
   */
  keepAliveTimeout?: number | string;

  /**
   * Maximum number of concurrent sockets the server accepts.
   * Omitted keeps Node's default of no limit.
   */
  maxConnections?: number;

  /**
   * Largest total request header block to accept, in bytes or as a string like `'32kb'`.
   * Caps the request line and all headers; the parser refuses anything larger before routing.
   * Omitted keeps Node's default of 16 KiB.
   *
   * @example
   * ```ts
   * 32768  // 32 KiB, as raw bytes
   * '32kb' // 32 KiB
   * ```
   */
  maxHeaderSize?: number | string;

  /**
   * Largest request body to accept, in bytes or as a string like `'1mb'`.
   * An over-cap `Content-Length` is refused with `413` after the middleware, before the handler.
   * A body that overruns mid-stream aborts with the same `413`.
   * Omitted leaves the body size unbounded.
   *
   * @example
   * ```ts
   * 1048576 // one mebibyte, as raw bytes
   * '1mb'   // one mebibyte
   * '512kb' // half a mebibyte
   * ```
   */
  maxBodySize?: number | string;

  /**
   * How long middleware and the handler may run before the request is answered with `503`.
   * Distinct from `requestTimeout`, which bounds the socket, not the work.
   * The handler keeps running after the `503` and holds its drain ticket until it ends.
   * Omitted lets the handler run without a deadline.
   *
   * @example
   * ```ts
   * 30000 // 30 seconds, as raw milliseconds
   * '30s' // 30 seconds
   * '1m'  // one minute
   * ```
   */
  handlerTimeout?: number | string;

  /**
   * How long a `waitUntil` promise may run after the response before it is abandoned.
   * On overrun the promise is logged and the request's drain ticket released.
   * Omitted lets background work run without a deadline.
   *
   * @example
   * ```ts
   * 60000 // 60 seconds, as raw milliseconds
   * '60s' // 60 seconds
   * '5m'  // five minutes
   * ```
   */
  waitUntilTimeout?: number | string;

  /**
   * CIDR ranges of proxies allowed to set `X-Forwarded-*`.
   * A trusted peer's `X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Forwarded-Host` are honored.
   * `event.ip` and `event.url` then reflect the original client, not the proxy hop.
   * An empty list (the default) trusts no proxy.
   * Only `X-Forwarded-*` is read; the RFC 7239 `Forwarded` header is ignored.
   * A proxy often forwards a client-supplied `Forwarded` header unchanged, so trusting it is unsafe.
   *
   * @example
   * ```ts
   * ['10.0.0.0/8']       // a private network of proxies
   * ['127.0.0.1', '::1'] // a local reverse proxy
   * ```
   */
  trustProxy?: string[];

  /**
   * Hostnames the server answers to, matched against the request's `Host` (the port is ignored).
   * A `Host` outside the list is refused with `400` before routing.
   * Each entry is a glob pattern, so `'*.example.com'` matches any subdomain.
   * An empty list (the default) answers to any host.
   *
   * @example
   * ```ts
   * ['example.com', '*.example.com'] // the apex and its subdomains
   * ['localhost', '127.0.0.1']       // local development
   * ```
   */
  allowedHosts?: string[];

  /**
   * Base path every route is mounted under.
   * A request outside the prefix is answered `404`; inside it, the prefix is stripped before routing.
   * The stripped path is what the router, handlers, and `matchPath` see, so routes stay prefix-free.
   * Unreserved escapes are decoded first, and a path with an encoded slash `%2F` is answered `404`.
   * Omitted, or empty, mounts at the root with no prefix.
   *
   * @example
   * ```ts
   * '/api'    // a GET /authors route answers at /api/authors
   * '/api/v1' // nests deeper, GET /authors answers at /api/v1/authors
   * ```
   */
  basePath?: string;
}

/**
 * Builds the HTTP transport for a route table.
 *
 * Each request takes a gate ticket, is matched, dispatched, and serialized.
 * The ticket is released once the response is written and its background work drains.
 * A request that arrives while the gate is closing is refused with `503` and a `Connection: close`.
 * A path that matches no route is a `404`; one that matches but not for the method is a `405` with `Allow`.
 * Each request's `signal` aborts when its client goes away before the response finished.
 * It also aborts when `shutdownServer` stops waiting for the request, its `waitUntil` work included.
 * `gate.cancel` aborts it too, even after the response; `shutdownServer` calls it once its drain times out.
 * A client that sends `Expect: 100-continue` gets `100 Continue` only when the body is first read.
 * An answer before that read costs it no upload, and the connection closes after it.
 * The transport limits in `options` are applied to the Node server; an omitted field keeps Node's default.
 *
 * The returned server is not listening; the caller starts it and wires shutdown.
 *
 * @example
 * ```ts
 * const { server, gate } = createServer(createRouter(routes))
 * server.listen(3000)
 * onShutdown(() => shutdownServer(server, gate, { shutdownTimeout: '10s' }))
 * ```
 */
export function createServer(router: Router, options: CreateServerOptions = {}): HTTPServer {
  const gate = createGate();
  const clock = createIdleClock();
  const limits: RequestLimits = {
    maxBodySize: isUndefined(options.maxBodySize) ? undefined : parseBytes(options.maxBodySize),
    handlerTimeout: isUndefined(options.handlerTimeout)
      ? undefined
      : parseDuration(options.handlerTimeout),
    waitUntilTimeout: isUndefined(options.waitUntilTimeout)
      ? undefined
      : parseDuration(options.waitUntilTimeout),
  };
  const trustProxy = createCIDRMatcher(options.trustProxy ?? []);
  const allowedHosts = options.allowedHosts?.length
    ? createHostMatcher(options.allowedHosts)
    : undefined;
  const basePath = normalizeBasePath(options.basePath ?? '');
  const httpOptions: ServerOptions = {};
  if (!isUndefined(options.maxHeaderSize)) {
    httpOptions.maxHeaderSize = parseBytes(options.maxHeaderSize);
  }
  // Given here, Node bounds the headers by the request; assigned later, it keeps its own 60 seconds.
  if (!isUndefined(options.headersTimeout)) {
    httpOptions.headersTimeout = parseDuration(options.headersTimeout);
  }
  if (!isUndefined(options.requestTimeout)) {
    httpOptions.requestTimeout = parseDuration(options.requestTimeout);
  }
  const serve = (req: IncomingMessage, res: ServerResponse, onFirstRead?: () => void): void =>
    void handle(
      router,
      gate,
      clock,
      limits,
      trustProxy,
      allowedHosts,
      basePath,
      req,
      res,
      onFirstRead,
    );
  const server = createNodeServer(httpOptions, serve);
  // Without this listener, Node sends 100 Continue before routing, so a body the route refuses is sent anyway.
  server.on('checkContinue', (req, res) => serve(req, res, () => sendContinue(res)));

  if (!isUndefined(options.keepAliveTimeout)) {
    server.keepAliveTimeout = parseDuration(options.keepAliveTimeout);
  }
  if (!isUndefined(options.maxConnections)) server.maxConnections = options.maxConnections;

  return { server, gate };
}

interface RequestLimits {
  maxBodySize: number | undefined;
  handlerTimeout: number | undefined;
  waitUntilTimeout: number | undefined;
}

/**
 * Answers one request, holding its gate ticket until the response is sent and its background work drains.
 */
async function handle(
  router: Router,
  gate: Gate,
  clock: IdleClock,
  limits: RequestLimits,
  trustProxy: (ip: string) => boolean,
  allowedHosts: ((hostname: string) => boolean) | undefined,
  basePath: string,
  req: IncomingMessage,
  res: ServerResponse,
  onFirstRead?: () => void,
): Promise<void> {
  // A closing connection must serve nothing more, and the answer could not be sent.
  if (req.socket.writableEnded) {
    req.resume();
    return;
  }
  // A reset or closed peer has no address, and its request would pass every rate limit keyed by IP.
  const { socket } = req;
  if (socket.destroyed || (isUndefined(socket.remoteAddress) && !isUndefined(socket.localPort))) {
    socket.destroy();
    return;
  }
  const controller = new AbortController();
  let event: Event | undefined;
  const release = gate.enter(
    (reason) => controller.abort(reason),
    () => event && endStreams(event, res),
  );
  if (isNull(release)) {
    res.statusCode = 503;
    res.setHeader('Connection', 'close');
    releaseConnection(res);
    res.end();
    return;
  }
  const busy = holdBusy(clock);

  let drain: (() => Promise<void>) | undefined;
  let unhold: (() => void) | undefined;
  let route: Route | undefined;
  try {
    const url = toURL(req, trustProxy);
    if (allowedHosts && !allowedHosts(url.hostname)) {
      const response = toResponse(new HTTPError(400, translate('api.http.badRequest')), {
        status: 400,
        headers: new Headers(),
      });
      await sendResponse(res, response);
      return;
    }

    const path = canonicalPath(url.pathname);
    if (isNull(path)) {
      await sendResponse(res, errorResponse({ type: 'not-found' }));
      return;
    }
    url.pathname = path;

    if (basePath !== '') {
      const routePath = stripBasePath(url.pathname, basePath);
      if (isNull(routePath)) {
        await sendResponse(res, errorResponse({ type: 'not-found' }));
        return;
      }
      url.pathname = routePath;
    }

    const method = (req.method ?? 'GET').toUpperCase() as HTTPMethod;
    const match = router.match(method, url.pathname);

    const overrides = match.type === 'matched' ? routeLimits(match.route.handler) : undefined;
    const maxBodySize = limit(overrides?.maxBodySize, limits.maxBodySize);
    abortOnDisconnect(res, controller);
    const request = toRequest(req, { url, maxBodySize, signal: controller.signal, onFirstRead });
    unhold = holdRequest(controller.signal, request);
    busy.attach(request);

    if (match.type === 'matched' || match.type === 'options') {
      route = match.type === 'matched' ? match.route : autoOptionsRoute(match.allow);
      const params = match.type === 'matched' ? match.params : {};
      const dispatched = await dispatch(route, request, url, params, {
        maxBodySize,
        handlerTimeout: limit(overrides?.handlerTimeout, limits.handlerTimeout),
        waitUntilTimeout: limit(overrides?.waitUntilTimeout, limits.waitUntilTimeout),
        ip: clientIP(req, trustProxy),
      });
      drain = dispatched.drain;
      event = dispatched.event;
      if (gate.state !== 'open') endStreams(event, res);
      await sendResponse(res, dispatched.response);
    } else {
      await sendResponse(res, errorResponse(match));
    }
  } catch (thrown) {
    let error = thrown;
    if (error instanceof HTTPError && !res.headersSent) {
      try {
        await sendResponse(
          res,
          toResponse(error, { status: error.status, headers: new Headers() }),
        );
        return;
      } catch (failure) {
        error = failure;
      }
    }
    // Once the answer started, a fault the pipeline answers just ends its body early.
    if (!res.headersSent || !isAnswered(error)) {
      logUnhandled(isUndefined(route) ? `${req.method} ${req.url}` : routeTarget(route), error);
    }
    if (!res.headersSent) {
      res.statusCode = 500;
      releaseConnection(res);
      res.end();
    }
  } finally {
    if (drain) await drain();
    try {
      if (event) await completeRequest(event);
    } catch (error) {
      usePrinter().error(`\`request:complete\` rejected: ${errorMessage(error)}`);
    }
    unhold?.();
    busy.release();
    release();
  }
}

/**
 * Ends `event`'s event streams, closing their connection once answered so a reconnect reaches another server.
 */
function endStreams(event: Event, res: ServerResponse): void {
  if (!endEventStreams(event)) return;
  const socket = res.req.socket;
  res.once('finish', () => socket.end());
}

/**
 * Keeps `request` reachable from `signal` until the returned fn runs.
 * A Web `Request` follows its source signal only weakly, so a GC can collect one still in flight.
 * Work parked on its `signal` then never sees the abort, and the request's ticket never releases.
 * The hold ends with the ticket.
 * Undici roots `signal` until the request collects, so a hold that outlives the ticket leaks both.
 */
function holdRequest(signal: AbortSignal, request: Request): () => void {
  const hold = () => request;
  signal.addEventListener('abort', hold);
  return () => signal.removeEventListener('abort', hold);
}

/**
 * Aborts `controller` once `res` closes before its response finished: the client went away.
 */
function abortOnDisconnect(res: ServerResponse, controller: AbortController): void {
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
}

/**
 * Sends `100 Continue`, unless a final response already told the client to keep its body.
 */
function sendContinue(res: ServerResponse): void {
  if (!res.headersSent) res.writeContinue();
}

/**
 * Runs the `request:complete` hook, returning at once when nothing listens.
 */
async function completeRequest(event: Event): Promise<void> {
  const callbacks = useHooks().get('request:complete');
  if (isUndefined(callbacks) || isEmpty(callbacks)) return;
  await applyHook('request:complete', event);
}

/**
 * Builds the `404` for an unmatched path, or the `405` with `Allow` when only the method misses.
 */
function errorResponse(match: Exclude<RouteMatch, { type: 'matched' | 'options' }>): Response {
  const headers = new Headers();
  if (match.type === 'method-not-allowed') {
    headers.set('Allow', match.allow.join(', '));
    return toResponse(new HTTPError(405, translate('api.http.methodNotAllowed')), {
      status: 405,
      headers,
    });
  }
  return toResponse(new HTTPError(404, translate('api.http.notFound')), { status: 404, headers });
}

/**
 * Builds the synthetic `OPTIONS` route the server dispatches for an auto-`OPTIONS` match.
 * It runs the middleware chain like any route, so a `cors()` middleware can answer preflight first.
 * If nothing short-circuits, the default response is `204` with the `Allow` header.
 */
function autoOptionsRoute(allow: HTTPMethod[]): Route {
  return {
    method: 'OPTIONS',
    pattern: '*',
    file: '',
    layer: '',
    handler: () => {
      useResponse().headers.set('Allow', allow.join(', '));
      return null;
    },
  };
}

/**
 * Picks a route's limit override over the server-wide fallback; an override of `false` lifts the limit.
 */
function limit(
  override: number | false | undefined,
  fallback: number | undefined,
): number | undefined {
  if (override === false) return undefined;
  return override ?? fallback;
}
