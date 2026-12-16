/**
 * "Merge when CI passes" end to end on PGlite: a person approves a PR head
 * while CI runs (mergePr whenCiPasses), the approval is a DB row, and
 * runMergeApprovals carries it out once CI is green — merged as the
 * approver at that head through the real mergePr and its post-merge flow —
 * or drops it when the head moved, CI turned red, or 24 h passed. The forge
 * is a double behind the real GitHub client; Slack's Web API is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getGitHubContextForMap: vi.fn(),
}));
const slack = vi.hoisted(() => ({ updateMessage: vi.fn(), forget: vi.fn() }));
vi.mock('../../lib/slack.js', async (orig) => ({ ...(await orig<typeof import('../../lib/slack.js')>()), updateMessage: slack.updateMessage }));
vi.mock('../slack.js', () => ({ forgetSlackPrReads: slack.forget }));
// A run's list can be stale (a run in flight while someone approves a newer head): a test hands it an old row.
const listed = vi.hoisted(() => ({ override: null as unknown[] | null }));
vi.mock('../../db/prMergeApprovals.js', async (orig) => {
  const real = await orig<typeof import('../../db/prMergeApprovals.js')>();
  return {
    ...real,
    listApprovals: async (...args: Parameters<typeof real.listApprovals>) => {
      if (listed.override) {
        const rows = listed.override as Awaited<ReturnType<typeof real.listApprovals>>;
        listed.override = null;
        return rows;
      }
      return real.listApprovals(...args);
    },
  };
});

import { createForgeClient, type ForgeFetch } from '@mindblown/integrations';
import { MERGE_APPROVAL_TTL_MS, type LinkedPrState } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, changeEvents, prMergeApprovals } from '../../db/schema.js';
import { NO_CI_GRACE_MS } from '@mindblown/core';
import { truncateAll } from '../../test/pgliteDb.js';
import { getGitHubContextForMap } from '../../lib/githubContext.js';
import { setSlackMessage } from '../../db/prMergeApprovals.js';
import { mergePr, prSummary, prsWaiting } from '../prMerge.js';
import { runMergeApprovals } from '../prMergeApprovals.js';

const SHA = '0cd8f910799de3b216d420a490c541cf575b18f6';
const NEW_SHA = '1111111111111111111111111111111111111111';

interface Call { method: string; path: string; body: unknown }

/** A GitHub forge with PR #12 on o/r whose head, CI and mergeable the test moves. */
function github() {
  // behind = commits on main the head lacks; parents = each commit's parents (a branch update's merge commit).
  const pr = {
    headSha: SHA, ci: 'running' as 'running' | 'green' | 'red' | 'none', mergeable: true as boolean | null, merged: false, state: 'open',
    behind: 0, updateStatus: 202, parents: {} as Record<string, string[]>,
  };
  const calls: Call[] = [];
  const wire = () => ({
    number: 12, title: 'Dark mode', body: 'Closes #5', state: pr.state, merged: pr.merged, draft: false,
    html_url: 'https://github.com/o/r/pull/12', user: { login: 'fleet-bot' },
    base: { ref: 'main' }, head: { ref: 'fleet/dark', sha: pr.headSha }, mergeable: pr.mergeable,
    additions: 12, deletions: 2, changed_files: 1, merge_commit_sha: pr.merged ? 'm1' : null, merged_at: null, created_at: 'x', updated_at: 'x',
  });
  const run = () =>
    pr.ci === 'running'
      ? { name: 'test', status: 'in_progress', conclusion: null }
      : { name: 'test', status: 'completed', conclusion: pr.ci === 'green' ? 'success' : 'failure' };
  const routes: Record<string, (body: unknown) => { status: number; body?: unknown }> = {
    'GET /repos/o/r/pulls/12': () => ({ status: 200, body: wire() }),
    'GET /repos/o/r/pulls/12/files': () => ({ status: 200, body: [{ filename: 'a.ts', additions: 12, deletions: 2 }] }),
    'GET /repos/o/r': () => ({ status: 200, body: { default_branch: 'main' } }),
    'PUT /repos/o/r/pulls/12/merge': (body) => {
      if ((body as { sha?: string }).sha !== pr.headSha) return { status: 409, body: { message: 'Head branch was modified' } };
      pr.merged = true;
      pr.state = 'closed';
      return { status: 200, body: { merged: true, sha: 'm1' } };
    },
    'PUT /repos/o/r/pulls/12/update-branch': () =>
      pr.updateStatus === 202
        ? { status: 202, body: { message: 'Updating pull request branch.' } }
        : { status: pr.updateStatus, body: { message: 'merge conflict between base and head' } },
  };
  const apiBaseUrl = 'https://api.github.com';
  const hooks = { beforePrRead: null as null | (() => Promise<void>) };
  const fetchImpl: ForgeFetch = async (url, init) => {
    const path = url.slice(apiBaseUrl.length).split('?')[0];
    if (init.method === 'GET' && path === '/repos/o/r/pulls/12' && hooks.beforePrRead) {
      const h = hooks.beforePrRead;
      hooks.beforePrRead = null;
      await h();
    }
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    const h =
      routes[`${init.method} ${path}`] ??
      (path === `/repos/o/r/commits/${pr.headSha}/check-runs` ? () => ({ status: 200, body: { check_runs: pr.ci === 'none' ? [] : [run()] } }) : null) ??
      (path === `/repos/o/r/commits/${pr.headSha}/status` ? () => ({ status: 200, body: { statuses: [] } }) : null) ??
      (path === `/repos/o/r/compare/main...${pr.headSha}` ? () => ({ status: 200, body: { behind_by: pr.behind } }) : null) ??
      (path.startsWith('/repos/o/r/commits/') && pr.parents[path.split('/').pop()!]
        ? () => ({ status: 200, body: { parents: pr.parents[path.split('/').pop()!].map((sha) => ({ sha })) } })
        : null);
    const res = h ? h(body) : { status: 404, body: { message: 'not found' } };
    const text = res.body === undefined ? '' : JSON.stringify(res.body);
    return { status: res.status, ok: res.status >= 200 && res.status < 300, headers: { get: () => null }, json: async () => JSON.parse(text || 'null'), text: async () => text };
  };
  const forge = createForgeClient({ kind: 'github', token: 't' }, fetchImpl);
  vi.mocked(getGitHubContextForMap).mockResolvedValue({ owner: 'o', repo: 'r', token: 't', forge });
  return {
    pr, calls, forge, hooks,
    merges: () => calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/merge')),
    updates: () => calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/update-branch')),
  };
}

