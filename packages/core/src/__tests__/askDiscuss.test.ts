import { describe, expect, it } from 'vitest';
import {
  askRecheckLine,
  discussAnswerInput,
  discussProposalText,
  discussSeed,
  discussSystemPrompt,
  openRecheck,
  parseDiscussProposal,
  parseRecheckQuestion,
} from '../askDiscuss.js';
import type { Ask, AskRow } from '../asks.js';
import { stepAnswerAction } from '../humanSteps.js';

const ask = (over: Partial<Ask> = {}): Ask => ({
  id: '#42',
  ticket: 42,
  requirement: null,
  title: 'Zendesk import',
  url: 'https://example.test/issues/42',
  sources: [],
  question: 'Is the Zendesk token still needed?',
  question_author: 'fleet',
  options: ['Keep it', 'Remove it'],
  answerer: 'Dan',
  hint: 'decision',
  priority: 'P2',
  milestone: null,
  needs_version: false,
  idle_hours: 3,
  unblocks: { node_id: 'n1', node_title: null, node_status: null, claimed_by: null, worker: null, pr: 77, pr_state: 'open' },
  moot: false,
  ...over,
});

const row = (over: Partial<AskRow> = {}): AskRow => ({
  ask: ask(),
  mapId: 'm1',
  status: 'open',
  pushedAt: '2026-12-25T09:00:00Z',
  firstSeenAt: '2026-12-25T09:00:00Z',
  answer: null,
  answeredBy: null,
  answeredAt: null,
  writes: [],
  workerPending: false,
  ...over,
});

