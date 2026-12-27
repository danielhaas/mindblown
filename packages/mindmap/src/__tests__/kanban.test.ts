import { describe, it, expect } from 'vitest';
import type { Node, StatusDef } from '@mindblown/core';
import { groupDone, groupByPriority, doneGroupBounds, cardBlockState, hiddenFromBoard, kanbanColumnId, needsBriefOnBoard, startedLabel, etaLabel, durationLabels, formatSpan, outsideGate, sameFilesWaits, personHolds, nodeWaits, nothingWaits, parentStepWaitsOn } from '../kanban.js';

describe('needsBriefOnBoard — the pull queue\'s empty-brief guard', () => {
  const issue = { id: 'l', provider: 'github', url: 'https://github.com/o/r/issues/1', externalId: 'o/r#1', isPullRequest: false, syncEnabled: true };
  it('open cards with no description and no issue; a description or an issue is a brief; running work is not checked', () => {
    expect(needsBriefOnBoard({ text: 'Locations', description: null, externalLinks: [] }, 'todo')).toBe(true);
    expect(needsBriefOnBoard({ text: 'Locations', description: '  ', externalLinks: [] }, null)).toBe(true);
    expect(needsBriefOnBoard({ text: 'Locations', description: 'Add a locations table', externalLinks: [] }, 'todo')).toBe(false);
    expect(needsBriefOnBoard({ text: 'Locations', description: null, externalLinks: [issue] } as never, 'todo')).toBe(false);
    expect(needsBriefOnBoard({ text: 'Locations', description: null, externalLinks: [] }, 'in_progress')).toBe(false);
  });

  it('a title of ten words or more is a brief on its own', () => {
    const long = 'Done tickets should show how long they needed, next to the ETA';
    expect(needsBriefOnBoard({ text: long, description: null, externalLinks: [] }, 'todo')).toBe(false);
    expect(needsBriefOnBoard({ text: 'Show how long done tickets needed', description: null, externalLinks: [] }, 'todo')).toBe(true);
  });

  it('is the weakest state: Later, Waiting and Needs you win', () => {
    const n = { status: 'todo', tags: [], blockedReason: null };
    expect(cardBlockState(n, null, false, (id) => id, null, null, true)?.kind).toBe('brief');
    expect(cardBlockState(n, null, false, (id) => id, null, 'Later', true)?.kind).toBe('later');
    expect(cardBlockState(n, null, false, (id) => id, 'Needs a person', null, true)?.kind).toBe('human');
  });
});

describe('hiddenFromBoard', () => {
  const todo: StatusDef = { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 };
  it('hides a cancelled ticket unless the workflow has a Cancelled column', () => {
    expect(hiddenFromBoard({ status: 'cancelled' }, [todo])).toBe(true);
    expect(hiddenFromBoard({ status: 'Canceled' }, [todo])).toBe(true);
    expect(hiddenFromBoard({ status: 'cancelled' }, [todo, { id: 'x', name: 'Cancelled', category: 'done', color: '#000', position: 1 }])).toBe(false);
    expect(hiddenFromBoard({ status: 'todo' }, [todo])).toBe(false);
    expect(hiddenFromBoard({ status: null }, [todo])).toBe(false);
  });

  it('keeps a proposal off the board until it is accepted (PM round, 03.12.2026)', () => {
    const stamp = (state: 'proposed' | 'approved' | 'rejected') => ({ state });
    expect(hiddenFromBoard({ status: null, tags: ['proposal'], approval: stamp('proposed') }, [todo])).toBe(true);
    expect(hiddenFromBoard({ status: null, tags: ['proposal'], approval: null }, [todo])).toBe(true);
    expect(hiddenFromBoard({ status: null, tags: ['Proposal'], approval: stamp('rejected') }, [todo])).toBe(true);
    // Accepted: a ticket like any other.
    expect(hiddenFromBoard({ status: 'todo', tags: ['proposal'], approval: stamp('approved') }, [todo])).toBe(false);
    // A proposed stamp without the tag is an ordinary ticket waiting for approval — it stays.
    expect(hiddenFromBoard({ status: null, tags: [], approval: stamp('proposed') }, [todo])).toBe(false);
  });
});

