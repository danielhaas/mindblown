/**
 * Closing the loop (Contributions 5/5) end to end on PGlite, with stubbed
 * models, an in-memory forge and a mail spy — the Navy scenario: Maren
 * proposes a change to a wiki paragraph, the owner accepts (she gets one
 * message), the node is marked done: the sweep updates the anchored page
 * through the Showcase 15 path with "Changed after a suggestion by Maren",
 * she sees "shipped" in Your input and gets one message — once, however
 * often the sweep runs. Merged proposals ship with their target.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../slackChannel.js', () => ({ slackChannelDecided: vi.fn(async () => {}) }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
const sendEmail = vi.hoisted(() => vi.fn(async (_m: { to: string; subject: string; text?: string }) => ({ ok: true as const })));
vi.mock('../../lib/email.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../lib/email.js')>()), sendEmail }));
const forgeState = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('../../lib/githubContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/githubContext.js')>()),
  getForgeContextForMap: async () => forgeState.ctx,
  getGitHubContextForMap: async () => null,
}));
vi.mock('@mindblown/integrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mindblown/integrations')>()),
  getRepoDefaultBranch: async () => 'main',
}));

import { proposalStatusLabel, yourInput } from '@mindblown/core';
import { ForgeApiError } from '@mindblown/integrations';
import { db } from '../../db/connection.js';
import { maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as nodeDb from '../../db/nodes.js';
import { _resetRepoDocsCacheForTests } from '../repoDocs.js';
import { decideProposal, listProposals, propose, supportProposal, type ProposalError } from '../proposals.js';
import { notifyDecision, runProposalShipping } from '../proposalLoop.js';
import type { ChatProvider, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';

// ── An in-memory forge (as in askDocs.pglite.test.ts) ────────────

type Files = Map<string, string>;
const sha = (s: string) => `b${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)}`;

function memoryForge(initial: Record<string, string>) {
  const branches = new Map<string, Files>([['main', new Map(Object.entries(initial))]]);
  const prs: Array<{ number: number; title: string; body: string; head: string; base: string }> = [];
  const commits: string[] = [];
  const forge = {
    endpoint: { kind: 'github', apiBaseUrl: 'https://api.example', webBaseUrl: 'https://web.example' },
    token: 't',
    async getRepoTree(_o: string, _r: string, ref: string) {
      const files = branches.get(ref);
      if (!files) throw new ForgeApiError(404, 'no branch', 'github');
      return { sha: `tree-${commits.length}`, truncated: false, files: [...files].map(([path, text]) => ({ path, sha: sha(text), size: text.length })) };
    },
    async getBlob(_o: string, _r: string, blobSha: string) {
      for (const files of branches.values()) for (const text of files.values()) if (sha(text) === blobSha) return new TextEncoder().encode(text);
      throw new ForgeApiError(404, 'no blob', 'github');
    },
    async searchCode() {
      return [];
    },
    createBranch: vi.fn(async (_o: string, _r: string, name: string, from: string) => {
      branches.set(name, new Map(branches.get(from)!));
    }),
    deleteBranch: vi.fn(async (_o: string, _r: string, name: string) => {
      branches.delete(name);
    }),
    putFile: vi.fn(async (_o: string, _r: string, input: { path: string; branch: string; content: Uint8Array; blobSha: string | null }) => {
      const files = branches.get(input.branch)!;
      const current = files.get(input.path);
      if (input.blobSha === null ? current !== undefined : current === undefined || sha(current) !== input.blobSha) throw new ForgeApiError(409, 'stale', 'github');
      const text = new TextDecoder().decode(input.content);
      files.set(input.path, text);
      commits.push(`c${commits.length + 1}`);
      return { blobSha: sha(text), commitSha: commits[commits.length - 1] };
    }),
    createPullRequest: vi.fn(async (_o: string, _r: string, input: { title: string; body: string; head: string; base: string }) => {
      prs.push({ number: prs.length + 1, ...input });
      return { number: prs.length, url: `https://web.example/o/r/pull/${prs.length}` };
    }),
    async getRepoMergeSettings() {
      return { defaultBranch: 'main', defaultMethod: 'squash' as const };
    },
    mergePullRequest: vi.fn(async (_o: string, _r: string, number: number) => {
      const pr = prs[number - 1];
      branches.set(pr.base, new Map(branches.get(pr.head)!));
    }),
    async getPullRequest(_o: string, _r: string, number: number) {
      return { number, merge_commit_sha: `merge-${number}` };
    },
  };
  return { forge, prs, main: () => branches.get('main')! };
}

/** A model that reads one file first, then answers `reply`. */
function stubModel(reply: Record<string, unknown>) {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name: 'anthropic',
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent> {
      turns.push(opts);
      if (turns.length === 1) yield { type: 'tool_call', toolCall: { id: 't1', name: 'read_repo_file', args: { path: 'src/node.ts' } } };
      else yield { type: 'text_delta', text: JSON.stringify(reply) };
      yield { type: 'turn_end', reason: 'stop' };
    },
  };
  return { provider, turns };
}

