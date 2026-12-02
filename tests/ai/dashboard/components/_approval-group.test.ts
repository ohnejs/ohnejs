import { notStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';

import type { Proposal } from '../../../../src/ai/dashboard/components/turn-store.ts';

import { approvalGroup } from '../../../../src/ai/dashboard/components/_approval-group.ts';

const rename = (uuid: string, locale?: string): Proposal => ({
  route: 'PATCH /collections/items/[uuid]',
  tier: 'write',
  params: { uuid },
  ...(locale === undefined ? {} : { query: { locale } }),
  body: { name: 'Renamed' },
});

const rebuild = (id: string): Proposal => ({
  route: 'POST /collections/stats/[id]/rebuild',
  tier: 'write',
  params: { id },
});

describe('approvalGroup', () => {
  it('joins single-record writes to a collection by route and locale', () => {
    strictEqual(approvalGroup(rename('a'), 0, true), approvalGroup(rename('b'), 1, true));
    notStrictEqual(approvalGroup(rename('a', 'de'), 0, true), approvalGroup(rename('b'), 1, true));
  });

  it('gives a write by set its own line', () => {
    const set: Proposal = { route: 'PATCH /collections/items/[uuid]', tier: 'write', where: {} };
    notStrictEqual(approvalGroup(set, 0, true), approvalGroup(set, 1, true));
  });

  it('gives each app request its own line, even on a route under `/collections/`', () => {
    notStrictEqual(approvalGroup(rebuild('a'), 0, false), approvalGroup(rebuild('b'), 1, false));
  });
});
