import { describe, it, expect } from 'vitest';
import {
  autoCheckable,
  namedTickets,
  staleCheckable,
  blockerAnswerAction,
  blockerAnswerText,
  stepAnswerText,
  blockerAskNodeId,
  blockerFleetAction,
  briefAnswerAction,
  briefAskAiQuestion,
  briefAskNodeId,
  briefFromAnswer,
  buildBlockerAsk,
  buildBriefAsk,
  buildStepAsk,
  derivedAnswerPreview,
  derivedAskNodeId,
  isDerivedAsk,
  isPersonStepAsk,
  isStepOption,
  stepAnswerAction,
  stepAskNodeId,
  stepParts,
  stepNotYetDue,
  stepWaitingFor,
  isNotYetAsk,
} from '../humanSteps.js';
import { nextStepOf, stepSummaryOf } from '../stepText.js';
import { dispatchHold, dispatchSkipTag, holdTagPerson } from '../dispatch.js';
import { countAsks, splitOptionAnswer } from '../asks.js';

describe('stepNotYetDue', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const n = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, parentId: 'r', childrenIds: [], dependencies: [], percentComplete: 0, effortEstimate: 1, ...extra }) as never;
  const map = (...nodes: Array<{ id: string }>) => new Map(nodes.map((x) => [x.id, x])) as never;
  const fs = (targetNodeId: string, type: 'FS' | 'SS' | 'FF' | 'SF' = 'FS') => [{ targetNodeId, type, lag: 0 }];

  it('waits on an open predecessor of any dependency type, not on a done one or a missing one', () => {
    const nodes = map(n('open', { percentComplete: 40 }), n('done', { percentComplete: 100 }));
    expect(stepNotYetDue({ dependencies: fs('open'), startDate: null }, nodes, now)).toBe(true);
    expect(stepNotYetDue({ dependencies: fs('done'), startDate: null }, nodes, now)).toBe(false);
    for (const t of ['SS', 'FF', 'SF'] as const) expect(stepNotYetDue({ dependencies: fs('open', t), startDate: null }, nodes, now)).toBe(true);
    expect(stepNotYetDue({ dependencies: fs('gone'), startDate: null }, nodes, now)).toBe(false);
  });

  it('waits until its start date', () => {
    expect(stepNotYetDue({ dependencies: [], startDate: '2026-12-08' }, map(), now)).toBe(true);
    expect(stepNotYetDue({ dependencies: [], startDate: '2026-12-01' }, map(), now)).toBe(false);
    expect(stepNotYetDue({ dependencies: [], startDate: null }, map(), now)).toBe(false);
  });
});

describe('stepWaitingFor (Delegate 2/3)', () => {
  const n = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, text: `Ticket ${id}`, status: null, parentId: 'r', childrenIds: [], dependencies: [], percentComplete: 0, effortEstimate: 1, ...extra }) as never;
  const map = (...nodes: Array<{ id: string }>) => new Map(nodes.map((x) => [x.id, x])) as never;
  const dep = (targetNodeId: string, type: 'FS' | 'SS' | 'FF' | 'SF' = 'FS') => ({ targetNodeId, type, lag: 0 });
  const isDone = (s: string | null) => s === 'shipped';

  it('names each open predecessor once, by title — done by status or at 100 % is not waited for', () => {
    const nodes = map(n('a'), n('b', { status: 'shipped' }), n('c', { percentComplete: 100 }));
    const waits = stepWaitingFor({ dependencies: [dep('a'), dep('a', 'SS'), dep('b'), dep('c')] }, nodes, isDone);
    expect(waits).toEqual([{ nodeId: 'a', title: 'Ticket a', mapId: null }]);
  });

  it('asks `foreign` about another map\'s ticket: open = waited for, done or gone = not; without it, skipped', () => {
    const foreign = (id: string) => (id === 'x' ? { title: 'Lab check', mapId: 'm2', done: false } : id === 'y' ? { title: 'Old', mapId: 'm2', done: true } : undefined);
    const step = { dependencies: [dep('x', 'FF'), dep('y'), dep('z')] };
    expect(stepWaitingFor(step, map(), isDone, foreign)).toEqual([{ nodeId: 'x', title: 'Lab check', mapId: 'm2' }]);
    expect(stepWaitingFor(step, map(), isDone)).toEqual([]);
    expect(stepNotYetDue({ ...step, startDate: null }, map(), new Date(), isDone, foreign)).toBe(true);
  });

  it('a step ask carries what it waits for, is "not yet" and stays out of the counts', () => {
    const waits = [{ nodeId: 'a', title: 'Ticket a', mapId: null }];
    const notYet = buildStepAsk({ id: 'b', text: 'Confirm B', tags: ['needs-human'] }, 'm', waits);
    const due = buildStepAsk({ id: 'c', text: 'Confirm C', tags: ['needs-human'] }, 'm');
    expect(notYet.waitingFor).toEqual(waits);
    expect(isNotYetAsk(notYet)).toBe(true);
    expect(due.waitingFor).toBeUndefined();
    expect(isNotYetAsk(due)).toBe(false);
    const c = countAsks([notYet, due].map((ask) => ({ ask, status: 'open' as const })));
    expect(c).toMatchObject({ total: 1, notYet: 1, byAnswerer: { Dan: 1 } });
  });
});

