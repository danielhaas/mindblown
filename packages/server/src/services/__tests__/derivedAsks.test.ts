/**
 * MindBlown's own rows on the Questions card (services/derivedAsks.ts):
 * stalled work after a day (a "Decision:" ticket after 2 h) and a
 * person's steps (skip-tagged tickets),
 * derived on read, snoozed by Later / Delegate, answered through the lint
 * fixes and recorded so the answered fold shows the round.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const NOW = Date.now();
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const state = vi.hoisted(() => ({
  stalled: [] as Array<{ nodeId: string; percentComplete: number; lastChangeAt: string; lastRelease: { session: string; releasedAt: string; reason: string | null } | null }>,
  stored: [] as unknown[],
  nodes: [] as unknown[],
  archived: false,
  cap: 4,
  gate: [] as string[],
  versions: [] as Array<{ id: string; name: string; status: string; sortOrder: number }>,
  /** In a fleet with a repo — the deploy-probe question's precondition. */
  fleetRepo: false,
  probe: null as string | null,
  /** The map's newest daily-check run (lint_runs); the map is opted in while one is set. */
  lintRun: null as unknown,
}));
const NAVY = '11111111-2222-3333-4444-555555555555';

const node = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  text: id,
  tags: [],
  childrenIds: [],
  status: 'wip',
  percentComplete: 0,
  externalLinks: [],
  dependencies: [],
  description: null,
  updatedAt: hoursAgo(3),
  ...extra,
});

const updateMap = vi.hoisted(() =>
  vi.fn(async (id: string, input: { dispatchGate?: string[]; deployProbe?: string | null }) => {
    if ('deployProbe' in input) state.probe = input.deployProbe ?? null;
    return { id, dispatchGate: input.dispatchGate };
  }),
);
vi.mock('../../db/maps.js', () => ({
  getMap: vi.fn(async (id: string) =>
    id === 'm1' || id === NAVY
      ? {
          map: {
            id,
            name: id === NAVY ? 'Navy App' : 'Navy',
            createdBy: 'u-owner',
            createdAt: hoursAgo(24 * 30),
            archivedAt: state.archived ? 'x' : null,
            maxActiveClaims: state.cap,
            dispatchGate: state.gate,
            statusWorkflow: [{ id: 'todo', name: 'Todo', category: 'todo' }, { id: 'wip', name: 'In progress', category: 'in_progress' }, { id: 'done', name: 'Done', category: 'done' }],
            ...(state.fleetRepo ? { fleetId: 'f1', githubRepoOwner: 'danielhaas', githubRepoName: 'navy' } : {}),
            deployProbe: state.probe,
            ...(state.lintRun ? { lintAutoFix: { 'stale-blocked-reason': true } } : {}),
          },
          nodes: state.nodes,
        }
      : null,
  ),
  getStatusWorkflow: vi.fn(async () => [{ id: 'todo', name: 'Todo', category: 'todo' }, { id: 'wip', name: 'In progress', category: 'in_progress' }, { id: 'done', name: 'Done', category: 'done' }]),
  updateMap,
}));
vi.mock('../../db/versions.js', () => ({ listVersions: vi.fn(async () => state.versions) }));
vi.mock('../../db/connection.js', () => ({ db: { select: () => ({ from: () => ({ where: async () => [{ name: 'Dan Haas' }] }) }) } }));
const updateNode = vi.hoisted(() => vi.fn(async (id: string, input: Record<string, unknown>) => ({ id, ...input })));
vi.mock('../../db/nodes.js', () => ({ updateNode, getNode: vi.fn(async (id: string) => (state.nodes as Array<{ id: string }>).find((n) => n.id === id) ?? null) }));
// The brief-draft job's view of each briefless ticket: by default drafting is off (the generic row).
const briefRows = vi.hoisted(() => ({ value: new Map<string, { ask: false } | { ask: true; question: string | null }>() }));
vi.mock('../briefDrafts.js', () => ({
  briefRowState: vi.fn(async (_map: unknown, nodes: Array<{ id: string }>) => new Map(nodes.map((n) => [n.id, briefRows.value.get(n.id) ?? { ask: true, question: null }]))),
}));
vi.mock('../../db/events.js', () => ({ recordFieldChanges: vi.fn(async () => {}) }));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/stalled.js', () => ({ stalledForMap: vi.fn(async () => state.stalled) }));
const applyLintFix = vi.fn(async (_m: string, id: string) => ({ action: 'x', node: { id, mapId: 'm1' }, changedFields: ['percentComplete'] }));
vi.mock('../../lint/fix.js', () => ({
  applyLintFix: (...a: unknown[]) => applyLintFix(...(a as [string, string])),
  issueLinkOf: (n: { externalLinks: Array<{ isPullRequest?: boolean }> }) => n.externalLinks.find((l) => !l.isPullRequest) ?? null,
}));
const forge = vi.hoisted(() => ({ removeIssueLabel: vi.fn(async () => ({ status: 404, bodyText: '' })), endpoint: { kind: 'github' } }));
const ghCtx = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: vi.fn(async () => ghCtx.value) }));
const commentOnGitHubIssue = vi.hoisted(() => vi.fn(async () => ({ id: 1, html_url: 'x' })));
vi.mock('@mindblown/integrations', () => ({ commentOnGitHubIssue, ForgeApiError: class extends Error {} }));
const recordAnswer = vi.fn(async (k: { askId: string; mapId: string }, ask: unknown, p: { status: string }) => ({ ask, mapId: k.mapId, status: p.status }));
// The daily check's runs: none unless a test sets one (the run itself has its own pglite test).
vi.mock('../../db/lintRuns.js', () => ({ latestRuns: async () => new Map(state.lintRun ? [['m1', state.lintRun]] : []) }));

vi.mock('../../db/asks.js', () => ({
  ANSWER_RETENTION_DAYS: 14,
  listAsks: vi.fn(async () => state.stored),
  recordAnswer: (...a: unknown[]) => recordAnswer(...(a as [never, never, never])),
}));
vi.mock('../asks.js', () => {
  class AskNotFoundError extends Error {}
  class AskAlreadyResolvedError extends AskNotFoundError {
    constructor(_id: string, readonly why: string) {
      super(why);
    }
  }
  return { AskNotFoundError, AskAlreadyResolvedError, AskValidationError: class AskValidationError extends Error {} };
});
// Another map's predecessors (db/foreignDeps): none unless a test sets them.
const foreign = vi.hoisted(() => ({ nodes: new Map<string, unknown>() }));
vi.mock('../../db/foreignDeps.js', () => ({ loadForeignPredecessors: vi.fn(async () => foreign.nodes) }));
// Whose fleet the Claude-refusal row goes to: f1's owner is the instance admin.
const instanceAdmin = vi.hoisted(() => ({ owner: 'u-owner' as string | null }));
vi.mock('../../db/fleets.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  instanceAdminOwner: vi.fn(async (fleetId: string) => (fleetId === 'f1' ? instanceAdmin.owner : null)),
}));

import { setLatestDeployDrift } from '../deployDrift.js';
import { providerAfterFailure, noteClaudeSuccess, __resetClaudeOutage } from '../../ai/providers/fallback.js';
import { answerDerivedAsk, autoCheckBlockers, openDerivedAsks, derivedAskRows, requeueOrphans, sendBlockersToFleet } from '../derivedAsks.js';

const key = { fleetId: 'f1', mapId: 'm1', askId: 'stalled-old' };
const scope = { fleetId: 'f1', mapId: 'm1' };