const io = { executeTool: vi.fn(async () => 'export type Node = { estimate: number }') };

const GLOSSARY = '# Glossary\n\n## Node\n\nA node is a task. It has no estimate.\n\n## Map\n\nA map holds nodes.\n';
const PARA = 'A node is a task. It has no estimate.';
const PAGE = 'docs/glossary.md';
const NEW_PARA = 'A node is a task. Its estimate is in hours.';

let mapId: string;
let owner: string;
let maren: string;
let eda: string;
let rootId: string;
let repo: ReturnType<typeof memoryForge>;

const ok = <T extends object>(x: T): Exclude<T, ProposalError> => {
  if ('code' in x && 'status' in x) throw new Error(`refused: ${(x as unknown as ProposalError).message}`);
  return x as Exclude<T, ProposalError>;
};
const mailsTo = (email: string) => sendEmail.mock.calls.filter(([m]) => m.to === email).map(([m]) => m);
const shipOpts = () => ({ provider: stubModel({ text: NEW_PARA, sources: ['src/node.ts'] }).provider, checker: stubModel({ verdict: 'pass', reasons: [] }).provider, io });

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  _resetRepoDocsCacheForTests();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'maren@test.invalid', name: 'Maren' }).returning();
  const [e] = await db.insert(users).values({ email: 'eda@test.invalid', name: 'Eda' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'r' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
    { mapId: m.id, userId: e.id, permission: 'view' },
  ]);
  const [root] = await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id }).returning();
  mapId = m.id;
  owner = o.id;
  maren = r.id;
  eda = e.id;
  rootId = root.id;
  repo = memoryForge({ [PAGE]: GLOSSARY, 'src/node.ts': 'export type Node = { estimate: number }' });
  forgeState.ctx = { forge: repo.forge, owner: 'o', repo: 'r', token: 't' };
});