describe('sameFilesWaits — the card says what a held ticket waits for', () => {
  const workflow: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 },
    { id: 'doing', name: 'Doing', category: 'in_progress', color: '#000', position: 1 },
    { id: 'done', name: 'Done', category: 'done', color: '#000', position: 2 },
  ];
  const approval = { state: 'approved' };
  const node = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], scopes: [], approval, claimedBySession: null, blockedReason: null, priority: null, ...extra }) as unknown as Node;
  const nodes = [
    node('root', { parentId: null, childrenIds: ['a', 'b', 'c'], approval: null }),
    node('a', { text: 'Wiki sorting', status: 'doing', claimedBySession: 'w1', scopes: ['packages/mindmap/src/DocsView.tsx'] }),
    node('b', { text: 'Wiki setup', scopes: ['packages/mindmap/src/DocsView.tsx'] }),
    node('c', { text: 'View as', scopes: ['packages/server/src/services/viewAs.ts'] }),
  ];

  it('marks a ready ticket on the same files as work in flight, and nothing with the map setting off', () => {
    expect(Object.fromEntries(sameFilesWaits(nodes, workflow, true))).toEqual({
      b: 'Waits for "Wiki sorting": same files (packages/mindmap/src/DocsView.tsx)',
    });
    expect(sameFilesWaits(nodes, workflow, false).size).toBe(0);
  });

  it('a "Same files" card, after Later and a person', () => {
    const n = node('x');
    expect(cardBlockState(n, null, false, (id) => id, null, null, false, 'Waits for "a"')).toEqual({ kind: 'files', detail: 'Waits for "a"' });
    expect(cardBlockState(n, null, false, (id) => id, null, 'Later', false, 'Waits for "a"')?.kind).toBe('later');
    expect(cardBlockState(n, null, false, (id) => id, 'Needs a person', null, false, 'Waits for "a"')?.kind).toBe('human');
  });
});

describe('outsideGate — open tickets the fleet will not take', () => {
  const workflow: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 },
    { id: 'doing', name: 'Doing', category: 'in_progress', color: '#000', position: 1 },
    { id: 'done', name: 'Done', category: 'done', color: '#000', position: 2 },
  ];
  const node = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], versionId: null, ...extra }) as unknown as Node;
  const nodes = [
    node('root', { parentId: null, childrenIds: ['v1', 'v3', 'none', 'bug', 'epic', 'running', 'unset'] }),
    node('v1', { versionId: 'V1' }),
    node('v3', { versionId: 'V3' }),
    node('none'),
    node('bug', { tags: ['bug'] }),
    node('epic', { versionId: 'V3', childrenIds: ['underEpic'] }),
    node('underEpic', { parentId: 'epic' }),
    node('running', { versionId: 'V3', status: 'doing' }),
    node('unset', { versionId: 'V3', status: null }),
  ];
  const name = (id: string) => ({ V1: 'V1', V3: 'V3' })[id] ?? null;

  it('marks todo and no-status leaves outside the gate, with the version they are in', () => {
    const later = outsideGate(nodes, ['type:bug|version:V1'], workflow, name);
    expect(Object.fromEntries(later)).toEqual({
      v3: 'Later — the fleet takes bugs, V1; this ticket is V3',
      none: 'Later — the fleet takes bugs, V1; this ticket is in no version',
      underEpic: 'Later — the fleet takes bugs, V1; this ticket is V3',
      unset: 'Later — the fleet takes bugs, V1; this ticket is V3',
    });
  });

  it('an empty gate fences nothing; Later is the weakest state on a card', () => {
    expect(outsideGate(nodes, [], workflow).size).toBe(0);
    const n = node('x');
    expect(cardBlockState(n, null, false, (id) => id, null, 'Later')).toEqual({ kind: 'later', detail: 'Later' });
    expect(cardBlockState(n, null, false, (id) => id, 'Needs a person', 'Later')?.kind).toBe('human');
    expect(cardBlockState(n, { manual: false, predecessorIds: ['a'] }, false, (id) => id, null, 'Later')?.kind).toBe('waiting');
    expect(cardBlockState(n, null, true, (id) => id, null, 'Later')).toBeNull();
  });
});