beforeEach(() => {
  vi.clearAllMocks();
  foreign.nodes = new Map();
  state.stalled = [
    { nodeId: 'old', percentComplete: 90, lastChangeAt: hoursAgo(30), lastRelease: null },
    { nodeId: 'new', percentComplete: 20, lastChangeAt: hoursAgo(5), lastRelease: null },
  ];
  state.nodes = [
    node('old', { text: 'Nicknames', priority: 'P3', percentComplete: 90 }),
    node('new', { percentComplete: 20 }),
    node('phone', { tags: ['needs-human'], description: '**Next step (a person): check on a real phone**\n\nInter.' }),
    node('done-step', { tags: ['needs-human'], status: 'done', percentComplete: 100 }),
    node('free', {}),
  ];
  state.stored = [];
  state.archived = false;
  state.cap = 4;
  state.gate = [];
  state.versions = [];
  state.fleetRepo = false;
  state.probe = null;
  state.lintRun = null;
});

describe('stalled questions', () => {
  it('ask about work stalled for a day, not about work stalled for hours', async () => {
    const rows = (await derivedAskRows(['m1', 'gone'])).filter((r) => r.ask.id.startsWith('stalled-'));
    expect(rows.map((r) => [r.ask.id, r.mapId, r.status])).toEqual([['stalled-old', 'm1', 'open']]);
    expect(rows[0].ask.options).toEqual(['Done', 'Back to the queue', 'For a person']);
  });

  it('a "Decision:" ticket asks once it is stalled, not after a day', async () => {
    state.nodes = [...state.nodes.filter((n) => (n as { id: string }).id !== 'new'), node('new', { text: 'Decision: STP participation', percentComplete: 75 })];
    const rows = (await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('stalled-'));
    expect(rows.map((r) => r.ask.id)).toEqual(['stalled-old', 'stalled-new']);
  });

  it('a recent Later or Delegate snoozes the row; an old one or a plain answer does not', async () => {
    const stalledIds = async () => (await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id).filter((id) => id.startsWith('stalled-'));
    state.stored = [{ ask: { id: 'stalled-old', unblocks: {} }, mapId: 'm1', status: 'later', answeredAt: hoursAgo(2) }];
    expect(await stalledIds()).toEqual([]);
    state.stored = [{ ask: { id: 'stalled-old', unblocks: {} }, mapId: 'm1', status: 'later', answeredAt: hoursAgo(24 * 20) }];
    expect(await stalledIds()).toEqual(['stalled-old']);
    state.stored = [{ ask: { id: 'stalled-old', unblocks: {} }, mapId: 'm1', status: 'answered', answeredAt: hoursAgo(2) }];
    expect(await stalledIds()).toEqual(['stalled-old']);
  });

  it('Done / Back to the queue / free text run the matching fix and record the answer', async () => {
    const done = await answerDerivedAsk(key, { action: 'answered', decision: 'Done' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'old', 'mark-done', 'u1', { note: undefined });
    expect(done.ok).toBe(true);
    expect(done.node).toEqual({ id: 'old', mapId: 'm1' });
    expect(recordAnswer).toHaveBeenLastCalledWith(key, expect.objectContaining({ id: 'stalled-old' }), expect.objectContaining({ status: 'answered', answeredBy: 'Dan' }));

    await answerDerivedAsk(key, { action: 'answered', decision: 'Back to the queue' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'old', 'requeue', 'u1', { note: undefined });

    await answerDerivedAsk(key, { action: 'answered', decision: 'run the import on prod' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'old', 'needs-human', 'u1', { note: 'run the import on prod' });
  });

  it('Later only records; a node no longer stalled has no question to answer', async () => {
    const later = await answerDerivedAsk(key, { action: 'later' }, 'u1');
    expect(applyLintFix).not.toHaveBeenCalled();
    expect(later.row.status).toBe('later');
    state.stalled = [];
    await expect(answerDerivedAsk(key, { action: 'answered', decision: 'Done' }, 'u1')).rejects.toThrow();
    await expect(answerDerivedAsk({ ...key, askId: '#6823' }, { action: 'answered', decision: 'Done' }, 'u1')).rejects.toThrow();
  });
});

describe('orphaned in progress goes back to the queue', () => {
  const fleetScope = { fleetId: 'f1', visibleMapIds: ['m1'], fleetLevel: false };
  const released = { session: 'host/w-3/claude', releasedAt: hoursAgo(5), reason: 'stale_sweep' };

  beforeEach(() => {
    state.stalled = [
      { nodeId: 'orphan', percentComplete: 25, lastChangeAt: hoursAgo(3), lastRelease: released },
      { nodeId: 'decision', percentComplete: 75, lastChangeAt: hoursAgo(3), lastRelease: released },
      { nodeId: 'mine', percentComplete: 40, lastChangeAt: hoursAgo(30), lastRelease: null },
    ];
    state.nodes = [node('orphan', { percentComplete: 25 }), node('decision', { text: 'Decision: STP participation' }), node('mine', { percentComplete: 40 })];
  });

  it('a worker\'s orphan is requeued and the answer recorded; never claimed and a decision wait on a person', async () => {
    const out = await requeueOrphans(fleetScope, ['m1', 'gone'], 'owner', new Date(NOW));
    expect(out).toEqual({ requeued: [{ askId: 'stalled-orphan', mapId: 'm1' }], failed: [] });
    expect(applyLintFix).toHaveBeenCalledTimes(1);
    expect(applyLintFix).toHaveBeenCalledWith('m1', 'orphan', 'requeue', 'owner');
    expect(recordAnswer).toHaveBeenCalledWith(
      { fleetId: 'f1', mapId: 'm1', askId: 'stalled-orphan' },
      expect.objectContaining({ id: 'stalled-orphan' }),
      expect.objectContaining({ status: 'answered', answeredBy: 'Auto-check', answer: expect.objectContaining({ decision: 'Back to the queue' }) }),
    );
  });

  it('an open question on the ticket or a recent Later holds it back', async () => {
    state.stored = [{ ask: { id: 'q-7', unblocks: { node_id: 'orphan' } }, mapId: 'm1', status: 'open' }];
    expect((await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW))).requeued).toEqual([]);
    state.stored = [{ ask: { id: 'stalled-orphan', unblocks: {} }, mapId: 'm1', status: 'later', answeredAt: hoursAgo(1) }];
    expect((await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW))).requeued).toEqual([]);
    expect(applyLintFix).not.toHaveBeenCalled();
  });

  it('a failed write is reported and recorded as not done', async () => {
    applyLintFix.mockRejectedValueOnce(new Error('node gone'));
    const out = await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW));
    expect(out).toEqual({ requeued: [], failed: [{ askId: 'stalled-orphan', mapId: 'm1', error: 'node gone' }] });
    expect(recordAnswer).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ writes: [expect.objectContaining({ done: false, error: 'node gone' })] }));
  });

  it('nothing on an archived map', async () => {
    state.archived = true;
    expect(await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW))).toEqual({ requeued: [], failed: [] });
  });
});

