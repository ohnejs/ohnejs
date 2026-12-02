import { isString, isUndefined } from 'ohnejs/utils';

import type { Proposal } from './turn-store.ts';

/**
 * The header line of the approval table that the write at `index` joins.
 * Single-record writes to a `collection` share one per route and locale; any other write has its own.
 */
export function approvalGroup(proposal: Proposal, index: number, collection: boolean): string {
  if (!collection || !isUndefined(proposal.where)) return String(index);
  const locale = proposal.query?.locale;
  return `${proposal.route} ${isString(locale) ? locale : ''}`;
}