describe('durationLabels — took / planned', () => {
  const t0 = '2026-10-20T10:00:00.000Z';
  const plus = (min: number) => new Date(Date.parse(t0) + min * 60_000).toISOString();

  it('a done ticket shows what it took and what was planned', () => {
    expect(durationLabels({ startedAt: t0, completedAt: plus(70), expectedDoneAt: plus(45) }))
      .toEqual({ took: 'took 1h 10m', planned: 'planned 45m', over: true });
    expect(durationLabels({ startedAt: t0, completedAt: plus(30), expectedDoneAt: plus(45) }).over).toBe(false);
  });

  it('an in-progress ticket shows only the plan', () => {
    expect(durationLabels({ startedAt: t0, completedAt: null, expectedDoneAt: plus(120) }))
      .toEqual({ took: null, planned: 'planned 2h', over: false });
  });

  it('is empty without a start, and ignores an ETA before the start', () => {
    expect(durationLabels({ startedAt: null, completedAt: plus(5), expectedDoneAt: plus(5) }))
      .toEqual({ took: null, planned: null, over: false });
    expect(durationLabels({ startedAt: t0, completedAt: null, expectedDoneAt: plus(-5) }).planned).toBeNull();
  });

  it('formats spans compactly', () => {
    expect(formatSpan(0)).toBe('1m');
    expect(formatSpan(59)).toBe('59m');
    expect(formatSpan(180)).toBe('3h');
    expect(formatSpan(60 * 52)).toBe('2d 4h');
  });
});

describe('etaLabel', () => {
  const now = new Date(2026, 9, 20, 12, 0); // local time — the label is local
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi).toISOString();

  it('is the clock time today, with the date on another day', () => {
    expect(etaLabel(at(2026, 9, 20, 15, 40), now)).toMatchObject({ short: 'ETA 15:40', overdue: false });
    expect(etaLabel(at(2026, 9, 22, 9, 5), now)?.short).toBe('ETA Oct 22, 09:05');
  });

  it('reads overdue once past, by how much', () => {
    expect(etaLabel(at(2026, 9, 20, 11, 50), now)).toMatchObject({ short: 'overdue 10m', overdue: true });
    expect(etaLabel(at(2026, 9, 20, 9, 30), now)?.short).toBe('overdue 2h');
    expect(etaLabel(at(2026, 9, 17, 12, 0), now)?.short).toBe('overdue 3d');
  });

  it('carries the exact time for the hover title', () => {
    expect(etaLabel(at(2026, 9, 20, 15, 40), now)?.full).toMatch(/^ETA Oct 20, 2026/);
  });

  it('is null without an ETA', () => {
    expect(etaLabel(null, now)).toBeNull();
    expect(etaLabel('garbage', now)).toBeNull();
  });
});

