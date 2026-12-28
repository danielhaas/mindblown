/**
 * Asks tools — the MCP surface of /leidang-asks. Round-trips the args to
 * the backend and pins the rendering an agent reads: grouped by answerer,
 * the "no question" fold, the write report after an answer, the digest.
 */
import { describe, it, expect } from 'vitest';
import { listAsksTool, answerAskTool, asksDigestTool, fleetCheckBlockersTool, routeAskTool, listMyAsksTool, recommendAskTool } from '../asks.js';
import type { ToolBackend, AskListResult, AskAnswerResult } from '../../backend.js';
import type { Ask, AskCheck, AskCheckInput, AskRow } from '@mindblown/core';

function ask(over: Partial<Ask> = {}): Ask {
  return {
    id: '#6823', ticket: 6823, requirement: null, title: '#6823 Avione Migrationsskript', url: 'https://github.com/x/y/issues/6823',
    sources: ['tick:decision'], question: 'skip / keep?', question_author: 'worker', options: ['skip', 'keep'],
    answerer: 'Dan', hint: 'decision', priority: 'P1', milestone: null, needs_version: false, idle_hours: 30,
    unblocks: { node_id: 'n1n1n1n1-0000', node_title: 'Avione', node_status: 'blocked', claimed_by: null, worker: null, pr: null, pr_state: null },
    moot: false, ...over,
  };
}
function row(a: Ask, over: Partial<AskRow> = {}): AskRow {
  return { ask: a, status: 'open', pushedAt: '2026-09-03T10:00:00Z', firstSeenAt: '2026-09-03T10:00:00Z', answer: null, answeredBy: null, answeredAt: null, writes: [], workerPending: false, ...over };
}
function listResult(items: AskRow[]): AskListResult {
  return { items, counts: { total: items.length, notYet: 0, byAnswerer: {}, byHint: {}, byStatus: {} }, pushedAt: '2026-09-03T10:00:00Z', meta: { tick: '20260903T1000Z' }, now: '2026-09-03T10:05:00Z' };
}

describe('list_asks', () => {
  it('says so when nothing was pushed', async () => {
    const backend = { listAsks: async () => ({ ...listResult([]), pushedAt: null, meta: null }) } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain('No asks pushed yet');
  });

  it('lists the tickets that wait for a session, also before any push', async () => {
    const sessions = [{ mapId: 'm1', nodeId: 'n9', title: 'iPhone screenshots', step: 'Run it on the iMac', claimedBy: null }];
    for (const pushedAt of ['2026-09-03T10:00:00Z', null]) {
      const backend = { listAsks: async () => ({ ...listResult([]), pushedAt, sessions }) } as unknown as ToolBackend;
      const out = await listAsksTool.handler(backend, { mapId: 'm1' } as never);
      expect(out).toContain('## For a session (1)');
      expect(out).toContain('- iPhone screenshots (node n9)\n  Next step: Run it on the iMac');
    }
  });

  it('forwards the filters and renders grouped by answerer with the folds', async () => {
    const calls: unknown[][] = [];
    const items = [
      row(ask()),
      row(ask({ id: '#7', ticket: 7, answerer: 'Rita', title: '#7 Ruling', options: [] })),
      row(ask({ id: '#8', ticket: 8, hint: 'parked-plan', title: '#8 Wochenplan' })),
      row(ask({ id: '#9', ticket: 9, sources: ['github:needs-version'], title: '#9 Version?' })),
    ];
    const backend = { listAsks: async (...a: unknown[]) => { calls.push(a); return listResult(items); } } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1', answerer: 'Dan', status: 'all' } as never);
    expect(calls).toEqual([['m1', { status: 'all', hint: undefined, answerer: 'Dan', limit: undefined, notYet: true }]]);
    expect(out).toContain('Asks: 4');
    expect(out.indexOf('## Dan')).toBeLessThan(out.indexOf('## Rita'));
    expect(out).toContain('#6823 Avione Migrationsskript · P1 · idle 30h · [decision]');
    expect(out).toContain('Options: skip | keep');
    expect(out).toContain('unblocks: node n1n1n1n1-0000 (blocked)');
    expect(out).toContain('## No question');
    expect(out).toContain('- #8 [parked-plan] Wochenplan');
    expect(out).toContain('## Only the version is missing');
    expect(out).toContain('- #9 Version?');
  });
});

