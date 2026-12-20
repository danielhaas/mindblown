import { describe, it, expect } from 'vitest';
import type { Node, ComputedNodeValues } from '@mindblown/core';
import type { ReleaseForecastRow } from '../api.js';
import type { ChangeEventLite } from '../landing.js';
import {
  nextRelease,
  openReleases,
  releaseVerdict,
  weeklyDelta,
  threats,
  recentlyDone,
  scopeGrowth,
  groupBlockers,
  sprintHealth,
  triagePipelineState,
  humaniseTriageCause,
  escalations,
  collapseDuplicates,
  leavesOf,
  inVersion,
  paceRate,
  calendarAtPace,
  liveStalled,
  firstSentence,
  finishLineRelease,
  finishLineText,
} from '../landing.js';

const TODAY = new Date('2026-08-26T09:00:00Z');

function row(p: Partial<ReleaseForecastRow>): ReleaseForecastRow {
  return {
    versionId: 'v', versionName: 'V1.5', versionStatus: 'active', sortOrder: 1,
    targetDate: '2026-09-28', leaves: 100, noEstimateLeaves: 0, totalEffort: 100, remainingEffort: 40,
    remainingTickets: 40, effectiveStartDate: null, plannedFinishDate: '2026-09-14',
    velocityAdjustedFinishDate: '2026-09-25', ticketModelFinishDate: null, unestimatedOpenLeaves: 0,
    confidence: { level: 'agree', divergenceDays: 0, unestimatedOpenLeaves: 0, note: '' },
    slipPlannedDays: null, slipVelocityDays: null, slipTicketDays: null,
    plannedFinishDeltaDays7d: null, velocityFinishDeltaDays7d: null,
    ...p,
  };
}

let seq = 0;
function node(p: Partial<Node>): Node {
  seq += 1;
  return {
    id: p.id ?? `n${seq}`, mapId: 'm', parentId: null, text: `node ${seq}`, description: null,
    effortEstimate: null, actualEffort: null, percentComplete: null, status: null, blockedReason: null,
    assigneeIds: [], priority: null, dueDate: null, startDate: null, tags: [], dependencies: [],
    versionId: null, milestoneId: null, cycleId: null, phaseId: null, completedAt: null,
    claimedBySession: null, claimedAt: null, updatedAt: '2026-08-25T00:00:00Z', createdAt: '2026-08-01T00:00:00Z',
    ...p,
  } as unknown as Node;
}

const cat = (n: Node): 'todo' | 'in_progress' | 'done' =>
  n.status === 'done' ? 'done' : n.status === 'in_progress' ? 'in_progress' : 'todo';

function computedFor(nodes: Record<string, Node>, blocked: string[] = [], deps: string[] = []): Map<string, ComputedNodeValues> {
  const m = new Map<string, ComputedNodeValues>();
  for (const id of Object.keys(nodes)) {
    m.set(id, {
      computedEffort: 0, computedProgress: 0, healthSignal: 'on_track',
      isBlocked: blocked.includes(id) || deps.includes(id),
      blockedBy: { manual: blocked.includes(id), predecessorIds: deps.includes(id) ? ['x'] : [], blockedDescendantCount: 0 },
    } as ComputedNodeValues);
  }
  return m;
}

function byId(list: Node[]): Record<string, Node> {
  return Object.fromEntries(list.map((n) => [n.id, n]));
}

describe('nextRelease', () => {
  it('surfaces an overdue, still-open version before the next dated one (#325)', () => {
    const rows = [row({ versionId: 'mvp', versionName: 'MVP', targetDate: '2026-08-11', remainingTickets: 5 }), row({})];
    expect(nextRelease(rows, TODAY)?.versionId).toBe('mvp');
  });
  it('openReleases lists overdue first, then upcoming, then undated — so V1.5 is not hidden behind MVP', () => {
    const rows = [
      row({ versionId: 'v2', versionName: 'V2', targetDate: null, sortOrder: 3 }),
      row({}),
      row({ versionId: 'mvp', versionName: 'MVP', targetDate: '2026-08-11', remainingTickets: 4 }),
    ];
    expect(openReleases(rows, TODAY).map((r) => r.versionId)).toEqual(['mvp', 'v', 'v2']);
  });
  it('skips released versions and empty overdue ones', () => {
    const rows = [
      row({ versionId: 'r', versionStatus: 'released', targetDate: '2026-08-01' }),
      row({ versionId: 'mvp', targetDate: '2026-08-11', remainingTickets: 0 }),
      row({}),
    ];
    expect(nextRelease(rows, TODAY)?.versionId).toBe('v');
  });
});

