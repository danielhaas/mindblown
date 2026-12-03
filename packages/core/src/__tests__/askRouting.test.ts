/**
 * Routing an ask to the team member who knows (Onboarding 3/6): who an
 * asker's name means, who is suggested from attribution, who may answer.
 */
import { describe, expect, it } from 'vitest';
import { isUrgentAsk, matchMember, mayAnswerRouted, suggestAnswerers, type RoutingMember } from '../askRouting.js';
import { parseAsk } from '../asks.js';

const members: RoutingMember[] = [
  { userId: 'u-dan', name: 'Daniel Haas', email: 'dan@example.com', answererName: 'Dan', permission: 'admin' },
  { userId: 'u-vera', name: 'Vera Viewer', email: 'Vera@Example.com', permission: 'view' },
  { userId: 'u-vik', name: 'Viktor Vogel', email: 'vik@example.com', permission: 'edit' },
  { userId: 'u-vera2', name: 'Vera Zweite', email: 'v2@example.com', permission: 'view' },
];

describe('matchMember', () => {
  it('finds a member by email (any case), user id, full name or answerer name', () => {
    expect(matchMember('vera@example.com', members)?.userId).toBe('u-vera');
    expect(matchMember('u-vik', members)?.userId).toBe('u-vik');
    expect(matchMember('  viktor vogel ', members)?.userId).toBe('u-vik');
    expect(matchMember('Dan', members)?.userId).toBe('u-dan');
  });

  it('a first name only when one member carries it; nobody or several = no match', () => {
    expect(matchMember('Viktor', members)?.userId).toBe('u-vik');
    expect(matchMember('Vera', members)).toBeNull();
    expect(matchMember('Rita', members)).toBeNull();
    expect(matchMember('', members)).toBeNull();
  });
});

describe('suggestAnswerers', () => {
  it('ranks members by their traces in the area, says why, and leaves out non-members and the asker', () => {
    const out = suggestAnswerers(
      [
        { userId: 'u-vera', kind: 'commenter' },
        { userId: 'u-vik', kind: 'reporter' },
        { userId: 'u-vik', kind: 'reporter' },
        { userId: 'u-vera', kind: 'proposer' },
        { userId: 'u-vera', kind: 'supporter' },
        { userId: 'forge-stranger', kind: 'reporter' },
        { userId: 'u-dan', kind: 'reporter' },
      ],
      members,
      { exclude: ['u-dan'] },
    );
    expect(out.map((s) => [s.userId, s.score])).toEqual([
      ['u-vera', 6],
      ['u-vik', 6],
    ]);
    expect(out[0]).toMatchObject({ name: 'Vera Viewer', permission: 'view', why: 'proposed a change here, commented here, supported a proposal here' });
    expect(out[1].why).toBe('reported 2 related tickets');
  });

  it('nothing to go on: no suggestion; at most `limit`', () => {
    expect(suggestAnswerers([], members)).toEqual([]);
    const many = members.map((m) => ({ userId: m.userId, kind: 'commenter' as const }));
    expect(suggestAnswerers(many, members, { limit: 2 })).toHaveLength(2);
  });
});

describe('mayAnswerRouted', () => {
  it('the routed person, or anyone when it is open to anyone — no route, nobody', () => {
    expect(mayAnswerRouted({ userId: 'u-vera', anyone: false }, 'u-vera')).toBe(true);
    expect(mayAnswerRouted({ userId: 'u-vera', anyone: false }, 'u-vik')).toBe(false);
    expect(mayAnswerRouted({ userId: null, anyone: true }, 'u-vik')).toBe(true);
    expect(mayAnswerRouted(null, 'u-vera')).toBe(false);
  });
});

describe('isUrgentAsk', () => {
  it('P0 and P1 are urgent', () => {
    expect([isUrgentAsk({ priority: 'P0' }), isUrgentAsk({ priority: 'P1' }), isUrgentAsk({ priority: 'P2' }), isUrgentAsk({ priority: null })]).toEqual([true, true, false, false]);
  });
});

describe('parseAsk routing and context fields', () => {
  it('keeps ask_to, who_knows, doc_path and proposal_id when given, trimmed; drops blanks', () => {
    const a = parseAsk({ id: 'q', question: 'x?', ask_to: ' vera@example.com ', who_knows: 'who ran the import', doc_path: 'docs/billing.md', proposal_id: 'p1', extra: 1 });
    expect(a).toMatchObject({ ask_to: 'vera@example.com', who_knows: 'who ran the import', doc_path: 'docs/billing.md', proposal_id: 'p1' });
    const b = parseAsk({ id: 'q', question: 'x?', ask_to: '  ', who_knows: 3 });
    expect(b).not.toHaveProperty('ask_to');
    expect(b).not.toHaveProperty('who_knows');
  });
});