describe('list_asks: steps not due yet (Delegate 2/3)', () => {
  it('lists a step waiting for an open predecessor apart, with "waiting for", outside the counts', async () => {
    const step = ask({
      id: 'step-b1', ticket: null, title: 'Confirm stage B', hint: 'ops-task', sources: ['mindblown-step'],
      waitingFor: [{ nodeId: 'a1', title: 'Lab check stage A', mapId: null }, { nodeId: 'x9', title: null, mapId: null }],
    });
    const items = [row(ask()), row(step)];
    const backend = { listAsks: async () => ({ ...listResult(items), counts: { total: 1, notYet: 1, byAnswerer: { Dan: 1 }, byHint: { decision: 1 }, byStatus: { open: 1 } } }) } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain('Asks: 1 + 1 not yet due');
    expect(out).toContain('## Not yet (1)');
    expect(out).toContain('- step-b1 Confirm stage B');
    expect(out).toContain('waiting for: Lab check stage A (node a1); a ticket in another map (node x9)');
    // Not among the questions to put to a person.
    expect(out.indexOf('step-b1')).toBeGreaterThan(out.indexOf('## Not yet'));
  });
});

describe('list_asks: a step\'s two lines (Questions 11)', () => {
  it('prints Your step and Done means instead of the question, a draft marked, and the unclear row', async () => {
    const step = (over: object) => row(ask({ id: 'step-x', ticket: null, question: 'Next step: Open it', step: { yourStep: 'Open it', doneMeans: 'It opens', draft: { yourStep: false, doneMeans: true }, about: null, ...over } }));
    const list = (r: AskRow) => listAsksTool.handler({ listAsks: async () => listResult([r]) } as unknown as ToolBackend, { mapId: 'm1' } as never);
    const out = await list(step({}));
    expect(out).toContain('  Your step: Open it\n  Done means (drafted by AI): It opens\n');
    expect(out).not.toContain('Question (');
    expect(await list(step({ yourStep: null, doneMeans: null, draft: { yourStep: false, doneMeans: false }, about: 'Built.' }))).toContain('Your step: Unclear what is left — Discuss or open the ticket\n  Done means: not written yet\n  The ticket says: Built.');
  });
});

describe('list_asks: a review step (Delegate 3/3)', () => {
  const review = { idea: 'A lamp.', built: 'A dimmer.\nThree steps.', tested: null, source: 'ai' as const, text: 'We made it dim.' };
  const list = (items: AskRow[]) => listAsksTool.handler({ listAsks: async () => listResult(items) } as unknown as ToolBackend, { mapId: 'm1' } as never);
  it('prints the three parts and the two answers', async () => {
    const out = await list([row(ask({ id: 'step-r', ticket: null, options: ['Confirm', 'Correction'], review }))]);
    expect(out).toContain('(drafted by AI from the description)\n  Your idea: A lamp.\n  What we built: A dimmer. Three steps.\n  Options: Confirm | Correction');
    expect(out).not.toContain('How it was tested:');
  });
  it('says a correction is in progress', async () => {
    const out = await list([row(ask({ id: 'step-r', ticket: null, review, waitingFor: [{ nodeId: 'c1', title: 'Correction: red', mapId: null, correction: true }] }))]);
    expect(out).toContain('waiting for: correction in progress: Correction: red (node c1)');
  });
});

describe('list_asks: options that end the ticket', () => {
  it('says what an option does when it does not requeue', async () => {
    const items = [row(ask({ options: ['close it', 'I do it', 'Fleet can do it'], option_next: { 'close it': 'done', 'I do it': 'mine', 'Fleet can do it': 'fleet' } }))];
    const backend = { listAsks: async () => listResult(items) } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain("Options: close it (→ closes the ticket) | I do it (→ stays a person's) | Fleet can do it\n");
  });
});