describe('a person\'s steps', () => {
  const stepKey = { fleetId: 'f1', mapId: 'm1', askId: 'step-phone' };

  it('one row per open ticket with a skip tag, its next step as the text; none for done work or an archived map', async () => {
    const steps = (await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('step-'));
    expect(steps.map((r) => r.ask.id)).toEqual(['step-phone']);
    expect(steps[0].ask).toMatchObject({ hint: 'ops-task', options: ['Done', 'Fleet can do it'], question: 'Next step: check on a real phone' });
    state.archived = true;
    expect(await derivedAskRows(['m1'])).toEqual([]);
  });

  it('a step that cannot be done yet is not asked: open predecessor ("not yet", waitingFor) or start date ahead (Loke "Review M4")', async () => {
    const fs = (target: string) => [{ targetNodeId: target, type: 'FS', lag: 0 }];
    state.nodes = [
      node('build-m4', { text: 'Build M4', percentComplete: 40 }),
      node('built', { status: 'done', percentComplete: 100 }),
      node('closed-low', { status: 'done', percentComplete: 60 }),
      node('review-closed', { tags: ['needs-human'], dependencies: fs('closed-low') }),
      node('review-m4', { tags: ['needs-human'], dependencies: fs('build-m4') }),
      node('review-built', { tags: ['needs-human'], dependencies: fs('built') }),
      node('review-ss', { tags: ['needs-human'], dependencies: [{ targetNodeId: 'build-m4', type: 'SS', lag: 0 }] }),
      node('pilot', { tags: ['needs-human'], startDate: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10) }),
      node('due-now', { tags: ['needs-human'], startDate: hoursAgo(48) }),
    ];
    const steps = (await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('step-'));
    expect(steps.map((r) => r.ask.id)).toEqual(['step-review-closed', 'step-review-m4', 'step-review-built', 'step-review-ss', 'step-due-now']);
    const waits = Object.fromEntries(steps.map((r) => [r.ask.id, r.ask.waitingFor]));
    // Any dependency type: FS and SS alike wait for the open ticket, by title.
    expect(waits['step-review-m4']).toEqual([{ nodeId: 'build-m4', title: 'Build M4', mapId: null }]);
    expect(waits['step-review-ss']).toEqual([{ nodeId: 'build-m4', title: 'Build M4', mapId: null }]);
    expect(waits['step-review-built']).toBeUndefined();
    // Only a reader that folds them gets the not-yet rows.
    const ids = async (notYet: boolean) => (await openDerivedAsks(scope, ['m1'], new Date(), { notYet })).map((r) => r.ask.id).filter((id) => id.startsWith('step-'));
    expect(await ids(false)).toEqual(['step-review-closed', 'step-review-built', 'step-due-now']);
    expect(await ids(true)).toEqual(['step-review-closed', 'step-review-m4', 'step-review-built', 'step-review-ss', 'step-due-now']);
  });

  it('a not-yet step returns to the plain list once its predecessor is done (Delegate 2/3)', async () => {
    const step = node('confirm-b', { tags: ['needs-human'], dependencies: [{ targetNodeId: 'lab-a', type: 'FS', lag: 0 }] });
    state.nodes = [node('lab-a', { text: 'Lab check stage A' }), step];
    const row = async () => (await derivedAskRows(['m1'])).find((r) => r.ask.id === 'step-confirm-b')!;
    expect((await row()).ask.waitingFor).toEqual([{ nodeId: 'lab-a', title: 'Lab check stage A', mapId: null }]);
    state.nodes = [node('lab-a', { text: 'Lab check stage A', status: 'done', percentComplete: 100 }), step];
    expect((await row()).ask.waitingFor).toBeUndefined();
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).toContain('step-confirm-b');
  });

  it('a step waits for another map\'s open ticket too; a done or deleted one does not hold it', async () => {
    foreign.nodes = new Map([
      ['x-open', { id: 'x-open', mapId: 'm2', mapName: 'Lab', productId: 'p', text: 'Lab sign-off', status: 'wip', done: false }],
      ['x-done', { id: 'x-done', mapId: 'm2', mapName: 'Lab', productId: 'p', text: 'Old check', status: 'done', done: true }],
    ]);
    state.nodes = [
      node('waits', { tags: ['needs-human'], dependencies: [{ targetNodeId: 'x-open', type: 'FF', lag: 0 }] }),
      node('free-a', { tags: ['needs-human'], dependencies: [{ targetNodeId: 'x-done', type: 'FS', lag: 0 }] }),
      node('free-b', { tags: ['needs-human'], dependencies: [{ targetNodeId: 'x-gone', type: 'FS', lag: 0 }] }),
    ];
    const rows = await derivedAskRows(['m1']);
    expect(rows.find((r) => r.ask.id === 'step-waits')!.ask.waitingFor).toEqual([{ nodeId: 'x-open', title: 'Lab sign-off', mapId: 'm2' }]);
    expect(rows.find((r) => r.ask.id === 'step-free-a')!.ask.waitingFor).toBeUndefined();
    expect(rows.find((r) => r.ask.id === 'step-free-b')!.ask.waitingFor).toBeUndefined();
  });

  it('no step row for a node a collector\'s open question already names', async () => {
    state.stored = [{ ask: { id: 'fleet-phone', unblocks: { node_id: 'phone' } }, mapId: 'm1', status: 'open', answeredAt: null }];
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).toEqual(['stalled-old']);
  });

  it('no stalled row for a node a collector\'s open question already names', async () => {
    state.stored = [{ ask: { id: 'fleet-old', unblocks: { node_id: 'old' } }, mapId: 'm1', status: 'open', answeredAt: null }];
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).toEqual(['step-phone']);
  });

  it('Done / Fleet can do it; free text is a decision, handed to the fleet unless kept (#619)', async () => {
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'Done' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'mark-done', 'u1', { note: undefined });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'Fleet can do it' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'to-fleet', 'u1', { note: undefined });
    const date = new Date().toISOString().slice(0, 10);
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'yes, allow it' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'to-fleet', 'u1', { note: undefined, decision: `Decision (Dan, ${date}): yes, allow it` });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'yes', next: 'done' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'mark-done', 'u1', { note: undefined, decision: `Decision (Dan, ${date}): yes` });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'waiting for Thomas to send the key', next: 'mine' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'needs-human', 'u1', { note: 'waiting for Thomas to send the key' });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'ask Rita', noRequeue: true }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'needs-human', 'u1', { note: 'ask Rita' });
  });

  it('an answer that starts with an option is that option, the rest its decision', async () => {
    const date = new Date().toISOString().slice(0, 10);
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'Fleet can do it: x', next: 'mine' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'to-fleet', 'u1', { note: undefined, decision: `Decision (Dan, ${date}): x` });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'Done.' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'mark-done', 'u1', { note: undefined });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'Something else', next: 'mine' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'phone', 'needs-human', 'u1', { note: 'Something else' });
  });

  it('the decision goes on the linked issue and a hand-back takes the hold labels off', async () => {
    ghCtx.value = { owner: 'o', repo: 'r', forge };
    const issue = { provider: 'github', externalId: 'o/r#619', isPullRequest: false };
    applyLintFix.mockResolvedValueOnce({ action: 'to-fleet', node: { id: 'phone', mapId: 'm1', externalLinks: [issue] } as never, changedFields: ['tags'] });
    const out = await answerDerivedAsk(stepKey, { action: 'answered', decision: 'yes' }, 'u1');
    expect(commentOnGitHubIssue).toHaveBeenCalledWith('o', 'r', 619, expect.stringContaining('Decision (Dan, '), forge);
    expect(forge.removeIssueLabel.mock.calls.map((c) => (c as unknown[])[3])).toEqual(['blocked', 'kira-skip', 'needs-human', 'needs-daniel-input', 'needs-rita-review', 'misfiled?']);
    expect(out.ok).toBe(true);
    const writes = (recordAnswer.mock.calls.at(-1)![2] as unknown as { writes: Array<{ kind: string; done: boolean }> }).writes;
    expect(writes.map((w) => [w.kind, w.done])).toEqual([['mb-put', true], ['gh-comment', true], ['gh-edit', true]]);

    // Still mine: no decision, no comment, the labels stay.
    commentOnGitHubIssue.mockClear();
    forge.removeIssueLabel.mockClear();
    applyLintFix.mockResolvedValueOnce({ action: 'needs-human', node: { id: 'phone', mapId: 'm1', externalLinks: [issue] } as never, changedFields: ['tags'] });
    await answerDerivedAsk(stepKey, { action: 'answered', decision: 'later this week', next: 'mine' }, 'u1');
    expect(commentOnGitHubIssue).not.toHaveBeenCalled();
    expect(forge.removeIssueLabel).not.toHaveBeenCalled();
    ghCtx.value = null;
  });
});