describe('startedLabel', () => {
  const now = new Date('2026-10-18T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const short = (iso: string | null) => startedLabel(iso, now)?.short;

  it('is relative while recent', () => {
    expect(short(ago(20_000))).toBe('started just now');
    expect(short(ago(25 * 60_000))).toBe('started 25m ago');
    expect(short(ago(3 * 3_600_000))).toBe('started 3h ago');
    expect(short(ago(5 * 86_400_000))).toBe('started 5d ago');
  });

  it('is a date once older than two weeks', () => {
    expect(short(ago(20 * 86_400_000))).toMatch(/^started Sep 2[78]$/);
  });

  it('carries the exact time for the hover title', () => {
    expect(startedLabel(ago(3 * 3_600_000), now)?.full).toMatch(/^Started Oct 18, 2026/);
  });

  it('is null without a start on record', () => {
    expect(startedLabel(null, now)).toBeNull();
    expect(startedLabel('garbage', now)).toBeNull();
  });
});

describe('kanbanColumnId', () => {
  const workflow: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#94a3b8', position: 0 },
    { id: 'wip', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
    { id: 'shipped', name: 'Done', category: 'done', color: '#10b981', position: 2 },
  ];

  it('matches a status by id or by name, case-insensitively', () => {
    expect(kanbanColumnId({ status: 'wip', percentComplete: 0 }, workflow)).toBe('wip');
    expect(kanbanColumnId({ status: 'in progress', percentComplete: 0 }, workflow)).toBe('wip');
  });

  it('puts a no-status leaf at 100 % in the done column, not under no status', () => {
    expect(kanbanColumnId({ status: null, percentComplete: 100 }, workflow)).toBe('shipped');
    expect(kanbanColumnId({ status: 'unknown', percentComplete: 100 }, workflow)).toBe('shipped');
  });

  it('leaves an unfinished no-status leaf under no status', () => {
    expect(kanbanColumnId({ status: null, percentComplete: 99 }, workflow)).toBeNull();
    expect(kanbanColumnId({ status: null, percentComplete: null }, workflow)).toBeNull();
  });

  it('keeps an explicit status even at 100 %, so a card dragged out of Done stays put', () => {
    expect(kanbanColumnId({ status: 'todo', percentComplete: 100 }, workflow)).toBe('todo');
  });

  it('falls back to no status when the workflow has no done column', () => {
    expect(kanbanColumnId({ status: null, percentComplete: 100 }, workflow.slice(0, 2))).toBeNull();
  });
});

// Friday 10 Oct 2026, 15:00 local.
const NOW = new Date(2026, 9, 10, 15, 0, 0);
const local = (d: number, h = 12) => new Date(2026, 9, d, h, 0, 0).toISOString();

describe('groupDone', () => {
  it('week starts Monday 00:00 local; Sunday belongs to the week before', () => {
    const { todayStart, weekStart } = doneGroupBounds(NOW);
    expect(new Date(todayStart)).toEqual(new Date(2026, 9, 10));
    expect(new Date(weekStart)).toEqual(new Date(2026, 9, 5)); // Monday
    expect(new Date(doneGroupBounds(new Date(2026, 9, 11, 9)).weekStart)).toEqual(new Date(2026, 9, 5)); // Sunday
  });

  it('Today / This week / Earlier, newest first; no completion time → Earlier', () => {
    const items = [
      { id: 'mon', at: local(5) },
      { id: 'today-am', at: local(10, 8) },
      { id: 'lastweek', at: local(3) },
      { id: 'today-pm', at: local(10, 14) },
      { id: 'imported', at: null },
      { id: 'wed', at: local(7) },
    ];
    const g = groupDone(items, (i) => i.at, NOW);
    expect(g.map((x) => [x.key, x.items.map((i) => i.id)])).toEqual([
      ['today', ['today-pm', 'today-am']],
      ['week', ['wed', 'mon']],
      ['earlier', ['lastweek', 'imported']],
    ]);
  });
});

describe('groupByPriority — the no-status column', () => {
  const card = (id: string, priority: string | null) => ({ id, priority });

  it('groups P0→P3 then unprioritised, keeps card order, drops empty groups', () => {
    const g = groupByPriority(
      [card('a', 'P2'), card('b', 'P1'), card('c', null), card('d', 'P1'), card('e', 'P3')],
      (c) => c.priority,
    );
    expect(g.map((x) => [x.key, x.items.map((i) => i.id)])).toEqual([
      ['P1', ['b', 'd']],
      ['P2', ['a']],
      ['P3', ['e']],
      ['none', ['c']],
    ]);
  });

  it('opens P0/P1 only; an unknown priority counts as none', () => {
    const g = groupByPriority([card('a', 'P0'), card('b', 'P2'), card('c', 'urgent')], (c) => c.priority);
    expect(g.map((x) => [x.key, x.defaultOpen])).toEqual([
      ['P0', true],
      ['P2', false],
      ['none', false],
    ]);
  });
});

describe('cardBlockState — the Blocked panel\'s rule', () => {
  const n = (p: Partial<{ status: string | null; blockedReason: string | null; tags: string[] }>) => ({
    status: 'in_progress', blockedReason: null, tags: [], ...p,
  });
  const title = (id: string) => ({ a1: 'Appliance #1' } as Record<string, string>)[id] ?? id;
  const none = { manual: false, predecessorIds: [] };

  it('manual: a reason, the fleet\'s blocked tag, or a "blocked" status', () => {
    expect(cardBlockState(n({ blockedReason: 'waiting on legal' }), { manual: true, predecessorIds: [] }, false, title))
      .toEqual({ kind: 'blocked', detail: 'Blocked: waiting on legal' });
    expect(cardBlockState(n({ tags: ['blocked'] }), none, false, title)?.kind).toBe('blocked');
    expect(cardBlockState(n({ status: 'Blocked' }), none, false, title)?.kind).toBe('blocked');
  });
  it('waiting: an unfinished finish-to-start predecessor, named', () => {
    expect(cardBlockState(n({}), { manual: false, predecessorIds: ['a1'] }, false, title))
      .toEqual({ kind: 'waiting', detail: 'Waiting on: Appliance #1' });
  });
  it('nothing otherwise; done work never', () => {
    expect(cardBlockState(n({}), none, false, title)).toBeNull();
    expect(cardBlockState(n({ blockedReason: 'stale' }), { manual: true, predecessorIds: ['a1'] }, true, title)).toBeNull();
  });
  it('human: a person hold beats a dependency wait, a manual block beats both', () => {
    const hold = 'Needs a person: tagged needs-human';
    expect(cardBlockState(n({}), { manual: false, predecessorIds: ['a1'] }, false, title, hold))
      .toEqual({ kind: 'human', detail: hold });
    expect(cardBlockState(n({ blockedReason: 'legal' }), { manual: true, predecessorIds: [] }, false, title, hold)?.kind)
      .toBe('blocked');
    expect(cardBlockState(n({}), none, true, title, hold)).toBeNull();
  });
});

describe('personHolds', () => {
  const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-10-28T00:00:00.000Z' } as const;
  const workflow: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 },
    { id: 'done', name: 'Done', category: 'done', color: '#000', position: 1 },
  ];
  const node = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], blockedReason: null, approval: APPROVED, ...extra }) as unknown as Node;

  it('a proposed or rejected stamp, on the ticket or an open parent; not a node without a stamp (#492)', () => {
    const holds = personHolds(
      [
        node('root', { parentId: null, approval: null }),
        node('prop', { approval: { ...APPROVED, state: 'proposed' } }),
        node('rej', { approval: { ...APPROVED, state: 'rejected' } }),
        node('stub', { approval: null }),
        node('epic', { text: 'Follow-ups', approval: { ...APPROVED, state: 'proposed' } }),
        node('under', { parentId: 'epic' }),
      ],
      workflow,
    );
    expect(Object.fromEntries(holds)).toEqual({
      prop: 'Needs a person: waits for approval',
      rej: 'Rejected: the fleet will not run it',
      epic: 'Needs a person: waits for approval',
      under: 'Needs a person: parent "Follow-ups" is proposed — waits for approval',
    });
  });

  it('a person\'s step that cannot be done yet is not "Needs you": Waiting on its predecessor, Later before its start date', () => {
    const fs = (targetNodeId: string) => [{ targetNodeId, type: 'FS', lag: 0 }];
    const now = new Date('2026-12-01T12:00:00Z');
    const nodes = [
      node('root', { parentId: null }),
      node('build', { percentComplete: 40 }),
      node('built', { status: 'done', percentComplete: 100 }),
      node('review', { tags: ['needs-human'], dependencies: fs('build') }),
      node('review-built', { tags: ['needs-human'], dependencies: fs('built') }),
      node('pilot', { tags: ['needs-human'], startDate: '2099-01-15' }),
    ];
    const holds = personHolds(nodes, workflow, now);
    expect([...holds.keys()].sort()).toEqual(['review-built']);
    const title = (id: string) => id;
    expect(cardBlockState(nodes[3], { manual: false, predecessorIds: ['build'] }, false, title, holds.get('review') ?? null)).toEqual({ kind: 'waiting', detail: 'Waiting on: build' });
    expect(cardBlockState(nodes[5], { manual: false, predecessorIds: [] }, false, title, holds.get('pilot') ?? null)).toEqual({ kind: 'later', detail: "A person's step, due from 2099-01-15" });
  });

  it('"Needs you" leaves out a step waiting for any dependency type, or for another map\'s open ticket (Delegate 2/3)', () => {
    const dep = (targetNodeId: string, type: string) => [{ targetNodeId, type, lag: 0 }];
    const nodes = [
      node('root', { parentId: null }),
      node('build', { percentComplete: 40 }),
      node('ss', { tags: ['needs-human'], dependencies: dep('build', 'SS') }),
      node('cross', { tags: ['needs-human'], dependencies: dep('x-open', 'FS') }),
      node('cross-done', { tags: ['needs-human'], dependencies: dep('x-done', 'FF') }),
    ];
    const foreign = [
      { id: 'x-open', mapId: 'm2', mapName: 'Lab', text: 'Lab sign-off', done: false },
      { id: 'x-done', mapId: 'm2', mapName: 'Lab', text: 'Old check', done: true },
    ];
    expect([...personHolds(nodes, workflow, new Date(), foreign).keys()]).toEqual(['cross-done']);
    // Without the map read's foreign predecessors, another map's ticket is not known to wait.
    expect([...personHolds(nodes, workflow, new Date()).keys()].sort()).toEqual(['cross', 'cross-done']);
  });

  it('a parent person\'s step with an open predecessor of its own: no "Needs you", but Waiting on it (parentStepWaitsOn)', () => {
    const fs = (targetNodeId: string) => [{ targetNodeId, type: 'FS', lag: 0 }];
    const nodes = [
      node('root', { parentId: null }),
      node('build', { percentComplete: 40 }),
      node('built', { status: 'done', percentComplete: 100 }),
      node('review', { tags: ['needs-human'], childrenIds: ['r1'], dependencies: fs('build') }),
      node('r1', { parentId: 'review' }),
      node('review-built', { tags: ['needs-human'], childrenIds: ['r2'], dependencies: fs('built') }),
      node('r2', { parentId: 'review-built' }),
      node('plain', { childrenIds: ['p1'], dependencies: fs('build') }),
      node('p1', { parentId: 'plain' }),
    ];
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    expect(personHolds(nodes, workflow).has('review')).toBe(false);
    expect(parentStepWaitsOn(nodes[3], nodeMap, workflow)).toEqual(['build']);
    // Its predecessor done: nothing to wait on (and "Needs you" again).
    expect(parentStepWaitsOn(nodes[5], nodeMap, workflow)).toEqual([]);
    expect(personHolds(nodes, workflow).has('review-built')).toBe(true);
    // Not a person's step, or a leaf (computeIsBlocked has those): left alone.
    expect(parentStepWaitsOn(nodes[7], nodeMap, workflow)).toEqual([]);
    expect(parentStepWaitsOn(node('leaf', { tags: ['needs-human'], dependencies: fs('build') }), nodeMap, workflow)).toEqual([]);
  });

  it('the not-due rule leaves a park and an approval hold alone', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const holds = personHolds(
      [
        node('root', { parentId: null }),
        node('parked', { parked: true, startDate: '2099-01-15' }),
        node('proposed-step', { tags: ['needs-human'], startDate: '2099-01-15', approval: { ...APPROVED, state: 'proposed' } }),
      ],
      workflow,
      now,
    );
    expect(Object.fromEntries(holds)).toEqual({
      parked: 'Needs a person: tagged parked',
      'proposed-step': 'Needs a person: tagged needs-human',
    });
  });

  it('skip tags on the ticket or an open parent; not epics, not plain blockers, not under a done parent', () => {
    const holds = personHolds(
      [
        node('root', { parentId: null }),
        node('tagged', { tags: ['Needs-Human'] }),
        node('skip', { tags: ['kira-skip'] }),
        node('epic', { text: 'Epic: billing' }),
        node('blocker', { blockedReason: 'waiting on legal' }),
        node('decide', { text: 'Decide pricing', blockedReason: 'which tier?' }),
        node('underDecide', { parentId: 'decide' }),
        node('humanParent', { text: 'Contracts', tags: ['needs-human'] }),
        node('underHuman', { parentId: 'humanParent' }),
        node('doneParent', { status: 'done', tags: ['needs-human'] }),
        node('underDone', { parentId: 'doneParent' }),
        node('free'),
      ],
      workflow,
    );
    expect(Object.fromEntries(holds)).toEqual({
      tagged: 'Needs a person: tagged Needs-Human',
      skip: 'Needs a person: tagged kira-skip',
      underDecide: 'Needs a person: parent "Decide pricing" is blocked: which tier?',
      humanParent: 'Needs a person: tagged needs-human',
      underHuman: 'Needs a person: parent "Contracts" is tagged needs-human',
      doneParent: 'Needs a person: tagged needs-human',
    });
  });
});