describe('a step for reading', () => {
  it('without a next-step line the row shows the description\'s first paragraph, headings skipped', () => {
    expect(stepSummaryOf('## Goal\nA fleet is its own thing.\n\n## Target\nmore')).toBe('A fleet is its own thing.');
    expect(stepSummaryOf(null)).toBeNull();
    const ask = buildStepAsk({ id: 'n3', text: 'Ingress', tags: ['needs-human'], description: 'MEDIUM. Block the master realm.' }, 'm');
    expect(ask.question).toBe('MEDIUM. Block the master realm.');
  });

  it('"Left: a; b; c" is a numbered run under its lead (the Play internal-testing step)', () => {
    const t =
      'Next step: 2026-10-14: internal testing works — 0.1.1 (357) installed from Play. Left: app-signing SHA-256 into NAVY_ANDROID_CERT_SHA256; Play service account for uploads (deploy/play-upload.mjs); closed test with ≥12 testers for 14 days; deobfuscation ticket 0f956365.';
    expect(stepParts(t)).toEqual({
      lead: 'Next step: 2026-10-14: internal testing works — 0.1.1 (357) installed from Play. Left:',
      items: ['app-signing SHA-256 into NAVY_ANDROID_CERT_SHA256', 'Play service account for uploads (deploy/play-upload.mjs)', 'closed test with ≥12 testers for 14 days', 'deobfuscation ticket 0f956365'],
      tail: '',
      ordered: true,
    });
  });

  it('"a → b → c" is a numbered run, text after it stays the tail (the Garmin step)', () => {
    const t = 'Parked: the server will move. Sync needs: privacy policy online → Garmin application → approval → ~1 day build. Then ship.';
    expect(stepParts(t)).toEqual({
      lead: 'Parked: the server will move. Sync needs:',
      items: ['privacy policy online', 'Garmin application', 'approval', '~1 day build'],
      tail: 'Then ship.',
      ordered: true,
    });
  });

  it('an audit finding is bullets under its severity; e.g. and file names do not split', () => {
    const t =
      'MEDIUM (needs prior RCE in the web app). navy-web.service:37 ReadWritePaths=/opt/navy-releases, e.g. rollback.sh (rollback.sh:5) is writable. redeploy.sh reads from /opt/navy so it is fine. Fix: root-owned release dirs.';
    expect(stepParts(t)).toEqual({
      lead: 'MEDIUM (needs prior RCE in the web app).',
      items: [
        'navy-web.service:37 ReadWritePaths=/opt/navy-releases, e.g. rollback.sh (rollback.sh:5) is writable.',
        'redeploy.sh reads from /opt/navy so it is fine.',
        'Fix: root-owned release dirs.',
      ],
      tail: '',
      ordered: false,
    });
    expect(stepParts('LOW / policy. Height is health data. The team API returns it.').lead).toBe('LOW / policy.');
  });

  it('a plain paragraph, two "→" or one ";" stay one paragraph', () => {
    expect(stepParts('Needs a check on a real phone: fontWeight → Inter bold.').items).toEqual([]);
    expect(stepParts('Dry run first; then --apply.').items).toEqual([]);
    expect(stepParts('Tagged needs-human — the fleet leaves it to a person.').items).toEqual([]);
  });
});

