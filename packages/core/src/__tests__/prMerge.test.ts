import { describe, it, expect } from 'vitest';
import { waitLabel, NO_CI_GRACE_MS, mergeRefusal, approvalRefusal, noteRefusal } from '../prMerge.js';
import {
  pendingNote,
  missedNoteAskCommentId,
  buildMissedNoteAsk,
  fleetPushesTo,
  nextHeadSince,
  buildStuckNoteAsk,
  stuckNoteAskCommentId,
} from '../noteHold.js';
import { isDerivedAsk } from '../humanSteps.js';

describe('mergeRefusal — a note to the agent newer than the head (NOTE_PENDING)', () => {
  const pr = { state: 'open' as const, merged: false, draft: false, headSha: 'abcdef1234567890', mergeable: true, number: 835 };
  const green = [{ name: 'ci', state: 'success' as const, url: null }];
  const note = { by: 'Dan', at: '2026-12-10T11:11:00Z' };

  it('a note newer than the head commit holds the PR, with who and when', () => {
    const r = mergeRefusal(pr, green, 'abcdef1', { notes: [note], headAt: '2026-12-10T10:50:00Z' });
    expect(r?.code).toBe('NOTE_PENDING');
    expect(r?.message).toBe(
      'Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC) — wait for its new commit, or withdraw the note (on the ticket card, or here)',
    );
  });

  it('a head pushed after the note ends the hold', () => {
    expect(mergeRefusal(pr, green, 'abcdef1', { notes: [note], headAt: '2026-12-10T11:30:00Z' })).toBeNull();
  });

  it('no note, or no hold input: no refusal', () => {
    expect(mergeRefusal(pr, green, 'abcdef1', { notes: [], headAt: null })).toBeNull();
    expect(mergeRefusal(pr, green, 'abcdef1')).toBeNull();
  });

  it('an unknown head time holds (it ends with a commit seen after the note, or a withdrawal)', () => {
    expect(mergeRefusal(pr, green, 'abcdef1', { notes: [note], headAt: null })?.code).toBe('NOTE_PENDING');
  });

  it('names the newest note that is newer than the head', () => {
    const older = { by: 'Ann', at: '2026-12-10T09:00:00Z' };
    const newer = { by: 'Bo', at: '2026-12-10T12:00:00Z' };
    expect(pendingNote([older, newer], '2026-12-10T10:00:00Z')).toEqual(newer);
    expect(pendingNote([older], '2026-12-10T10:00:00Z')).toBeNull();
  });

  it('a picked-up note holds until a push after its pickup, not after its writing (#837 review)', () => {
    // Written 10:01; the worker's push of a 10:00 commit lands 10:02; the worker takes the note at 10:03.
    const picked = { id: 'c1', by: 'Dan', at: '2026-12-10T10:01:00Z', deliveredAt: '2026-12-10T10:03:00Z' };
    expect(pendingNote([picked], '2026-12-10T10:02:00Z')).toEqual(picked);
    expect(mergeRefusal(pr, green, 'abcdef1', { notes: [picked], headAt: '2026-12-10T10:02:00Z' })?.code).toBe('NOTE_PENDING');
    // The fix run's push after the pickup ends it.
    expect(pendingNote([picked], '2026-12-10T10:20:00Z')).toBeNull();
    // Not yet picked up: its writing counts.
    expect(pendingNote([{ ...picked, deliveredAt: null }], '2026-12-10T10:02:00Z')).toBeNull();
  });

  it('names every note that holds, for a withdrawal', () => {
    const a = { id: 'a', by: 'Ann', at: '2026-12-10T11:00:00Z' };
    const b = { id: 'b', by: 'Bo', at: '2026-12-10T12:00:00Z' };
    const old = { id: 'o', by: 'Cy', at: '2026-12-10T09:00:00Z' };
    expect(noteRefusal({ notes: [old, a, b], headAt: '2026-12-10T10:00:00Z' })).toMatchObject({ code: 'NOTE_PENDING', noteIds: ['a', 'b'] });
  });

  it('only the fleet\'s own branch is held: the fleet never pushes to a person\'s PR', () => {
    expect(fleetPushesTo('fleet/52368cc9-review-leftovers')).toBe(true);
    expect(fleetPushesTo('dan/fix-it-myself')).toBe(false);
    expect(fleetPushesTo(null)).toBe(true); // unknown: the hold stays the safe side
  });

  it('refuses an approval to merge when CI passes too', () => {
    const r = approvalRefusal(pr, [{ name: 'ci', state: 'pending', url: null }], 'abcdef1', null, new Date(), { notes: [note], headAt: '2026-12-10T10:00:00Z' });
    expect(r?.code).toBe('NOTE_PENDING');
  });
});