const snapshot = (): LinkedPrState => ({
  number: 12, repo: 'o/r', url: 'https://github.com/o/r/pull/12', head: 'fleet/dark', base: 'main', author: 'fleet-bot',
  draft: false, state: 'open', mergeable: true, changedFiles: ['a.ts'], reviews: [],
  checks: { state: 'pending', failures: [] }, lastSyncedAt: new Date().toISOString(),
});

async function seed() {
  const [owner] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: `w-${Math.random()}`, ownerId: owner.id }).returning();
  const [map] = await db.insert(maps).values({ workspaceId: ws.id, name: 'Navy App', createdBy: owner.id }).returning();
  const [root] = await db.insert(nodes).values({ mapId: map.id, text: 'root', createdBy: owner.id }).returning();
  const [n] = await db
    .insert(nodes)
    .values({
      mapId: map.id, parentId: root.id, text: 'Dark mode', createdBy: owner.id, status: 'in_progress', percentComplete: 80,
      claimedBySession: 'claudia:slot1:fleet-worker', claimedAt: new Date(),
      // The fleet worker's own high-risk wait note: the post-merge flow must clear it, as on any person's merge.
      blockedReason: 'Fleet worker claudia:slot1:fleet-worker: PR #12 is high risk — waits for a person to merge',
      externalLinks: [{ provider: 'github', externalId: 'o/r#5', url: 'https://github.com/o/r/issues/5', syncEnabled: true, lastSyncedAt: null }],
      linkedPr: snapshot(),
    })
    .returning();
  return { owner, map, node: n };
}

