import { describe, expect, it, vi } from 'vitest';
import { approvalRefusal, mergeRefusal, NO_CI_GRACE_MS } from '@mindblown/core';
import type { MergePrResult, MergeRefusalCode, NodeComment, PrCheck, PrSummary } from '@mindblown/core';
import { mergePrTool, prSummaryTool, prsWaitingTool, renderMergeResult, renderPrSummary, renderPrsWaiting } from '../prMerge.js';
import { addNoteToAgentTool, withdrawNoteToAgentTool } from '../comments.js';
import type { ToolBackend } from '../../backend.js';

const SHA = 'abc1234def5678abc1234def5678abc1234def56';

const summary = (over: Partial<PrSummary> = {}): PrSummary => ({
  mapId: 'm1',
  nodeId: 'n1',
  ticket: 'Merges by voice',
  forge: 'gitea',
  repo: 'dan/avatar',
  number: 12,
  url: 'https://git.example/dan/avatar/pulls/12',
  title: 'feat: voice merge',
  author: 'fleet-bot',
  worker: 'claudia:slot2:fleet-worker',
  base: 'main',
  head: 'fleet/n1-voice',
  headSha: SHA,
  state: 'open',
  draft: false,
  mergeable: true,
  ci: 'success',
  checks: [{ name: 'test', state: 'success', url: null }],
  reviews: [{ author: 'ray', state: 'APPROVED', body: 'LGTM\nship it', submittedAt: '2026-11-18T08:00:00Z' }],
  waits: 'Needs a human merge',
  files: Array.from({ length: 20 }, (_, i) => ({ path: `src/f${i}.ts`, additions: 20 - i, deletions: 1 })),
  filesTotal: 23,
  additions: 400,
  deletions: 30,
  risk: null,
  approval: null,
  hold: null,
  readAt: '2026-11-18T09:00:00Z',
  ...over,
});

describe('pr_summary', () => {
  it('names repo, head sha, CI, reviews, why it waits, top files and the rest', () => {
    const out = renderPrSummary(summary());
    expect(out).toContain('PR #12 · dan/avatar — feat: voice merge');
    expect(out).toContain(`main ← fleet/n1-voice @ ${SHA}`);
    expect(out).toContain('Worker: claudia:slot2:fleet-worker');
    expect(out).toContain('Waits: Needs a human merge');
    expect(out).toContain('CI: green (1 check)');
    expect(out).toContain('APPROVED by ray — LGTM ship it');
    expect(out).toContain('Files: 23 changed, +400 −30');
    expect(out).toContain('  +20 −1  src/f0.ts');
    expect(out).toContain('… 3 more');
    expect(out).toContain(`merge_pr mapId=m1 nodeId=n1 expectedHeadSha=${SHA}`);
  });

  it('shows failing checks with their link, conflicts, and no merge hint once merged', () => {
    const out = renderPrSummary(summary({ ci: 'failure', mergeable: false, checks: [{ name: 'lint', state: 'failure', url: 'https://ci/1' }] }));
    expect(out).toContain('HAS CONFLICTS');
    expect(out).toContain('✗ lint — https://ci/1');
    expect(renderPrSummary(summary({ state: 'merged' }))).not.toContain('merge_pr');
  });

  it('reads through the backend', async () => {
    const backend = { prSummary: vi.fn(async () => summary()) } as unknown as ToolBackend;
    await prSummaryTool.handler(backend, { mapId: 'm1', nodeId: 'n1' } as never);
    expect(backend.prSummary).toHaveBeenCalledWith('m1', 'n1');
  });
});

describe('pr_summary — merge risk (#740)', () => {
  it('shows the level, what happens, every reason and the review', () => {
    const out = renderPrSummary(
      summary({
        risk: {
          tier: 'high',
          reasons: ['database migration: packages/server/src/db/migrate.ts', 'review: changes the merge gate'],
          summary: 'Adds a column.\nLooks fine.',
          decision: 'wait-approval',
          headSha: SHA,
          reviewedAt: '2026-11-18T08:30:00Z',
        },
      }),
    );
    expect(out).toContain('Merge risk: HIGH — waits for a person (reviewed 2026-11-18 08:30)');
    expect(out).toContain('  · database migration: packages/server/src/db/migrate.ts');
    expect(out).toContain('  · review: changes the merge gate');
    expect(out).toContain('  Review: Adds a column. Looks fine.');
  });
  it('an open PR without a review of this head says so', () => {
    expect(renderPrSummary(summary())).toContain('Merge risk: this head is not reviewed');
  });
});

