import { describe, expect, it } from 'vitest';
import { GiteaForge, giteaEndpoint, normalizeGiteaIssue, normalizeGiteaReviewDelivery, normalizeGiteaWebhookAction } from '../gitea.js';
import { readWebhookHeaders, verifyWebhookSignature } from '../webhook.js';
import { GitHubScanTruncatedError, walkIssueScan } from '../pagination.js';
import { GitHubForge } from '../github.js';
import {
  findClosingPrsForIssue,
  getIssueCloseEvent,
  importGitHubIssues,
  fetchChangedIssues,
  probeIssueLanded,
  setGitHubIssueMilestone,
  updateGitHubIssue,
} from '../../github.js';
import { describeForgeContract, fakeTransport, EXPECTED_ISSUE_MATCH } from './forge-contract.js';
import {
  giteaIssue,
  giteaLabels,
  giteaMilestones,
  giteaPullRequest,
  giteaPullRequestFiles,
  giteaTimelineIssue3,
  giteaWebhookIssuesClosedByMerge,
  giteaWebhookIssuesEdited,
  giteaWebhookIssuesLabelUpdated,
  giteaWebhookIssuesOpened,
  giteaWebhookPullRequestClosed,
  giteaWebhookReviewApproved,
  giteaWebhookReviewComment,
  giteaWebhookReviewRejected,
} from './fixtures/gitea.js';

const INSTANCE = 'https://git.example';

function forgeWith(t: ReturnType<typeof fakeTransport>): GiteaForge {
  return new GiteaForge({ token: 'gt_x', apiBaseUrl: INSTANCE, fetchImpl: t.fetchImpl });
}

// ── Contract: Gitea wire shapes, carried over from the live capture ─

/** The captured issue re-keyed onto the contract's expected values, keeping Gitea's quirks (null assignees, id-only milestone). */
const contractIssue = {
  ...giteaIssue,
  id: 1001,
  number: 42,
  title: 'Contract issue',
  body: 'Body text',
  assignees: [{ id: 7, login: 'octocat' }],
  milestone: { ...giteaIssue.milestone, id: 55, title: 'V1: 2. Sync', description: null, due_on: '2026-10-01T00:00:00Z', created_at: '2026-09-01T00:00:00Z' },
  html_url: 'https://forge.example/o/r/issues/42',
  created_at: '2026-09-02T10:00:00Z',
  updated_at: '2026-09-03T10:00:00Z',
  labels: [
    { ...giteaIssue.labels[0], name: 'bug' },
    { ...giteaIssue.labels[1], name: 'priority:P1' },
  ],
};

const contractPr = {
  ...giteaPullRequest,
  number: 77,
  title: 'Fix the thing',
  body: 'Closes #42',
  html_url: 'https://forge.example/o/r/pull/77',
  merged_at: '2026-09-04T12:00:00Z',
  created_at: '2026-09-04T09:00:00Z',
  updated_at: '2026-09-04T12:00:00Z',
  base: { ...giteaPullRequest.base, ref: 'master' },
};

const contractFiles = [
  { ...giteaPullRequestFiles[0], filename: 'packages/a.ts' },
  { ...giteaPullRequestFiles[1], filename: 'packages/b.ts' },
];

describeForgeContract({
  name: 'GiteaForge',
  create: (fetchImpl) => new GiteaForge({ token: 'gt_contract', apiBaseUrl: 'https://forge.example', fetchImpl }),
  wire: {
    issue: contractIssue,
    pullRequest: contractPr,
    pullRequestFiles: contractFiles,
    searchIssues: [contractIssue],
  },
  expectedIssueWebUrl: 'https://forge.example/o/r/issues/42',
  // Gitea maps label names to ids through the repo's label list first.
  prime: (t, op) => {
    // repo labels, then the org-label lookup (404 for a user owner)
    if (op === 'createIssue' || op === 'removeIssueLabel') {
      t.respond({ status: 200, body: giteaLabels }, { status: 404, body: { message: 'not an org' } });
    }
  },
});

// ── Gitea-specific wire details ──────────────────────────────────