describe('a person\'s steps', () => {
  it('read the next step from a markdown or rich-text description', () => {
    expect(nextStepOf('**Next step (a person): check on a real phone**\n\nInter everywhere.')).toBe('check on a real phone');
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Next step (a person): upload the AAB' }] }] };
    expect(nextStepOf(doc)).toBe('upload the AAB');
    expect(nextStepOf('Just a description')).toBeNull();
    expect(nextStepOf(null)).toBeNull();
  });

  it('a step row names the node, its tag and its next step; Done / Fleet can do it', () => {
    const ask = buildStepAsk(
      { id: 'n1', text: 'Typeface', tags: ['ui', 'needs-human'], description: '**Next step (a person): check on a real phone**', priority: 'P3', percentComplete: 40 },
      'map-1',
    );
    expect(ask).toMatchObject({
      id: 'step-n1',
      map_id: 'map-1',
      hint: 'ops-task',
      answerer: 'Dan',
      options: ['Done', 'Fleet can do it'],
      question: 'Next step: check on a real phone',
      unblocks: { node_id: 'n1', node_status: 'needs-human · 40 %' },
    });
    // Held for a decision (loke-helpdesk#114): the blocker is the question, also over an AI draft; a person's own line wins.
    const held = { id: 'n4', text: 'Rules', tags: ['needs-human'], description: 'Gap 3 of 13.', blockedReason: 'Dan to decide: helpdesk or engine?' };
    const draft = { statusOnly: false, step: 'Read the doc', doneMeans: null };
    expect(buildStepAsk(held, 'm', [], null, draft)).toMatchObject({ question: 'Next step: Dan to decide: helpdesk or engine?', step: { yourStep: 'Dan to decide: helpdesk or engine?', draft: { yourStep: false }, about: null } });
    expect(buildStepAsk({ ...held, blockedReason: 'Fleet worker gamora:slot1: needs a key' }, 'm').step?.yourStep).toBe('needs a key');
    expect(buildStepAsk({ ...held, description: 'Next step (a person): Call Andy' }, 'm').step?.yourStep).toBe('Call Andy');
    expect(buildStepAsk({ id: 'n2', text: 'x', tags: ['kira-skip'] }, 'm').question).toBe('Unclear what is left — Discuss or open the ticket');
    expect(stepAskNodeId('step-n1')).toBe('n1');
    expect(stepAskNodeId('#12')).toBeNull();
  });

  it('answers map to fixes; free text is a decision that hands the ticket back unless kept (#619)', () => {
    expect(stepAnswerAction('Done')).toBe('mark-done');
    expect(stepAnswerAction('Fleet can do it')).toBe('to-fleet');
    expect(stepAnswerAction('yes, allow it. But keep a dry-run option')).toBe('to-fleet');
    expect(stepAnswerAction('yes', 'done')).toBe('mark-done');
    expect(stepAnswerAction('waiting for the key from Thomas', 'mine')).toBe('needs-human');
    expect(stepAnswerAction('Done', 'mine')).toBe('mark-done');
    expect(isStepOption('Fleet can do it')).toBe(true);
    expect(isStepOption('yes')).toBe(false);
  });

  it('an answer that starts with an option is that option; the rest is its note', () => {
    expect(blockerAnswerAction('Fleet can fix it — resolve the conflict of PR #191 with main')).toBe('fleet-fix');
    expect(blockerAnswerText('Fleet can fix it — resolve the conflict of PR #191 with main')).toBe('resolve the conflict of PR #191 with main');
    expect(blockerAnswerAction('fleet can fix it - rebase')).toBe('fleet-fix');
    expect(blockerAnswerAction('Unblocked, the key arrived')).toBe('clear-blocker');
    expect(blockerAnswerAction('Done.')).toBe('mark-done');
    expect(blockerAnswerText('Done.')).toBe('');
    expect(blockerAnswerAction('Something else')).toBe('needs-human');
    expect(blockerAnswerText('Something else')).toBe('Something else');
    expect(blockerAnswerAction('Donezo')).toBe('needs-human');
    expect(stepAnswerAction('Fleet can do it: x', 'mine')).toBe('to-fleet');
    expect(stepAnswerText('Fleet can do it: x')).toBe('x');
    expect(stepAnswerAction('Done.', 'mine')).toBe('mark-done');
    expect(isStepOption('Done.')).toBe(true);
    expect(isStepOption('Fleet can do it: x')).toBe(false);
    expect(stepAnswerAction('Something else', 'mine')).toBe('needs-human');
    expect(stepAnswerText('Something else')).toBe('Something else');
    expect(stepAnswerAction('fleet-fix the branch', 'mine')).toBe('needs-human');
    expect(splitOptionAnswer('1+4 now, GPU later — re-pick', ['1+4 now', '1+4 later'])).toEqual({ option: '1+4 now', rest: 'GPU later — re-pick' });
  });

  it('derived rows preview their own writes; collector rows are not derived', () => {
    expect(isDerivedAsk({ id: 'stalled-n1' })).toBe(true);
    expect(isDerivedAsk({ id: 'step-n1' })).toBe(true);
    expect(isDerivedAsk({ id: 'fleet-50c69fc2' })).toBe(false);
    expect(derivedAnswerPreview({ id: 'step-n1' }, 'Fleet can do it')?.[0]).toMatch(/back to the queue/);
    expect(derivedAnswerPreview({ id: 'step-n1' }, 'ask Thomas', 'mine')?.[0]).toBe('Node: "Next step (a person): ask Thomas" at the top of the description — the step stays yours');
    expect(derivedAnswerPreview({ id: 'step-n1' }, 'yes')).toEqual([
      'Node: "Decision (…): yes" in place of the next step, and as a comment on the linked issue',
      expect.stringMatching(/back to the queue/),
    ]);
    expect(derivedAnswerPreview({ id: 'step-n1' }, 'yes', 'done')?.[1]).toMatch(/done, 100 %/);
    expect(derivedAnswerPreview({ id: 'stalled-n1' }, 'Back to the queue')?.[0]).toMatch(/progress kept/);
    expect(derivedAnswerPreview({ id: 'stalled-n1' }, 'For a person')?.[0]).toMatch(/Your steps/);
    expect(derivedAnswerPreview({ id: 'fleet-1' }, 'Done')).toBeNull();
  });
});