describe('prs_waiting — merge risk (#740)', () => {
  it('adds the level and its reasons under the row', () => {
    const out = renderPrsWaiting({
      now: 'x',
      items: [{ mapId: 'm1', mapName: 'M', nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 3, url: null, title: null, ci: 'success', waits: 'Needs a human merge', since: null, risk: { tier: 'high', reasons: ['CI workflow: .github/workflows/ci.yml'], headSha: SHA } }],
    });
    expect(out).toContain('  Merge risk high: CI workflow: .github/workflows/ci.yml (head abc1234def)');
  });
});

describe('merge_pr — description', () => {
  it("says it runs only on a person's explicit decision", () => {
    expect(mergePrTool.description).toContain("only on a person's explicit decision");
  });
});

// Every refusal the server can return, in the shape the rule produces it.
describe('merge_pr — refusals (core mergeRefusal)', () => {
  const pr = { state: 'open' as 'open' | 'closed', merged: false, draft: false, headSha: SHA, mergeable: true as boolean | null, number: 12 };
  const ok: PrCheck[] = [{ name: 'test', state: 'success', url: null }];
  const code = (p: Partial<typeof pr>, checks: PrCheck[] = ok, sha = SHA) => mergeRefusal({ ...pr, ...p }, checks, sha)?.code ?? null;

  it('passes a clean, green, unmoved PR — and one with no CI at all (a person decides that)', () => {
    expect(code({})).toBeNull();
    expect(code({}, [])).toBeNull();
    expect(code({}, ok, SHA.slice(0, 7))).toBeNull();
  });
  it('the PR is not open', () => {
    expect(code({ merged: true })).toBe('NOT_OPEN');
    expect(code({ state: 'closed' })).toBe('NOT_OPEN');
  });
  it('a draft', () => expect(code({ draft: true })).toBe('DRAFT'));
  it('the head moved', () => {
    expect(code({}, ok, 'ffff0000')).toBe('HEAD_MOVED');
    expect(code({}, ok, '')).toBe('HEAD_MOVED');
    expect(code({}, ok, 'abc12')).toBe('HEAD_MOVED'); // too short to pin anything
  });
  it('conflicts / not known yet', () => {
    expect(code({ mergeable: false })).toBe('CONFLICTS');
    expect(code({ mergeable: null })).toBe('MERGEABLE_UNKNOWN');
  });
  it('CI failed or still running', () => {
    expect(code({}, [...ok, { name: 'e2e', state: 'failure', url: null }])).toBe('CI_FAILED');
    expect(code({}, [...ok, { name: 'e2e', state: 'pending', url: null }])).toBe('CI_RUNNING');
    expect(mergeRefusal(pr, [{ name: 'e2e', state: 'failure', url: null }], SHA)?.message).toContain('e2e');
  });
});

describe('merge_pr — rendering every refusal the server sends', () => {
  const codes: MergeRefusalCode[] = ['NOT_A_PERSON', 'FORBIDDEN', 'NO_PR', 'NO_FORGE', 'NOT_OPEN', 'DRAFT', 'HEAD_MOVED', 'CONFLICTS', 'MERGEABLE_UNKNOWN', 'CI_FAILED', 'CI_RUNNING', 'PROTECTED', 'NO_CI', 'MAP_ARCHIVED', 'NOTE_PENDING'];
  it.each(codes)('%s comes back as "Not merged" with the reason', async (c) => {
    const result: MergePrResult = { merged: false, code: c, message: `because ${c}` };
    const backend = { mergePr: vi.fn(async () => result) } as unknown as ToolBackend;
    const out = await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never);
    expect(out).toBe(`Not merged (${c}): because ${c}`);
  });

  it('passes the pinned sha and method through', async () => {
    const backend = { mergePr: vi.fn(async () => ({ merged: true, repo: 'dan/avatar', number: 12, url: 'u', method: 'merge', mergeCommitSha: 'm9', nodeStatus: 'done', landedOnDefault: true })) } as unknown as ToolBackend;
    const out = await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA, method: 'merge' } as never);
    expect(backend.mergePr).toHaveBeenCalledWith('m1', 'n1', { expectedHeadSha: SHA, method: 'merge' });
    expect(out).toContain('Merged PR #12 in dan/avatar (merge) as m9');
    expect(out).toContain('Ticket is now done.');
  });

  it('a release-branch merge says the ticket stays open', () => {
    expect(renderMergeResult({ merged: true, repo: 'o/r', number: 1, url: 'u', method: 'squash', mergeCommitSha: null, nodeStatus: 'in_progress', landedOnDefault: false })).toContain('other than the default branch');
  });

  it('the schema refuses a missing or too short sha before any call', () => {
    const schema = mergePrTool.schema.expectedHeadSha;
    expect(schema.safeParse('abc').success).toBe(false);
    expect(schema.safeParse(SHA).success).toBe(true);
    expect(mergePrTool.schema.method.safeParse('force').success).toBe(false);
  });
});