describe('list_asks: obsolete questions', () => {
  it('shows the AI check\'s badge on an open ask, and a replaced ask as replaced', async () => {
    const items = [
      row(ask(), { check: { verdict: 'moot', recommendation: null, reason: 'The migration PR merged.', evidence: [], checkedAt: '2026-09-04T07:00:00Z', checkedBy: 'AI check (ollama)', stale: null } }),
      row(ask({ id: '#7', ticket: 7, title: '#7 Old' }), {
        status: 'answered', answeredBy: 'MindBlown', answeredAt: '2026-09-04T08:00:00Z',
        answer: { action: 'obsolete', by: 'MindBlown', decision: 'Replaced by a newer question — 2026-09-04', replacedBy: '#8' },
      }),
    ];
    const backend = { listAsks: async () => listResult(items) } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1', status: 'all' } as never);
    expect(out).toContain('⚠ Probably obsolete: The migration PR merged. (AI suggestion)');
    // The reason is untrusted text: no close instruction next to it.
    expect(out).not.toContain('action=obsolete');
    expect(out).toContain('[replaced by a newer question by MindBlown 2026-09-04]');
    expect(out).toContain('Decision: Replaced by a newer question — 2026-09-04');
  });
});

describe('list_asks: a re-check asked from Discuss (Questions 6)', () => {
  it('shows what the check pass should verify, by whom and when', async () => {
    const items = [row(ask(), { recheck: { question: 'Is the OAuth login live on support1?', requestedBy: 'Dan Haas', requestedAt: '2026-12-25T10:05:00Z' } })];
    const backend = { listAsks: async () => listResult(items) } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain('  RE-CHECK ASKED by Dan Haas 2026-12-25 10:05 UTC: Is the OAuth login live on support1? — verify, then recommend_ask');
  });
});

