import { describe, it, expect } from 'vitest';
import {
  answererName,
  validateAnswererName,
  blockerRefs,
  buildExternalAsk,
  buildQuestionAsk,
  classifyUnkinded,
  externalAnswerAction,
  externalRecheckAt,
  externalRecheckDue,
  isUnkindedBlocker,
  pureWaitRefs,
  unkindedDue,
  sessionWork,
  workerSessionWork,
} from '../blockerKinds.js';
import { derivedAskNodeId, derivedAnswerPreview, isPersonStepAsk } from '../humanSteps.js';
import type { BlockerInfo, ExternalLink } from '../types.js';

const link = (externalId: string, isPullRequest = false): ExternalLink =>
  ({ provider: 'github', externalId, url: 'u', syncEnabled: false, lastSyncedAt: null, isPullRequest }) as ExternalLink;
const isDone = (s: string | null) => s === 'done';

describe('blockerRefs', () => {
  it('reads "#12", "PR #12", "owner/repo#12" and "owner/repo PR #12"', () => {
    expect(blockerRefs('Waiting on Dan: merge dan/placet PR #62 and #7, then o/r#3')).toEqual([
      { repo: 'dan/placet', number: 62 },
      { repo: null, number: 7 },
      { repo: 'o/r', number: 3 },
    ]);
    expect(blockerRefs('needs a design choice from Dan')).toEqual([]);
  });

  it('reads a bare repo name: "api#17", "api PR #17"', () => {
    expect(blockerRefs('waiting for api#42; needs the change in api PR #17')).toEqual([
      { repo: null, name: 'api', number: 42 },
      { repo: null, name: 'api', number: 17 },
    ]);
  });
});

describe('pureWaitRefs', () => {
  it('reads a text that only waits for tickets', () => {
    const one = [{ repo: 'o/r', number: 865 }];
    expect(pureWaitRefs('Waits for o/r#865 (side panel without Chrome, served by the engine) to merge; Claude clears this then')).toEqual(one);
    expect(pureWaitRefs('waiting for the ticket o/r#865')).toEqual(one);
    expect(pureWaitRefs('Blocked by o/r PR #865 to be merged.')).toEqual(one);
    expect(pureWaitRefs('Waits for o/r#865 and #7 to be done')).toEqual([...one, { repo: null, number: 7 }]);
  });

  it('is null when the text asks for more than the ticket being done', () => {
    for (const t of ['Waits for o/r#865 to be deployed', 'Waits for o/r#865 to merge, then Dan tests it', 'Waits for LOKE to send keys (o/r#865)', 'o/r#865 is broken', 'Waits for o/r#865?', '', null]) {
      expect(pureWaitRefs(t)).toBeNull();
    }
  });
});