const approvals = () => db.select().from(prMergeApprovals);

describe('merge when CI passes', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.mocked(getGitHubContextForMap).mockReset();
    slack.updateMessage.mockReset().mockResolvedValue({ ok: true });
    slack.forget.mockReset();
  });

  it('approved while CI runs, then CI goes green: merged as the approver at that head; ticket done, worker note cleared, DM says so', async () => {
    const s = await seed();
    const forge = github();

    // Without the flag: refused as before.
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: false, code: 'CI_RUNNING' });
    const out = await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA.slice(0, 10), whenCiPasses: true });
    expect(out).toMatchObject({ merged: false, approved: true, repo: 'o/r', number: 12, headSha: SHA });
    expect(forge.merges()).toHaveLength(0);
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });

    // Every surface shows the standing approval: who, when, which head.
    const summary = await prSummary(s.map.id, s.node.id);
    expect(summary).toMatchObject({ ci: 'pending', approval: { userId: s.owner.id, by: 'Dan', headSha: SHA, method: null } });

    // Still running: nothing happens.
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'CI_RUNNING' }]);
    expect(forge.merges()).toHaveLength(0);

    forge.pr.ci = 'green';
    expect(await runMergeApprovals({ repo: 'O/R', prNumbers: [12], headSha: SHA })).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'merged' }]);
    expect(forge.merges()).toEqual([{ method: 'PUT', path: '/repos/o/r/pulls/12/merge', body: { merge_method: 'squash', sha: SHA } }]);
    expect(await approvals()).toHaveLength(0);

    const [after] = await db.select().from(nodes).where(eq(nodes.id, s.node.id));
    expect(after.status).toBe('done');
    expect(after.claimedBySession).toBeNull();
    expect(after.blockedReason).toBeNull();
    await vi.waitFor(async () => {
      const ev = await db.select().from(changeEvents).where(and(eq(changeEvents.nodeId, s.node.id), eq(changeEvents.eventType, 'node.pr_merged')));
      expect(ev).toHaveLength(1);
      expect(ev[0].userId).toBe(s.owner.id);
      expect(ev[0].newValue).toMatchObject({ prNumber: 12, mergedBy: 'Dan' });
    });
    const [channel, ts, msg] = slack.updateMessage.mock.calls[0];
    expect([channel, ts]).toEqual(['D0DM', '1.2']);
    expect(msg.text).toMatch(/^Dan merged PR #12 \(approved \d\d:\d\d UTC, merged when CI passed\) — Navy App: Dark mode$/);

    // Nothing left to do.
    expect(await runMergeApprovals()).toEqual([]);
  });

  it('the head moved (someone pushed): dropped, not merged; the DM says why', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    forge.pr.headSha = NEW_SHA;
    forge.pr.ci = 'green';
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'lapsed', reason: 'someone pushed to the PR since you approved it' }]);
    expect(log.mock.calls.some((c) => String(c[0]).includes('lapsed: someone pushed'))).toBe(true);
    log.mockRestore();
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
    expect(slack.updateMessage.mock.calls[0][2].text).toContain('Approval of PR #12 lapsed — someone pushed to the PR since you approved it. Not merged');
    expect(slack.forget).toHaveBeenCalledWith(s.owner.id);
    // It waits on a person again: no approval shown.
    expect(await prSummary(s.map.id, s.node.id)).toMatchObject({ approval: null });
  });

  it('CI turned red: dropped, not merged', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    forge.pr.ci = 'red';
    const [r] = await runMergeApprovals();
    expect(r).toMatchObject({ outcome: 'lapsed', reason: 'CI turned red: test.' });
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
    // No DM was recorded (approved through REST/MCP): nothing to edit.
    expect(slack.updateMessage).not.toHaveBeenCalled();
  });

  it('24 h without green CI: dropped, not merged', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    forge.pr.ci = 'green';
    const later = new Date(Date.now() + MERGE_APPROVAL_TTL_MS + 60_000);
    expect(await runMergeApprovals(undefined, later)).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'lapsed', reason: 'CI did not pass within 24 h of the approval' }]);
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
  });

  it('the PR closed elsewhere: dropped', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    forge.pr.state = 'closed';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'lapsed', reason: 'the PR was closed' }]);
    expect(await approvals()).toHaveLength(0);
  });

  it('a conflicted PR cannot be approved; nor a red one, nor a moved head', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.mergeable = false;
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ merged: false, code: 'CONFLICTS' });
    forge.pr.mergeable = true;
    forge.pr.ci = 'red';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ merged: false, code: 'CI_FAILED' });
    forge.pr.ci = 'running';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: NEW_SHA, whenCiPasses: true })).toMatchObject({ merged: false, code: 'HEAD_MOVED' });
    expect(await approvals()).toHaveLength(0);
  });

  it('mergeable not known yet is approvable and waits like CI', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.mergeable = null;
    forge.pr.ci = 'green';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'waiting', reason: 'MERGEABLE_UNKNOWN' }]);
    forge.pr.mergeable = true;
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'merged' }]);
  });

  it('green CI with the flag merges right away — no approval needed', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ merged: true });
    expect(forge.merges()).toHaveLength(1);
    expect(await approvals()).toHaveLength(0);
  });

  it('a restart keeps the approval: it is a DB row, carried out by a run with no memory of the approval', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    const [row] = await approvals();
    expect(row).toMatchObject({ nodeId: s.node.id, mapId: s.map.id, repo: 'o/r', prNumber: 12, headSha: SHA, userId: s.owner.id, claimedAt: null });
    expect(row.expiresAt.getTime() - row.approvedAt.getTime()).toBe(MERGE_APPROVAL_TTL_MS);

    // The service keeps nothing in memory: what a run after a restart sees is this row, and it merges.
    forge.pr.ci = 'green';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'merged' }]);
    expect(forge.merges()).toHaveLength(1);
  });

  it('prs_waiting shows the standing approval; a webhook for another PR leaves it alone', async () => {
    const s = await seed();
    github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    // The mirror says CI is running, so outside a fleet it does not wait on a person; the summary carries it.
    const waiting = await prsWaiting(s.owner.id, { mapId: s.map.id });
    expect('items' in waiting && waiting.items).toEqual([]);
    await db.update(nodes).set({ linkedPr: { ...snapshot(), checks: { state: 'success', failures: [] } } }).where(eq(nodes.id, s.node.id));
    const again = await prsWaiting(s.owner.id, { mapId: s.map.id });
    expect(again).toMatchObject({ items: [{ nodeId: s.node.id, approval: { by: 'Dan', headSha: SHA } }] });
    expect(await runMergeApprovals({ repo: 'o/r', prNumbers: [99], headSha: 'ffff' })).toEqual([]);
  });

  it('two runs at once merge once: the second finds the approval taken', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    forge.pr.ci = 'green';
    const outcomes = (await Promise.all([runMergeApprovals(), runMergeApprovals()])).flat().map((o) => o.outcome);
    expect(outcomes.filter((o) => o === 'merged')).toHaveLength(1);
    expect(outcomes).not.toContain('lapsed');
    expect(forge.merges()).toHaveLength(1);
  });

  it('no CI registered yet, then mergeable true with still no checks: not merged — it waits for CI', async () => {
    const s = await seed();
    const forge = github();
    // Right after a push: GitHub does not know mergeable yet, and no check is registered.
    forge.pr.ci = 'none';
    forge.pr.mergeable = null;
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ approved: true });
    forge.pr.mergeable = true;
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'NO_CI' }]);
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(1);
    // CI shows up and passes: now it merges.
    forge.pr.ci = 'green';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'merged' }]);
  });

  it('24 h with no CI at all: lapsed "no CI ran", not merged', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'none';
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    const later = new Date(Date.now() + MERGE_APPROVAL_TTL_MS + 60_000);
    expect(await runMergeApprovals(undefined, later)).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'lapsed', reason: 'no CI ran on it within 24 h of the approval' }]);
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
    expect(slack.updateMessage.mock.calls[0][2].text).toContain('lapsed — no CI ran on it within 24 h');
  });

  it('no checks on a head pushed past the grace cannot be approved: that is "No CI, merge it by hand"', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'none';
    forge.pr.mergeable = null;
    const pushed = new Date(Date.now() - NO_CI_GRACE_MS - 60_000).toISOString();
    await db.update(nodes).set({ linkedPr: { ...snapshot(), headSince: pushed } }).where(eq(nodes.id, s.node.id));
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ merged: false, code: 'NO_CI' });
    expect(await approvals()).toHaveLength(0);
  });

  it("a stale run for head X that finds the head moved leaves the newer approval of head Y alone", async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    const [staleX] = await approvals();
    // X's run has claimed and is reading the PR when someone pushes Y and the person approves Y from a new DM
    // (same row id, claim cleared).
    forge.hooks.beforePrRead = async () => {
      forge.pr.headSha = NEW_SHA;
      expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: NEW_SHA, whenCiPasses: true })).toMatchObject({ approved: true, headSha: NEW_SHA });
      await setSlackMessage(s.node.id, NEW_SHA, { channel: 'D0DM', ts: '3.4', summary: 'Navy App: Dark mode' });
    };
    // X's run gets HEAD_MOVED.
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'lapsed', reason: 'someone pushed to the PR since you approved it' }]);
    // A run that listed X before Y was approved cannot even take Y's row.
    listed.override = [staleX];
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'busy' }]);
    const [y] = await approvals();
    expect(y).toMatchObject({ id: staleX.id, headSha: NEW_SHA, claimedAt: null, slackTs: '3.4' });
    // No DM of Y's was rewritten as lapsed.
    expect(slack.updateMessage).not.toHaveBeenCalled();
    // Y still merges once its CI passes.
    forge.pr.ci = 'green';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'merged' }]);
    expect(forge.merges()).toEqual([expect.objectContaining({ body: expect.objectContaining({ sha: NEW_SHA }) })]);
  });

  it('found merged at the approved head (a run died after its merge): the DM says merged, not "not merged"', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    forge.pr.merged = true;
    forge.pr.state = 'closed';
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'merged' }]);
    expect(await approvals()).toHaveLength(0);
    const text: string = slack.updateMessage.mock.calls[0][2].text;
    expect(text).toMatch(/^Merged — PR #12 is in \(approved \d\d:\d\d UTC\)/);
    expect(text).not.toContain('Not merged');
  });

  it('found merged at another head: "merged elsewhere", without "Not merged"', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    forge.pr.headSha = NEW_SHA;
    forge.pr.merged = true;
    forge.pr.state = 'closed';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'lapsed', reason: 'it was merged elsewhere' }]);
    const text: string = slack.updateMessage.mock.calls[0][2].text;
    expect(text).toContain('PR #12 was merged elsewhere');
    expect(text).not.toContain('Not merged');
  });

  it('a person merging the PR by hand ends the standing approval; its DM says who merged', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    forge.pr.ci = 'green';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
    expect(await approvals()).toHaveLength(0);
    expect(slack.updateMessage.mock.calls[0][2].text).toMatch(/^Dan merged PR #12/);
    expect(await runMergeApprovals()).toEqual([]);
  });

  it('no forge token for a moment (installation token not minted): claim released, approval kept', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    // The map is bound to an App installation; minting its token fails and there is no PAT to fall back to.
    await db.update(maps).set({ githubInstallationId: '42', githubRepoOwner: 'o', githubRepoName: 'r' }).where(eq(maps.id, s.map.id));
    vi.mocked(getGitHubContextForMap).mockResolvedValue(null);
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'retry' }]);
    const [row] = await approvals();
    expect(row).toMatchObject({ headSha: SHA, claimedAt: null });
    // Back: it merges.
    vi.mocked(getGitHubContextForMap).mockResolvedValue({ owner: 'o', repo: 'r', token: 't', forge: forge.forge });
    forge.pr.ci = 'green';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'merged' }]);
  });

  it('no forge connection bound at all: lapsed', async () => {
    const s = await seed();
    github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    vi.mocked(getGitHubContextForMap).mockResolvedValue(null);
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'lapsed', reason: 'the map has no forge connection any more' }]);
    expect(await approvals()).toHaveLength(0);
  });

  it('an archived map: approvals are not carried out, lapse at expiry; approving there is refused', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    await db.update(maps).set({ archivedAt: new Date() }).where(eq(maps.id, s.map.id));
    forge.pr.ci = 'green';
    // Sweep and webhook alike.
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'MAP_ARCHIVED' }]);
    expect(await runMergeApprovals({ repo: 'o/r', prNumbers: [12], headSha: SHA })).toMatchObject([{ outcome: 'waiting', reason: 'MAP_ARCHIVED' }]);
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(1);
    const later = new Date(Date.now() + MERGE_APPROVAL_TTL_MS + 60_000);
    expect(await runMergeApprovals(undefined, later)).toMatchObject([{ outcome: 'lapsed', reason: 'the map is archived' }]);
    expect(slack.updateMessage.mock.calls[0][2].text).toContain('lapsed — the map is archived');
    forge.pr.ci = 'running';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true })).toMatchObject({ merged: false, code: 'MAP_ARCHIVED' });
    expect(await approvals()).toHaveLength(0);
  });
});