describe('session-held cards (`session` tag)', () => {
  const workflow: StatusDef[] = [{ id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 }];
  const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-11-30T00:00:00.000Z' } as const;
  const node = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], blockedReason: null, approval: APPROVED, ...extra }) as unknown as Node;

  it('not a person hold — on the ticket or under a session-tagged parent', () => {
    const holds = personHolds(
      [node('root', { parentId: null }), node('own', { tags: ['session'] }), node('epic', { tags: ['session'] }), node('sub', { parentId: 'epic' })],
      workflow,
    );
    expect(holds.size).toBe(0);
  });

  it('the card says Session, not Needs you; a manual blocker still wins', () => {
    const card = { status: 'todo', blockedReason: null, tags: ['Session'] };
    expect(cardBlockState(card, null, false, (id) => id)?.kind).toBe('session');
    expect(cardBlockState({ ...card, blockedReason: 'legal' }, null, false, (id) => id)?.kind).toBe('blocked');
    expect(cardBlockState(card, null, true, (id) => id)).toBeNull();
  });
});

describe('cards handed back to the fleet', () => {
  it('fleet-fix / fleet-check show "Fleet", ahead of the blocker they carry', () => {
    const blocked = { status: 'in_progress', blockedReason: 'Fleet worker x: the agent exited with 3.', tags: [] as string[] };
    expect(cardBlockState(blocked, null, false, (id) => id)?.kind).toBe('blocked');
    const check = cardBlockState({ ...blocked, tags: ['fleet-check'] }, null, false, (id) => id);
    expect(check?.kind).toBe('fleet');
    expect(check?.detail).toContain('the agent exited with 3.');
    expect(cardBlockState({ status: 'in_progress', blockedReason: null, tags: ['fleet-fix'] }, null, false, (id) => id)?.kind).toBe('fleet');
    expect(cardBlockState({ ...blocked, tags: ['fleet-check'] }, null, true, (id) => id)).toBeNull();
  });
});