describe('GiteaForge wire format', () => {
  it('derives /api/v1 from the instance URL and authenticates with `token`', async () => {
    expect(giteaEndpoint('https://git.example/')).toEqual({ kind: 'gitea', apiBaseUrl: 'https://git.example/api/v1', webBaseUrl: 'https://git.example' });
    expect(giteaEndpoint('https://git.example/api/v1')).toEqual({ kind: 'gitea', apiBaseUrl: 'https://git.example/api/v1', webBaseUrl: 'https://git.example' });
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaIssue });
    await forge.request('/repos/dan/r/issues/1');
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/issues/1');
    expect(t.calls[0].headers.Authorization).toBe('token gt_x');
  });

  it('normalises null assignees and the id-only milestone', () => {
    const n = normalizeGiteaIssue(giteaIssue);
    expect(n.assignees).toEqual([]);
    expect(n.milestone).toMatchObject({ id: 1, number: 1, title: 'V1: 2. Sync', due_on: '2026-10-01T02:00:00+02:00' });
    expect(n.labels.map((l) => l.name)).toEqual(['bug', 'priority:P1']);
    expect(n.pull_request).toBeUndefined();
    // Identity for the fields the sync reads.
    expect(n).toMatchObject({ number: 1, state: 'open', html_url: giteaIssue.html_url, closed_at: null });
  });

  it('lists issues with limit + type=issues (PRs excluded) and no sort', () => {
    const forge = forgeWith(fakeTransport());
    expect(forge.issuesListPath('dan', 'r', { state: 'all', perPage: 100, sort: 'updated', direction: 'asc', since: '2026-09-24T00:00:00Z' })).toBe(
      '/repos/dan/r/issues?state=all&limit=100&type=issues&since=2026-09-24T00%3A00%3A00Z',
    );
  });

  it('creates an issue with label IDs, creating unknown labels first', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    const ORG_404 = { status: 404, body: { message: 'not an org' } };
    t.respond(
      { status: 200, body: giteaLabels }, // GET repo labels
      ORG_404, // GET org labels (user owner)
      { status: 201, body: { ...giteaLabels[0], id: 42, name: 'new-one' } }, // POST label new-one
      { status: 200, body: [...giteaLabels, { ...giteaLabels[0], id: 42, name: 'new-one' }] }, // refreshed GET labels
      ORG_404,
      { status: 201, body: giteaIssue }, // POST issue
    );
    await forge.createIssue('dan', 'r', { title: 'x', body: 'y', labels: ['bug', 'new-one'] });
    expect(t.calls[1].url).toBe('https://git.example/api/v1/orgs/dan/labels?limit=100');
    const posts = t.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.url)).toEqual([
      'https://git.example/api/v1/repos/dan/r/labels',
      'https://git.example/api/v1/repos/dan/r/issues',
    ]);
    expect(JSON.parse(posts[0].body ?? '{}')).toEqual({ name: 'new-one', color: '#ededed' });
    expect(JSON.parse(posts[1].body ?? '{}')).toEqual({ title: 'x', body: 'y', labels: [1, 42] });
  });

  it('updateIssue: PATCH for title/body/state/milestone, PUT for the label set, state_reason dropped', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      { status: 201, body: giteaIssue }, // PATCH (Gitea answers 201)
      { status: 200, body: giteaLabels }, // GET repo labels (ensure)
      { status: 404, body: {} }, // GET org labels
      { status: 200, body: [giteaLabels[1]] }, // PUT labels
    );
    const issue = await forge.updateIssue('dan', 'r', 1, { title: 'T', state: 'closed', state_reason: 'completed', labels: ['bug'], milestone: 2 });
    expect(t.calls[0]).toMatchObject({ method: 'PATCH', url: 'https://git.example/api/v1/repos/dan/r/issues/1' });
    expect(JSON.parse(t.calls[0].body ?? '{}')).toEqual({ title: 'T', state: 'closed', milestone: 2 });
    expect(t.calls[3]).toMatchObject({ method: 'PUT', url: 'https://git.example/api/v1/repos/dan/r/issues/1/labels' });
    expect(JSON.parse(t.calls[3].body ?? '{}')).toEqual({ labels: ['bug'] });
    expect(issue.labels.map((l) => l.name)).toEqual(['bug']);
  });

  it('updateIssue: a 409 "the issue is already changed" is sent again and then lands', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      { status: 409, body: { message: 'the issue is already changed' } }, // PATCH: our own comment just bumped the issue
      { status: 201, body: giteaIssue }, // PATCH again
    );
    const issue = await forge.updateIssue('dan', 'r', 1, { body: 'B' });
    expect(t.calls.map((c) => c.method)).toEqual(['PATCH', 'PATCH']);
    expect(JSON.parse(t.calls[1].body ?? '{}')).toEqual({ body: 'B' });
    expect(issue.number).toBe(giteaIssue.number);
  });

  it('updateIssue: a 409 that keeps coming gives up after 3 tries; another 409 is not retried', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    const changed = { status: 409, body: { message: 'the issue is already changed' } };
    t.respond(changed, changed, changed);
    await expect(forge.updateIssue('dan', 'r', 1, { body: 'B' })).rejects.toMatchObject({ status: 409 });
    expect(t.calls).toHaveLength(3);

    const t2 = fakeTransport();
    t2.respond({ status: 409, body: { message: 'something else' } });
    await expect(forgeWith(t2).updateIssue('dan', 'r', 1, { body: 'B' })).rejects.toMatchObject({ status: 409 });
    expect(t2.calls).toHaveLength(1);
  });

  it('addIssueLabels: a name Gitea silently drops is reported as 422 like GitHub', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: [giteaLabels[1]] }); // Gitea returns the labels now on the issue — the unknown one is missing
    const res = await forge.addIssueLabels('dan', 'r', 1, ['does-not-exist']);
    expect(res.status).toBe(422);
    expect(res.bodyText).toContain('does-not-exist');
  });

  it('addIssueLabels: nothing applied comes back as `null` — still the 422, not a crash', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: 'null' });
    const res = await forge.addIssueLabels('dan', 'r', 1, ['does-not-exist']);
    expect(res.status).toBe(422);
  });

  it('removeIssueLabel: resolves the name to an id; unknown name → 404 without a DELETE', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaLabels }, { status: 404, body: {} }, { status: 204 });
    const ok = await forge.removeIssueLabel('dan', 'r', 1, 'triage:skipped');
    expect(ok.status).toBe(204);
    expect(t.calls[2]).toMatchObject({ method: 'DELETE', url: 'https://git.example/api/v1/repos/dan/r/issues/1/labels/5' });
    const missing = await forge.removeIssueLabel('dan', 'r', 1, 'nope');
    expect(missing.status).toBe(404);
    expect(t.calls).toHaveLength(3); // label list cached, no DELETE sent
  });

  it('labels: organisation labels are visible by name; repo labels win a clash', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      { status: 200, body: [giteaLabels[1]] }, // repo: bug (id 1)
      { status: 200, body: [{ ...giteaLabels[1], id: 900 }, { ...giteaLabels[0], id: 901, name: 'org-only' }] }, // org
      { status: 204 },
    );
    const res = await forge.removeIssueLabel('org', 'r', 1, 'org-only');
    expect(res.status).toBe(204);
    expect(t.calls[2].url).toBe('https://git.example/api/v1/repos/org/r/issues/1/labels/901');
    // `bug` resolves to the repo's id 1, not the org's 900.
    t.respond({ status: 204 });
    await forge.removeIssueLabel('org', 'r', 1, 'bug');
    expect(t.calls[3].url).toBe('https://git.example/api/v1/repos/org/r/issues/1/labels/1');
  });

  it('listMilestones: ref is the Gitea id', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaMilestones });
    expect(await forge.listMilestones('dan', 'r')).toEqual([
      { ref: 2, title: 'V2: 1. Later', state: 'open' },
      { ref: 1, title: 'V1: 2. Sync', state: 'open' },
    ]);
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/milestones?state=all&limit=100');
  });

  it('timeline: pull_ref entries give the cross-referencing PRs, close entries the latest close', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaTimelineIssue3 }, { status: 200, body: giteaTimelineIssue3 });
    expect(await forge.listCrossReferencingPullRequests('dan', 'mindblown-forge-test', 3)).toEqual([4]);
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/mindblown-forge-test/issues/3/timeline?limit=100');
    expect(await forge.getLatestCloseEvent('dan', 'mindblown-forge-test', 3)).toEqual({
      actor: 'dan',
      commitId: null,
      createdAt: '2026-09-24T06:09:48+02:00',
      stateReason: null,
    });
  });

  it('timeline scan refuses to answer from a truncated walk', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    const next = 'https://git.example/api/v1/repos/dan/r/issues/3/timeline?limit=100&page=2';
    for (let i = 0; i < 25; i++) t.respond({ status: 200, body: giteaTimelineIssue3, headers: { link: `<${next}>; rel="next"` } });
    await expect(forge.getLatestCloseEvent('dan', 'r', 3)).rejects.toBeInstanceOf(GitHubScanTruncatedError);
  });

  it('an empty list arrives as `null` and reads as empty — timeline, milestones, search, PR files', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    const empty = { status: 200, body: 'null' };
    t.respond(empty, empty, empty, empty, empty);
    expect(await forge.listCrossReferencingPullRequests('dan', 'r', 9)).toEqual([]);
    expect(await forge.getLatestCloseEvent('dan', 'r', 9)).toBeNull();
    expect(await forge.listMilestones('dan', 'r')).toEqual([]);
    expect(await forge.searchIssues('dan', 'r', 'nothing')).toEqual([]);
    expect(await forge.listPullRequestFiles('dan', 'r', 4)).toEqual([]);
  });

  it('GitHub keeps the strict list check — `null` there is a shape change', async () => {
    const t = fakeTransport();
    t.respond({ status: 200, body: 'null' });
    const github = new GitHubForge({ token: 'ghp_x', fetchImpl: t.fetchImpl });
    await expect(walkIssueScan('/repos/o/r/issues/1/timeline', github, 'issue timeline', 'o/r#1')).rejects.toThrow(
      /Expected a list/,
    );
  });

  it('PR list path uses Gitea sort vocabulary; PR files use limit', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    expect(forge.pullRequestsListPath('dan', 'r', { state: 'closed', sort: 'updated', direction: 'desc', perPage: 100 })).toBe(
      '/repos/dan/r/pulls?state=closed&sort=recentupdate&limit=100',
    );
    t.respond({ status: 200, body: giteaPullRequestFiles });
    expect(await forge.listPullRequestFiles('dan', 'r', 4)).toEqual(['NOTES.md', 'packages/two.ts']);
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/pulls/4/files?limit=100');
  });

  it('getRepoTree walks the pages while `truncated`, keeps files only', async () => {
    // Measured on 1.27: every page but the last says truncated, all carry the tree sha.
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      {
        status: 200,
        body: {
          sha: 'f1ba',
          truncated: true,
          page: 1,
          total_count: 3,
          tree: [
            { path: 'NOTES.md', mode: '100644', type: 'blob', size: 8, sha: '7c88' },
            { path: 'docs', mode: '040000', type: 'tree', size: 0, sha: 'd0c5' },
          ],
        },
      },
      { status: 200, body: { sha: 'f1ba', truncated: false, page: 2, total_count: 3, tree: [{ path: 'docs/a.md', mode: '100644', type: 'blob', size: 3, sha: 'aaaa' }] } },
    );
    expect(await forge.getRepoTree('dan', 'r', 'main')).toEqual({
      sha: 'f1ba',
      truncated: false,
      files: [
        { path: 'NOTES.md', sha: '7c88', size: 8 },
        { path: 'docs/a.md', sha: 'aaaa', size: 3 },
      ],
    });
    expect(t.calls.map((c) => c.url)).toEqual([
      'https://git.example/api/v1/repos/dan/r/git/trees/main?recursive=true&per_page=1000&page=1',
      'https://git.example/api/v1/repos/dan/r/git/trees/main?recursive=true&per_page=1000&page=2',
    ]);
  });

  it('getBlob decodes the base64 body', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: { content: 'IyBub3Rlcwo=', encoding: 'base64', sha: '7c88', size: 8 } });
    expect(new TextDecoder().decode(await forge.getBlob('dan', 'r', '7c88'))).toBe('# notes\n');
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/git/blobs/7c88');
  });

  it('searchCode: no API code search on Gitea — null, nothing sent', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    expect(await forge.searchCode('dan', 'r', 'push')).toBeNull();
    expect(t.calls).toHaveLength(0);
  });

  it('createBranch / deleteBranch use the branches endpoint (measured 1.27)', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 201, body: { name: 'mindblown/x' } }, { status: 204 });
    await forge.createBranch('dan', 'r', 'mindblown/x', 'main');
    await forge.deleteBranch('dan', 'r', 'mindblown/x');
    expect(t.calls[0].method).toBe('POST');
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/branches');
    expect(JSON.parse(t.calls[0].body!)).toEqual({ new_branch_name: 'mindblown/x', old_branch_name: 'main' });
    expect(t.calls[1].method).toBe('DELETE');
    expect(t.calls[1].url).toBe('https://git.example/api/v1/repos/dan/r/branches/mindblown%2Fx');
  });

  it('putFile sends base64 + the base sha on the branch; returns new blob + commit', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: { content: { sha: '88d8' }, commit: { sha: 'c749' }, verification: {} } });
    const res = await forge.putFile('dan', 'r', { path: 'docs/a b.md', branch: 'mindblown/x', content: new TextEncoder().encode('# Ü\n'), blobSha: 'b6a1', message: 'docs: edit' });
    expect(res).toEqual({ blobSha: '88d8', commitSha: 'c749' });
    expect(t.calls[0].method).toBe('PUT');
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/contents/docs/a%20b.md');
    const body = JSON.parse(t.calls[0].body!);
    expect(body).toMatchObject({ sha: 'b6a1', branch: 'mindblown/x', message: 'docs: edit' });
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe('# Ü\n');
  });

  it('putFile without a base sha creates the file (POST); deleteFile sends DELETE with the sha', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 201, body: { content: { sha: 'n1' }, commit: { sha: 'c1' } } }, { status: 200, body: { commit: { sha: 'c2' } } });
    expect(await forge.putFile('dan', 'r', { path: 'docs/api.md', branch: 'b', content: new TextEncoder().encode('# A\n'), blobSha: null, message: 'docs: add' })).toEqual({
      blobSha: 'n1',
      commitSha: 'c1',
    });
    expect(t.calls[0].method).toBe('POST');
    expect(JSON.parse(t.calls[0].body!)).not.toHaveProperty('sha');
    expect(await forge.deleteFile('dan', 'r', { path: 'docs/api.md', branch: 'b', blobSha: 'n1', message: 'docs: remove' })).toEqual({ commitSha: 'c2' });
    expect(t.calls[1].method).toBe('DELETE');
    expect(t.calls[1].url).toBe('https://git.example/api/v1/repos/dan/r/contents/docs/api.md');
    expect(JSON.parse(t.calls[1].body!)).toEqual({ message: 'docs: remove', sha: 'n1', branch: 'b' });
  });

  it("putFile: Gitea's 422 'sha does not match' becomes the shared 409 conflict", async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 422, body: { message: 'sha does not match [given: 0000, expected: b6a1]' } });
    await expect(
      forge.putFile('dan', 'r', { path: 'README.md', branch: 'b', content: new Uint8Array(), blobSha: '0000', message: 'm' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('createPullRequest answers number + web URL', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 201, body: { number: 9, html_url: 'https://git.example/dan/r/pulls/9' } });
    expect(await forge.createPullRequest('dan', 'r', { title: 't', body: 'b', head: 'mindblown/x', base: 'main' })).toEqual({
      number: 9,
      url: 'https://git.example/dan/r/pulls/9',
    });
    expect(JSON.parse(t.calls[0].body!)).toEqual({ title: 't', body: 'b', head: 'mindblown/x', base: 'main' });
  });
});

