/**
 * The People page (Onboarding 6/6): contribution counts from proposals and
 * decisions, the hide option, the role shown, "knows about" matching for
 * ask routing, and the fleets apart as agents.
 */
import { describe, expect, it } from 'vitest';
import {
  agentEntries,
  buildContributions,
  contributionSummary,
  fleetSessionHost,
  knowsAboutSignals,
  memberByName,
  normalizeKnowsAbout,
  peopleEntries,
  validateProfileInput,
  type PeopleMember,
} from '../people.js';
import { suggestAnswerers } from '../askRouting.js';
import type { DecisionEntry } from '../decisions.js';
import type { Proposal } from '../proposals.js';
import type { Node } from '../types.js';

const members: PeopleMember[] = [
  { userId: 'u-dan', name: 'Daniel Haas', answererName: 'Dan', permission: 'admin', roleLabel: null, owner: true },
  { userId: 'u-rita', name: 'Rita Reader', permission: 'view', roleLabel: 'Reviewer', owner: false },
  { userId: 'u-vik', name: 'Viktor Vogel', permission: 'edit', roleLabel: 'Contributor', owner: false },
];

type P = Pick<Proposal, 'nodeId' | 'title' | 'createdAt' | 'stage' | 'proposer' | 'shipped' | 'mergedInto'>;
const prop = (nodeId: string, userId: string, stage: Proposal['stage'], wikiPath: string | null = null): P => ({
  nodeId,
  mergedInto: stage === 'merged' ? { nodeId: 'target', title: 'Target' } : null,
  title: `Proposal ${nodeId}`,
  createdAt: `2026-11-0${nodeId.length}T00:00:00.000Z`,
  stage,
  proposer: { kind: 'user', userId },
  shipped: stage === 'done' ? { at: '2026-11-20T00:00:00.000Z', changes: [], wikiPath } : null,
});

const decision = (id: string, source: DecisionEntry['source'], by: string | null, over: Partial<DecisionEntry> = {}): DecisionEntry => ({
  id,
  source,
  outcome: source === 'ask' ? 'decided' : source === 'revert' ? 'reverted' : 'declined',
  title: `About ${id}`,
  decision: 'x',
  reason: null,
  by,
  at: '2026-11-10T00:00:00.000Z',
  nodeId: source === 'revert' ? null : `n-${id}`,
  ticket: null,
  askId: null,
  docPath: null,
  quote: null,
  link: null,
  ...over,
});

describe('buildContributions', () => {
  const proposals: P[] = [
    prop('p1', 'u-rita', 'accepted'),
    prop('p22', 'u-rita', 'merged'),
    prop('p333', 'u-rita', 'in_progress'),
    prop('p4444', 'u-rita', 'done', 'docs/glossary.md'),
    prop('p55555', 'u-rita', 'done', 'docs/glossary.md'),
    prop('p6', 'u-rita', 'declined'),
    prop('p7', 'u-rita', 'proposed'),
    prop('p8', 'u-vik', 'done', null),
    // Merged into a ticket that is in progress: still a merge, not an acceptance.
    { ...prop('p10', 'u-rita', 'in_progress'), mergedInto: { nodeId: 't', title: 'T' } },
    { ...prop('p9', 'x', 'accepted'), proposer: { kind: 'forge', provider: 'github', login: 'someone' } } as P,
  ];
  const decisions = [
    decision('a1', 'ask', 'Dan', { ticket: { ref: '#42', url: 'https://gh/o/r/issues/42' } }),
    decision('a2', 'ask', 'Rita'),
    decision('d1', 'proposal', 'Daniel Haas'),
    decision('r1', 'revert', 'Dan', { docPath: 'docs/a.md', link: { label: 'Revert PR #9', url: 'https://gh/pr/9' } }),
    decision('x1', 'proposal', 'Somebody Else'),
    decision('x2', 'ask', null),
  ];
  const c = buildContributions(members, proposals, decisions);

  it('counts accepted, merged, declined and shipped apart — never a waiting one', () => {
    const rita = c.get('u-rita')!;
    expect(rita.proposalsAccepted.map((x) => x.proposalId).sort()).toEqual(['p1', 'p333']);
    expect(rita.proposalsMerged.map((x) => x.proposalId).sort()).toEqual(['p10', 'p22']);
    expect(rita.proposalsDeclined.map((x) => x.proposalId)).toEqual(['p6']);
    expect(rita.proposalsShipped.map((x) => x.proposalId).sort()).toEqual(['p4444', 'p55555']);
    expect(c.get('u-vik')!.proposalsShipped).toHaveLength(1);
  });

  it('credits each wiki page once, from shipped proposals with a docs change', () => {
    expect(c.get('u-rita')!.wikiPages).toEqual([expect.objectContaining({ docPath: 'docs/glossary.md', title: 'docs/glossary.md' })]);
    expect(c.get('u-vik')!.wikiPages).toEqual([]);
  });

  it('asks answered and decisions made by name — full, answerer, first name — with their links', () => {
    const dan = c.get('u-dan')!;
    expect(dan.asksAnswered.map((x) => x.title)).toEqual(['About a1']);
    expect(dan.asksAnswered[0]).toMatchObject({ nodeId: 'n-a1', url: 'https://gh/o/r/issues/42' });
    expect(dan.decisions.map((x) => x.title).sort()).toEqual(['About d1', 'About r1']);
    expect(dan.decisions.find((x) => x.title === 'About d1')).toMatchObject({ proposalId: 'n-d1' });
    expect(dan.decisions.find((x) => x.title === 'About r1')).toMatchObject({ docPath: 'docs/a.md', url: 'https://gh/pr/9' });
    expect(c.get('u-rita')!.asksAnswered).toHaveLength(1);
  });

  it('the summary line counts each kind', () => {
    expect(contributionSummary(c.get('u-rita')!)).toBe('2 proposals accepted · 2 proposals merged · 1 proposal declined · 2 proposals shipped · 1 wiki page credited · 1 ask answered');
    expect(contributionSummary(c.get('u-dan')!)).toBe('1 ask answered · 2 decisions');
    expect(contributionSummary(buildContributions(members, [], []).get('u-vik')!)).toBe('');
  });
});