describe('blockers (a worker\'s red CI, a wait)', () => {
  const blockerKey = { fleetId: 'f1', mapId: 'm1', askId: 'blocker-ci' };
  const ci = 'Fleet worker bb:slot1:fleet-worker: CI failed on PR #995 (445fab60). Fix the branch or close the PR.';
  beforeEach(() => {
    state.nodes.push(
      // No MindBlown claim: the worker still follows the PR from its own claim file (22.10.2026).
      node('ci', { blockedReason: ci, percentComplete: 90 }),
      node('vendor', { blockedReason: 'Waiting for the vendor' }),
      node('checking', { blockedReason: 'Waiting for the vendor', tags: ['fleet-check'] }),
      node('tagged', { blockedReason: 'x', tags: ['needs-human'] }),
      node('epic', { blockedReason: 'y', childrenIds: ['free'] }),
      node('closed', { blockedReason: 'z', status: 'done', percentComplete: 100 }),
    );
  });

  it('one row per open blocked leaf; a skip-tagged one stays a step, parents, done work and ones the fleet is checking get none', async () => {
    const rows = await derivedAskRows(['m1']);
    expect(rows.filter((r) => r.ask.id.startsWith('blocker-')).map((r) => r.ask.id)).toEqual(['blocker-ci', 'blocker-vendor']);
    expect(rows.map((r) => r.ask.id)).toContain('step-tagged');
    expect(rows.find((r) => r.ask.id === 'blocker-ci')!.ask).toMatchObject({ question: `Blocked: ${ci}`, options: ['Fleet can fix it', 'Unblocked', 'Done'] });
  });

  it('no row for a node a collector\'s open question already names', async () => {
    state.stored = [{ ask: { id: 'fleet-ci', unblocks: { node_id: 'ci' } }, mapId: 'm1', status: 'open', answeredAt: null }];
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).not.toContain('blocker-ci');
  });

  it('Unblocked clears the blocker, Done finishes, free text = a person\'s next step', async () => {
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Fleet can fix it' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'fleet-fix', 'u1', { note: undefined });
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Unblocked' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'clear-blocker', 'u1', { note: undefined });
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Done' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'mark-done', 'u1', { note: undefined });
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'bump the dependency on main' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'needs-human', 'u1', { note: 'bump the dependency on main' });
    await answerDerivedAsk({ ...blockerKey, askId: 'blocker-vendor' }, { action: 'answered', decision: 'Fleet can fix it' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'vendor', 'fleet-check', 'u1', { note: undefined });
    expect(recordAnswer).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      writes: [expect.objectContaining({ detail: expect.stringMatching(/^fleet-check — Decision \(Dan, \d{4}-\d\d-\d\d\): Fleet can fix it$/) })],
    }));
  });

  it('an answer that starts with an option is that option, the rest its note on the issue and the description', async () => {
    const date = new Date().toISOString().slice(0, 10);
    ghCtx.value = { owner: 'o', repo: 'r', forge };
    const issue = { provider: 'github', externalId: 'o/r#191', isPullRequest: false };
    applyLintFix.mockResolvedValueOnce({ action: 'fleet-fix', node: { id: 'ci', mapId: 'm1', externalLinks: [issue] } as never, changedFields: ['tags'] });
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Fleet can fix it — resolve the conflict of PR #191 with main' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'fleet-fix', 'u1', {
      note: undefined,
      decision: `Decision (Dan, ${date}): resolve the conflict of PR #191 with main`,
    });
    expect(commentOnGitHubIssue).toHaveBeenLastCalledWith('o', 'r', 191, expect.stringContaining('resolve the conflict of PR #191 with main'), forge);
    expect(commentOnGitHubIssue).not.toHaveBeenLastCalledWith('o', 'r', 191, expect.stringContaining('Fleet can fix it'), forge);
    expect(forge.removeIssueLabel).not.toHaveBeenCalled();
    ghCtx.value = null;

    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Done.' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'mark-done', 'u1', { note: undefined });
    await answerDerivedAsk(blockerKey, { action: 'answered', decision: 'Something else' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'ci', 'needs-human', 'u1', { note: 'Something else' });
  });

  it('"Let the fleet check all": every blocker row, fix or check by its kind; steps and stalled rows stay', async () => {
    const out = await sendBlockersToFleet({ fleetId: 'f1', visibleMapIds: ['m1'], fleetLevel: false }, ['m1'], 'u1', 'Dan');
    expect(out.sent).toEqual([
      { askId: 'blocker-ci', mapId: 'm1', action: 'fleet-fix' },
      { askId: 'blocker-vendor', mapId: 'm1', action: 'fleet-check' },
    ]);
    expect(out.failed).toEqual([]);
    expect(applyLintFix.mock.calls.map((c) => (c as unknown[]).slice(1, 3))).toEqual([['ci', 'fleet-fix'], ['vendor', 'fleet-check']]);
  });

  describe('auto-check', () => {
    const fleetScope = { fleetId: 'f1', visibleMapIds: ['m1'], fleetLevel: false };
    const gaveUp = 'Fleet worker bb:slot1:fleet-worker: the agent ran past 60 min and was stopped. Partial work: branch b.';
    beforeEach(() => {
      state.nodes.push(
        node('timeout', { blockedReason: gaveUp }),
        node('fresh', { blockedReason: gaveUp, updatedAt: new Date(NOW - 10 * 60_000).toISOString() }),
        node('merge', { blockedReason: 'Fleet worker bb:slot1:fleet-worker: PR #7 came from a ticket approved for a PR only. Review it and merge it by hand.' }),
      );
    });
    const ourRow = (writes: unknown[] = [{ done: true }]) => ({ ask: { id: 'blocker-timeout' }, mapId: 'm1', status: 'answered', answeredBy: 'Auto-check', answeredAt: hoursAgo(1), writes });

    it('checks a fleet give-up that has sat 30 min, as Auto-check; not a fresh one, a person\'s blocker or a PR note', async () => {
      const out = await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW));
      expect(out.sent).toEqual([{ askId: 'blocker-timeout', mapId: 'm1', action: 'fleet-check' }]);
      expect(applyLintFix).toHaveBeenCalledTimes(1);
      expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'timeout', 'fleet-check', 'owner', { note: undefined });
      expect(recordAnswer).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ answeredBy: 'Auto-check' }));
    });

    it('once per ticket: a row last answered by the auto-check stays with a person; a person\'s answer or a failed write re-arms it', async () => {
      state.stored = [ourRow()];
      expect((await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW))).sent).toEqual([]);
      state.stored = [{ ...ourRow(), answeredBy: 'Dan' }];
      expect((await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW))).sent.map((r) => r.askId)).toEqual(['blocker-timeout']);
      state.stored = [ourRow([{ done: false, error: 'db down' }])];
      expect((await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW))).sent.map((r) => r.askId)).toEqual(['blocker-timeout']);
    });

    describe('stale: the ticket a blocker waits for is done now (#493 on 29.10.2026)', () => {
      const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
      const link = (n: number) => [{ provider: 'github', externalId: `o/r#${n}`, url: '', syncEnabled: true, lastSyncedAt: null }];
      const question = 'Fleet worker claudia:slot2:fleet-worker: needs a decision: #492 is merged. #494 is still open. Wait for it?';
      const ours = (mins: number) => ({ ask: { id: 'blocker-q' }, mapId: 'm1', status: 'answered', answeredBy: 'Auto-check', answeredAt: minsAgo(mins), writes: [{ done: true }] });
      const staleSent = async () => (await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW))).sent.map((r) => r.askId).filter((id) => id === 'blocker-q');
      const setDeps = (done494: string | null) => {
        state.nodes.push(
          node('q', { blockedReason: question, updatedAt: minsAgo(60), externalLinks: link(493) }),
          node('t492', { status: 'done', percentComplete: 100, completedAt: minsAgo(600), externalLinks: link(492) }),
          node('t494', done494 ? { status: 'done', percentComplete: 100, completedAt: done494, externalLinks: link(494) } : { externalLinks: link(494) }),
        );
      };

      it('checks the question again once every named ticket is done and one finished after it', async () => {
        setDeps(minsAgo(40));
        state.stored = [ours(61), { ask: { id: 'fleet-q', unblocks: { node_id: 'q' } }, mapId: 'm1', status: 'open', answeredAt: null }];
        expect(await staleSent()).toEqual(['blocker-q']);
      });

      it('not while a named ticket is open, nor for one done before the blocker, nor twice', async () => {
        setDeps(null);
        expect(await staleSent()).toEqual([]);
        state.nodes = state.nodes.filter((n) => !['q', 't492', 't494'].includes((n as { id: string }).id));
        setDeps(minsAgo(90));
        expect(await staleSent()).toEqual([]);
        state.nodes = state.nodes.filter((n) => !['q', 't492', 't494'].includes((n as { id: string }).id));
        setDeps(minsAgo(40));
        state.stored = [ours(35)];
        expect(await staleSent()).toEqual([]);
      });

      it('a named ticket done at an unknown time counts as done, but does not set it off', async () => {
        setDeps(minsAgo(40));
        const t492 = state.nodes.find((n) => (n as { id: string }).id === 't492') as Record<string, unknown>;
        t492.completedAt = null;
        expect(await staleSent()).toEqual(['blocker-q']);
        const t494 = state.nodes.find((n) => (n as { id: string }).id === 't494') as Record<string, unknown>;
        t494.completedAt = null;
        expect(await staleSent()).toEqual([]);
      });

      it('never a person\'s blocker that names a ticket', async () => {
        setDeps(minsAgo(40));
        state.nodes.push(node('held', { blockedReason: 'Waiting for #494', updatedAt: minsAgo(60) }));
        expect((await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW))).sent.map((r) => r.askId)).not.toContain('blocker-held');
      });
    });

    it('the fresh give-up is checked once its 30 min are up', async () => {
      const out = await autoCheckBlockers(fleetScope, ['m1'], 'owner', new Date(NOW + 25 * 60_000));
      expect(out.sent.map((r) => r.askId)).toEqual(['blocker-timeout', 'blocker-fresh']);
    });
  });
});