/**
 * A note to the agent newer than the head holds the PR (core noteHold.ts):
 * a round trip over a backend that decides like the server — the notes the
 * comment tools wrote, the head's time, core mergeRefusal.
 */
describe('merge_pr — on hold for a note to the agent (NOTE_PENDING)', () => {
  function heldBackend() {
    const notes: NodeComment[] = [];
    let headAt = '2026-12-10T10:50:00Z';
    const open = () => notes.filter((n) => n.kind === 'fleet-note' && !n.withdrawnAt).map((n) => ({ by: n.userName ?? null, at: n.createdAt }));
    const backend = {
      async addComment(_m: string, nodeId: string, input: { text: string; kind?: 'comment' | 'fleet-note' }) {
        const c: NodeComment = { id: `c${notes.length + 1}`, nodeId, userId: 'u1', userName: 'Dan', text: input.text, kind: input.kind ?? 'comment', deliveredAt: null, createdAt: '2026-12-10T11:11:00Z', updatedAt: '2026-12-10T11:11:00Z' };
        notes.push(c);
        return c;
      },
      async withdrawFleetNote(_m: string, _n: string, commentId: string) {
        const c = notes.find((n) => n.id === commentId)!;
        c.withdrawnAt ??= '2026-12-10T11:20:00Z';
        return c;
      },
      async mergePr(_m: string, _n: string, input: { expectedHeadSha: string }): Promise<MergePrResult> {
        const pr = { state: 'open' as const, merged: false, draft: false, headSha: SHA, mergeable: true, number: 835 };
        const no = mergeRefusal(pr, [{ name: 'test', state: 'success', url: null }], input.expectedHeadSha, { notes: open(), headAt });
        if (no) return { merged: false, ...no };
        return { merged: true, repo: 'o/r', number: 835, url: 'u', method: 'squash', mergeCommitSha: 'm1', nodeStatus: 'done', landedOnDefault: true };
      },
      push(at: string) {
        headAt = at;
      },
    };
    return { backend: backend as unknown as ToolBackend, push: backend.push };
  }

  it('a note → merge_pr refuses with the NOTE_PENDING reason; withdrawing it ends the hold', async () => {
    const { backend } = heldBackend();
    await addNoteToAgentTool.handler(backend, { mapId: 'm1', nodeId: 'n1', text: 'Fix the review findings' });
    const held = await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never);
    expect(held).toBe('Not merged (NOTE_PENDING): Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC) — wait for its new commit, or withdraw the note (on the ticket card, or here)');

    const out = await withdrawNoteToAgentTool.handler(backend, { mapId: 'm1', nodeId: 'n1', commentId: 'c1' });
    expect(out).toContain('Note withdrawn');
    expect(out).toContain('withdrawn 11:20 UTC');
    expect(await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never)).toContain('Merged PR #835');
  });

  it("the fleet's new commit after the note ends the hold", async () => {
    const { backend, push } = heldBackend();
    await addNoteToAgentTool.handler(backend, { mapId: 'm1', nodeId: 'n1', text: 'Fix it' });
    push('2026-12-10T11:40:00Z');
    expect(await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never)).toContain('Merged PR #835');
  });

  it('pr_summary says ON HOLD and offers no merge_pr line; prs_waiting says why', () => {
    const hold = { code: 'NOTE_PENDING' as const, message: 'Changes were requested from the fleet (note by Dan, 2026-12-10 11:11 UTC) — wait for its new commit, or withdraw the note (on the ticket card, or here)' };
    const out = renderPrSummary(summary({ hold, waits: "Waiting on the fleet's fixes" }));
    expect(out).toContain("Waits: Waiting on the fleet's fixes");
    expect(out).toContain(`ON HOLD (NOTE_PENDING): ${hold.message}`);
    expect(out).not.toContain('merge_pr mapId=');
    const list = renderPrsWaiting({ now: 'x', items: [{ mapId: 'm1', mapName: 'M', nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 835, url: null, title: null, ci: 'success', waits: "Waiting on the fleet's fixes", hold, since: null }] });
    expect(list).toContain("Waiting on the fleet's fixes · CI green");
    expect(list).toContain(`  On hold: ${hold.message}`);
  });
});