describe('closing the loop (Contributions 5/5, PGlite)', () => {
  it('Navy: accept → one message; done → the anchored page credits Maren, "shipped" in Your input, one message — once', async () => {
    const p = ok(await propose(mapId, maren, { kind: 'change', title: 'Nodes have estimates', description: 'Say so.', anchor: { docPath: PAGE, quote: PARA } }));
    ok(await supportProposal(mapId, p.nodeId, eda, true));

    ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'accept' }));
    await vi.waitFor(() => expect(mailsTo('maren@test.invalid')).toHaveLength(1));
    expect(mailsTo('maren@test.invalid')[0].subject).toBe('Navy: your proposal was accepted');
    // The decision is told once: a second try finds it claimed. Supporters hear only on ship.
    expect(await notifyDecision(mapId, p.nodeId)).toBe(false);
    expect(mailsTo('eda@test.invalid')).toHaveLength(0);

    // Not done yet: nothing ships.
    expect(await runProposalShipping(shipOpts())).toMatchObject({ shipped: 0 });
    expect(proposalStatusLabel((await listProposals(mapId))[0])).toBe('accepted');

    await nodeDb.updateNode(p.nodeId, { status: 'done' });
    expect(await runProposalShipping(shipOpts())).toEqual({ shipped: 1, messages: 2, docChanges: 1 });

    // The anchored page: the paragraph rewritten from the code, the credit under it, merged on its own.
    const page = repo.main().get(PAGE)!;
    expect(page).toContain(NEW_PARA);
    expect(page).not.toContain(PARA);
    expect(page).toMatch(new RegExp(`Changed after a suggestion by Maren — \\[the proposal\\]\\(http[^)]*view=wiki&proposal=${p.nodeId}\\)`));
    expect(repo.prs).toHaveLength(1);
    expect(repo.prs[0].body).toContain('after a proposal by Maren shipped');
    expect(repo.forge.mergePullRequest).toHaveBeenCalledTimes(1);

    // Your input: Maren sees "shipped" with a link to what changed; Eda sees it under her +1s.
    const all = await listProposals(mapId);
    const mine = yourInput(all, maren).proposed;
    expect(mine.map((x) => x.nodeId)).toEqual([p.nodeId]);
    expect(proposalStatusLabel(mine[0])).toBe('shipped');
    expect(mine[0].shipped?.changes).toEqual([{ label: `Wiki: ${PAGE}`, url: 'https://web.example/o/r/pull/1' }]);
    expect(yourInput(all, eda).supported.map((x) => x.nodeId)).toEqual([p.nodeId]);

    // One message each on ship.
    expect(mailsTo('maren@test.invalid').map((m) => m.subject)).toEqual(['Navy: your proposal was accepted', 'Navy: your proposal shipped']);
    expect(mailsTo('maren@test.invalid')[1].text).toContain('https://web.example/o/r/pull/1');
    expect(mailsTo('eda@test.invalid').map((m) => m.subject)).toEqual(['Navy: a proposal you +1’d shipped']);

    // Again: nothing more — no second message, no second docs change.
    expect(await runProposalShipping(shipOpts())).toEqual({ shipped: 0, messages: 0, docChanges: 0 });
    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect(repo.prs).toHaveLength(1);
  });

  it('an addition: the docs update writes a section about it, the credit line under it', async () => {
    const p = ok(await propose(mapId, maren, { kind: 'addition', title: 'Estimates on nodes', description: 'In hours.' }));
    ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'accept' }));
    await nodeDb.updateNode(p.nodeId, { status: 'done' });
    const writer = stubModel({ path: PAGE, heading: 'Estimates', after: 'Node', body: 'Each node holds an estimate.', sources: ['src/node.ts'] });
    const checker = stubModel({ verdict: 'pass', reasons: [] });
    expect(await runProposalShipping({ provider: writer.provider, checker: checker.provider, io })).toMatchObject({ shipped: 1, docChanges: 1 });
    const page = repo.main().get(PAGE)!;
    expect(page).toMatch(/## Estimates\n\nEach node holds an estimate\.\n\n_Changed after a suggestion by Maren — \[the proposal\]/);
    // The checker read what the AI wrote — not the credit line MindBlown adds.
    expect(checker.turns[0].messages[0].content).toContain('Each node holds an estimate.');
    expect(checker.turns[0].messages[0].content).not.toContain('Changed after a suggestion');
    expect((await listProposals(mapId))[0].shipped?.changes).toEqual([{ label: `Wiki: ${PAGE}`, url: 'https://web.example/o/r/pull/1' }]);
  });

  it('merged into a ticket: "merged into", then shipped with the ticket — one message per person, no docs update', async () => {
    const [ticket] = await db.insert(nodes).values({ mapId, parentId: rootId, text: 'PDF export', createdBy: owner }).returning();
    const a = ok(await propose(mapId, maren, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, eda, { kind: 'addition', title: 'Print the map' }));
    ok(await supportProposal(mapId, b.nodeId, maren, true));
    ok(await decideProposal(mapId, a.nodeId, owner, { decision: 'merge', mergedInto: ticket.id }));
    ok(await decideProposal(mapId, b.nodeId, owner, { decision: 'merge', mergedInto: ticket.id }));
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    expect(mailsTo('maren@test.invalid')[0].subject).toBe('Navy: your proposal was merged into “PDF export”');
    expect(proposalStatusLabel((await listProposals(mapId)).find((x) => x.nodeId === a.nodeId)!)).toBe('merged into “PDF export”');

    await nodeDb.updateNode(ticket.id, { status: 'in_progress' });
    expect(proposalStatusLabel((await listProposals(mapId)).find((x) => x.nodeId === a.nodeId)!)).toBe('merged into “PDF export” · in progress');
    expect(await runProposalShipping(shipOpts())).toMatchObject({ shipped: 0 });

    await nodeDb.updateNode(ticket.id, { status: 'done' });
    sendEmail.mockClear();
    const shipDocs = vi.fn(async () => null);
    expect(await runProposalShipping({ ...shipOpts(), shipDocs })).toEqual({ shipped: 2, messages: 2, docChanges: 0 });
    expect(shipDocs).not.toHaveBeenCalled();
    // Maren proposed one and +1'd the other — both merged into the same ticket: one message, not two.
    expect(mailsTo('maren@test.invalid')).toHaveLength(1);
    expect(mailsTo('eda@test.invalid')).toHaveLength(1);
    expect((await listProposals(mapId)).map(proposalStatusLabel)).toEqual(['shipped', 'shipped']);
  });

  it('merged into another proposal: the target ships and tells everyone carried over — the merged one sends nothing of its own', async () => {
    const a = ok(await propose(mapId, maren, { kind: 'addition', title: 'Export as PDF' }));
    const b = ok(await propose(mapId, eda, { kind: 'addition', title: 'PDF export' }));
    ok(await decideProposal(mapId, a.nodeId, owner, { decision: 'merge', mergedInto: b.nodeId }));
    ok(await decideProposal(mapId, b.nodeId, owner, { decision: 'accept' }));
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    await nodeDb.updateNode(b.nodeId, { status: 'done' });
    sendEmail.mockClear();
    const shipDocs = vi.fn(async () => null);
    expect(await runProposalShipping({ ...shipOpts(), shipDocs })).toEqual({ shipped: 2, messages: 2, docChanges: 0 });
    expect(shipDocs).toHaveBeenCalledTimes(1);
    expect(shipDocs.mock.calls[0]).toEqual([mapId, expect.objectContaining({ nodeId: b.nodeId, kind: 'addition', proposerId: eda }), expect.anything()]);
    expect(mailsTo('eda@test.invalid').map((m) => m.subject)).toEqual(['Navy: your proposal shipped']);
    expect(mailsTo('maren@test.invalid').map((m) => m.subject)).toEqual(['Navy: a proposal you +1’d shipped']);
  });

  it('declined: the reason in the one message and in Your input; it never ships', async () => {
    const p = ok(await propose(mapId, maren, { kind: 'addition', title: 'Dark mode' }));
    ok(await decideProposal(mapId, p.nodeId, owner, { decision: 'decline', reason: 'Not this year' }));
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    expect(sendEmail.mock.calls[0][0].text).toContain('was declined: Not this year');
    expect(proposalStatusLabel((await listProposals(mapId))[0])).toBe('declined: Not this year');
    await nodeDb.updateNode(p.nodeId, { status: 'done' });
    expect(await runProposalShipping(shipOpts())).toMatchObject({ shipped: 0 });
  });
});