describe('nodeWaits — what the detail view puts on top (#610)', () => {
  const APPROVED = { state: 'approved', merge: 'auto', by: null, at: '2026-10-28T00:00:00.000Z' } as const;
  const workflow: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '#000', position: 0 },
    { id: 'blocked', name: 'Blocked', category: 'todo', color: '#000', position: 1 },
    { id: 'done', name: 'Done', category: 'done', color: '#000', position: 2 },
  ];
  const node = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: id, parentId: 'root', childrenIds: [], status: 'todo', tags: [], blockedReason: null, approval: APPROVED, description: 'A brief', externalLinks: [], ...extra }) as unknown as Node;
  const root = node('root', { parentId: null, approval: null });
  const waits = (n: Node, more: Node[] = []) => nodeWaits(n, [root, n, ...more], workflow);

  it('nothing waiting: no section', () => {
    expect(nothingWaits(waits(node('ok')))).toBe(true);
  });

  it('a proposed stamp → approval, not also "other"', () => {
    const w = waits(node('p', { approval: { ...APPROVED, state: 'proposed' } }));
    expect(w).toEqual({ approval: true, blocked: null, brief: false, other: null });
  });

  it('a blocker reason, the blocked tag or a blocked status → blocked, with the reason', () => {
    expect(waits(node('b', { blockedReason: '  Needs a token ' })).blocked).toBe('Needs a token');
    expect(waits(node('t', { tags: ['blocked'] })).blocked).toBe('');
    expect(waits(node('s', { status: 'blocked' })).blocked).toBe('');
  });

  it('no brief → brief; only once the description is loaded', () => {
    expect(waits(node('n', { description: null })).brief).toBe(true);
    expect(waits(node('n', { description: undefined })).brief).toBe(false);
  });

  it('a skip tag or a parent\'s hold → other, with the parent that carries it', () => {
    expect(waits(node('h', { tags: ['needs-human'] })).other).toEqual({ detail: 'Needs a person: tagged needs-human', heldBy: null });
    const epic = node('epic', { text: 'Follow-ups', blockedReason: 'Waiting on Dan', childrenIds: ['under'] });
    const under = node('under', { parentId: 'epic' });
    expect(nodeWaits(under, [root, epic, under], workflow).other).toEqual({
      detail: 'Needs a person: parent "Follow-ups" is blocked: Waiting on Dan',
      heldBy: { id: 'epic', text: 'Follow-ups' },
    });
  });

  it('done work and a ticket the fleet has back wait on nobody', () => {
    expect(nothingWaits(waits(node('d', { status: 'done', blockedReason: 'x', approval: { ...APPROVED, state: 'proposed' } })))).toBe(true);
    expect(nothingWaits(waits(node('f', { tags: ['fleet-check'], blockedReason: 'x' })))).toBe(true);
  });
});