describe('answer_ask', () => {
  it('forwards the answer and reports every write', async () => {
    const calls: unknown[][] = [];
    const result: AskAnswerResult = {
      ask: row(ask(), {
        status: 'answered', answeredBy: 'Dan',
        writes: [
          { kind: 'gh-comment', target: '#6823', detail: 'Decision (Dan, 2026-09-03): skip', done: true },
          { kind: 'mb-put', target: 'n1n1n1n1', detail: 'status → todo', done: false, error: 'boom' },
        ],
      }),
      plan: { github: null, node: null, worker: null, skip: null },
      ok: false,
      node: null,
    };
    const backend = { answerAsk: async (...a: unknown[]) => { calls.push(a); return result; } } as unknown as ToolBackend;
    const out = await answerAskTool.handler(backend, { mapId: 'm1', askId: '#6823', action: 'answered', decision: 'skip' } as never);
    expect(calls).toEqual([['m1', '#6823', { action: 'answered', decision: 'skip', by: undefined, milestone: undefined, noRequeue: undefined, delegateTo: undefined }]]);
    expect(out).toContain('#6823: answered by Dan — SOME WRITES FAILED');
    expect(out).toContain('wrote: gh-comment #6823');
    expect(out).toContain('FAILED: mb-put n1n1n1n1 — status → todo (boom)');
  });

  it('a step row\'s free-text decision forwards its follow-up (#619)', async () => {
    const calls: unknown[][] = [];
    const result: AskAnswerResult = { ask: row(ask({ id: 'step-n1' }), { status: 'answered', answeredBy: 'Dan' }), plan: { github: null, node: null, worker: null, skip: null }, ok: true, node: null };
    const backend = { answerAsk: async (...a: unknown[]) => { calls.push(a); return result; } } as unknown as ToolBackend;
    await answerAskTool.handler(backend, { mapId: 'm1', askId: 'step-n1', action: 'answered', decision: 'yes', next: 'mine', doneMeans: 'It opens' } as never);
    expect(calls[0][2]).toMatchObject({ decision: 'yes', next: 'mine', doneMeans: 'It opens' });
    expect(answerAskTool.schema.next.safeParse('fleet').success).toBe(true);
    expect(answerAskTool.schema.next.safeParse('later').success).toBe(false);
  });

  it('obsolete round-trips: the schema takes it, the backend gets it, the reply shows what it wrote and that the status stayed', async () => {
    expect(answerAskTool.schema.action.safeParse('obsolete').success).toBe(true);
    const calls: unknown[][] = [];
    const result: AskAnswerResult = {
      ask: row(ask(), {
        status: 'answered', answeredBy: 'Rita', answer: { action: 'obsolete', by: 'Rita' },
        writes: [
          { kind: 'gh-comment', target: '#6823', detail: 'Obsolete — Rita, 2026-12-10', done: true },
          { kind: 'mb-put', target: 'n1n1n1n1', detail: 'blockedReason=null, tag blocked removed, decision in description; obsolete: blocker cleared, status stays', done: true },
        ],
      }),
      plan: { github: null, node: { nodeId: 'n1n1n1n1-0000', requeue: false, why: 'obsolete' }, worker: null, skip: null },
      ok: true,
      node: { id: 'n1n1n1n1-0000', status: 'in_progress' },
    };
    const backend = { answerAsk: async (...a: unknown[]) => { calls.push(a); return result; } } as unknown as ToolBackend;
    const out = await answerAskTool.handler(backend, { mapId: 'm1', askId: '#6823', action: 'obsolete', by: 'Rita' } as never);
    expect(calls).toEqual([['m1', '#6823', { action: 'obsolete', decision: undefined, by: 'Rita', milestone: undefined, noRequeue: undefined, delegateTo: undefined }]]);
    expect(out).toContain('#6823: answered by Rita');
    expect(out).toContain('wrote: gh-comment #6823 — Obsolete — Rita, 2026-12-10');
    expect(out).toContain('status now in_progress');
    expect(answerAskTool.description).toContain('`obsolete`');
  });

  it('a blocker ask whose PR closed meanwhile: says already resolved and why, claims no write', async () => {
    const result: AskAnswerResult = { alreadyResolved: 'PR #791 is closed and the ticket is "Done"', ok: true, ask: null, plan: null, node: null };
    const backend = { answerAsk: async () => result, answerAskForFleet: async () => result } as unknown as ToolBackend;
    const said = 'blocker-4a383f14: already resolved: PR #791 is closed and the ticket is "Done". Nothing was written.';
    expect(await answerAskTool.handler(backend, { mapId: 'm1', askId: 'blocker-4a383f14', action: 'answered', decision: 'Done' } as never)).toBe(said);
    expect(await answerAskTool.handler(backend, { fleetId: 'f1', askId: 'blocker-4a383f14', action: 'obsolete' } as never)).toBe(said);
  });

  it('with fleetId answers through the fleet, passing askMapId (#479)', async () => {
    const calls: unknown[][] = [];
    const result: AskAnswerResult = { ask: row(ask(), { status: 'later' }), plan: { github: null, node: null, worker: null, skip: null }, ok: true, node: null };
    const backend = { answerAskForFleet: async (...a: unknown[]) => { calls.push(a); return result; } } as unknown as ToolBackend;
    await answerAskTool.handler(backend, { fleetId: 'f1', askMapId: 'm2', askId: '#6823', action: 'later' } as never);
    expect(calls[0][0]).toBe('f1');
    expect(calls[0][1]).toBe('#6823');
    expect(calls[0][3]).toBe('m2');
    await expect(answerAskTool.handler(backend, { askId: '#6823', action: 'later' } as never)).rejects.toThrow(/exactly one/);
  });
});

describe('list_asks across a fleet (#479)', () => {
  it('prefixes every row with its map, [fleet] for a fleet-level ask', async () => {
    const res: AskListResult = {
      ...listResult([row(ask({ id: '#1' }), { mapId: 'm1' }), row(ask({ id: 'fleet:hosts', ticket: null, title: 'More hosts' }), { mapId: null })]),
      maps: [{ id: 'm1', name: 'Alpha' }],
    };
    const backend = { listAsksForFleet: async () => res } as unknown as ToolBackend;
    const out = await listAsksTool.handler(backend, { fleetId: 'f1' } as never);
    expect(out).toContain('- [Alpha] #1 · #6823');
    expect(out).toContain('- [fleet] fleet:hosts');
  });
});

