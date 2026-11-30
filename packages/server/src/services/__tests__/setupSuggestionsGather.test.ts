/**
 * Setup suggestions (#723): what the sweep reads for each trigger, and to
 * whom each finding goes — map admins, the map owner, or the person the
 * questions waited for. Every source is stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const NOW = new Date('2026-11-30T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const s = vi.hoisted(() => ({
  map: {} as Record<string, unknown>,
  nodes: [] as Array<Record<string, unknown>>,
  checks: [] as Array<{ mapId: string; state: string; createdAt: Date }>,
  hooks: [] as Array<Record<string, unknown>>,
  approvals: [] as Array<{ approval: { at: string } }>,
  forecastReads: new Map<string, string>(),
  slack: false,
  people: [] as Array<{ id: string }>,
  links: {} as Record<string, { verifiedAt: Date | null } | null>,
  asks: [] as unknown[],
  ownRepo: null as string | null,
  ownUndeployed: 0,
  ownFailed: false,
  probe: {} as Record<string, { drift: { sha: string; undeployed: Array<{ sha: string }> } } | { error: string; checkedAt: string }>,
  /** The running checkout's origin (production); null = no running checkout. */
  running: null as string | null,
  /** user id → kind; absent = person. */
  kinds: {} as Record<string, string>,
  existing: [] as Array<{ mapId: string; key: string }>,
  ai: true,
  localOk: true,
  candidates: 0,
  /** The forge binding read throws (a transient failure). */
  contextThrows: false,
}));
const context = vi.hoisted(() => vi.fn());

vi.mock('../../db/maps.js', () => ({
  listMaps: async () => [{ id: 'm1', name: 'Shop', archivedAt: null }, { id: 'm2', name: 'Old', archivedAt: '2026-01-01' }, { id: 'm3', name: 'CRM', archivedAt: null }],
  getMap: async (id: string) => (id === 'm1' ? { map: s.map, nodes: s.nodes } : null),
  listMapsForUser: async () => [{ id: 'm1', name: 'Shop', archivedAt: null }, { id: 'm3', name: 'CRM', archivedAt: null }],
}));
vi.mock('../../db/permissions.js', () => ({
  listPermissions: async () => [
    { userId: 'admin2', permission: 'admin', userKind: 'person' },
    { userId: 'editor', permission: 'edit', userKind: 'person' },
    { userId: 'fleetbot', permission: 'admin', userKind: 'fleet' },
  ],
}));
vi.mock('../../db/reporterChecks.js', () => ({ listOpenChecks: async () => s.checks }));
vi.mock('../../db/setupSuggestions.js', () => ({
  forecastReadsOf: async () => s.forecastReads,
  isPerson: async (id: string) => (s.kinds[id] ?? 'person') === 'person',
  listPersonIds: async () => s.people.map((p) => p.id),
  listForUser: async () => s.existing,
}));
vi.mock('../../db/slack.js', () => ({ getLink: async (u: string) => s.links[u] ?? null }));
vi.mock('../../db/answerer.js', () => ({ userAnswerer: async () => 'Dan' }));
vi.mock('../../lib/slack.js', () => ({ slackConfigured: () => s.slack }));
vi.mock('../webhooks.js', () => ({ listWebhooks: async () => s.hooks }));
vi.mock('../approvals.js', () => ({ listPendingApprovals: async () => ({ items: s.approvals }) }));
vi.mock('../deployDrift.js', () => ({
  driftAlertConfig: () => ({ afterMs: 2 * 3_600_000, repeatMs: 86_400_000 }),
  latestDeployDrift: () => (s.ownRepo ? { repo: s.ownRepo, sha: 'head', undeployed: Array.from({ length: s.ownUndeployed }, (_, i) => ({ sha: `c${i}` })) } : null),
  deployDriftFailed: () => s.ownFailed,
}));
vi.mock('../deployProbe.js', () => ({ latestProbeResult: (id: string) => s.probe[id] }));
vi.mock('../selfDeploy.js', async (orig) => ({
  parseGitHubRemote: (await orig<typeof import('../selfDeploy.js')>()).parseGitHubRemote,
  runningGit: () => (s.running ? { head: async () => 'head', origin: async () => s.running, contains: async () => true } : null),
}));
vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: (...a: unknown[]) => context(...a) }));
vi.mock('../../db/versions.js', () => ({ listVersions: async () => [] }));
// What the drafts would draft: the real rule lives in sync/estimateDrafts (draftCandidates); the count is what matters here.
vi.mock('../../sync/estimateDrafts.js', () => ({ draftCandidates: () => Array.from({ length: s.candidates }, () => ({})) }));
vi.mock('../../ai/client.js', () => ({
  get aiEnabled() {
    return s.ai;
  },
}));
vi.mock('../../ai/health.js', () => ({ localChatUsable: () => s.localOk }));
vi.mock('../fleets.js', () => ({ listFleetsForUser: async () => [{ id: 'f1', name: 'Fleet' }] }));
vi.mock('../asksInbox.js', () => ({ fleetInbox: async () => ({ items: s.asks }) }));
vi.mock('../reporterCheck.js', () => ({ markDeployed: vi.fn() }));