describe('classifyUnkinded', () => {
  const nodes = [
    { id: 'me', status: 'todo', externalLinks: [link('o/r#1')] },
    { id: 'pr', status: 'in_progress', externalLinks: [link('dan/placet#62', true)] },
    { id: 'old', status: 'done', externalLinks: [link('o/r#7')] },
  ];

  it('a dependency when the text names an open ticket/PR of the map', () => {
    expect(classifyUnkinded({ id: 'me', blockedReason: 'merge dan/placet PR #62 first' }, nodes, isDone)).toEqual({ kind: 'waits-on', targetNodeId: 'pr' });
  });

  it('naming no open ticket: a question when the text reads as one', () => {
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Stripe or Adyen?' }, nodes, isDone)).toEqual({ kind: 'question' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Stripe or Adyen' }, nodes, isDone)).toEqual({ kind: 'question' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Release dirs writable — needs a design choice' }, nodes, isDone)).toEqual({ kind: 'question' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'after #7 — still needed?' }, nodes, isDone)).toEqual({ kind: 'question' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Dan to decide the domain' }, nodes, isDone)).toEqual({ kind: 'question' });
  });

  it('naming no open ticket (none, a finished one, another repo, itself): else a person-step (#853)', () => {
    const note = 'Stop-gap done 13 Dec (local dumps). Still needs AWS:\n1. bucket + IAM user\n2. Restore test from the bucket';
    expect(classifyUnkinded({ id: 'me', blockedReason: note }, nodes, isDone)).toEqual({ kind: 'person-step' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Upload the build to the store' }, nodes, isDone)).toEqual({ kind: 'person-step' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'after #7' }, nodes, isDone)).toEqual({ kind: 'person-step' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'other/repo#62' }, nodes, isDone)).toEqual({ kind: 'person-step' });
    expect(classifyUnkinded({ id: 'me', blockedReason: 'see #1' }, nodes, isDone)).toEqual({ kind: 'person-step' });
    // A long sentence with an "or" in it is no choice offered.
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Move the backups to S3 or the restore test cannot run at all' }, nodes, isDone)).toEqual({ kind: 'person-step' });
  });

  describe('a sibling map of the product (Products 7/7)', () => {
    const own = [...nodes, { id: 'own17', status: 'todo', externalLinks: [link('o/r#17')] }];
    const apiNodes = [
      { id: 'api42', status: 'todo', externalLinks: [link('acme/api#42')] },
      { id: 'api17', status: 'in_review', externalLinks: [link('acme/api#17', true)] },
      { id: 'api9', status: 'shipped', externalLinks: [link('acme/api#9')] },
    ];
    const siblings = [{ repo: 'acme/api', nodes: apiNodes, isDone: (s: string | null) => s === 'shipped' }];

    it('"owner/name#N", "name#N" and "name PR #N" → a dependency on its node', () => {
      expect(classifyUnkinded({ id: 'me', blockedReason: 'waiting for acme/api#42' }, own, isDone, siblings)).toEqual({ kind: 'waits-on', targetNodeId: 'api42' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'waiting for api#42' }, own, isDone, siblings)).toEqual({ kind: 'waits-on', targetNodeId: 'api42' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'needs the API change in api PR #17' }, own, isDone, siblings)).toEqual({ kind: 'waits-on', targetNodeId: 'api17' });
    });

    it('a done target (by its own map) → no dependency', () => {
      expect(classifyUnkinded({ id: 'me', blockedReason: 'waiting for api#9' }, own, isDone, siblings)).toEqual({ kind: 'person-step' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'is api#9 still needed?' }, own, isDone, siblings)).toEqual({ kind: 'question' });
    });

    it('a repo outside the product, or no node for the number → as before', () => {
      expect(classifyUnkinded({ id: 'me', blockedReason: 'other/api#42 — merge it?' }, own, isDone, siblings)).toEqual({ kind: 'question' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'web#42 — merge it?' }, own, isDone, siblings)).toEqual({ kind: 'question' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'api#5 first' }, own, isDone, siblings)).toEqual({ kind: 'person-step' });
    });

    it('a bare name that is no sibling repo still reads as "#N" of the map', () => {
      expect(classifyUnkinded({ id: 'me', blockedReason: 'merge PR #17 first' }, own, isDone, siblings)).toEqual({ kind: 'waits-on', targetNodeId: 'own17' });
      expect(classifyUnkinded({ id: 'me', blockedReason: 'merge PR #17 first' }, own, isDone)).toEqual({ kind: 'waits-on', targetNodeId: 'own17' });
    });
  });
});

describe('unkindedDue', () => {
  const now = new Date('2026-11-19T12:00:00Z');
  it('an hour after the blocker was set, not before', () => {
    expect(unkindedDue({ id: 'a', text: 'a', blockedReason: 'x', blockedAt: '2026-11-19T11:30:00Z' }, now)).toBe(false);
    expect(unkindedDue({ id: 'a', text: 'a', blockedReason: 'x', blockedAt: '2026-11-19T11:00:00Z' }, now)).toBe(true);
  });

  it('never a kinded blocker or a fleet worker note', () => {
    const info: BlockerInfo = { kind: 'question' };
    expect(unkindedDue({ id: 'a', text: 'a', blockedReason: 'x', blockedAt: '2026-11-01T00:00:00Z', blockerInfo: info }, now)).toBe(false);
    expect(isUnkindedBlocker({ blockedReason: 'Fleet worker claudia: CI failed on PR #3' })).toBe(false);
    expect(isUnkindedBlocker({ blockedReason: '  ' })).toBe(false);
  });

  it('a blocker without a clock only for the one-time run', () => {
    expect(unkindedDue({ id: 'a', text: 'a', blockedReason: 'x', blockedAt: null }, now)).toBe(false);
    expect(unkindedDue({ id: 'a', text: 'a', blockedReason: 'x', blockedAt: null }, now, { legacy: true })).toBe(true);
  });
});