describe('tickets that need a brief', () => {
  const ready = (id: string, extra: Record<string, unknown> = {}) =>
    node(id, {
      parentId: 'root', status: null, claimedBySession: null, dependencies: [], blockedReason: null,
      approval: { state: 'approved', merge: 'auto', by: null, at: '2026-10-28T00:00:00.000Z' },
      ...extra,
    });
  const briefKey = { fleetId: 'f1', mapId: 'm1', askId: 'brief-bare' };

  beforeEach(() => {
    state.stalled = [];
    state.nodes = [
      node('root', { parentId: null, childrenIds: ['bare', 'held', 'described'], dependencies: [], claimedBySession: null }),
      ready('bare', { text: 'Show durations' }),
      ready('held', { tags: ['needs-human'] }),
      ready('described', { description: 'Add a duration column to done cards' }),
    ];
  });

  it('one row per ready ticket the pull refuses for want of a brief; a held one stays a step', async () => {
    const rows = await derivedAskRows(['m1']);
    expect(rows.filter((r) => r.ask.id.startsWith('brief-')).map((r) => r.ask.id)).toEqual(['brief-bare']);
    expect(rows.map((r) => r.ask.id)).toContain('step-held');
    expect(rows.find((r) => r.ask.id === 'brief-bare')!.ask).toMatchObject({ title: 'Show durations', options: ['Done'], sources: ['mindblown-brief'] });
  });

  it('none while the map is on hold (cap 0) — nothing is pulled, so nothing waits on a brief', async () => {
    state.cap = 0;
    expect((await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('brief-'))).toEqual([]);
  });

  it('while the AI drafts it, nobody is asked; when the AI could not, the row asks its question', async () => {
    briefRows.value = new Map([['bare', { ask: false }]]);
    expect((await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('brief-'))).toEqual([]);
    briefRows.value = new Map([['bare', { ask: true, question: 'Which durations — lead time or cycle time?' }]]);
    const row = (await derivedAskRows(['m1'])).find((r) => r.ask.id === 'brief-bare')!;
    expect(row.ask.question).toContain('Which durations — lead time or cycle time?');
    expect(row.ask.question).not.toMatch(/^Needs a brief/);
    // The answer is written with the question.
    await answerDerivedAsk(briefKey, { action: 'answered', decision: 'Cycle time' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'bare', 'write-brief', 'u1', { note: 'Which durations — lead time or cycle time?\nCycle time' });
    briefRows.value = new Map();
  });

  it('a needs-dan ticket is held for Dan: a step row with Dan as answerer, no brief row', async () => {
    state.nodes = [...(state.nodes as unknown[]), ready('live', { text: 'Test live: login', tags: ['needs-dan'] })];
    (state.nodes[0] as { childrenIds: string[] }).childrenIds.push('live');
    const rows = await derivedAskRows(['m1']);
    expect(rows.map((r) => r.ask.id)).not.toContain('brief-live');
    expect(rows.find((r) => r.ask.id === 'step-live')!.ask.answerer).toBe('Dan');
  });

  it('free text writes the brief, Done finishes', async () => {
    await answerDerivedAsk(briefKey, { action: 'answered', decision: 'Show on done cards how long they took' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'bare', 'write-brief', 'u1', { note: 'Show on done cards how long they took' });
    await answerDerivedAsk(briefKey, { action: 'answered', decision: 'Done' }, 'u1');
    expect(applyLintFix).toHaveBeenLastCalledWith('m1', 'bare', 'mark-done', 'u1', { note: undefined });
  });
});

describe('ready work outside the dispatch gate', () => {
  const fleetScope = { fleetId: 'f1', visibleMapIds: [NAVY], fleetLevel: false };
  const ticket = (id: string, extra: Record<string, unknown> = {}) =>
    node(id, { parentId: 'root', status: 'todo', claimedBySession: null, dependencies: [], approval: { state: 'approved' }, blockedReason: null, versionId: null, description: 'Brief.', ...extra });
  const navy = () => [
    node('root', { parentId: null, childrenIds: ['a', 'b', 'c', 'd', 'e'], status: null }),
    ticket('a', { versionId: 'v1', tags: ['needs-human'] }), // inside the gate, a person's
    ticket('b'),
    ticket('c', { text: 'TeamSnap OAuth', priority: 'P1' }),
    ticket('d', { versionId: 'v3' }),
    ticket('e', { versionId: 'v4' }),
  ];
  const gateRows = async () => (await openDerivedAsks(fleetScope, [NAVY])).filter((r) => r.ask.id.startsWith('gate-'));

  beforeEach(() => {
    state.stalled = [];
    state.gate = ['type:bug|version:v1|version:v2'];
    state.versions = [
      { id: 'v1', name: 'V1', status: 'active', sortOrder: 1 },
      { id: 'v2', name: 'V2', status: 'planning', sortOrder: 2 },
      { id: 'v3', name: 'V3', status: 'planning', sortOrder: 3 },
      { id: 'v4', name: 'V4', status: 'planning', sortOrder: 4 },
    ];
    state.nodes = navy();
  });

  it('an idle map with ready tickets outside its gate asks its owner once, with the split', async () => {
    const rows = await gateRows();
    expect(rows).toHaveLength(1);
    const a = rows[0].ask;
    expect(a.id).toMatch(new RegExp(`^gate-${NAVY}-[0-9a-f]{8}$`));
    expect(a.question).toContain('Navy App: the fleet is idle, 4 ready tickets are outside the gate (2 unversioned, 2 in V3/V4)');
    expect(a.options).toEqual(['Version them', 'Widen the gate', 'Leave it']);
    expect(a.hint).toBe('decision');
    expect(a.answerer).toBe('Dan');
  });

  it('nothing outside the gate, work inside it, no gate, or the map on hold → no ask', async () => {
    state.nodes = navy().filter((n) => !['b', 'c', 'd', 'e'].includes((n as { id: string }).id));
    expect(await gateRows()).toEqual([]);
    state.nodes = [...navy(), ticket('f', { versionId: 'v2' })];
    expect(await gateRows()).toEqual([]);
    state.nodes = navy();
    state.gate = [];
    expect(await gateRows()).toEqual([]);
    state.gate = ['version:v1'];
    state.cap = 0;
    expect(await gateRows()).toEqual([]);
  });

  it('an answered row is not asked again until the gated-out set changes', async () => {
    const [row] = await gateRows();
    await answerDerivedAsk({ fleetId: 'f1', mapId: NAVY, askId: row.ask.id }, { action: 'answered', decision: 'Leave it' }, 'u1');
    expect(recordAnswer).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: row.ask.id }), expect.objectContaining({ status: 'answered' }));
    expect(updateNode).not.toHaveBeenCalled();
    expect(updateMap).not.toHaveBeenCalled();
    state.stored = [{ ask: row.ask, mapId: NAVY, status: 'answered', answeredAt: hoursAgo(1), writes: [] }];
    expect(await gateRows()).toEqual([]);
    state.nodes = [...navy(), ticket('g')];
    const again = await gateRows();
    expect(again).toHaveLength(1);
    expect(again[0].ask.id).not.toBe(row.ask.id);
  });

  it('Version them puts the unversioned ones into the active version', async () => {
    const [row] = await gateRows();
    const out = await answerDerivedAsk({ fleetId: 'f1', mapId: NAVY, askId: row.ask.id }, { action: 'answered', decision: 'Version them' }, 'u1');
    expect(updateNode.mock.calls.map((c) => [c[0], c[1]])).toEqual([['b', { versionId: 'v1' }], ['c', { versionId: 'v1' }]]);
    expect(out.ok).toBe(true);
  });

  it('Version them without an active version writes nothing and says why', async () => {
    state.versions = state.versions.map((v) => ({ ...v, status: 'planning' }));
    const [row] = await gateRows();
    expect(row.ask.question).toContain('the map has none');
    const out = await answerDerivedAsk({ fleetId: 'f1', mapId: NAVY, askId: row.ask.id }, { action: 'answered', decision: 'Version them' }, 'u1');
    expect(updateNode).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
  });

  it('Widen the gate ORs in the versions of the gated-out tickets', async () => {
    const [row] = await gateRows();
    await answerDerivedAsk({ fleetId: 'f1', mapId: NAVY, askId: row.ask.id }, { action: 'answered', decision: 'Widen the gate' }, 'u1');
    expect(updateMap).toHaveBeenCalledWith(NAVY, { dispatchGate: ['type:bug|version:v1|version:v2|version:v3|version:v4'] }, 'u1');
  });
});