import { gatherFindings } from '../setupSuggestions.js';

const leaf = (id: string, over: Record<string, unknown> = {}) => ({ id, parentId: 'root', text: id, status: 'todo', effortEstimate: null, blockedReason: null, ...over });

beforeEach(() => {
  s.map = { id: 'm1', name: 'Shop', createdBy: 'owner', githubRepoOwner: 'o', githubRepoName: 'r', deployProbe: null, statusWorkflow: [], aiEstimateDrafts: true };
  s.nodes = [{ id: 'root', parentId: null, text: 'Shop', status: null, effortEstimate: null, blockedReason: null }, leaf('a', { effortEstimate: 1 })];
  s.checks = [];
  s.hooks = [];
  s.approvals = [];
  s.forecastReads = new Map();
  s.slack = false;
  s.people = [];
  s.links = {};
  s.asks = [];
  s.ownRepo = null;
  s.ownUndeployed = 0;
  s.ownFailed = false;
  s.probe = {};
  s.running = null;
  s.kinds = {};
  s.existing = [];
  s.ai = true;
  s.localOk = true;
  s.candidates = 0;
  s.contextThrows = false;
  context.mockReset().mockImplementation(async () => {
    if (s.contextThrows) throw new Error('connection reset');
    return { owner: 'o', repo: 'r', token: 't', forge: {} };
  });
});

const found = async () => (await gatherFindings(NOW)).found.map((f) => `${f.userId}:${f.suggestion.key}`).sort();