describe('buildContributions — ideas credited', () => {
  const node = (id: string, reportedBy: Node['reportedBy'], deletedAt: string | null = null) => ({
    id,
    text: `Idea ${id}`,
    reportedBy,
    deletedAt,
    createdAt: `2026-10-0${id.length}T00:00:00.000Z`,
  });
  const rita = { kind: 'user' as const, userId: 'u-rita' };
  const nodes = [
    node('i1', rita),
    node('i22', rita),
    node('i333', rita),
    node('gone', rita, '2026-11-01T00:00:00.000Z'),
    node('p1', rita), // her proposal: counted as a proposal, not twice
    node('spam', rita), // a proposal this viewer does not see: still not an idea
    node('fx', { kind: 'forge', provider: 'github', login: 'rita' }),
    node('none', null),
  ];
  const c = buildContributions(members, [prop('p1', 'u-rita', 'accepted')], [], nodes, new Set(['spam']));

  it('the live nodes credited to a member, each opening its node, newest first, first in the line', () => {
    const r = c.get('u-rita')!;
    expect(r.ideasCredited.map((x) => x.nodeId)).toEqual(['i333', 'i22', 'i1']);
    expect(r.ideasCredited[0]).toEqual({ title: 'Idea i333', at: '2026-10-04T00:00:00.000Z', proposalId: null, docPath: null, nodeId: 'i333', url: null });
    expect(contributionSummary(r)).toBe('3 ideas credited · 1 proposal accepted');
  });

  it('one idea reads singular; a member with none shows nothing', () => {
    const one = buildContributions(members, [], [], [node('i1', { kind: 'user', userId: 'u-vik' })]);
    expect(contributionSummary(one.get('u-vik')!)).toBe('1 idea credited');
    expect(c.get('u-vik')!.ideasCredited).toEqual([]);
    expect(contributionSummary(c.get('u-vik')!)).toBe('');
  });

  it('hidden contributions hide the credited ideas too', () => {
    const entries = peopleEntries(members, [{ userId: 'u-rita', knowsAbout: null, hideContributions: true }], c, 'u-dan');
    expect(entries.find((p) => p.userId === 'u-rita')!.contributions).toBeNull();
    const own = peopleEntries(members, [{ userId: 'u-rita', knowsAbout: null, hideContributions: true }], c, 'u-rita');
    expect(own.find((p) => p.userId === 'u-rita')!.contributions!.ideasCredited).toHaveLength(3);
  });
});

describe('memberByName', () => {
  it('a full name, an answerer name or a first name only one member carries', () => {
    expect(memberByName('Dan', members)?.userId).toBe('u-dan');
    expect(memberByName(' viktor vogel ', members)?.userId).toBe('u-vik');
    expect(memberByName('Rita', members)?.userId).toBe('u-rita');
    expect(memberByName('Nobody', members)).toBeNull();
    expect(memberByName(null, members)).toBeNull();
    const twins = [...members, { userId: 'u-r2', name: 'Rita Zwei', permission: 'view' as const, roleLabel: null, owner: false }];
    expect(memberByName('Rita', twins)).toBeNull();
  });
});