describe('parseDiscussProposal', () => {
  it('takes an option as the ask spells it, with a note', () => {
    const p = parseDiscussProposal({ decision: 'keep it — we connected with OAuth', why: 'OAuth replaced the token.' }, ask());
    expect(p).toEqual({ action: 'answered', decision: 'Keep it — we connected with OAuth', next: null, why: 'OAuth replaced the token.' });
  });

  it('keeps free text and a next', () => {
    const p = parseDiscussProposal({ decision: 'Ask Dennis first', next: 'mine', why: 'He owns it.' }, ask());
    expect(p).toMatchObject({ action: 'answered', decision: 'Ask Dennis first', next: 'mine' });
  });

  it('refuses an answer without decision or why, and unknown actions', () => {
    expect(parseDiscussProposal({ why: 'x' }, ask())).toMatch(/decision is required/);
    expect(parseDiscussProposal({ decision: 'Keep it' }, ask())).toMatch(/why is required/);
    expect(parseDiscussProposal({ action: 'delegate', decision: 'x', why: 'y' }, ask())).toMatch(/action must be/);
    expect(parseDiscussProposal({ decision: 'x', why: 'y', next: 'soon' }, ask())).toMatch(/next must be/);
  });

  it('a deploy question takes only a probe URL or none — what the answer route accepts', () => {
    const probeAsk = ask({ id: 'deploy-probe-87335fa2-96ae-4954-9b12-5c4295c07370', options: ['None — not deployed'] });
    // Confirmed three times on prod (25.12) and refused by the route each time: refuse it here instead.
    expect(parseDiscussProposal({ decision: 'Deployed on the portal host; add a version endpoint later', why: 'No probe yet.' }, probeAsk)).toMatch(/only the probe URL/);
    expect(parseDiscussProposal({ decision: 'none — the POC runs locally', why: 'Not deployed.' }, probeAsk)).toMatchObject({ action: 'answered', decision: 'None — not deployed' });
    expect(parseDiscussProposal({ decision: 'The probe is https://portal.example.test/api/version', why: 'It returns the commit.' }, probeAsk)).toMatchObject({
      action: 'answered',
      decision: 'https://portal.example.test/api/version',
    });
    // Later / obsolete stay free.
    expect(parseDiscussProposal({ action: 'later', why: 'Not decided yet.' }, probeAsk)).toMatchObject({ action: 'later' });
  });

  it('a blocker takes one of its options, with a note', () => {
    const blocker = ask({ id: 'blocker-n1', options: ['Fleet can fix it', 'Unblocked', 'Done'] });
    expect(parseDiscussProposal({ decision: 'unblocked: the TPM test passed', why: 'x' }, blocker)).toMatchObject({ decision: 'Unblocked — the TPM test passed', next: null });
    expect(parseDiscussProposal({ decision: 'unblock', next: 'fleet', why: 'x' }, blocker)).toMatchObject({ decision: 'Unblocked', next: null });
    expect(parseDiscussProposal({ decision: 'Done', next: 'done', why: 'x' }, blocker)).toMatchObject({ decision: 'Done', next: null });
    // Free text would make it a person's step; `next` is not read by the route.
    expect(parseDiscussProposal({ decision: 'Use the software TPM', why: 'x' }, blocker)).toMatch(/one of its options — Fleet can fix it, Unblocked, Done/);
    expect(parseDiscussProposal({ decision: 'Unblocked', next: 'done', why: 'x' }, blocker)).toMatch(/next has no effect/);
    expect(parseDiscussProposal({ action: 'later', why: 'x' }, blocker)).toMatchObject({ action: 'later' });
  });

  it('a missing brief takes free text, or Done alone', () => {
    const brief = ask({ id: 'brief-n1', options: ['Done'] });
    expect(parseDiscussProposal({ decision: 'List the open Gitea issues.\nRead-only.', why: 'x' }, brief)).toMatchObject({ decision: 'List the open Gitea issues.\nRead-only.', next: null });
    expect(parseDiscussProposal({ decision: 'done', why: 'x' }, brief)).toMatchObject({ decision: 'Done' });
    // The route would write this as the description.
    expect(parseDiscussProposal({ decision: 'Done — built in #12', why: 'x' }, brief)).toMatch(/stands alone/);
    expect(parseDiscussProposal({ decision: 'List the issues', next: 'done', why: 'x' }, brief)).toMatch(/next has no effect/);
  });

  describe('a to-do (step-*)', () => {
    const step = ask({ id: 'step-n1', options: ['Done', 'Fleet can do it'] });
    const propose = (o: Record<string, unknown>) => parseDiscussProposal({ why: 'x', ...o }, step);
    /** What the route does with the confirmed proposal (derivedAsks plannedFix). */
    const routed = (o: Record<string, unknown>) => {
      const p = propose(o);
      if (typeof p === 'string') throw new Error(p);
      const input = discussAnswerInput(p, 'Dan');
      return { decision: input.decision, does: stepAnswerAction(input.decision!, input.next) };
    };

    it('Done and Fleet can do it, with a note', () => {
      expect(routed({ decision: 'done' })).toEqual({ decision: 'Done', does: 'mark-done' });
      expect(routed({ decision: 'mark done: tested on the bench', next: 'done' })).toEqual({ decision: 'Done — tested on the bench', does: 'mark-done' });
      expect(routed({ decision: 'fleet can do it - only the docs are left', next: 'fleet' })).toEqual({ decision: 'Fleet can do it — only the docs are left', does: 'to-fleet' });
      expect(propose({ decision: 'Done', next: 'done' })).toMatchObject({ next: null });
    });

    it('free text is the new next step and stays the person\'s, on one line as the row reads it', () => {
      expect(routed({ decision: 'Read section 4 and sign it off' })).toEqual({ decision: 'Read section 4 and sign it off', does: 'needs-human' });
      expect(routed({ decision: 'Next step (a person): **Read** section 4\n\nand sign it off', next: 'mine' })).toEqual({ decision: 'Read section 4 and sign it off', does: 'needs-human' });
      expect(propose({ decision: '**' })).toMatch(/decision is empty/);
    });

    it('later is taken; obsolete would leave the ticket open and unseen', () => {
      expect(propose({ action: 'later' })).toMatchObject({ action: 'later', decision: null, next: null });
      expect(propose({ action: 'obsolete' })).toMatch(/propose "Done"/);
    });

    it('refuses a next the answer does not carry', () => {
      expect(propose({ decision: 'Done', next: 'mine' })).toMatch(/next has no effect on "Done"/);
      expect(propose({ decision: 'Fleet can do it', next: 'done' })).toMatch(/next has no effect on "Fleet can do it"/);
      expect(propose({ decision: 'Read section 4', next: 'fleet' })).toMatch(/propose "Fleet can do it"/);
      expect(propose({ decision: 'Read section 4', next: 'done' })).toMatch(/propose "Done"/);
    });
  });

  it('later and obsolete need no decision and carry no next', () => {
    expect(parseDiscussProposal({ action: 'later', why: 'Waiting on Dennis.', next: 'done' }, ask())).toEqual({ action: 'later', decision: null, next: null, why: 'Waiting on Dennis.' });
    expect(parseDiscussProposal({ action: 'obsolete', decision: 'PR merged', why: 'Done already.' }, ask())).toMatchObject({ action: 'obsolete', decision: 'PR merged' });
  });
});