describe('a blocker as a step (Sonarpipe, 22.10.2026)', () => {
  const reason = 'Fleet worker big-blower:slot1:fleet-worker: CI failed on PR #995 (445fab60). Fix the branch or close the PR; it merges by itself once CI is green.';
  const pr = { provider: 'gitea', externalId: 'dan/Sonarpipe#995', url: 'https://git.example/dan/Sonarpipe/pulls/995', syncEnabled: true, lastSyncedAt: null, isPullRequest: true, state: 'open' as const };

  it('the row says the reason, links the PR and names the claim', () => {
    const ask = buildBlockerAsk({ id: 'n1', text: 'Beacon identity', blockedReason: reason, externalLinks: [pr], percentComplete: 90, claimedBySession: 'big-blower:slot1:fleet-worker' }, 'm');
    expect(ask).toMatchObject({
      id: 'blocker-n1',
      question: `Blocked: ${reason}`,
      options: ['Fleet can fix it', 'Unblocked', 'Done'],
      url: pr.url,
      sources: ['mindblown-blocker'],
      unblocks: { node_id: 'n1', node_status: 'blocked · 90 %', claimed_by: 'big-blower:slot1:fleet-worker', pr: pr.url, pr_state: 'open' },
    });
    expect(blockerAskNodeId('blocker-n1')).toBe('n1');
    expect(derivedAskNodeId('blocker-n1')).toBe('n1');
    expect(derivedAskNodeId('stalled-n2')).toBe('n2');
    expect(isDerivedAsk(ask)).toBe(true);
    // It needs an answer: a question, not a to-do.
    expect(isPersonStepAsk(ask)).toBe(false);
    expect(isPersonStepAsk({ id: 'step-n1' })).toBe(true);
    expect(isPersonStepAsk({ id: 'stalled-n1' })).toBe(false);
  });

  it('Fleet can fix it: the held PR is reworked (fleet-fix), anything else is a check run (fleet-check)', () => {
    const conflict = buildBlockerAsk({ id: 'n2', text: 'x', blockedReason: 'Fleet worker h:slot1:fleet-worker: PR #22 has merge conflicts with its base. Resolve them.', claimedBySession: 'h:slot1:fleet-worker' }, 'm');
    const vendor = buildBlockerAsk({ id: 'n3', text: 'x', blockedReason: 'Waiting for the vendor' }, 'm');
    const released = buildBlockerAsk({ id: 'n4', text: 'x', blockedReason: 'Fleet worker h:slot1:fleet-worker: CI failed on PR #9 (abc).' }, 'm');
    expect(conflict.options).toEqual(['Fleet can fix it', 'Unblocked', 'Done']);
    expect(vendor.options).toEqual(['Fleet can fix it', 'Unblocked', 'Done']);
    expect(blockerAnswerAction('Fleet can fix it')).toBe('fleet-fix');
    expect(blockerFleetAction(conflict)).toBe('fleet-fix');
    expect(blockerFleetAction(vendor)).toBe('fleet-check');
    expect(blockerFleetAction(released)).toBe('fleet-fix');
    expect(released.unblocks.pr).toBe('#9'); // no PR link: the worker's note names it // the worker follows its PR from its claim file, MindBlown's claim or not
    expect(derivedAnswerPreview(conflict, 'Fleet can fix it')?.[0]).toMatch(/tagged fleet-fix/);
    expect(derivedAnswerPreview(vendor, 'Fleet can fix it')?.[0]).toMatch(/tagged fleet-check/);
  });

  it('the automatic check takes only a fleet worker\'s give-up', () => {
    const w = 'Fleet worker h:slot1:fleet-worker: ';
    const ask = (blockedReason: string | null, claimedBySession: string | null = null) => buildBlockerAsk({ id: 'n', text: 'x', blockedReason, claimedBySession }, 'm');
    expect(autoCheckable(ask(`${w}the agent ran past 60 min and was stopped. Partial work: branch b in /w.`))).toBe(true);
    expect(autoCheckable(ask(`${w}the agent finished without changing anything.`))).toBe(true);
    // a person's blocker, a Stop, a hold
    expect(autoCheckable(ask('Waiting for the vendor'))).toBe(false);
    expect(autoCheckable(ask(null))).toBe(false);
    // the worker's notes on its PR, and its agent's question
    expect(autoCheckable(ask(`${w}CI failed on PR #9 (abc).`))).toBe(false);
    expect(autoCheckable(ask(`${w}PR #9 came from a ticket approved for a PR only. Review it and merge it by hand.`))).toBe(false);
    expect(autoCheckable(ask(`${w}PR #9 was closed without merging.`))).toBe(false);
    expect(autoCheckable(ask(`${w}needs a decision: which API version?`))).toBe(false);
    // an operator's fleet-worker stop on the host; a restart's interruption is a give-up
    expect(autoCheckable(ask(`${w}rethinking it. Partial work: branch b in /w. Clear the blocker to requeue it.`))).toBe(false);
    expect(autoCheckable(ask(`${w}interrupted — the worker stopped mid-ticket. Partial work: branch b. Clear the blocker to requeue it.`))).toBe(true);
    // still claimed: a worker holds it
    expect(autoCheckable(ask(`${w}the agent exited with 1.`, 'h:slot1:fleet-worker'))).toBe(false);
  });

  it('a stale check: a fleet give-up or its agent\'s question, never a person\'s blocker or a PR note; it names its tickets', () => {
    const w = 'Fleet worker h:slot2:fleet-worker: ';
    const ask = (blockedReason: string, claimedBySession: string | null = null) => buildBlockerAsk({ id: 'n', text: 'x', blockedReason, claimedBySession }, 'm');
    const question = ask(`${w}needs a decision: #492 is merged (a39fd60). #494 (approve) is still open; PR #590 is a draft. #494 first.`);
    expect(staleCheckable(question)).toBe(true);
    expect(namedTickets(question)).toEqual([492, 494]);
    expect(namedTickets({ question: 'see claude-fleet#95, PRs #590, o/r#7; waits for #12.' })).toEqual([12]);
    expect(staleCheckable(ask(`${w}the agent exited with 1.`))).toBe(true);
    expect(staleCheckable(ask('Waiting for #494'))).toBe(false);
    expect(staleCheckable(ask(`${w}CI failed on PR #9 (abc).`))).toBe(false);
    expect(staleCheckable(ask(`${w}needs a decision: wait for #494?`, 'h:slot2:fleet-worker'))).toBe(false);
  });

  it('Unblocked clears, Done finishes, text is a person\'s next step', () => {
    expect(blockerAnswerAction('Unblocked')).toBe('clear-blocker');
    expect(blockerAnswerAction('Done')).toBe('mark-done');
    expect(blockerAnswerAction('bump webpki on main first')).toBe('needs-human');
    expect(derivedAnswerPreview({ id: 'blocker-n1' }, 'Unblocked')?.[0]).toMatch(/blocker cleared/);
  });
});