describe('how is the map deployed? (deploy probe)', () => {
  const probeKey = { fleetId: 'f1', mapId: 'm1', askId: 'deploy-probe-m1' };
  const probeRows = async () => (await derivedAskRows(['m1'])).filter((r) => r.ask.id.startsWith('deploy-probe-'));

  it('asked of a map in a fleet with a repo and no probe — not once it has one, nor without fleet or repo', async () => {
    expect(await probeRows()).toEqual([]);
    state.fleetRepo = true;
    const rows = await probeRows();
    expect(rows.map((r) => [r.ask.id, r.mapId, r.ask.title])).toEqual([['deploy-probe-m1', 'm1', 'How is Navy deployed?']]);
    state.probe = 'none';
    expect(await probeRows()).toEqual([]);
    state.probe = 'https://navy.example/api/version';
    expect(await probeRows()).toEqual([]);
    state.probe = null;
    state.archived = true;
    expect(await probeRows()).toEqual([]);
  });

  it("not for the repo this server runs from — its own checkout's drift covers it (#645)", async () => {
    state.fleetRepo = true;
    setLatestDeployDrift({ sha: 'a'.repeat(40), repo: 'DanielHaas/Navy', undeployed: [], checkedAt: 'x' });
    try {
      expect(await probeRows()).toEqual([]);
    } finally {
      setLatestDeployDrift(null);
    }
  });

  it('a URL answer becomes the probe and the question is gone for good', async () => {
    state.fleetRepo = true;
    const out = await answerDerivedAsk(probeKey, { action: 'answered', decision: 'https://navy.example/api/version' }, 'u1');
    expect(out.ok).toBe(true);
    expect(state.probe).toBe('https://navy.example/api/version');
    expect(recordAnswer).toHaveBeenLastCalledWith(probeKey, expect.objectContaining({ id: 'deploy-probe-m1' }), expect.objectContaining({ status: 'answered' }));
    expect(await probeRows()).toEqual([]);
    await expect(answerDerivedAsk(probeKey, { action: 'answered', decision: 'none' }, 'u1')).rejects.toThrow();
  });

  it('"none" stores none; other text is refused and nothing is written', async () => {
    state.fleetRepo = true;
    await expect(answerDerivedAsk(probeKey, { action: 'answered', decision: 'by hand from gamora' }, 'u1')).rejects.toThrow('probe URL');
    expect(state.probe).toBeNull();
    expect(recordAnswer).not.toHaveBeenCalled();
    await answerDerivedAsk(probeKey, { action: 'answered', decision: 'none' }, 'u1');
    expect(state.probe).toBe('none');
  });

  it('Later snoozes it like any derived row', async () => {
    state.fleetRepo = true;
    await answerDerivedAsk(probeKey, { action: 'later' }, 'u1');
    expect(state.probe).toBeNull();
    state.stored = [{ ask: { id: 'deploy-probe-m1', unblocks: {} }, mapId: 'm1', status: 'later', answeredAt: hoursAgo(1) }];
    expect((await openDerivedAsks(scope, ['m1'])).filter((r) => r.ask.id.startsWith('deploy-probe-'))).toEqual([]);
  });
});