// ── The sync operations over a GiteaForge ───────────────────────

describe('sync operations on Gitea', () => {
  it('findClosingPrsForIssue: timeline pull_ref → PR fetched → closing keyword re-checked', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaTimelineIssue3 }, { status: 200, body: giteaPullRequest });
    const prs = await findClosingPrsForIssue('dan', 'mindblown-forge-test', 3, forge);
    expect(prs).toEqual([
      {
        number: 4,
        state: 'closed',
        merged: true,
        mergedAt: '2026-09-24T06:09:48+02:00',
        mergeCommitSha: 'd179e753af96c5a035729346febc7f4c4d5d142f',
        baseRef: 'main',
        url: 'https://git.project.li/dan/mindblown-forge-test/pulls/4',
      },
    ]);
    // Issue #2 is only MENTIONED by PR #4 — no closing keyword for it.
    t.respond({ status: 200, body: giteaTimelineIssue3 }, { status: 200, body: giteaPullRequest });
    expect(await findClosingPrsForIssue('dan', 'mindblown-forge-test', 2, forge)).toEqual([]);
  });

  it('probeIssueLanded on an issue with no timeline yet: nothing in flight, so a done node may close it', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: { default_branch: 'main' } }, { status: 200, body: 'null' });
    expect(await probeIssueLanded('dan', 'r', 9, forge)).toMatchObject({ landed: null, inFlight: false });
  });

  it('updateGitHubIssue: a done node closes an issue with no timeline yet instead of holding on probe_failed', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      { status: 200, body: { default_branch: 'main' } }, // probe: repo
      { status: 200, body: 'null' }, // probe: empty timeline
      { status: 201, body: { ...giteaIssue, state: 'closed' } }, // PATCH
      { status: 200, body: 'null' }, // repo labels: none
      { status: 404, body: { message: 'not an org' } }, // org labels
      { status: 200, body: 'null' }, // label PUT: empty set
    );
    const node = { id: 'n1', mapId: 'm1', text: 'Done thing', description: null, tags: [], priority: null, status: 'done', percentComplete: 100, linkedPr: null, completedAt: null, externalLinks: [] };
    const link = { provider: 'gitea', externalId: 'dan/r#9', url: '', syncEnabled: true };
    const res = await updateGitHubIssue(node as never, link as never, forge);
    expect(res.holdReason).toBeNull();
    expect(res.stateAction).toBe('closed_completed');
    expect(t.calls.find((c) => c.method === 'PATCH')?.body).toContain('"state":"closed"');
  });

  it('getIssueCloseEvent reads the timeline close entry', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: giteaTimelineIssue3 });
    expect(await getIssueCloseEvent('dan', 'mindblown-forge-test', 3, forge)).toMatchObject({ actor: 'dan', commitId: null });
  });

  it('importGitHubIssues normalises each page and groups by milestone', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond({ status: 200, body: [giteaIssue] });
    const imported = await importGitHubIssues('dan', 'mindblown-forge-test', forge);
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/mindblown-forge-test/issues?state=open&limit=100&type=issues');
    expect(imported).toHaveLength(1);
    expect(imported[0].externalLink).toMatchObject({ provider: 'gitea', externalId: 'dan/mindblown-forge-test#1', url: giteaIssue.html_url, state: 'open' });
    expect(imported[0].groupLabel).toBe('Sync');
    expect(imported[0].milestoneTitle).toBe('V1: 2. Sync');
    expect(imported[0].issue.assignees).toEqual([]);
  });

  it('fetchChangedIssues passes since and follows Link pages', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    const page2 = 'https://git.example/api/v1/repos/dan/r/issues?state=all&limit=100&type=issues&page=2';
    t.respond(
      { status: 200, body: [giteaIssue], headers: { link: `<${page2}>; rel="next"` } },
      { status: 200, body: [{ ...giteaIssue, number: 2 }] },
    );
    const r = await fetchChangedIssues('dan', 'r', forge, '2026-09-24T00:00:00Z');
    expect(r.truncated).toBe(false);
    expect(r.issues.map((i) => i.number)).toEqual([1, 2]);
    expect(t.calls[0].url).toBe('https://git.example/api/v1/repos/dan/r/issues?state=all&limit=100&type=issues&since=2026-09-24T00%3A00%3A00Z');
    expect(t.calls[1].url).toBe(page2);
  });

  it('setGitHubIssueMilestone patches the milestone id and removes the label by id', async () => {
    const t = fakeTransport();
    const forge = forgeWith(t);
    t.respond(
      { status: 200, body: giteaMilestones }, // list milestones
      { status: 201, body: giteaIssue }, // PATCH milestone
      { status: 200, body: giteaLabels }, // GET repo labels (remove)
      { status: 404, body: {} }, // GET org labels
      { status: 204 }, // DELETE label 6
    );
    const r = await setGitHubIssueMilestone('dan', 'r', 1, 'V1: 2. Sync', 'NEEDS-VERSION', forge);
    expect(r).toEqual({ milestoneNumber: 1 });
    expect(JSON.parse(t.calls[1].body ?? '{}')).toEqual({ milestone: 1 });
    expect(t.calls[4]).toMatchObject({ method: 'DELETE', url: 'https://git.example/api/v1/repos/dan/r/issues/1/labels/6' });
  });
});