describe('a ticket that needs a brief (28.10.2026)', () => {
  it('is a question: its own id, Done or free text, the text becomes the description', () => {
    const ask = buildBriefAsk({ id: 'n1', text: 'Show durations', priority: 'P2' }, 'm1');
    expect(ask).toMatchObject({ id: 'brief-n1', title: 'Show durations', options: ['Done'], priority: 'P2', unblocks: { node_id: 'n1', node_status: 'needs a brief' } });
    expect(ask.question).toMatch(/^Needs a brief: /);
    expect(briefAskNodeId('brief-n1')).toBe('n1');
    expect(derivedAskNodeId('brief-n1')).toBe('n1');
    expect(isDerivedAsk(ask)).toBe(true);
    expect(isPersonStepAsk(ask)).toBe(false);
    expect(briefAnswerAction('Done')).toBe('mark-done');
    expect(briefAnswerAction('Add a duration column')).toBe('write-brief');
    expect(derivedAnswerPreview(ask, 'Add a duration column')?.[0]).toBe('Node: "Add a duration column" becomes the description — the fleet takes it on its next pull');
  });
});

describe('a brief the AI could not write (19.11.2026)', () => {
  it('the row asks the AI\'s question, not a generic "write a brief"', () => {
    const ask = buildBriefAsk({ id: 'n1', text: 'Persona files' }, 'm1', 'Which characters need a persona file?');
    expect(ask.id).toBe('brief-n1');
    expect(ask.question).toContain('Which characters need a persona file?');
    expect(ask.question).not.toMatch(/^Needs a brief: /);
    expect(briefAskAiQuestion(ask)).toBe('Which characters need a persona file?');
    // The answer is written with the question, so the worker reads what it is about.
    expect(briefFromAnswer(ask, 'Avatar and Narrator')).toBe('Which characters need a persona file?\nAvatar and Narrator');
  });

  it('the generic row keeps the answer as it is', () => {
    const ask = buildBriefAsk({ id: 'n1', text: 'Show durations' }, 'm1', null);
    expect(briefAskAiQuestion(ask)).toBeNull();
    expect(briefFromAnswer(ask, ' Add a duration column ')).toBe('Add a duration column');
  });
});