describe('the base moved on since the checks ran', () => {
  const MERGE_SHA = '2222222222222222222222222222222222222222';
  const BASE_TIP = '3333333333333333333333333333333333333333';

  /** The post-merge trail is fire-and-forget: wait for it before the next test truncates. */
  const mergedEvent = (nodeId: string) =>
    vi.waitFor(async () => {
      const ev = await db.select().from(changeEvents).where(and(eq(changeEvents.nodeId, nodeId), eq(changeEvents.eventType, 'node.pr_merged')));
      expect(ev).toHaveLength(1);
    });

  beforeEach(async () => {
    await truncateAll(db);
    vi.mocked(getGitHubContextForMap).mockReset();
    slack.updateMessage.mockReset().mockResolvedValue({ ok: true });
    slack.forget.mockReset();
  });

  /** The forge's branch update lands: a merge commit of the head and the base tip, CI starts on it. */
  const updateLands = (forge: ReturnType<typeof github>) => {
    forge.pr.parents[MERGE_SHA] = [SHA, BASE_TIP];
    forge.pr.headSha = MERGE_SHA;
    forge.pr.behind = 0;
    forge.pr.ci = 'running';
  };

  it('green but behind: the branch is updated, nothing merges; once the new head is green it merges there', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    forge.pr.behind = 2;

    const out = await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA });
    expect(out).toMatchObject({ merged: false, approved: true, baseUpdated: true, repo: 'o/r', number: 12, headSha: SHA });
    expect(forge.updates()).toEqual([{ method: 'PUT', path: '/repos/o/r/pulls/12/update-branch', body: { expected_head_sha: SHA } }]);
    expect(forge.merges()).toHaveLength(0);
    // The PM sees why it waits.
    const summary = await prSummary(s.map.id, s.node.id);
    expect(summary).toMatchObject({ approval: { userId: s.owner.id, headSha: SHA, baseUpdatedAt: expect.any(String) } });

    // GitHub has not finished the update yet: the sweep waits and does not update twice.
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'BASE_UPDATED' }]);
    expect(forge.updates()).toHaveLength(1);
    expect(forge.merges()).toHaveLength(0);

    // The update lands; its checks run: the approval follows it to the new head and waits.
    updateLands(forge);
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'CI_RUNNING' }]);
    expect((await approvals())[0].headSha).toBe(MERGE_SHA);
    expect(forge.merges()).toHaveLength(0);

    // Green on the new head: merged, pinned to it.
    forge.pr.ci = 'green';
    expect(await runMergeApprovals({ repo: 'o/r', prNumbers: [12], headSha: MERGE_SHA })).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'merged' }]);
    expect(forge.merges()).toEqual([{ method: 'PUT', path: '/repos/o/r/pulls/12/merge', body: { merge_method: 'squash', sha: MERGE_SHA } }]);
    expect(forge.updates()).toHaveLength(1);
    expect(await approvals()).toHaveLength(0);
    const [after] = await db.select().from(nodes).where(eq(nodes.id, s.node.id));
    expect(after.status).toBe('done');
    await mergedEvent(s.node.id);
  });

  it('up to date: merges at once, no branch update', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: true });
    expect(forge.updates()).toHaveLength(0);
    expect(forge.calls.some((c) => c.path === `/repos/o/r/compare/main...${SHA}`)).toBe(true);
    await mergedEvent(s.node.id);
  });

  it('the new head goes red: not merged, the approval lapses — a normal red PR', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    forge.pr.behind = 1;
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA });
    updateLands(forge);
    forge.pr.ci = 'red';
    expect(await runMergeApprovals()).toMatchObject([{ outcome: 'lapsed', reason: expect.stringContaining('CI turned red') }]);
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
  });

  it('another push than the update (first parent not the approved head): lapses as a moved head', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    forge.pr.behind = 1;
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA });
    forge.pr.parents[NEW_SHA] = [SHA];
    forge.pr.headSha = NEW_SHA;
    forge.pr.behind = 0;
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'lapsed', reason: 'someone pushed to the PR since you approved it' }]);
    expect(forge.merges()).toHaveLength(0);
  });

  it('the update conflicts: refused as a merge conflict, nothing stored', async () => {
    const s = await seed();
    const forge = github();
    forge.pr.ci = 'green';
    forge.pr.behind = 1;
    forge.pr.updateStatus = 422;
    expect(await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA })).toMatchObject({ merged: false, code: 'CONFLICTS' });
    expect(forge.merges()).toHaveLength(0);
    expect(await approvals()).toHaveLength(0);
  });

  it('an approval made while CI ran: the sweep updates the branch instead of merging, the DM stays on it', async () => {
    const s = await seed();
    const forge = github();
    await mergePr(s.owner.id, s.map.id, s.node.id, { expectedHeadSha: SHA, whenCiPasses: true });
    await setSlackMessage(s.node.id, SHA, { channel: 'D0DM', ts: '1.2', summary: 'Navy App: Dark mode' });
    forge.pr.ci = 'green';
    forge.pr.behind = 3;
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'waiting', reason: 'BASE_UPDATED' }]);
    expect(forge.updates()).toHaveLength(1);
    expect(forge.merges()).toHaveLength(0);
    const [row] = await approvals();
    expect(row).toMatchObject({ headSha: SHA, slackTs: '1.2', claimedAt: null });
    expect(row.baseUpdatedAt).not.toBeNull();

    updateLands(forge);
    forge.pr.ci = 'green';
    expect(await runMergeApprovals()).toEqual([{ nodeId: s.node.id, number: 12, outcome: 'merged' }]);
    expect(forge.merges()).toEqual([{ method: 'PUT', path: '/repos/o/r/pulls/12/merge', body: { merge_method: 'squash', sha: MERGE_SHA } }]);
    expect(slack.updateMessage.mock.calls[0].slice(0, 2)).toEqual(['D0DM', '1.2']);
    await mergedEvent(s.node.id);
  });
});