describe('parked branches leave the card (#655)', () => {
  it('a parked needs-human leaf has no step row; un-parked it is back', async () => {
    const phone = (state.nodes as Array<Record<string, unknown>>).find((n) => n.id === 'phone')!;
    phone.parked = true;
    expect((await derivedAskRows(['m1'])).map((r) => r.ask.id)).not.toContain('step-phone');
    phone.parked = false;
    expect((await derivedAskRows(['m1'])).map((r) => r.ask.id)).toContain('step-phone');
  });

  it('the tag `parked` hides the ticket it is on, not the tickets below it', async () => {
    state.nodes.push(
      node('release', { tags: ['parked'], childrenIds: ['listing'] }),
      node('listing', { parentId: 'release', tags: ['needs-human'] }),
      node('replies', { tags: ['needs-human', 'parked'] }),
    );
    const ids = (await derivedAskRows(['m1'])).map((r) => r.ask.id);
    expect(ids).toContain('step-listing');
    expect(ids).not.toContain('step-replies');
  });

  it('under a parked ancestor: no step, stalled or blocker row', async () => {
    state.nodes.push(
      node('v2', { parked: true, childrenIds: ['brand', 'old', 'wait'] }),
      node('brand', { parentId: 'v2', tags: ['needs-human'] }),
      node('wait', { parentId: 'v2', blockedReason: 'Waiting for the vendor' }),
    );
    (state.nodes as Array<Record<string, unknown>>).find((n) => n.id === 'old')!.parentId = 'v2';
    const ids = (await derivedAskRows(['m1'])).map((r) => r.ask.id);
    expect(ids).not.toContain('step-brand');
    expect(ids).not.toContain('stalled-old');
    expect(ids).not.toContain('blocker-wait');
    expect(ids).toContain('step-phone');
  });
});

describe('daily-check asks are re-checked against the live ticket', () => {
  const N = '60c5c71d-0000-4000-8000-000000000001';
  const lintId = `lint-blocker-without-question-${N}`;
  const ranAt = hoursAgo(6);
  beforeEach(() => {
    state.nodes.push(node(N, { status: 'todo', blockedReason: 'Which sports first?' }));
    state.lintRun = {
      mapId: 'm1',
      day: ranAt.slice(0, 10),
      ranAt,
      fixed: [],
      digest: {},
      error: null,
      asked: [{ ruleId: 'blocker-without-question', nodeId: N, nodeText: N, title: 'Blocked, but nobody is asked', detail: '"Which sports first?"', actions: ['needs-human'], firstSeenAt: ranAt }],
    };
  });

  it('shown while the blocker stands; gone once it is cleared, without a new run', async () => {
    // The blocker row covers the node on the card; the lint row stands for it only in the stored run's view.
    const lintRows = async () => (await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id).filter((id) => id.startsWith('lint-'));
    (state.nodes as Array<Record<string, unknown>>).find((n) => n.id === N)!.tags = ['fleet-check'];
    expect(await lintRows()).toEqual([lintId]);
    (state.nodes as Array<Record<string, unknown>>).find((n) => n.id === N)!.blockedReason = null;
    expect(await lintRows()).toEqual([]);
  });

  it('another ask on the node answered since the run drops it; one answered before the run does not', async () => {
    (state.nodes as Array<Record<string, unknown>>).find((n) => n.id === N)!.tags = ['fleet-check'];
    state.stored = [{ ask: { id: 'fleet-x', unblocks: { node_id: N } }, mapId: 'm1', status: 'answered', answeredAt: hoursAgo(8) }];
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).toContain(lintId);
    state.stored = [{ ask: { id: 'fleet-x', unblocks: { node_id: N } }, mapId: 'm1', status: 'answered', answeredAt: hoursAgo(1) }];
    expect((await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id)).not.toContain(lintId);
  });
});

describe('Obsolete on a derived row', () => {
  const obsoleteRow = (askId: string, answeredAt: string) => ({
    ask: { id: askId, unblocks: {} },
    mapId: 'm1',
    status: 'answered',
    answer: { action: 'obsolete', by: 'Dan' },
    answeredAt,
  });
  const openIds = async (prefix: string) => (await openDerivedAsks(scope, ['m1'])).map((r) => r.ask.id).filter((id) => id.startsWith(prefix));

  it('records the answer, writes nothing to the node', async () => {
    const out = await answerDerivedAsk(key, { action: 'obsolete' }, 'u1');
    expect(applyLintFix).not.toHaveBeenCalled();
    expect(updateNode).not.toHaveBeenCalled();
    expect(out.ok).toBe(true);
    expect(recordAnswer).toHaveBeenLastCalledWith(key, expect.objectContaining({ id: 'stalled-old' }), expect.objectContaining({
      status: 'answered',
      answer: expect.objectContaining({ action: 'obsolete', by: 'Dan' }),
      writes: [expect.objectContaining({ kind: 'ledger-only' })],
    }));
  });

  it('a stalled row stays closed until the ticket changes', async () => {
    state.stored = [obsoleteRow('stalled-old', hoursAgo(2))];
    expect(await openIds('stalled-')).toEqual([]);
    // Older than anything: the ticket changed after the answer (last change 30 h ago) — asked again.
    state.stored = [obsoleteRow('stalled-old', hoursAgo(40))];
    expect(await openIds('stalled-')).toEqual(['stalled-old']);
  });

  it('a step row stays closed until the ticket changes', async () => {
    state.stored = [obsoleteRow('step-phone', hoursAgo(2))];
    expect(await openIds('step-')).toEqual([]);
    state.nodes = state.nodes.map((n) => ((n as { id: string }).id === 'phone' ? { ...(n as object), updatedAt: hoursAgo(1) } : n));
    expect(await openIds('step-')).toEqual(['step-phone']);
  });

  it('an orphan the person marked obsolete is not requeued — nothing is handed to the fleet', async () => {
    const fleetScope = { fleetId: 'f1', visibleMapIds: ['m1'], fleetLevel: false };
    state.stalled = [{ nodeId: 'orphan', percentComplete: 25, lastChangeAt: hoursAgo(3), lastRelease: { session: 'host/w-3/claude', releasedAt: hoursAgo(5), reason: 'stale_sweep' } }];
    state.nodes = [node('orphan', { percentComplete: 25 })];
    state.stored = [obsoleteRow('stalled-orphan', hoursAgo(1))];
    expect((await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW))).requeued).toEqual([]);
    expect(applyLintFix).not.toHaveBeenCalled();
    // Changed since the answer: it is an orphan again.
    state.stored = [obsoleteRow('stalled-orphan', hoursAgo(4))];
    expect((await requeueOrphans(fleetScope, ['m1'], 'owner', new Date(NOW))).requeued).toEqual([{ askId: 'stalled-orphan', mapId: 'm1' }]);
  });

  it('a blocker row: the blocker and tag come off with «Obsolete — by, date» on top; the status stays', async () => {
    state.nodes.push(node('vendor', { mapId: 'm1', blockedReason: 'Waiting for the vendor', tags: ['blocked'], description: 'body' }));
    const out = await answerDerivedAsk({ ...key, askId: 'blocker-vendor' }, { action: 'obsolete', by: 'Rita' }, 'u1');
    const today = new Date().toISOString().slice(0, 10);
    expect(applyLintFix).not.toHaveBeenCalled();
    expect(updateNode).toHaveBeenCalledWith('vendor', { blockedReason: null, description: `**Obsolete — Rita, ${today}**\n\nbody`, tagsRemove: ['blocked'] });
    expect(out.changedFields).toEqual(['blockedReason', 'description', 'tags']);
    expect(recordAnswer).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ status: 'answered', answer: expect.objectContaining({ action: 'obsolete' }) }));
  });
});