describe('needs-<person> holds the ticket for that person (19.11.2026)', () => {
  const approved = { state: 'approved', merge: 'auto', by: null, at: '2026-11-19T00:00:00.000Z' } as const;

  it('needs-dan is a skip tag, held, and the step row goes to Dan', () => {
    expect(holdTagPerson('needs-dan')).toBe('Dan');
    expect(holdTagPerson('needs-rita')).toBe('Rita');
    expect(dispatchSkipTag({ tags: ['ui', 'needs-dan'] })).toBe('needs-dan');
    expect(dispatchHold({ tags: ['needs-dan'], blockedReason: null, approval: approved })).toMatchObject({ tag: 'needs-dan' });
    const ask = buildStepAsk({ id: 'n1', text: 'Test live: login', tags: ['needs-dan'] }, 'm1');
    expect(ask.answerer).toBe('Dan');
    expect(buildStepAsk({ id: 'n2', text: 'Ship it', tags: ['needs-mia-review'] }, 'm1').answerer).toBe('Mia');
  });

  it('needs-brief is no person — the pull\'s own trace does not hold', () => {
    expect(holdTagPerson('needs-brief')).toBeNull();
    expect(dispatchSkipTag({ tags: ['needs-brief'] })).toBeNull();
    expect(dispatchHold({ tags: ['needs-brief'], blockedReason: null, approval: approved })).toBeNull();
  });

  it('the fixed list keeps its rows with Dan; needs-human names nobody', () => {
    expect(holdTagPerson('needs-human')).toBeNull();
    expect(dispatchSkipTag({ tags: ['needs-human'] })).toBe('needs-human');
    expect(buildStepAsk({ id: 'n3', text: 'x', tags: ['needs-human'] }, 'm1').answerer).toBe('Dan');
  });
});