describe('prs_waiting', () => {
  it('one row per PR: repo#number, title, why, CI, since, node', () => {
    const out = renderPrsWaiting({
      now: 'x',
      items: [
        { mapId: 'm1', mapName: 'Tracer Avatar', nodeId: 'n1', ticket: 'Merges by voice', repo: 'dan/avatar', number: 12, url: 'https://u', title: 'feat: voice', ci: 'success', waits: 'Needs a human merge', since: '2026-11-18T07:30:00Z' },
        { mapId: 'm2', mapName: 'Sonarpipe', nodeId: 'n2', ticket: 'Fix audio', repo: '', number: 7, url: null, title: null, ci: 'unknown', waits: 'No CI', since: null },
      ],
    });
    expect(out).toContain('PRs waiting on a person: 2');
    expect(out).toContain('- [Tracer Avatar] dan/avatar#12 · feat: voice');
    expect(out).toContain('  Needs a human merge · CI green · since 2026-11-18 07:30 · node n1 · https://u');
    expect(out).toContain('- [Sonarpipe] PR #7 · Fix audio');
    expect(out).toContain('No CI · CI unknown · node n2');
    expect(renderPrsWaiting({ items: [], now: 'x' })).toBe('No PRs are waiting on a person.');
  });

  it('a PR on an archived map (read by naming the map) is marked [ARCHIVED]', () => {
    const out = renderPrsWaiting({
      now: 'x',
      items: [{ mapId: 'm1', mapName: 'Fulcrum CRM Roadmap', mapArchived: true, nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 3, url: null, title: null, ci: 'success', waits: 'Needs a human merge', since: null }],
    });
    expect(out).toContain('- [Fulcrum CRM Roadmap] [ARCHIVED] o/r#3 · T');
  });

  it('at most one of mapId / fleetId', async () => {
    const backend = { prsWaiting: vi.fn(async () => ({ items: [], now: 'x' })) } as unknown as ToolBackend;
    await prsWaitingTool.handler(backend, { fleetId: 'f1' } as never);
    expect(backend.prsWaiting).toHaveBeenCalledWith({ mapId: undefined, fleetId: 'f1' });
    await expect(prsWaitingTool.handler(backend, { mapId: 'm', fleetId: 'f' } as never)).rejects.toThrow();
  });
});