describe('asks_digest', () => {
  it('reads all statuses since the timestamp and sums them', async () => {
    const calls: unknown[][] = [];
    const items = [
      row(ask(), { status: 'answered', answeredAt: '2026-09-03T11:00:00Z', writes: [{ kind: 'mb-put', target: 'n1n1n1n1', detail: 'status → todo', done: true }] }),
      row(ask({ id: '#2', ticket: 2 }), { status: 'later', answeredAt: '2026-09-03T11:00:00Z' }),
    ];
    const backend = { listAsks: async (...a: unknown[]) => { calls.push(a); return listResult(items); } } as unknown as ToolBackend;
    const out = await asksDigestTool.handler(backend, { mapId: 'm1', since: '2026-09-03T00:00:00Z' } as never);
    expect(calls).toEqual([['m1', { status: 'all', since: '2026-09-03T00:00:00Z' }]]);
    expect(out).toBe('/leidang-asks 2026-09-03: 1 answered, 1 deferred, 0 delegated · tickets #6823 · requeued: n1n1n1n1');
  });
});

describe('fleet_check_blockers', () => {
  it('passes fleet and by through and reports fix runs, check runs and failures', async () => {
    const calls: unknown[][] = [];
    const backend = {
      fleetCheckBlockers: async (...a: unknown[]) => {
        calls.push(a);
        return {
          sent: [{ askId: 'blocker-a', mapId: 'm1', action: 'fleet-fix' }, { askId: 'blocker-b', mapId: 'm1', action: 'fleet-check' }],
          failed: [{ askId: 'blocker-c', mapId: 'm1', error: 'gone' }],
        };
      },
    } as unknown as ToolBackend;
    const out = await fleetCheckBlockersTool.handler(backend, { fleetId: 'f1', by: 'Dan' } as never);
    expect(calls[0]).toEqual(['f1', 'Dan']);
    expect(out).toContain('2 blocker(s) handed to the fleet, 1 failed');
    expect(out).toContain('fix its PR: blocker-a');
    expect(out).toContain('check run: blocker-b');
    expect(out).toContain('FAILED blocker-c: gone');
  });
});

describe('route_ask (Onboarding 3/6)', () => {
  const route = { userId: 'v1', userName: 'Vera Viewer', anyone: false, whoKnows: null, urgent: false, routedBy: 'u1', routedAt: 't', source: 'member' as const, notifiedAt: null };

  it('`to` round-trips to the backend with the hint and urgency; the reply names who it went to', async () => {
    const calls: unknown[][] = [];
    const backend = { routeAsk: async (...a: unknown[]) => { calls.push(a); return { ...route, whoKnows: 'billing' }; } } as unknown as ToolBackend;
    const out = await routeAskTool.handler(backend, { mapId: 'm1', askId: '#12', to: 'vera@example.com', whoKnows: 'billing', urgent: false } as never);
    expect(calls).toEqual([['m1', '#12', { to: 'vera@example.com', whoKnows: 'billing', urgent: false }]]);
    expect(out).toContain('#12: routed → Vera Viewer (who knows: billing)');
    expect(out).toContain('next digest');
  });

  it('a step-* id is handed over: the reply says the ticket is assigned too', async () => {
    const calls: unknown[][] = [];
    const backend = { routeAsk: async (...a: unknown[]) => { calls.push(a); return route; } } as unknown as ToolBackend;
    const out = await routeAskTool.handler(backend, { mapId: 'm1', askId: 'step-n1', to: 'Vera Viewer' } as never);
    expect(calls).toEqual([['m1', 'step-n1', { to: 'Vera Viewer', whoKnows: null }]]);
    expect(out).toContain('step-n1: routed → Vera Viewer');
    expect(out).toContain('assigned to them');
    expect(await routeAskTool.handler(backend, { mapId: 'm1', askId: 'q', to: 'Vera Viewer' } as never)).not.toContain('assigned');
  });

  it('anyone opens it to the map; clear takes it back', async () => {
    const calls: unknown[][] = [];
    const backend = {
      routeAsk: async (...a: unknown[]) => { calls.push(a); return { ...route, userId: null, userName: null, anyone: true }; },
      unrouteAsk: async () => ({ removed: true }),
    } as unknown as ToolBackend;
    expect(await routeAskTool.handler(backend, { mapId: 'm1', askId: 'q', anyone: true } as never)).toContain('→ anyone on the map');
    expect(calls[0][2]).toEqual({ anyone: true, whoKnows: null });
    expect(await routeAskTool.handler(backend, { mapId: 'm1', askId: 'q', clear: true } as never)).toContain('route taken back');
  });

  it('without `to` / `anyone` it routes nothing and lists who might know', async () => {
    let routed = false;
    const backend = {
      routeAsk: async () => { routed = true; return route; },
      suggestAskAnswerers: async () => ({
        suggestions: [{ userId: 'v2', name: 'Otto Other', permission: 'view', why: 'reported a related ticket', score: 3 }],
        members: [{ userId: 'u1', name: 'Dan Haas', permission: 'admin' }, { userId: 'v2', name: 'Otto Other', permission: 'view' }],
      }),
    } as unknown as ToolBackend;
    const out = await routeAskTool.handler(backend, { mapId: 'm1', askId: 'q' } as never);
    expect(routed).toBe(false);
    expect(out).toContain('not routed');
    expect(out).toContain('Otto Other (view, v2): reported a related ticket');
    expect(out).toContain('Members: Dan Haas (admin), Otto Other (view)');
  });

  it('both `to` and `anyone` is refused; the schema has every field on the MCP surface', async () => {
    await expect(routeAskTool.handler({} as ToolBackend, { mapId: 'm1', askId: 'q', to: 'x', anyone: true } as never)).rejects.toThrow(/either/);
    for (const k of ['mapId', 'askId', 'to', 'anyone', 'whoKnows', 'urgent', 'clear']) expect(routeAskTool.schema).toHaveProperty(k);
  });
});