describe('releaseVerdict', () => {
  const ev = (state: 'not_measurable' | 'stalled', note = 'Stalled — x') => ({
    state, ownCompletions: 0, ownCompletionsEver: 0, lastCompletion: null, required: 10, windowDays: 56, note,
  });
  it('a release that has not started gets no verdict, even with a late projection (#343)', () => {
    const v = releaseVerdict(row({ velocityAdjustedFinishDate: '2026-12-25', evidence: ev('not_measurable') }), TODAY);
    expect(v.level).toBe('unknown');
    expect(v.headline).toContain('not started yet');
    expect(v.reasons[0]).toContain("map's pace");
  });
  it('a stalled release keeps its verdict and says why', () => {
    const v = releaseVerdict(row({ velocityAdjustedFinishDate: '2026-12-25', evidence: ev('stalled', 'Stalled — target passed') }), TODAY);
    expect(v.level).toBe('behind');
    expect(v.reasons).toContain('Stalled — target passed');
  });
  it('a stalled release is at risk even when its projections agree and fit the target', () => {
    expect(releaseVerdict(row({ evidence: ev('stalled') }), TODAY).level).toBe('at_risk');
  });
  it('is on track when forecast <= target and the models agree', () => {
    expect(releaseVerdict(row({}), TODAY).level).toBe('on_track');
  });
  it('is behind when the velocity forecast passes the target, with the slip in days', () => {
    const v = releaseVerdict(row({ velocityAdjustedFinishDate: '2026-12-25' }), TODAY);
    expect(v.level).toBe('behind');
    expect(v.reasons[0]).toMatch(/88 days after/);
  });
  it('is at risk when a quarter of open tasks are unestimated (Thomas: "114 of 140")', () => {
    const v = releaseVerdict(row({ remainingTickets: 140, unestimatedOpenLeaves: 114, confidence: { level: 'unmeasured', divergenceDays: null, unestimatedOpenLeaves: 114, note: '' } }), TODAY);
    expect(v.level).toBe('at_risk');
    expect(v.reasons.join(' ')).toMatch(/114 of 140/);
  });
  it('names a target in the past as the first reason', () => {
    const v = releaseVerdict(row({ targetDate: '2026-08-11', velocityAdjustedFinishDate: '2026-09-25' }), TODAY);
    expect(v.level).toBe('behind');
    expect(v.reasons.some((r) => /15 days gone/.test(r))).toBe(true);
  });
  it('reports unknown without a target or forecast', () => {
    expect(releaseVerdict(row({ targetDate: null }), TODAY).level).toBe('unknown');
  });
});

describe('weeklyDelta', () => {
  it('reads the 7-day trend in words', () => {
    expect(weeklyDelta(row({ velocityFinishDeltaDays7d: 3 }))).toBe('slipped 3 days since last week');
    expect(weeklyDelta(row({ velocityFinishDeltaDays7d: -2 }))).toBe('pulled in 2 days since last week');
    expect(weeklyDelta(row({}))).toBeNull();
  });
});