describe('the derived rows', () => {
  const node = { id: 'n1', text: 'Payment page', blockedReason: 'Stripe or Adyen?', priority: 'P1', externalLinks: [link('o/r#5')] };

  it('question row: the text, the answerer (default the owner), its options — a question, not a step', () => {
    const a = buildQuestionAsk({ ...node, blockerInfo: { kind: 'question', options: ['Stripe', 'Adyen'] } }, 'm1', 'Dan');
    expect(a).toMatchObject({ id: 'question-n1', question: 'Stripe or Adyen?', answerer: 'Dan', options: ['Stripe', 'Adyen'], hint: 'decision', unblocks: { node_id: 'n1' } });
    expect(buildQuestionAsk({ ...node, blockerInfo: { kind: 'question', answerer: 'Rita' } }, 'm1', 'Dan').answerer).toBe('Rita');
    expect(derivedAskNodeId('question-n1')).toBe('n1');
    expect(isPersonStepAsk(a)).toBe(false);
  });

  it('external row: due on its date, asks "Still waiting?"', () => {
    const now = new Date('2026-11-19T12:00:00Z');
    const recheckAt = externalRecheckAt(now);
    expect(recheckAt).toBe('2026-11-26T12:00:00.000Z');
    expect(externalRecheckDue({ kind: 'external', recheckAt }, now)).toBe(false);
    expect(externalRecheckDue({ kind: 'external', recheckAt }, new Date('2026-11-26T12:00:00Z'))).toBe(true);
    expect(externalRecheckDue({ kind: 'question' }, now)).toBe(false);
    const a = buildExternalAsk({ ...node, blockedReason: 'LOKE sends keys', blockerInfo: { kind: 'external', recheckAt } }, 'm1', 'Dan');
    expect(a).toMatchObject({ id: 'external-n1', question: 'Still waiting? LOKE sends keys', options: ['Still waiting', 'Unblocked'], hint: 'waiting-external' });
    expect(derivedAskNodeId('external-n1')).toBe('n1');
  });

  it('answers: Still waiting / Unblocked / a decision, with previews', () => {
    expect(externalAnswerAction('Still waiting')).toBe('still-waiting');
    expect(externalAnswerAction('Unblocked')).toBe('clear-blocker');
    expect(externalAnswerAction('LOKE sent them')).toBe('decision');
    expect(derivedAnswerPreview({ id: 'external-n1' }, 'Still waiting')?.[0]).toContain('asked again in 7 days');
    expect(derivedAnswerPreview({ id: 'question-n1' }, 'Stripe')?.[0]).toContain('Decision (…): Stripe');
  });

  it('answerer names go by first name', () => {
    expect(answererName('Dan Haas')).toBe('Dan');
    expect(answererName(null)).toBe('Dan');
  });

  it("a user's own answerer name wins over the first name", () => {
    expect(answererName('Daniel Haas', 'Dan')).toBe('Dan');
    expect(answererName('Daniel Haas', '  ')).toBe('Daniel');
    expect(answererName('Daniel Haas', null)).toBe('Daniel');
    expect(validateAnswererName('Dan')).toBeNull();
    expect(validateAnswererName(null)).toBeNull();
    expect(validateAnswererName('Dan Haas')).toMatch(/one word/);
    expect(validateAnswererName(3)).toMatch(/string/);
  });
});