describe('list_my_asks (Onboarding 3/6)', () => {
  it('renders the asks routed to me and open to anyone, with their context', async () => {
    const backend = {
      listAsksForMe: async (mapId: string) => {
        expect(mapId).toBe('m1');
        return {
          items: [
            { askId: 'q1', mapId: 'm1', question: 'Which account?', title: 'Billing', options: ['EU', 'US'], askedBy: 'fleet', forMe: true, whoKnows: null, urgent: true, since: 't', context: { ticketUrl: 'https://forge/12', ticketLabel: '#12', nodeId: 'n1', nodeTitle: 'Billing', docPath: 'docs/billing.md', proposalId: null, proposalTitle: null } },
            { askId: 'q2', mapId: 'm1', question: 'CDN?', title: null, options: [], askedBy: null, forMe: false, whoKnows: 'who set up the CDN', urgent: false, since: 't', context: { ticketUrl: null, ticketLabel: null, nodeId: null, nodeTitle: null, docPath: null, proposalId: 'p1', proposalTitle: 'Move to Bunny' } },
          ],
        };
      },
    } as unknown as ToolBackend;
    const out = await listMyAsksTool.handler(backend, { mapId: 'm1' } as never);
    expect(out).toContain('Can you help? 2 open ask(s)');
    expect(out).toContain('q1 Billing · asked of you · urgent');
    expect(out).toContain('Options: EU | US');
    expect(out).toContain('Context: ticket #12 https://forge/12 · node n1 · wiki docs/billing.md');
    expect(out).toContain('open to anyone — who knows: who set up the CDN');
    expect(out).toContain('proposal Move to Bunny');
    expect(out).toContain('answer_ask');
  });

  it('nothing routed: says so', async () => {
    const backend = { listAsksForMe: async () => ({ items: [] }) } as unknown as ToolBackend;
    expect(await listMyAsksTool.handler(backend, { mapId: 'm1' } as never)).toContain('Nothing routed to you');
  });
});