describe('threats', () => {
  it('lists big blocked-but-counted work and unestimated bulk', () => {
    const parent = node({ id: 'p', versionId: 'v' });
    const big = node({ id: 'big', parentId: 'p', effortEstimate: 15, blockedReason: 'deferred to V1.5 follow-up' });
    const p0 = node({ id: 'p0', parentId: 'p', priority: 'P0', effortEstimate: 1 });
    const un = [1, 2, 3].map((i) => node({ id: `u${i}`, parentId: 'p' }));
    const nodes = byId([parent, big, p0, ...un]);
    const t = threats(nodes, computedFor(nodes, ['big']), cat, 'v');
    expect(t.map((x) => x.nodeId)).toContain('big');
    expect(t.some((x) => /3 of 5 open tasks have no estimate/.test(x.text))).toBe(true);
  });
  it('only reports "no owner" on maps that assign work at all (Round 2: false alarm on Fulcrum)', () => {
    const parent = node({ id: 'p', versionId: 'v' });
    const p0 = node({ id: 'p0', parentId: 'p', priority: 'P0', effortEstimate: 1 });
    const unused = byId([parent, p0]);
    expect(threats(unused, computedFor(unused), cat, 'v').some((x) => /no owner/.test(x.text))).toBe(false);

    const owned = [1, 2, 3].map((i) => node({ id: `o${i}`, parentId: 'p', assigneeIds: ['u1'], effortEstimate: 1 }));
    const inUse = byId([parent, p0, ...owned]);
    expect(threats(inUse, computedFor(inUse), cat, 'v').some((x) => /1 high-priority tasks have no owner/.test(x.text))).toBe(true);
  });
  it('ignores leaves outside the version', () => {
    const other = node({ id: 'o', versionId: 'w', priority: 'P0' });
    const nodes = byId([other]);
    expect(threats(nodes, computedFor(nodes), cat, 'v')).toEqual([]);
  });
  it('treats a 100 % leaf with no status as done, like the forecast does (#332)', () => {
    const parent = node({ id: 'p', versionId: 'v' });
    // The seven MVP requirement nodes: percentComplete 100, status never set.
    const finished = [1, 2, 3, 4].map((i) => node({ id: `f${i}`, parentId: 'p', status: null, percentComplete: 100 }));
    const byStatus = node({ id: 's', parentId: 'p', status: 'done', percentComplete: 0 });
    const half = node({ id: 'h', parentId: 'p', status: null, percentComplete: 50 });
    const open = [1, 2, 3].map((i) => node({ id: `o${i}`, parentId: 'p' }));
    const nodes = byId([parent, ...finished, byStatus, half, ...open]);
    const t = threats(nodes, computedFor(nodes), cat, 'v');
    // In scope: h + o1..o3 = 4 open, of which 4 unestimated — never "8 of 9".
    expect(t.map((x) => x.text)).toEqual(['4 of 4 open tasks have no estimate — the finish date is a guess']);
  });
});

describe('recentlyDone', () => {
  it('returns done leaves within the window, newest first, by completedAt only', () => {
    const a = node({ id: 'a', status: 'done', completedAt: '2026-08-20T00:00:00Z' });
    const b = node({ id: 'b', status: 'done', completedAt: '2026-08-24T00:00:00Z' });
    const old = node({ id: 'old', status: 'done', completedAt: '2026-07-01T00:00:00Z' });
    const open = node({ id: 'open', status: 'todo' });
    // re-saved this morning, but finished who-knows-when — must not rank first
    const resaved = node({ id: 'resaved', status: 'done', completedAt: null, updatedAt: '2026-08-26T08:26:00Z' });
    expect(recentlyDone(byId([a, b, old, open, resaved]), cat, 14, TODAY).map((n) => n.id)).toEqual(['b', 'a']);
  });
  it('counts a 100 % leaf with no status as finished when the server stamped completedAt (#332)', () => {
    const pct = node({ id: 'pct', status: null, percentComplete: 100, completedAt: '2026-08-22T00:00:00Z' });
    const half = node({ id: 'half', status: null, percentComplete: 50, completedAt: '2026-08-23T00:00:00Z' });
    expect(recentlyDone(byId([pct, half]), cat, 14, TODAY).map((n) => n.id)).toEqual(['pct']);
  });
});