describe('a Claude refusal that keeps coming back', () => {
  const T0 = Date.parse('2026-12-09T01:12:00Z');
  const fleetScope = { fleetId: 'f1', visibleMapIds: [] as string[], fleetLevel: true };
  const local = async () => ({ name: 'ollama' }) as never;
  const refuse = async (minutes: number, status = 403, type = 'permission_error', message = 'Request not allowed') => {
    vi.setSystemTime(T0 + minutes * 60_000);
    await providerAfterFailure({ status, error: { type: 'error', error: { type, message } } }, { name: 'anthropic' }, local);
  };
  const refusalRows = async () => (await openDerivedAsks(fleetScope, [], new Date())).filter((r) => r.ask.id.startsWith('claude-refused-'));

  beforeEach(() => {
    __resetClaudeOutage();
    instanceAdmin.owner = 'u-owner';
    vi.useFakeTimers({ now: T0 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  it('3 access refusals within 6 h raise exactly one ops-task to the instance admin, fleet-level', async () => {
    await refuse(0);
    await refuse(60);
    expect(await refusalRows()).toEqual([]);
    await refuse(120);
    await refuse(180);
    vi.setSystemTime(T0 + 200 * 60_000); // between windows
    const rows = await refusalRows();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.mapId).toBeNull();
    expect(row.status).toBe('open');
    expect(row.firstSeenAt).toBe('2026-12-09T01:12:00.000Z');
    expect(row.ask).toMatchObject({ id: `claude-refused-access-refused-${T0}`, hint: 'ops-task', answerer: 'Dan' });
    expect(row.ask.question).toContain('Claude refused 4× since 09.12 — running on local model (Claude: access refused)');
    expect(row.ask.question).toContain('2026-12-09 01:12 UTC');
    expect(row.ask.question).toContain('"Request not allowed"');
  });

  it('a successful Claude call afterwards resolves it', async () => {
    for (const m of [0, 30, 60]) await refuse(m);
    expect(await refusalRows()).toHaveLength(1);
    noteClaudeSuccess();
    expect(await refusalRows()).toEqual([]);
  });

  it('overload errors never raise one', async () => {
    for (let i = 0; i < 12; i++) await refuse(i * 5, 529, 'overloaded_error', 'Overloaded');
    expect(await refusalRows()).toEqual([]);
  });

  it('only on a fleet-level read of a fleet the instance admin owns', async () => {
    for (const m of [0, 30, 60]) await refuse(m);
    expect((await openDerivedAsks({ fleetId: 'f1', mapId: 'm1' }, ['m1'], new Date())).filter((r) => r.ask.id.startsWith('claude-refused-'))).toEqual([]);
    expect((await openDerivedAsks({ ...fleetScope, fleetLevel: false }, [], new Date())).length).toBe(0);
    instanceAdmin.owner = null;
    expect(await refusalRows()).toEqual([]);
  });

  it('an answer is recorded and settles the row for this run', async () => {
    for (const m of [0, 30, 60]) await refuse(m);
    const [row] = await refusalRows();
    const k = { fleetId: 'f1', mapId: null, askId: row.ask.id };
    await answerDerivedAsk(k, { action: 'answered', decision: 'Egress proxy set up', by: 'Dan' }, 'u-owner');
    expect(recordAnswer).toHaveBeenCalledWith(k, row.ask, expect.objectContaining({ status: 'answered' }));
    state.stored = [{ ...row, status: 'answered', answeredAt: new Date().toISOString() }];
    expect(await refusalRows()).toEqual([]);
  });
});

describe('a derived row that is gone says why (blocker-4a383f14 on 19.12.2026)', () => {
  const answer = (askId: string) => answerDerivedAsk({ ...key, askId }, { action: 'answered', decision: 'Done' }, 'u1').then(() => 'answered', (e: { why?: string }) => e.why ?? 'not found');
  const pr = (number: number, st: string) => ({ provider: 'github', externalId: `o/r#${number}`, url: 'x', isPullRequest: true, state: st });

  it.each([
    ['done, its PR closed', 'blocker-', { status: 'done', blockedReason: 'CI failed on PR #791', externalLinks: [pr(791, 'closed')] }, 'PR #791 is closed and the ticket is "Done" (its old blocker text is still on it)'],
    ['cleared, its PR closed', 'blocker-', { externalLinks: [pr(791, 'closed')] }, 'PR #791 is closed and the blocker was cleared'],
    ['cleared, a newer PR open', 'blocker-', { externalLinks: [pr(791, 'closed'), pr(800, 'open')] }, 'the blocker was cleared'],
    ['at 100 %', 'question-', { percentComplete: 100 }, 'the ticket is at 100 %'],
    ['checked by the fleet', 'blocker-', { blockedReason: 'x', tags: ['fleet-check'] }, 'the fleet is checking the blocker'],
    ['now a step', 'blocker-', { blockedReason: 'x', tags: ['needs-human'] }, 'the ticket now has a different question, step-n'],
    ['untagged', 'step-', {}, "the ticket is no longer tagged as a person's step"],
    ['a start date ahead', 'step-', { tags: ['needs-human'], startDate: new Date(NOW + 86_400_000).toISOString() }, 'the step is not due yet'],
    ['claimed', 'stalled-', { claimedBySession: 'w-1' }, 'the ticket is being worked on'],
    ['queued again', 'stalled-', { status: 'todo', description: 'a brief' }, 'the ticket is no longer stalled'],
    ['touched', 'stalled-', {}, 'the ticket has changed since'],
  ])('%s', async (_name, prefix, extra, why) => {
    state.nodes = [node('n', extra)];
    state.stalled = [];
    expect(await answer(`${prefix}n`)).toBe(why);
    expect(recordAnswer).not.toHaveBeenCalled();
    expect(applyLintFix).not.toHaveBeenCalled();
    expect(updateNode).not.toHaveBeenCalled();
  });

  it('a daily-check finding that was fixed', async () => {
    state.nodes = [node(NAVY)];
    state.stalled = [];
    expect(await answer(`lint-stale-blocked-reason-${NAVY}`)).toBe('the finding no longer holds');
  });

  it('no such node, or no reason to be found (the read of stalled work failed): stays not found', async () => {
    expect(await answer('blocker-nobody')).toBe('not found');
    state.stalled = [];
    state.nodes = [node('n', { percentComplete: 50, updatedAt: hoursAgo(50) })];
    expect(await answer('stalled-n')).toBe('not found');
  });

  it('a set deploy probe, a gate with nothing outside it any more', async () => {
    state.probe = 'none';
    expect(await answer('deploy-probe-m1')).toBe("the map's deploy probe is set");
    const gate = { ...key, mapId: NAVY, askId: `gate-${NAVY}-abc` };
    state.nodes = [];
    await expect(answerDerivedAsk(gate, { action: 'answered', decision: 'Leave it' }, 'u1')).rejects.toMatchObject({ why: 'no ready ticket is outside the gate any more' });
  });
});
