import { isUndefined } from '../../utils/index.ts';
import { heldBy } from './_idle-clock.ts';
import { useRequest } from './use-request.ts';

/**
 * Returns since when this server is idle, as epoch milliseconds, or `null` while a request is in flight.
 * Before its first request, the server counts as idle since it was created.
 * The current request no longer counts once it calls this, so a health check never keeps the server awake.
 *
 * @example
 * ```ts
 * export default defineHandler(() => ({ idleSince: useIdleSince() })) // -> { idleSince: 1764422400000 }
 * ```
 */
export function useIdleSince(): number | null {
  const hold = heldBy(useRequest());
  if (isUndefined(hold))
    throw new Error('`useIdleSince` needs a request served by `createServer`.');
  hold.exempt();
  return hold.clock.busy > 0 ? null : hold.clock.since;
}