describe('scopeGrowth', () => {
  it('accounts exactly like the burnup tool: create newValue, leaf delete snapshot, edits in full', () => {
    const g = scopeGrowth(
      [
        { eventType: 'node.created', fieldName: null, oldValue: null, newValue: { effortEstimate: 8 }, nodeId: 'a', createdAt: '' },
        { eventType: 'node.deleted', fieldName: null, oldValue: { text: 'x', effortEstimate: 3, isLeaf: true }, newValue: null, nodeId: 'b', createdAt: '' },
        // non-leaf delete: no snapshot effort counted (same as burnup)
        { eventType: 'node.deleted', fieldName: null, oldValue: { text: 'p', effortEstimate: 9, isLeaf: false }, newValue: null, nodeId: 'bp', createdAt: '' },
        { eventType: 'node.field_changed', fieldName: 'effortEstimate', oldValue: 2, newValue: 5, nodeId: 'c', createdAt: '' },
        { eventType: 'node.field_changed', fieldName: 'effortEstimate', oldValue: 4, newValue: 1, nodeId: 'f', createdAt: '' },
        { eventType: 'node.field_changed', fieldName: 'versionId', oldValue: null, newValue: 'v', nodeId: 'd', createdAt: '' },
        { eventType: 'node.field_changed', fieldName: 'versionId', oldValue: 'v', newValue: 'w', nodeId: 'e', createdAt: '' },
      ],
      'v',
    );
    expect(g).toEqual({
      created: 1, deleted: 2, effortAdded: 11, effortRemoved: 6, effortDelta: 5,
      promoted: ['d'], promotedByVersion: { v: ['d'], w: ['e'] },
      // no nodes passed → no attribution attempted
      forVersion: null,
      unattributed: { created: 0, deleted: 0, effortAdded: 0, effortRemoved: 0, effortDelta: 0 },
    });
  });

  it('attributes each event to the inherited release of its node; the rest lands in "unattributed" (#333)', () => {
    const r1 = node({ id: 'r1', versionId: 'v1' });
    const a = node({ id: 'a', parentId: 'r1' }); // created in the V1 subtree, no own tag
    const r15 = node({ id: 'r15', versionId: 'v15' });
    const c = node({ id: 'c', parentId: 'r15', effortEstimate: 5 }); // estimate raised on a V1.5 node
    const inbox = node({ id: 'inbox' });
    const z = node({ id: 'z', parentId: 'inbox' }); // no version anywhere in the chain
    const nodes = byId([r1, a, r15, c, inbox, z]);
    const ev = (e: Partial<ChangeEventLite>): ChangeEventLite => ({ eventType: '', fieldName: null, oldValue: null, newValue: null, nodeId: null, createdAt: '', ...e });
    const events = [
      ev({ eventType: 'node.created', nodeId: 'a', newValue: { parentId: 'r1', effortEstimate: 8, versionId: null } }),
      // deleted from V1 — the node is gone, the snapshot carries the resolved version
      ev({ eventType: 'node.deleted', nodeId: 'gone1', oldValue: { effortEstimate: 3, isLeaf: true, versionId: 'v1', parentId: 'r1' } }),
      // deleted, older snapshot without versionId — parent still in the tree resolves it
      ev({ eventType: 'node.deleted', nodeId: 'gone2', oldValue: { effortEstimate: 2, isLeaf: true, parentId: 'r1' } }),
      ev({ eventType: 'node.field_changed', fieldName: 'effortEstimate', nodeId: 'c', oldValue: 5, newValue: 9 }),
      // unattributed: node gone and no snapshot; node whose chain has no version
      ev({ eventType: 'node.deleted', nodeId: 'gone3', oldValue: null }),
      ev({ eventType: 'node.field_changed', fieldName: 'effortEstimate', nodeId: 'z', oldValue: 0, newValue: 4 }),
    ];
    const g = scopeGrowth(events, 'v1', nodes);
    expect(g.forVersion).toEqual({ created: 1, deleted: 2, effortAdded: 8, effortRemoved: 5, effortDelta: 3 });
    expect(g.unattributed).toEqual({ created: 0, deleted: 1, effortAdded: 4, effortRemoved: 0, effortDelta: 4 });
    // map-wide unchanged — still what the burnup tool reports
    expect({ created: g.created, deleted: g.deleted, effortAdded: g.effortAdded, effortRemoved: g.effortRemoved, effortDelta: g.effortDelta })
      .toEqual({ created: 1, deleted: 3, effortAdded: 16, effortRemoved: 5, effortDelta: 11 });
    // the V1.5 raise shows up only for V1.5
    expect(scopeGrowth(events, 'v15', nodes).forVersion).toEqual({ created: 0, deleted: 0, effortAdded: 4, effortRemoved: 0, effortDelta: 4 });
    // an explicit version on the create payload beats the current chain
    expect(scopeGrowth([ev({ eventType: 'node.created', nodeId: 'a', newValue: { parentId: 'r1', effortEstimate: 1, versionId: 'v15' } })], 'v15', nodes).forVersion?.created).toBe(1);
    // no focused release → no per-version share, map-wide only
    expect(scopeGrowth(events, null, nodes).forVersion).toBeNull();
  });
});