describe('recommend_ask (Questions 3)', () => {
  const input = { recommendation: 'keep', reason: 'The script still runs nightly.', evidence: ['support1: ZENDESK_CLIENT_ID set, health lokeApi live'], checkedAt: '2026-12-25T10:00:00Z', checkedBy: 'check pass' };
  /** A backend that keeps the check, as the server does. */
  function store() {
    let check: AskCheck | null = null;
    const calls: unknown[][] = [];
    const save = (i: AskCheckInput): AskCheck =>
      (check = { verdict: i.moot ? 'moot' : 'recommend', recommendation: i.recommendation ?? null, reason: i.reason, evidence: i.evidence ?? [], checkedAt: i.checkedAt ?? '2026-12-25T11:00:00Z', checkedBy: i.checkedBy ?? 'Dan', stale: null });
    const backend = {
      recommendAsk: async (...a: [string, string, AskCheckInput]) => { calls.push(a); return save(a[2]); },
      recommendAskForFleet: async (...a: [string, string, AskCheckInput, string?]) => { calls.push(a); return save(a[2]); },
      clearAskCheck: async () => { const removed = check !== null; check = null; return { removed }; },
      listAsks: async () => listResult([row(ask(), { check })]),
      listAsksForMe: async () => ({ items: [{ askId: 'q1', mapId: 'm1', question: 'Q?', title: 'T', options: [], askedBy: null, forMe: true, whoKnows: null, urgent: false, since: 't', check, context: { ticketUrl: null, ticketLabel: null, nodeId: null, nodeTitle: null, docPath: null, proposalId: null, proposalTitle: null } }] }),
    } as unknown as ToolBackend;
    return { backend, calls, age: () => { check = { ...check!, stale: 'changed' }; } };
  }

  it('round-trips every field: written by the tool, shown by list_asks and list_my_asks, stale once the ask changed', async () => {
    const s = store();
    for (const [k, v] of Object.entries(input)) expect((recommendAskTool.schema as Record<string, { safeParse(v: unknown): { success: boolean } }>)[k].safeParse(v).success).toBe(true);
    const wrote = await recommendAskTool.handler(s.backend, { mapId: 'm1', askId: '#6823', ...input } as never);
    expect(s.calls).toEqual([['m1', '#6823', input]]);
    const lists = [wrote, await listAsksTool.handler(s.backend, { mapId: 'm1' } as never), await listMyAsksTool.handler(s.backend, { mapId: 'm1' } as never)];
    for (const out of lists) {
      expect(out).toContain('Recommendation (AI suggestion): keep — The script still runs nightly.');
      expect(out).toContain('Evidence: support1: ZENDESK_CLIENT_ID set, health lokeApi live');
      expect(out).toContain('Checked 2026-12-25 10:00 UTC by check pass');
      expect(out).not.toContain('STALE');
    }
    s.age();
    expect(await listAsksTool.handler(s.backend, { mapId: 'm1' } as never)).toContain('STALE: the question or its ticket changed since');
  });

  it('moot shows as "Probably obsolete"; clear takes it back; a fleet ask goes through the fleet', async () => {
    const s = store();
    await recommendAskTool.handler(s.backend, { fleetId: 'f1', askMapId: '', askId: '#6823', moot: true, reason: 'The PR merged.' } as never);
    expect(s.calls).toEqual([['f1', '#6823', { moot: true, reason: 'The PR merged.' }, '']]);
    expect(await listAsksTool.handler(s.backend, { mapId: 'm1' } as never)).toContain('⚠ Probably obsolete: The PR merged. (AI suggestion)');
    expect(await recommendAskTool.handler(s.backend, { mapId: 'm1', askId: '#6823', clear: true } as never)).toContain('taken back');
    expect(await listAsksTool.handler(s.backend, { mapId: 'm1' } as never)).not.toContain('Probably obsolete');
  });

  it('refuses both or neither verdict, and a missing reason', async () => {
    const { backend } = store();
    const call = (a: object) => recommendAskTool.handler(backend, { mapId: 'm1', askId: 'q', ...a } as never);
    await expect(call({ reason: 'r' })).rejects.toThrow(/either/);
    await expect(call({ recommendation: 'a', moot: true, reason: 'r' })).rejects.toThrow(/either/);
    await expect(call({ recommendation: 'a' })).rejects.toThrow(/reason/);
  });
});