describe('discussAnswerInput / discussProposalText', () => {
  it('is the answer_ask input the card sends on confirm', () => {
    expect(discussAnswerInput({ action: 'answered', decision: 'Keep it', next: 'done', why: 'w' }, 'Dan')).toEqual({ action: 'answered', decision: 'Keep it', by: 'Dan', next: 'done' });
    expect(discussAnswerInput({ action: 'later', decision: null, next: null, why: 'w' }, 'Dan')).toEqual({ action: 'later', by: 'Dan' });
    expect(discussAnswerInput({ action: 'obsolete', decision: 'merged', next: null, why: 'w' }, 'Dan')).toEqual({ action: 'obsolete', by: 'Dan', decision: 'merged' });
  });

  it('says what confirming does', () => {
    expect(discussProposalText({ action: 'answered', decision: 'Keep it', next: 'done', why: 'w' })).toBe('Keep it (closes the ticket)');
    expect(discussProposalText({ action: 'obsolete', decision: null, next: null, why: 'w' })).toMatch(/^Obsolete/);
  });
});

describe('re-check requests', () => {
  const r = { question: 'Is OAuth live on support1?', requestedBy: 'Dan', requestedAt: '2026-12-25T10:00:00Z' };

  it('is open until a check at or after it is written', () => {
    expect(openRecheck(r, null)).toBe(r);
    expect(openRecheck(r, '2026-12-25T09:00:00Z')).toBe(r);
    expect(openRecheck(r, '2026-12-25T10:00:00Z')).toBeNull();
    expect(openRecheck(null, null)).toBeNull();
  });

  it('validates the question and prints the line the check pass reads', () => {
    expect(parseRecheckQuestion('  Is  OAuth live? ')).toBe('Is OAuth live?');
    expect(parseRecheckQuestion('')).toEqual({ error: expect.stringMatching(/required/) });
    expect(askRecheckLine(r)).toBe('RE-CHECK ASKED by Dan 2026-12-25 10:00 UTC: Is OAuth live on support1? — verify, then recommend_ask');
  });
});

describe('discussSeed', () => {
  it('carries the ask, its check, the re-check and the ticket — description as plain text', () => {
    const seed = discussSeed(
      row({
        check: { verdict: 'recommend', recommendation: 'Remove it', reason: 'Nothing reads it.', evidence: ['grep: no use of ZENDESK_TOKEN'], checkedAt: '2026-12-25T08:00:00Z', checkedBy: 'check pass', stale: null },
        recheck: { question: 'OAuth live?', requestedBy: 'Dan', requestedAt: '2026-12-25T10:00:00Z' },
      }),
      { mapId: 'm1', mapName: 'Support', ticket: { id: 'n1', text: 'Zendesk import', status: 'blocked', description: '<p>Imports <b>tickets</b></p>', blockedReason: 'needs a decision' } },
    );
    expect(seed).toContain('Ask #42 (ticket #42) on the map "Support" (mapId m1)');
    expect(seed).toContain('Options: Keep it | Remove it');
    expect(seed).toContain('Recommendation (AI suggestion): Remove it — Nothing reads it.');
    expect(seed).toContain('Evidence: grep: no use of ZENDESK_TOKEN');
    expect(seed).toContain('RE-CHECK ASKED by Dan');
    expect(seed).toContain('PR 77 (open)');
    expect(seed).toContain('Ticket node [id:n1] "Zendesk import" — status blocked');
    expect(seed).toContain('Description:\nImports tickets');
  });

  it('says when there is no check', () => {
    expect(discussSeed(row(), { mapId: 'm1', mapName: 'S', ticket: null })).toContain('Last check: none yet.');
  });

  it('on a to-do the prompt asks what is left and names the answers a to-do takes', () => {
    const prompt = discussSystemPrompt('SEED', { canRecheck: true, step: true });
    for (const t of ['one of their own to-dos', 'what is actually left', 'decision "Done"', 'decision "Fleet can do it"', 'the new next step', 'nothing is recorded until they press it']) expect(prompt).toContain(t);
    expect(discussSystemPrompt('SEED', { canRecheck: true })).not.toContain('to-do');
  });

  it('the prompt frames the ask as data and offers the re-check only when allowed', () => {
    expect(discussSystemPrompt('SEED', { canRecheck: true })).toContain('call request_recheck');
    expect(discussSystemPrompt('SEED', { canRecheck: false })).not.toContain('call request_recheck');
    expect(discussSystemPrompt('SEED', { canRecheck: true })).toContain('<ask>\nSEED\n</ask>');
    expect(discussSystemPrompt('SEED', { canRecheck: true })).toContain('nothing is recorded until they press it');
  });
});