describe('groupBlockers', () => {
  it('groups by cause vocabulary, not by text — differently worded CI-red reasons merge (#322, Round 2)', () => {
    const ci = [
      node({ id: 'ci1', blockedReason: 'PR #5948 (#5914) is code-complete, Rita-approved; repo-wide CI red blocks merging' }),
      node({ id: 'ci2', blockedReason: '#5819 implementation blocked on PR open, CI red on main since 21.08' }),
      node({ id: 'ci3', blockedReason: 'migration graph fork after #5900 — cannot merge until resolved' }),
      node({ id: 'ci4', blockedReason: 'GitHub Actions not dispatching, token lacks workflow scope' }),
    ];
    const pr = node({ id: 'pr', blockedReason: 'PR #8460 open, awaiting review' });
    const gateDan = node({ id: 'gd', blockedReason: 'GATE 2.4 — needs Dan to answer the Alpine spec question' });
    const gateThomas = node({ id: 'gt', blockedReason: 'Wartet auf Entscheid Thomas (Gate 2.16 wording)' });
    const ext = node({ id: 'ext', blockedReason: 'Pentest by external vendor, no date' });
    const orphan = node({ id: 'orph', status: 'in_progress', blockedReason: 'claim swept off worker while not running, nobody on it' });
    const other = node({ id: 'oth', blockedReason: 'something else entirely' });
    const dep = node({ id: 'dep' });
    const done = node({ id: 'done', status: 'done', blockedReason: 'CI red' });
    const nodes = byId([...ci, pr, gateDan, gateThomas, ext, orphan, other, dep, done]);
    const blocked = ['ci1', 'ci2', 'ci3', 'ci4', 'pr', 'gd', 'gt', 'ext', 'orph', 'oth', 'done'];
    const groups = groupBlockers(nodes, computedFor(nodes, blocked, ['dep']), cat);
    expect(groups.map((g) => [g.kind, g.nodeIds.length])).toEqual([
      ['orphaned_claim', 1],
      ['merge_blocked', 4],
      ['decision', 1],
      ['decision', 1],
      ['pr_open', 1],
      ['external', 1],
      ['dependency', 1],
      ['other', 1],
    ]);
    expect(groups.filter((g) => g.kind === 'decision').map((g) => g.unblocker).sort()).toEqual(['Dan', 'Thomas']);
    // nearest-tagged-ancestor membership (matches the server forecast)
    const p = node({ id: 'p', versionId: 'v' });
    const child = node({ id: 'c', parentId: 'p', versionId: 'w' });
    expect(inVersion(byId([p, child]), child, 'v')).toBe(false);
  });

  it('stalled leaves join as their own group, first; a blocked leaf stays under its cause', () => {
    const s = (nodeId: string) => ({ nodeId, percentComplete: 25, lastChangeAt: '2026-10-18T03:00:00Z', lastRelease: null });
    const dead = node({ id: 'dead', status: 'in_progress', percentComplete: 25 });
    const ci = node({ id: 'ci', blockedReason: 'CI red on main' });
    const nodes = byId([dead, ci]);
    const groups = groupBlockers(nodes, computedFor(nodes, ['ci']), cat, [s('dead'), s('ci')]);
    expect(groups.map((g) => [g.kind, g.nodeIds])).toEqual([
      ['stalled', ['dead']],
      ['merge_blocked', ['ci']],
    ]);
  });
});