describe('nextHeadSince — only a new head is a push (#837 review)', () => {
  const now = '2026-12-10T10:05:00Z';
  const prev = { number: 9, headSha: 'aaa111', headSince: '2026-12-10T10:00:00Z' };

  it('a reopen, or a redelivered synchronize, with the same head keeps it — a hold does not end', () => {
    expect(nextHeadSince(prev, { number: 9, headSha: 'aaa111' }, 'reopened', now)).toBe(prev.headSince);
    expect(nextHeadSince(prev, { number: 9, headSha: 'AAA111' }, 'synchronize', now)).toBe(prev.headSince);
    const hold = { notes: [{ by: 'Dan', at: '2026-12-10T10:02:00Z' }], headAt: nextHeadSince(prev, { number: 9, headSha: 'aaa111' }, 'reopened', now)! };
    expect(noteRefusal(hold)?.code).toBe('NOTE_PENDING');
  });

  it('a new head sha moves it, whatever the action', () => {
    expect(nextHeadSince(prev, { number: 9, headSha: 'bbb222' }, 'synchronize', now)).toBe(now);
    expect(nextHeadSince(prev, { number: 9, headSha: 'bbb222' }, 'reopened', now)).toBe(now);
  });

  it('a new mirror gets it; an older mirror without a sha moves on opened / synchronize only', () => {
    expect(nextHeadSince(null, { number: 9, headSha: 'aaa111' }, 'edited', now)).toBe(now);
    expect(nextHeadSince({ ...prev, number: 8 }, { number: 9, headSha: 'aaa111' }, 'edited', now)).toBe(now);
    const old = { number: 9, headSince: prev.headSince };
    expect(nextHeadSince(old, { number: 9, headSha: 'aaa111' }, 'synchronize', now)).toBe(now);
    expect(nextHeadSince(old, { number: 9, headSha: 'aaa111' }, 'reopened', now)).toBe(prev.headSince);
    expect(nextHeadSince(old, { number: 9, headSha: 'aaa111' }, 'edited', now)).toBe(prev.headSince);
  });
});

describe('the stuck-note ask', () => {
  it('asks the note author to withdraw it or send another, without a blocker', () => {
    const commentId = '11111111-2222-3333-4444-555555555555';
    const a = buildStuckNoteAsk(
      { commentId, mapId: 'm', nodeId: 'n', ticket: 'T', text: 'fix x', at: '2026-12-10T10:00:00Z', deliveredAt: '2026-12-10T10:01:00Z', prNumber: 837 },
      'Dan',
    );
    expect(stuckNoteAskCommentId(a.id)).toBe(commentId);
    expect(isDerivedAsk(a)).toBe(true);
    expect(a.question).toMatch(/^The fleet took your note on PR #837 but pushed nothing — withdraw it to merge, or send another note/);
    expect(stuckNoteAskCommentId('missed-note-' + commentId)).toBeNull();
  });
});

describe('the missed-note ask', () => {
  const commentId = '11111111-2222-3333-4444-555555555555';
  it('is a derived ask to the note author, without a blocker', () => {
    const a = buildMissedNoteAsk({ commentId, mapId: 'm', nodeId: 'n', ticket: 'T', text: 'fix x', at: '2026-12-10T11:11:00Z', prNumber: 835 }, 'Dan');
    expect(missedNoteAskCommentId(a.id)).toBe(commentId);
    expect(isDerivedAsk(a)).toBe(true);
    expect(a.answerer).toBe('Dan');
    expect(a.question).toMatch(/^PR #835 merged before the fleet saw your note — check whether it still needs a follow-up/);
    expect(missedNoteAskCommentId('missed-note-x')).toBeNull();
  });
});

describe('waitLabel — no CI yet vs no CI at all (#750)', () => {
  const now = new Date('2026-12-01T06:20:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const pr = { draft: false, mergeable: true };

  it('no checks within the grace of the push waits on CI, not a person', () => {
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'none', now)).toBeNull();
  });

  it('no checks after the grace is "No CI"', () => {
    expect(NO_CI_GRACE_MS).toBe(10 * 60_000);
    expect(waitLabel({ ...pr, headSince: ago(11) }, 'none', now)).toBe('No CI');
  });

  it('a mirror without headSince (older rows) is "No CI" as before', () => {
    expect(waitLabel(pr, 'none', now)).toBe('No CI');
    expect(waitLabel({ ...pr, headSince: null }, 'none', now)).toBe('No CI');
  });

  it('the grace touches only "none": a conflict, red CI and green CI read as before', () => {
    expect(waitLabel({ ...pr, mergeable: false, headSince: ago(1) }, 'none', now)).toBe('Merge conflict');
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'failure', now)).toBe('CI red');
    expect(waitLabel({ ...pr, headSince: ago(1) }, 'success', now)).toBe('Needs a human merge');
  });
});