// ── Webhooks ─────────────────────────────────────────────────────

describe('Gitea webhooks', () => {
  it('headers: GitHub-compatible names present, kind detected as gitea', () => {
    const h = readWebhookHeaders(giteaWebhookIssuesOpened.headers);
    expect(h).toEqual({
      event: 'issues',
      signature: giteaWebhookIssuesOpened.headers['x-hub-signature-256'],
      delivery: 'af9a1bb4-b8b2-4ed4-a2c9-551c4bff231d',
      kind: 'gitea',
      eventType: 'issues',
    });
    // Without the GitHub-compatible headers the Gitea ones are enough.
    const { 'x-github-event': _e, 'x-hub-signature-256': _s, 'x-github-delivery': _d, ...giteaOnly } = giteaWebhookIssuesOpened.headers;
    expect(readWebhookHeaders(giteaOnly)).toMatchObject({ event: 'issues', signature: `sha256=${giteaOnly['x-gitea-signature']}`, kind: 'gitea' });
  });

  it('signature: X-Hub-Signature-256 verifies against the raw body (same HMAC as GitHub)', async () => {
    // Recomputed with a known secret so the fixture body is verifiable.
    const { createHmac } = await import('node:crypto');
    const raw = JSON.stringify(giteaWebhookIssuesOpened.body);
    const sig = 'sha256=' + createHmac('sha256', 's3cret').update(raw).digest('hex');
    expect(await verifyWebhookSignature(raw, sig, 's3cret')).toBe(true);
    expect(await verifyWebhookSignature(raw, sig, 'wrong')).toBe(false);
  });

  it('action vocabulary: label_updated → labeled, others pass through', () => {
    expect(normalizeGiteaWebhookAction('issues', giteaWebhookIssuesLabelUpdated.body.action)).toBe('labeled');
    expect(normalizeGiteaWebhookAction('issues', 'label_cleared')).toBe('unlabeled');
    expect(normalizeGiteaWebhookAction('issues', giteaWebhookIssuesEdited.body.action)).toBe('edited');
    expect(normalizeGiteaWebhookAction('pull_request', giteaWebhookPullRequestClosed.body.action)).toBe('closed');
  });

  it('review deliveries (#422): the precise type comes from X-Gitea-Event-Type, not the event name', () => {
    const h = readWebhookHeaders(giteaWebhookReviewComment.headers);
    expect(h.event).toBe('pull_request_comment'); // shared with a plain PR comment
    expect(h.eventType).toBe('pull_request_review_comment');
    expect(readWebhookHeaders({ 'x-github-event': 'pull_request_review' }).eventType).toBeUndefined();
  });

  it('review deliveries (#422) read as GitHub\'s pull_request_review.submitted, one per verdict', () => {
    const norm = (d: { headers: Record<string, string>; body: object }) =>
      normalizeGiteaReviewDelivery(readWebhookHeaders(d.headers).eventType, d.body);
    expect(norm(giteaWebhookReviewApproved)).toEqual({
      event: 'pull_request_review',
      action: 'submitted',
      review: { user: { login: 'mb-oauth-test' }, state: 'approved', body: 'capture: approve', submitted_at: null },
    });
    expect(norm(giteaWebhookReviewRejected)?.review).toMatchObject({ state: 'changes_requested', body: 'capture: request changes' });
    expect(norm(giteaWebhookReviewComment)?.review).toMatchObject({ state: 'commented', user: { login: 'dan' } });
  });

  it('not a review: a plain PR comment, another action, or no type header → untouched', () => {
    expect(normalizeGiteaReviewDelivery('pull_request_comment', { action: 'created' })).toBeNull();
    expect(normalizeGiteaReviewDelivery('pull_request_review_approved', { action: 'opened' })).toBeNull();
    expect(normalizeGiteaReviewDelivery(undefined, giteaWebhookReviewApproved.body)).toBeNull();
  });

  it('payload shapes the ingest relies on are present', () => {
    // issues.edited carries `changes.title.from` like GitHub.
    expect(giteaWebhookIssuesEdited.body.changes).toMatchObject({ title: { from: 'Child task one' } });
    // A merge-close names the merge commit at the top level.
    expect(giteaWebhookIssuesClosedByMerge.body.commit_id).toBe('d179e753af96c5a035729346febc7f4c4d5d142f');
    // pull_request.closed has merged, base.ref and the repo's default branch.
    expect(giteaWebhookPullRequestClosed.body.pull_request).toMatchObject({ merged: true, base: { ref: 'main' }, merge_commit_sha: 'd179e753af96c5a035729346febc7f4c4d5d142f' });
    expect(giteaWebhookPullRequestClosed.body.repository.default_branch).toBe('main');
    // Normalising the webhook issue fixes the null assignees.
    expect(normalizeGiteaIssue(giteaWebhookIssuesOpened.body.issue).assignees).toEqual([]);
  });

  it('EXPECTED_ISSUE is reachable from a Gitea wire issue (contract sanity)', () => {
    expect(normalizeGiteaIssue(contractIssue)).toMatchObject(EXPECTED_ISSUE_MATCH);
  });
});