describe('liveStalled', () => {
  const workflow = [
    { id: 'todo', name: 'Todo', category: 'todo', color: '', position: 0 },
    { id: 'in_progress', name: 'In Progress', category: 'in_progress', color: '', position: 1 },
    { id: 'done', name: 'Done', category: 'done', color: '', position: 2 },
  ] as const;
  const s = (nodeId: string) => ({ nodeId, percentComplete: 25, lastChangeAt: '2026-10-18T03:00:00Z', lastRelease: null });
  it('drops what the live store has resolved since the fetch: claimed, blocked, done, back to todo, deleted', () => {
    const leaf = (p: Partial<Node>) => node({ childrenIds: [], ...p });
    const nodes = byId([
      leaf({ id: 'still', status: 'in_progress', percentComplete: 25 }),
      leaf({ id: 'claimed', status: 'in_progress', percentComplete: 25, claimedBySession: 'w-1' }),
      leaf({ id: 'parked', status: 'in_progress', percentComplete: 25, blockedReason: 'needs a person' }),
      leaf({ id: 'done', status: 'done', percentComplete: 100 }),
      leaf({ id: 'todo', status: 'todo', percentComplete: 0 }),
    ]);
    const list = ['still', 'claimed', 'parked', 'done', 'todo', 'gone'].map(s);
    expect(liveStalled(list, nodes, [...workflow]).map((x) => x.nodeId)).toEqual(['still']);
  });
});

describe('sprintHealth', () => {
  it('does not count a 100 % leaf as WIP or as open in the sprint, whatever its status says (#332)', () => {
    const cycle = { id: 'c1', mapId: 'm', versionId: null, name: 'S1', startDate: '2026-08-17', endDate: '2026-08-30', status: 'active', sortOrder: 0, createdAt: '', updatedAt: '' } as never;
    const wip = node({ id: 'wip', status: 'in_progress', cycleId: 'c1' });
    const finished = node({ id: 'fin', status: 'in_progress', percentComplete: 100, cycleId: 'c1' });
    const h = sprintHealth(cycle, byId([wip, finished]), cat, null, TODAY);
    expect(h.inProgress).toBe(1);
    expect(h.openInSprint).toBe(1);
  });
  it('flags a sprint that ended while still planned, WIP over limit, stalled work, rollover (#324)', () => {
    const cycle = { id: 'c', mapId: 'm', versionId: null, name: 'V1 fertigstellen', startDate: '2026-08-11', endDate: '2026-08-25', status: 'planned' as const, createdAt: '' };
    const fresh = node({ id: 'f', status: 'in_progress', cycleId: 'c', updatedAt: '2026-08-25T00:00:00Z' });
    const stale = node({ id: 's', status: 'in_progress', cycleId: 'c', updatedAt: '2026-08-01T00:00:00Z' });
    const todo = node({ id: 't', status: 'todo', cycleId: 'c' });
    const finished = node({ id: 'd', status: 'done', cycleId: 'c' });
    const h = sprintHealth(cycle, byId([fresh, stale, todo, finished]), cat, 1, TODAY);
    expect(h.endedButNotClosed).toBe(true);
    expect(h.inProgressInSprint).toBe(2);
    expect(h.doneInSprint).toBe(1);
    expect(h.daysLeft).toBe(-1);
    expect(h.inProgress).toBe(2);
    expect(h.stalled).toBe(1);
    expect(h.openInSprint).toBe(3);
  });
});