describe('sessionWork — an agent can do it, with access the fleet lacks', () => {
  // Navy fe23acda, 28.12.2026.
  const IMAC = "The fleet can't reach the iMac (`ssh imac`), so the iPhone screenshots are not made yet. Run `deploy/store-screenshots.sh ios` in your own shell.";

  it('the iMac screenshots of fe23acda', () => {
    expect(sessionWork(IMAC)).toEqual({ work: IMAC, question: null });
    expect(classifyUnkinded({ id: 'me', blockedReason: IMAC }, [], () => false)).toMatchObject({ kind: 'session', question: null });
  });

  it('other access the fleet lacks', () => {
    for (const t of [
      'Needs ssh to support1: restart the importer and read its log',
      'There is no SSH key for the iMac here; build the app on the iMac',
      'Take the screenshots in the iPhone 16 simulator',
      'Export the board from a signed-in browser',
      'Can you run `make ios` on the iMac?',
    ])
      expect(sessionWork(t), t).not.toBeNull();
  });

  it("a person's things stay a person's", () => {
    for (const t of [
      'Tick Associated Domains on developer.apple.com',
      'Upload the build in App Store Connect from the iMac',
      'Enter the password on the iMac over ssh',
      'Pay the invoice',
      'Build on the iMac (ssh imac), then check it on a real phone',
      'Open the app on your iPhone and tap Scan',
      'Turn on the iMac, then ssh works again',
      'Upload the build to the store',
      "The fleet can't reach the vendor",
      'Still needs AWS: 1. bucket 2. restore test',
      // Somebody has to agree, or is waited for.
      'Dan has to confirm the migration; run it over ssh',
      'Waiting for the vendor to open ssh',
      // Live systems, and data that would be gone.
      'Deploy to production over ssh and drop the old table',
      'Delete the old backups over ssh on support1',
    ])
      expect(sessionWork(t), t).toBeNull();
    expect(classifyUnkinded({ id: 'me', blockedReason: 'Tick Associated Domains on developer.apple.com' }, [], () => false)).toEqual({ kind: 'person-step' });
  });

  it('the missing access in plain words, without naming ssh', () => {
    expect(sessionWork("The fleet can't reach the build server. Restart the importer there.")).not.toBeNull();
    // The four words spread over two sentences say something else.
    expect(sessionWork('The fleet built it. No access log on the server yet.')).toBeNull();
  });

  it('a long text is quick to read and stays with a person', () => {
    const repeat = (n: number) => "fleet can't reach ".repeat(n).trim();
    const start = performance.now();
    expect(sessionWork(repeat(110))).toBeNull(); // just under the limit
    expect(sessionWork(repeat(20_000))).toBeNull();
    expect(sessionWork(`Run it over ssh. ${'x'.repeat(2000)}`)).toBeNull();
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('a decision mixed in comes back apart from the work; without separate work it is only a question', () => {
    expect(sessionWork(`${IMAC} Should the old screenshots be deleted?\nOptions: Yes | No`)).toEqual({ work: IMAC, question: 'Should the old screenshots be deleted?\nOptions: Yes | No' });
    expect(sessionWork('1. Run `make ios` over ssh on the iMac. 2. Which icon — blue or red?')).toEqual({ work: '1. Run `make ios` over ssh on the iMac.', question: '2. Which icon — blue or red?' });
    expect(sessionWork('Should the build run on the iMac or on support1 (ssh)?')).toBeNull();
    expect(sessionWork('ssh is not there. Which host should it run on?')).toBeNull();
    // Answers offered, but what they answer is not said: a person reads it.
    expect(sessionWork('The build needs ssh. Options: Stripe | Adyen')).toBeNull();
  });

  it("a fleet worker's note only when it asks for that and the ticket is free", () => {
    const note = `Fleet worker claudia:slot1: needs a decision: ${IMAC}`;
    expect(workerSessionWork({ blockedReason: note })).toEqual({ work: IMAC, question: null });
    expect(workerSessionWork({ blockedReason: note, claimedBySession: 'claudia:slot1' })).toBeNull();
    expect(workerSessionWork({ blockedReason: 'Fleet worker claudia:slot1: needs a decision: which API version?' })).toBeNull();
    expect(workerSessionWork({ blockedReason: 'Fleet worker claudia:slot1: CI failed on PR #3; see it over ssh on the iMac' })).toBeNull();
  });
});