describe('peopleEntries — role and the hide option', () => {
  const contributions = buildContributions(members, [prop('p1', 'u-rita', 'accepted')], []);
  const profiles = [
    { userId: 'u-rita', knowsAbout: 'billing, the Stripe import', hideContributions: true },
    { userId: 'u-vik', knowsAbout: null, hideContributions: false },
  ];

  it('owner first, then by access; the invite label as role, "Owner" for the creator without one', () => {
    const list = peopleEntries(members, profiles, contributions, 'u-vik');
    expect(list.map((p) => [p.name, p.role])).toEqual([
      ['Daniel Haas', 'Owner'],
      ['Viktor Vogel', 'Contributor'],
      ['Rita Reader', 'Reviewer'],
    ]);
    expect(list.find((p) => p.userId === 'u-rita')!.knowsAbout).toBe('billing, the Stripe import');
  });

  it('hidden contributions show to nobody but the person', () => {
    const forVik = peopleEntries(members, profiles, contributions, 'u-vik').find((p) => p.userId === 'u-rita')!;
    expect(forVik).toMatchObject({ hidden: true, contributions: null, you: false });
    const forRita = peopleEntries(members, profiles, contributions, 'u-rita').find((p) => p.userId === 'u-rita')!;
    expect(forRita.you).toBe(true);
    expect(forRita.hidden).toBe(true);
    expect(forRita.contributions?.proposalsAccepted).toHaveLength(1);
    const forDan = peopleEntries(members, profiles, contributions, 'u-dan').find((p) => p.userId === 'u-rita')!;
    expect(forDan.contributions).toBeNull();
  });

  it('carries no email', () => {
    const json = JSON.stringify(peopleEntries(members, profiles, contributions, null));
    expect(json).not.toMatch(/@/);
  });
});

describe('profile input', () => {
  it('validates and normalizes', () => {
    expect(validateProfileInput({ knowsAbout: 'x' })).toBeNull();
    expect(validateProfileInput({ hideContributions: true })).toBeNull();
    expect(validateProfileInput({})).toMatch(/Pass/);
    expect(validateProfileInput({ hideContributions: 'yes' })).toMatch(/boolean/);
    expect(validateProfileInput({ knowsAbout: 'x'.repeat(501) })).toMatch(/500/);
    expect(normalizeKnowsAbout('  billing \n and   tax ')).toBe('billing and tax');
    expect(normalizeKnowsAbout('   ')).toBeNull();
  });
});

describe('knows about → ask routing', () => {
  const profiles = [
    { userId: 'u-rita', knowsAbout: 'billing, Stripe imports' },
    { userId: 'u-vik', knowsAbout: 'CSS and the Gantt' },
    { userId: 'u-dan', knowsAbout: null },
  ];
  it('a plain word match, plural or not, short words too', () => {
    expect(knowsAboutSignals('Which Stripe import do we keep?', profiles)).toEqual([{ userId: 'u-rita', kind: 'knows' }]);
    expect(knowsAboutSignals('The css of the header', profiles)).toEqual([{ userId: 'u-vik', kind: 'knows' }]);
    expect(knowsAboutSignals('What about the roadmap?', profiles)).toEqual([]);
  });
  it('feeds the suggestions with its reason', () => {
    const routing = members.map((m) => ({ userId: m.userId, name: m.name, email: `${m.userId}@x`, permission: m.permission }));
    const s = suggestAnswerers(knowsAboutSignals('Billing question', profiles), routing);
    expect(s).toEqual([expect.objectContaining({ userId: 'u-rita', why: 'says they know about this' })]);
  });
});

describe('agents', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const tickets = new Map([
    ['n1', { title: 'People page', pr: { label: 'PR #7', url: 'https://gh/pr/7' } }],
    ['n2', { title: 'Old thing', pr: null }],
    ['n3', { title: 'Done by Dan in his own session', pr: null }],
  ]);
  const fleets = [
    { id: 'f1', name: 'Leidang' },
    { id: 'f2', name: 'Other' },
  ];

  it('fleet worker sessions only', () => {
    expect(fleetSessionHost('njoerd:worker-3:default')).toBe('njoerd');
    expect(fleetSessionHost('claudia:slot1:fleet-worker')).toBe('claudia');
    expect(fleetSessionHost('dan-laptop-session')).toBeNull();
  });

  it("lists the map's fleet with what it built lately, newest first; old, deleted and personal work left out", () => {
    const out = agentEntries(
      [
        { nodeId: 'n1', session: 'claudia:slot1:fleet-worker', fleetId: 'f1', at: '2026-11-28T00:00:00Z' },
        { nodeId: 'n1', session: 'claudia:slot2:fleet-worker', fleetId: 'f1', at: '2026-11-20T00:00:00Z' },
        { nodeId: 'n2', session: 'njoerd:worker-1:default', fleetId: null, at: '2026-09-01T00:00:00Z' },
        { nodeId: 'n3', session: 'dan-session', fleetId: 'f1', at: '2026-11-29T00:00:00Z' },
        { nodeId: 'gone', session: 'njoerd:worker-1:default', fleetId: 'f1', at: '2026-11-29T00:00:00Z' },
      ],
      tickets,
      fleets,
      'f1',
      now,
    );
    expect(out).toEqual([
      { fleetId: 'f1', name: 'Leidang', hosts: ['claudia'], built: [{ nodeId: 'n1', title: 'People page', at: '2026-11-28T00:00:00Z', pr: { label: 'PR #7', url: 'https://gh/pr/7' } }], builtCount: 1 },
    ]);
  });

  it("the map's fleet shows with nothing built; no fleet, no agents", () => {
    expect(agentEntries([], tickets, fleets, 'f1', now)).toEqual([{ fleetId: 'f1', name: 'Leidang', hosts: [], built: [], builtCount: 0 }]);
    expect(agentEntries([], tickets, fleets, null, now)).toEqual([]);
  });
});