describe('triagePipelineState', () => {
  const err = (i: number) => ({ decision: 'uncertain' as const, reason: `triage_error: credit balance too low to access the Anthropic API (#${9000 + i})`, decidedAt: `2026-08-2${i % 5}T10:00:00Z` });
  it('detects N identical errors as a broken pipeline, not N tickets (#320)', () => {
    const s = triagePipelineState([err(1), err(2), err(3), err(4), err(5), err(6)]);
    expect(s.broken).toBe(true);
    expect(s.count).toBe(6);
    expect(s.cause).toMatch(/credit balance too low/);
    expect(s.since).toBe('2026-08-20T10:00:00Z');
  });
  it('reads the API error message out of the JSON envelope, even when truncated (prod 26.08)', () => {
    const full = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"req_1"}';
    expect(humaniseTriageCause(full)).toBe('400 Your credit balance is too low to access the Anthropic API.');
    const cut = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anth';
    expect(humaniseTriageCause(cut)).toBe('400 Your credit balance is too low to access the Anth');
    expect(humaniseTriageCause('plain text cause')).toBe('plain text cause');
    const rows = Array.from({ length: 6 }, (_, i) => ({ decision: 'uncertain' as const, reason: `triage_error: ${full.replace('req_1', `req_${i}`)}`, decidedAt: '2026-08-24T00:00:00Z' }));
    expect(triagePipelineState(rows).cause).toBe('400 Your credit balance is too low to access the Anthropic API.');
  });
  it('only rows that START with the marker count — reasoning quoting it does not (#320 review)', () => {
    const quoting = Array.from({ length: 6 }, () => ({ decision: 'uncertain' as const, reason: 'The issue says "triage_error: credit balance too low" — a duplicate', decidedAt: '2026-08-24T00:00:00Z' }));
    expect(triagePipelineState(quoting)).toMatchObject({ broken: false, stale: false });
  });
  it('quoted model output never becomes the cause', () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ decision: 'uncertain' as const, reason: `triage_error: no parseable JSON (got "I think issue #${i} is about the parser…")`, decidedAt: '2026-08-24T00:00:00Z' }));
    const s = triagePipelineState(rows);
    expect(s.cause).toBe('no parseable JSON');
    expect(s.cause).not.toMatch(/parser/);
  });
  it('a successful decision newer than the newest error = recovered: stale, not broken', () => {
    const ok = { decision: 'place' as const, reason: 'Fits under Parser', decidedAt: '2026-08-25T10:00:00Z' };
    const s = triagePipelineState([err(1), err(2), err(3), err(4), err(5), err(6), ok]);
    expect(s).toMatchObject({ broken: false, stale: true, count: 6 });
  });
  it('count is the rows with the top cause, not all errors', () => {
    const other = (i: number) => ({ decision: 'uncertain' as const, reason: 'triage_error: timeout', decidedAt: `2026-08-2${i}T11:00:00Z` });
    expect(triagePipelineState([err(1), err(2), err(3), err(4), err(5), err(6), other(1), other(2)]).count).toBe(6);
  });
  it('stays quiet below the threshold or for ordinary uncertain rows', () => {
    expect(triagePipelineState([err(1), err(2)]).broken).toBe(false);
    expect(triagePipelineState(Array.from({ length: 10 }, () => ({ decision: 'uncertain' as const, reason: 'could be a feature or a bug', decidedAt: '' }))).broken).toBe(false);
  });
});

describe('escalations + leavesOf', () => {
  it('returns blocked P0/P1 leaves with a reason, P0 first', () => {
    const parent = node({ id: 'p' });
    const p1 = node({ id: 'p1', parentId: 'p', priority: 'P1', blockedReason: 'Gate 2.16 wording' });
    const p0 = node({ id: 'p0', parentId: 'p', priority: 'P0', blockedReason: 'Gate 2.4 spec' });
    const p2 = node({ id: 'p2', parentId: 'p', priority: 'P2', blockedReason: 'x' });
    const nodes = byId([parent, p1, p0, p2]);
    expect(leavesOf(nodes).map((n) => n.id).sort()).toEqual(['p0', 'p1', 'p2']);
    expect(escalations(nodes, computedFor(nodes, ['p1', 'p0', 'p2']), cat).map((n) => n.id)).toEqual(['p0', 'p1']);
  });
});