describe('merge_pr — whenCiPasses ("merge when CI passes")', () => {
  const approved: MergePrResult = {
    merged: false,
    approved: true,
    repo: 'dan/avatar',
    number: 12,
    url: 'https://u',
    headSha: SHA,
    approvedAt: '2026-11-18T09:00:00.000Z',
    expiresAt: '2026-11-19T09:00:00.000Z',
  };

  it('round trip: the schema takes the flag, the handler passes it, the approval comes back in words', async () => {
    const args = mergePrTool.schema.whenCiPasses.parse(true);
    expect(args).toBe(true);
    expect(mergePrTool.schema.whenCiPasses.safeParse('yes').success).toBe(false);
    const backend = { mergePr: vi.fn(async () => approved) } as unknown as ToolBackend;
    const out = await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA, whenCiPasses: true } as never);
    expect(backend.mergePr).toHaveBeenCalledWith('m1', 'n1', { expectedHeadSha: SHA, method: undefined, whenCiPasses: true });
    expect(out).toContain('Approved PR #12 in dan/avatar at head abc1234def — MindBlown merges it as you once CI passes.');
    expect(out).toContain('CI has not passed by 2026-11-19 09:00 UTC');
  });

  it('behind its base: merge_pr says "updating, will merge after checks"; pr_summary and prs_waiting say the base moved', async () => {
    const updating = { ...approved, baseUpdated: true as const } as MergePrResult;
    const backend = { mergePr: vi.fn(async () => updating) } as unknown as ToolBackend;
    const out = await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never);
    expect(out).toContain('Not merged yet — updating, will merge after checks: PR #12 in dan/avatar is behind its base (base moved, re-running checks).');
    expect(out).toContain("once the checks on the new head pass");
    expect(out).not.toContain('Merged PR');
    const approval = { userId: 'u1', by: 'Dan', headSha: SHA, approvedAt: '2026-11-18T09:00:00.000Z', expiresAt: '2026-11-19T09:00:00.000Z', method: null, baseUpdatedAt: '2026-11-18T09:00:00.000Z' };
    expect(renderPrSummary(summary({ approval }))).toContain('Updating: base moved, re-running checks (branch updated from its base at 2026-11-18 09:00 UTC) — merges as Dan once the checks on the new head pass');
    const list = renderPrsWaiting({ now: 'x', items: [{ mapId: 'm1', mapName: 'M', nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 12, url: null, title: null, ci: 'pending', waits: 'Needs a human merge', approval, since: null }] });
    expect(list).toContain('  Updating: base moved, re-running checks');
  });

  it('without the flag nothing extra goes to the server', async () => {
    const backend = { mergePr: vi.fn(async () => ({ merged: false, code: 'CI_RUNNING', message: 'running' })) } as unknown as ToolBackend;
    await mergePrTool.handler(backend, { mapId: 'm1', nodeId: 'n1', expectedHeadSha: SHA } as never);
    expect(backend.mergePr).toHaveBeenCalledWith('m1', 'n1', { expectedHeadSha: SHA, method: undefined });
  });

  it('pr_summary offers it while CI runs, and shows a standing approval (who, when, which head) instead', () => {
    const running = summary({ ci: 'pending', checks: [{ name: 'test', state: 'pending', url: null }] });
    expect(renderPrSummary(running)).toContain('add whenCiPasses=true');
    const out = renderPrSummary({
      ...running,
      approval: { userId: 'u1', by: 'Dan', headSha: SHA, approvedAt: '2026-11-18T09:00:00.000Z', expiresAt: '2026-11-19T09:00:00.000Z', method: null },
    });
    expect(out).toContain('Approved by Dan at 2026-11-18 09:00 UTC for head abc1234def — merges when CI passes (lapses 2026-11-19 09:00 UTC)');
    expect(out).not.toContain('add whenCiPasses=true');
  });

  it('prs_waiting shows a standing approval under the row', () => {
    const out = renderPrsWaiting({
      now: 'x',
      items: [{
        mapId: 'm1', mapName: 'M', nodeId: 'n1', ticket: 'T', repo: 'o/r', number: 3, url: null, title: null, ci: 'pending', waits: 'Needs a human merge', since: null,
        approval: { userId: 'u1', by: 'Dan', headSha: SHA, approvedAt: '2026-11-18T09:00:00.000Z', expiresAt: '2026-11-19T09:00:00.000Z', method: null },
      }],
    });
    expect(out).toContain('  Approved by Dan at 2026-11-18 09:00 UTC for head abc1234def');
  });
});

describe('core approvalRefusal — what may be approved while CI runs', () => {
  const pr = { state: 'open' as 'open' | 'closed', merged: false, draft: false, headSha: SHA, mergeable: true as boolean | null, number: 12 };
  const running: PrCheck[] = [{ name: 'test', state: 'pending', url: null }];
  const code = (p: Partial<typeof pr>, checks: PrCheck[] = running, sha = SHA) => approvalRefusal({ ...pr, ...p }, checks, sha)?.code ?? null;

  it('CI running and mergeable not known yet are what it waits for', () => {
    expect(code({})).toBeNull();
    expect(code({ mergeable: null })).toBeNull();
  });
  it('everything else a merge refuses still refuses', () => {
    expect(code({ mergeable: false })).toBe('CONFLICTS');
    expect(code({}, [...running, { name: 'lint', state: 'failure', url: null }])).toBe('CI_FAILED');
    expect(code({ mergeable: null }, [{ name: 'lint', state: 'failure', url: null }])).toBe('CI_FAILED');
    expect(code({ draft: true })).toBe('DRAFT');
    expect(code({ state: 'closed' })).toBe('NOT_OPEN');
    expect(code({}, running, 'ffff0000')).toBe('HEAD_MOVED');
  });
  it('no checks on a head older than the no-CI grace refuses: that is "No CI, merge it by hand"', () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const old = new Date(now.getTime() - NO_CI_GRACE_MS - 1000).toISOString();
    const fresh = new Date(now.getTime() - 60_000).toISOString();
    expect(approvalRefusal(pr, [], SHA, old, now)?.code).toBe('NO_CI');
    expect(approvalRefusal({ ...pr, mergeable: null }, [], SHA, old, now)?.code).toBe('NO_CI');
    // Just pushed (CI may not have started) or push time unknown: approvable; the approval waits for CI.
    expect(approvalRefusal(pr, [], SHA, fresh, now)).toBeNull();
    expect(approvalRefusal(pr, [], SHA, null, now)).toBeNull();
    // Checks there (running): not this case.
    expect(approvalRefusal(pr, running, SHA, old, now)).toBeNull();
  });
});
