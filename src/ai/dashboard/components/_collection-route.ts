import { parseRouteID } from 'ohnejs/utils';

/**
 * The shipped collections routes, each as its method and the path after the collection segment.
 */
const SHIPPED = new Set([
  'GET ',
  'POST ',
  'POST /query',
  'POST /verdicts',
  'GET /[uuid]',
  'PATCH /[uuid]',
  'DELETE /[uuid]',
  'POST /[uuid]/duplicate',
  'GET /[uuid]/translations',
  'DELETE /[uuid]/translations',
  'POST /[uuid]/translations/copy',
]);

/**
 * The collection segment a proposal's route addresses, `undefined` for an app route.
 * Only the routes the framework ships count, so an app's own route under `/collections/` stays an app route.
 */
export function collectionSegment(route: string): string | undefined {
  const { method, path } = parseRouteID(route);
  const [, segment, rest] = /^\/collections\/([^/]+)(.*)$/.exec(path) ?? [];
  return SHIPPED.has(`${method ?? 'GET'} ${rest}`) ? segment : undefined;
}