describe('stakeholder pace vocabulary', () => {
  it('prefers the measured rate, falls back to capacity × focus, null when nothing', () => {
    expect(paceRate({ netEffortPerDay: 6, dailyCapacity: 1, focusFactor: 0.5 })).toEqual({ rate: 6, measured: true });
    expect(paceRate({ netEffortPerDay: null, dailyCapacity: 2, focusFactor: 0.5 })).toEqual({ rate: 1, measured: false });
    expect(paceRate({ dailyCapacity: 0, focusFactor: 1 })).toBeNull();
  });
  it('never prints a planning unit', () => {
    expect(calendarAtPace(15, 6)).toBe('≈ 3 calendar days at the current pace');
    expect(calendarAtPace(1, 1)).toBe('≈ 1 calendar day at the current pace');
    expect(calendarAtPace(0.5, 6)).toBe('under a day at the current pace');
    expect(calendarAtPace(120, 6)).toBe('≈ 3 weeks at the current pace');
    expect(calendarAtPace(15, null)).toBe('');
  });
  it('threats carry the effort separately so the view chooses the vocabulary', () => {
    const parent = node({ id: 'p', versionId: 'v' });
    const big = node({ id: 'big', parentId: 'p', effortEstimate: 15, blockedReason: 'parked' });
    const nodes = byId([parent, big]);
    const t = threats(nodes, computedFor(nodes, ['big']), cat, 'v')[0];
    expect(t.effort).toBe(15);
    expect(t.text).not.toMatch(/15d/);
  });
});

describe('collapseDuplicates', () => {
  const gh = (id: string) => [{ provider: 'github', externalId: `FulcrumCRM/crm#${id}`, url: `https://github.com/FulcrumCRM/crm/issues/${id}`, syncEnabled: true, lastSyncedAt: null }];
  it('shows a shared issue once (oldest node) with the copy count; unlinked nodes pass through', () => {
    const a = node({ id: 'a', createdAt: '2026-07-15T00:00:00Z', externalLinks: gh('4184') } as Partial<Node>);
    const b = node({ id: 'b', createdAt: '2026-07-23T00:00:00Z', externalLinks: gh('4184') } as Partial<Node>);
    const c = node({ id: 'c', externalLinks: gh('9') } as Partial<Node>);
    const plain = node({ id: 'p', externalLinks: [] } as Partial<Node>);
    const out = collapseDuplicates([b, plain, a, c]);
    expect(out.map((x) => [x.node.id, x.duplicates])).toEqual([['a', 1], ['p', 0], ['c', 0]]);
    expect(out[0].duplicateIds).toEqual(['b']);
  });
});

describe('My page (1/7): the project in one line, its finish line', () => {
  it('firstSentence keeps the first sentence and leaves version numbers whole', () => {
    expect(firstSentence('A shop for bikes. It ships in spring.')).toBe('A shop for bikes.');
    expect(firstSentence('Ship v1.2 to\n  everyone! Then rest.')).toBe('Ship v1.2 to everyone!');
    expect(firstSentence('No full stop here')).toBe('No full stop here');
    expect(firstSentence('   ')).toBeNull();
    expect(firstSentence(null)).toBeNull();
  });

  it('finishLineRelease prefers the active version over a nearer planned one', () => {
    const planned = row({ versionId: 'p', versionName: 'MVP', versionStatus: 'planning', targetDate: '2026-09-01' });
    const active = row({ versionId: 'a', versionName: 'V1', versionStatus: 'active', targetDate: '2026-10-01' });
    expect(finishLineRelease([planned, active], TODAY)?.versionId).toBe('a');
    expect(finishLineRelease([planned], TODAY)?.versionId).toBe('p');
    expect(finishLineRelease([], TODAY)).toBeNull();
  });

  it('finishLineText reads like the release forecast', () => {
    expect(finishLineText(row({ versionName: 'V1', leaves: 18, remainingTickets: 6, velocityAdjustedFinishDate: '2027-03-14' })))
      .toBe('V1: 12 of 18 done · forecast 14 Mar');
    expect(finishLineText(row({ versionName: 'V1', leaves: 18, remainingTickets: 6, velocityAdjustedFinishDate: null, plannedFinishDate: null })))
      .toBe('V1: 12 of 18 done · no forecast yet');
    expect(finishLineText(row({ versionName: 'V1', leaves: 4, remainingTickets: 0 }))).toBe('V1: 4 of 4 done');
  });
});