describe('gatherFindings', () => {
  it('nothing in the data, nothing suggested', async () => {
    expect(await found()).toEqual([]);
  });

  it('waiting-deploy checks: deploy probe and Mark deployed to the admins who are people', async () => {
    s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(80) }, { mapId: 'm1', state: 'asked', createdAt: hoursAgo(200) }];
    expect(await found()).toEqual(['admin2:deploy-probe', 'admin2:mark-deployed', 'owner:deploy-probe', 'owner:mark-deployed']);
  });

  it('no deploy-probe suggestion for the map of the repo this server runs from', async () => {
    s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(10) }];
    s.ownRepo = 'O/R';
    expect(await found()).toEqual([]);
  });

  it("approvals waiting a day and a map's channel that does not hear them", async () => {
    s.hooks = [
      { id: 'w1', mapId: 'm1', slackChannel: 'C1', events: ['node.question'], active: true },
      { id: 'w2', mapId: null, slackChannel: 'CW', events: ['node.question'], active: true },
    ];
    s.slack = true;
    s.approvals = [{ approval: { at: hoursAgo(30).toISOString() } }];
    const f = await gatherFindings(NOW);
    expect(f.found.map((x) => `${x.userId}:${x.suggestion.key}`).sort()).toEqual(['admin2:slack-approvals', 'owner:slack-approvals']);
    expect(f.found[0].suggestion.action).toEqual({ kind: 'slack-approvals', webhookId: 'w1', channel: 'C1' });
  });

  it('a blocker question on a parked branch goes to the map owner', async () => {
    s.nodes.push(leaf('p', { parked: true, blockedReason: 'Which API?', blockerInfo: { kind: 'question' } }));
    expect(await found()).toEqual(['owner:parked-question:p']);
  });

  it('a parked question is not stored for a map owner who is not a person', async () => {
    s.kinds = { owner: 'fleet' };
    s.nodes.push(leaf('p', { parked: true, blockedReason: 'Which API?', blockerInfo: { kind: 'question' } }));
    expect(await found()).toEqual([]);
  });

  it('forecast read lately, most leaves blind, drafts off: estimate drafts to the admins', async () => {
    s.map.aiEstimateDrafts = false;
    s.nodes.push(leaf('b'), leaf('c'));
    s.forecastReads = new Map([['m1', hoursAgo(5).toISOString()]]);
    s.candidates = 2;
    expect(await found()).toEqual(['admin2:estimate-drafts', 'owner:estimate-drafts']);
  });

  const ask = (id: string, mapId: string, h: number) => ({
    status: 'open',
    mapId,
    firstSeenAt: hoursAgo(h).toISOString(),
    ask: { id, question: 'Which?', answerer: 'Dan', hint: 'decision', options: [], title: 'T', unblocks: { node_title: null } },
  });

  it('questions that waited a day: Slack link for each unlinked person', async () => {
    s.slack = true;
    s.people = [{ id: 'u1' }, { id: 'u2' }];
    s.links = { u2: { verifiedAt: hoursAgo(100) } };
    s.asks = [ask('a1', 'm1', 30)];
    expect(await found()).toEqual(['u1:slack-link']);
  });

  it('the Slack link is one per person across maps, stored where it already is', async () => {
    s.slack = true;
    s.people = [{ id: 'u1' }];
    s.asks = [ask('a1', 'm1', 30), ask('a2', 'm3', 40), ask('a3', 'm3', 50)];
    let f = (await gatherFindings(NOW)).found;
    expect(f).toHaveLength(1);
    expect(f[0].suggestion).toMatchObject({ key: 'slack-link', mapId: 'm3', message: '3 questions waited over a day for you (on Shop, CRM). Get them in Slack?' });
    // Its row (with any Not now / Never) is on m1 already: it stays there.
    s.existing = [{ mapId: 'm1', key: 'slack-link' }];
    f = (await gatherFindings(NOW)).found;
    expect(f.map((x) => x.suggestion.mapId)).toEqual(['m1']);
  });

  describe('does not fire', () => {
    it('estimate drafts: when the drafts cannot run, or would draft nothing', async () => {
      s.map.aiEstimateDrafts = false;
      s.nodes.push(leaf('b'), leaf('c'));
      s.forecastReads = new Map([['m1', hoursAgo(5).toISOString()]]);
      s.candidates = 0;
      expect(await found()).toEqual([]);
      s.candidates = 2;
      s.localOk = false;
      expect(await found()).toEqual([]);
      s.localOk = true;
      s.ai = false;
      expect(await found()).toEqual([]);
    });

    it('Slack approvals: without Slack on the server, or when a workspace-wide channel hears ticket.proposed', async () => {
      s.hooks = [{ id: 'w1', mapId: 'm1', slackChannel: 'C1', events: ['node.question'], active: true }];
      s.approvals = [{ approval: { at: hoursAgo(30).toISOString() } }];
      s.slack = false;
      expect(await found()).toEqual([]);
      s.slack = true;
      s.hooks.push({ id: 'w2', mapId: null, slackChannel: 'CW', events: ['ticket.proposed'], active: true });
      expect(await found()).toEqual([]);
    });

    it('deploy probe: when the own-drift check failed (unknown, not "no drift") — and the trigger is in the failed set', async () => {
      s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(10) }];
      s.ownFailed = true;
      const f = await gatherFindings(NOW);
      expect(f.found).toEqual([]);
      expect(f.failed.has('deploy-probe')).toBe(true);
    });

    it('map admins: a creator who is not a person gets nothing', async () => {
      s.kinds = { owner: 'agent' };
      s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(80) }];
      expect(await found()).toEqual(['admin2:deploy-probe', 'admin2:mark-deployed']);
    });

    it('Slack link: a second map does not make a second suggestion', async () => {
      s.slack = true;
      s.people = [{ id: 'u1' }];
      s.asks = [ask('a1', 'm1', 30), ask('a2', 'm3', 40)];
      expect(await found()).toEqual(['u1:slack-link']);
    });
  });

  describe('Mark deployed where MindBlown knows merges are not live', () => {
    beforeEach(() => {
      s.map.deployProbe = 'https://shop.example/version';
      s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(80) }];
    });

    it('the deploy probe reports merged commits not live: a notice, nothing to click', async () => {
      s.probe = { m1: { drift: { sha: 'd', undeployed: [{ sha: 'x' }, { sha: 'y' }] } } };
      const f = (await gatherFindings(NOW)).found.filter((x) => x.userId === 'owner');
      expect(f.map((x) => x.suggestion.action)).toEqual([{ kind: 'none' }]);
      expect(f[0].suggestion.message).toBe('2 merged commits are not live yet: 1 finished ticket waits for that deploy.');
    });

    it('the deploy probe notice does not promise the reporters are asked by the deploy (#731)', async () => {
      s.probe = { m1: { drift: { sha: 'd', undeployed: [{ sha: 'x' }] } } };
      const [x] = (await gatherFindings(NOW)).found.filter((y) => y.userId === 'owner');
      expect(x.suggestion.actionLabel).toBe('Nothing to click yet: once it is deployed, Mark deployed asks the reporters.');
    });

    it("the own checkout's drift for the bound repo does the same — and there the deploy asks by itself", async () => {
      s.map.deployProbe = null;
      s.ownRepo = 'O/R';
      s.ownUndeployed = 1;
      s.running = 'git@github.com:O/R.git';
      const f = (await gatherFindings(NOW)).found.filter((x) => x.userId === 'owner');
      expect(f.map((x) => x.suggestion.action)).toEqual([{ kind: 'none' }]);
      expect(f[0].suggestion.actionLabel).toBe('Nothing to click: deploy, and the reporters are asked then.');
    });

    it('everything live: Mark deployed, the confirm saying whom it asks', async () => {
      s.probe = { m1: { drift: { sha: 'd', undeployed: [] } } };
      const [x] = (await gatherFindings(NOW)).found.filter((y) => y.userId === 'owner');
      expect(x.suggestion.action).toEqual({ kind: 'mark-deployed' });
      expect(x.suggestion.confirm).toContain('This asks the reporter on GitHub to check their fix — only for work whose merge is live.');
    });
  });

  describe('Mark deployed when what is live is not known (#731)', () => {
    beforeEach(() => {
      s.checks = [{ mapId: 'm1', state: 'waiting-deploy', createdAt: hoursAgo(80) }];
    });

    it('the probe failed: no Mark deployed at all — and the stored one stops holding (not in the failed set)', async () => {
      s.map.deployProbe = 'https://shop.example/version';
      s.probe = { m1: { error: 'probe answered HTTP 502', checkedAt: NOW.toISOString() } };
      const f = await gatherFindings(NOW);
      expect(f.found.filter((x) => x.suggestion.key === 'mark-deployed')).toEqual([]);
      expect(f.failed.has('mark-deployed')).toBe(false);
    });

    it('the forge binding cannot be read (transient): the stored Mark deployed holds for that map', async () => {
      s.map.deployProbe = 'https://shop.example/version';
      s.probe = { m1: { drift: { sha: 'd', undeployed: [] } } };
      s.contextThrows = true;
      const f = await gatherFindings(NOW);
      expect(f.found.filter((x) => x.suggestion.key === 'mark-deployed')).toEqual([]);
      expect(f.held?.has('m1|mark-deployed')).toBe(true);
      expect(f.failed.has('mark-deployed')).toBe(false);
    });

    it('a probe set but not read yet: no Mark deployed', async () => {
      s.map.deployProbe = 'https://shop.example/version';
      expect((await gatherFindings(NOW)).found.filter((x) => x.suggestion.key === 'mark-deployed')).toEqual([]);
    });

    it('the own-repo map while the own drift check failed: Mark deployed against the running commit', async () => {
      s.ownFailed = true;
      s.running = 'https://github.com/o/r.git';
      const [x] = (await gatherFindings(NOW)).found.filter((y) => y.userId === 'owner' && y.suggestion.key === 'mark-deployed');
      expect(x.suggestion.action).toEqual({ kind: 'mark-deployed' });
      expect(x.suggestion.confirm).toContain('only for work whose merge is live');
    });

    it('no probe, not the own repo: Mark deployed, the confirm saying the clicker vouches for every reporter', async () => {
      const [x] = (await gatherFindings(NOW)).found.filter((y) => y.userId === 'owner' && y.suggestion.key === 'mark-deployed');
      expect(x.suggestion.confirm).toBe('Mark this map deployed?\n\nThis asks the reporter on GitHub to check their fix — you are saying it is live.');
    });

    it('a map without tickets waiting for a deploy: the landed check is not run', async () => {
      s.checks = [];
      s.map.deployProbe = 'https://shop.example/version';
      s.probe = { m1: { drift: { sha: 'd', undeployed: [] } } };
      expect((await gatherFindings(NOW)).found.filter((x) => x.suggestion.key === 'mark-deployed')).toEqual([]);
      expect(context).not.toHaveBeenCalled();
    });
  });
});
