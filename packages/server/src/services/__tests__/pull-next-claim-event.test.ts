/**
 * getNextTicket writes the claim trail: a grant records `node.claimed`
 * with via 'pull' after the transaction commits, next to the broadcast.
 *
 * The decision core is pinned in pull-queue.test.ts; this file drives the
 * transactional shell with a minimal fake tx (advisory lock → map row →
 * node rows → conditional UPDATE) over the REAL @mindblown/core and the
 * real schema objects, so the winner is chosen by production logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  broadcastMock: vi.fn(),
  recordClaimedMock: vi.fn(async () => {}),
  recordReleasedMock: vi.fn(async () => {}),
  // Rows the fake tx serves; set per test.
  mapRow: null as Record<string, unknown> | null,
  nodeRows: [] as Record<string, unknown>[],
  userRows: [] as Record<string, unknown>[],
  // Whether the conditional claim UPDATE "wins" (an unclaimed row existed).
  claimWins: true,
  updates: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  // The AI reads that still match a node's text (services/approvalReview.ts).
  reviews: new Map<string, Record<string, unknown>>(),
  reviewsFail: false,
}));

vi.mock('../../db/connection.js', async () => {
  const schema = await vi.importActual<typeof import('../../db/schema.js')>('../../db/schema.js');
  const tx = {
    execute: async () => undefined,
    select: () => ({
      from: (table: unknown) => ({
        where: async () =>
          table === schema.maps ? (mocks.mapRow ? [mocks.mapRow] : []) : table === schema.users ? mocks.userRows : mocks.nodeRows,
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            mocks.updates.push({ table, values });
            if (table !== schema.nodes) return [];
            if (!mocks.claimWins) return [];
            const target = mocks.nodeRows.find((r) => r.status === 'todo' && r.parentId !== null);
            return target ? [{ ...target, ...values }] : [];
          },
        }),
      }),
    }),
  };
  return { db: { transaction: async (cb: (t: unknown) => unknown) => cb(tx) } };
});
vi.mock('../../ws.js', () => ({ broadcast: mocks.broadcastMock }));
vi.mock('../../db/events.js', () => ({
  recordClaimed: mocks.recordClaimedMock,
  recordReleased: mocks.recordReleasedMock,
}));

vi.mock('../approvalReview.js', () => ({
  askedOnIssue: async (node: { id: string }) => {
    if (mocks.reviewsFail) throw new Error('db blip');
    const r = reviewsFor([node]).get(node.id) as { askedAt: string | null; askedQuestions: string[] | null } | undefined;
    return r?.askedAt && r.askedQuestions?.length ? { questions: r.askedQuestions, askedAt: r.askedAt } : null;
  },
}));
const reviewsFor = (nodes: Array<{ id: string }>) =>
  new Map(nodes.flatMap((n) => (mocks.reviews.has(n.id) ? [[n.id, mocks.reviews.get(n.id)]] : [])));

import { getNextTicket } from '../orchestration.js';

const WORKFLOW = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#9ca3af', position: 0 },
  { id: 'in_progress', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
  { id: 'done', name: 'Done', category: 'done', color: '#22c55e', position: 2 },
];

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'n',
    mapId: 'map-1',
    parentId: 'root',
    childrenOrder: [],
    text: 'Node',
    description: 'A brief',
    status: 'todo',
    tags: [],
    scopes: [],
    dependencies: [],
    externalLinks: [],
    attachments: [],
    assigneeIds: [],
    customFields: {},
    claimedBySession: null,
    claimedAt: null,
    approval: { state: 'approved', merge: 'auto', by: null, at: '2026-10-28T00:00:00.000Z' },
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    createdBy: 'test',
    revision: 1,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.broadcastMock.mockReset();
  mocks.recordClaimedMock.mockClear();
  mocks.recordReleasedMock.mockClear();
  mocks.updates.length = 0;
  mocks.claimWins = true;
  mocks.mapRow = {
    id: 'map-1',
    statusWorkflow: WORKFLOW,
    maxActiveClaims: 5,
    dispatchGate: [],
    dispatchPolicy: [],
    profilePolicy: null,
    effortUnit: 'days',
    hoursPerDay: 8,
    dispatchMixAcc: 0,
  };
  mocks.nodeRows = [
    row({ id: 'root', parentId: null, childrenOrder: ['leaf'], status: null, description: null }),
    row({ id: 'leaf', text: 'Ship it' }),
  ];
});

describe('getNextTicket — the brief on a grant', () => {
  it('a ticket granted on its title alone carries the title as its brief', async () => {
    const title = 'Done tickets should show how long they needed, next to the ETA';
    mocks.nodeRows = [
      row({ id: 'root', parentId: null, childrenOrder: ['leaf'], status: null, description: null }),
      row({ id: 'leaf', text: title, description: null }),
    ];
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default', 'default');
    expect(result.ticket?.description).toBe(title);
  });
});

describe('getNextTicket — claim trail', () => {
  it('a grant records node.claimed via "pull" for the winner, after the broadcast', async () => {
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default', 'default');

    expect(result.granted).toBe(true);
    expect(result.ticket?.id).toBe('leaf');
    expect(mocks.broadcastMock).toHaveBeenCalledWith(
      'map-1',
      expect.objectContaining({ type: 'node:updated', nodeId: 'leaf' }),
    );
    expect(mocks.recordClaimedMock).toHaveBeenCalledTimes(1);
    expect(mocks.recordClaimedMock).toHaveBeenCalledWith('map-1', 'leaf', null, {
      session: 'njoerd:worker-3:default',
      host: 'njoerd',
      worker: 'worker-3',
      profile: 'default',
      via: 'pull',
      previousSession: null,
    });
    expect(mocks.recordReleasedMock).not.toHaveBeenCalled();
  });

  it('a refusal records nothing', async () => {
    mocks.mapRow = { ...mocks.mapRow!, maxActiveClaims: 0 };
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.granted).toBe(false);
    expect(mocks.recordClaimedMock).not.toHaveBeenCalled();
  });

  it('a candidate claimed out from under the pull records nothing', async () => {
    mocks.claimWins = false;
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.granted).toBe(false);
    expect(mocks.recordClaimedMock).not.toHaveBeenCalled();
  });
});

describe('getNextTicket — approval gate (#492)', () => {
  it('reports a proposed ticket as awaiting-approval and grants the approved one, without merge for trusted work', async () => {
    mocks.nodeRows = [
      row({ id: 'root', parentId: null, childrenOrder: ['leaf', 'prop'], status: null, description: null }),
      row({ id: 'leaf', text: 'Ship it' }),
      row({ id: 'prop', text: 'From a stranger', approval: { state: 'proposed', merge: 'pr-only', by: null, at: '2026-10-28T00:00:00.000Z' } }),
    ];
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.ticket?.id).toBe('leaf');
    expect(result.ticket?.approval).toBeUndefined();
    expect(result.skipped).toEqual([{ id: 'prop', text: 'From a stranger', reason: 'awaiting-approval', approval: 'proposed' }]);
  });

  it('hands approved pr-only work out with the names for the PR note', async () => {
    mocks.nodeRows = [
      row({ id: 'root', parentId: null, childrenOrder: ['leaf'], status: null, description: null }),
      row({
        id: 'leaf',
        reportedBy: { kind: 'forge', provider: 'github', login: 'octocat' },
        approval: { state: 'approved', merge: 'pr-only', by: 'u-dan', at: '2026-10-28T00:00:00.000Z' },
      }),
    ];
    mocks.userRows = [{ id: 'u-dan', name: 'Dan' }];
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.ticket?.approval).toEqual({ merge: 'pr-only', reportedBy: 'octocat', approvedBy: 'Dan' });
  });

  it('hands a person-approved ticket out with the questions as posted, and nothing else does', async () => {
    const approved = { state: 'approved', merge: 'auto', by: 'u-dan', at: '2026-10-28T00:00:00.000Z' };
    mocks.nodeRows = [
      row({ id: 'root', parentId: null, childrenOrder: ['leaf'], status: null, description: null }),
      row({ id: 'leaf', approval: approved }),
    ];
    const asked = { verdict: 'open-questions', reason: 'x', questions: ['AI draft?', 'Which colour?'], askedAt: '2026-11-15T06:00:00.000Z', askedQuestions: ['Which colour?'] };
    mocks.reviews = new Map([['leaf', asked]]);
    let result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.ticket?.openQuestions).toEqual({ questions: ['Which colour?'], askedAt: '2026-11-15T06:00:00.000Z' });

    // Never asked (plain Approve): the AI's draft questions do not reach the worker.
    mocks.reviews = new Map([['leaf', { ...asked, askedAt: null, askedQuestions: null }]]);
    result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.ticket?.openQuestions).toBeUndefined();
    // Approved by the policy, not a person.
    mocks.reviews = new Map([['leaf', asked]]);
    mocks.nodeRows[1] = row({ id: 'leaf', approval: { ...approved, by: null } });
    result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    expect(result.ticket?.openQuestions).toBeUndefined();
    mocks.reviews = new Map();
  });

  it('a failed lookup of the questions never fails the pull', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.nodeRows = [
      row({ id: 'root', parentId: null, childrenOrder: ['leaf'], status: null, description: null }),
      row({ id: 'leaf', approval: { state: 'approved', merge: 'auto', by: 'u-dan', at: '2026-10-28T00:00:00.000Z' } }),
    ];
    mocks.reviewsFail = true;
    const result = await getNextTicket('map-1', 'njoerd:worker-3:default');
    mocks.reviewsFail = false;
    expect(result.ticket?.id).toBe('leaf');
    expect(result.ticket?.openQuestions).toBeUndefined();
    warn.mockRestore();
  });
});
