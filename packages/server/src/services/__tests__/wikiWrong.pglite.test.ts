/**
 * "This is wrong" on a wiki paragraph (Wiki 4/5) end to end on PGlite, with
 * stubbed models and an in-memory forge. A map without a showcase has a wiki:
 *
 *   product → a ticket reported by the reader, the badge on that paragraph
 *             for every reader until the ticket is done, then gone;
 *   text    → a docs change through the Showcase 15 path: the paragraph
 *             replaced, the second check, merged on its own when every guard
 *             holds (else a PR that waits), revertable;
 *   No AI   → no check; a ticket only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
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

import { changeRequestBadge, SHOWCASE_CHANGE_TAG } from '@mindblown/core';
import { ForgeApiError } from '@mindblown/integrations';
import { db } from '../../db/connection.js';
import { maps, mapPermissions, nodes, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { _resetRepoDocsCacheForTests } from '../repoDocs.js';
import { listDocChanges, revertDocChange } from '../askDocs.js';
import { checkWrong, listWikiChangeRequests, reportWrong } from '../showcaseWrong.js';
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

let mapId: string;
let reader: string;
let owner: string;
let repo: ReturnType<typeof memoryForge>;

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  _resetRepoDocsCacheForTests();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Rita' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  // No showcase on this map: the wiki stands on its own.
  const [m] = await db.insert(maps).values({ name: 'Navy', createdBy: o.id, workspaceId: w.id, githubRepoOwner: 'o', githubRepoName: 'r' }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
  ]);
  await db.insert(nodes).values({ mapId: m.id, text: 'Navy', createdBy: o.id });
  mapId = m.id;
  reader = r.id;
  owner = o.id;
  repo = memoryForge({ [PAGE]: GLOSSARY, 'src/node.ts': 'export type Node = { estimate: number }' });
  forgeState.ctx = { forge: repo.forge, owner: 'o', repo: 'r', token: 't' };
});

const node = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];

describe('"This is wrong" on a wiki paragraph (PGlite, stubbed models, in-memory forge)', () => {
  it('text: the paragraph misdescribes the code → a docs change, checked, merged on its own; a revert puts it back', async () => {
    const { provider, turns } = stubModel({
      verdict: 'text',
      reason: 'Node has an estimate field.',
      title: 'Fix the glossary',
      proposedText: 'A node is a task. Its estimate is in hours.',
      files: ['src/node.ts'],
    });
    const check = await checkWrong(mapId, reader, { docPath: PAGE, quote: PARA, wanted: 'Nodes do have estimates.' }, { provider, io });
    expect(check).toMatchObject({ verdict: 'text', proposedText: 'A node is a task. Its estimate is in hours.', files: ['src/node.ts'] });
    // The model got the paragraph, then the whole page (the reader may mean another part of it), and the reader's words.
    const msg = turns[0].messages[0].content;
    expect(msg.indexOf(PARA)).toBeLessThan(msg.indexOf('<page>'));
    expect(msg).toContain(`It is a page of the docs, ${PAGE}`);
    expect(msg).toContain(`<page>\n${GLOSSARY}\n</page>`);
    expect(msg).toContain('Nodes do have estimates.');

    const checker = stubModel({ verdict: 'pass', reasons: [] });
    const out = await reportWrong(
      mapId,
      reader,
      { docPath: PAGE, quote: PARA, wanted: 'Nodes do have estimates.', case: 'text', proposedText: check.proposedText!, files: check.files, reason: check.reason, checkVerdict: check.verdict },
      { checker: checker.provider, io },
    );
    if (out.case !== 'text' || !('docChange' in out)) throw new Error('expected a docs change');
    expect(out.docChange).toMatchObject({
      source: 'wrong',
      status: 'merged',
      path: PAGE,
      heading: 'Node',
      created: false,
      section: 'A node is a task. Its estimate is in hours.',
      replaced: PARA,
      sources: ['src/node.ts'],
      askedBy: reader,
      check: { verdict: 'pass', reasons: [] },
      pr: { number: 1 },
    });
    expect(repo.main().get(PAGE)).toBe(GLOSSARY.replace(PARA, 'A node is a task. Its estimate is in hours.'));
    expect(repo.prs[0].title).toBe('docs: fix "Node" in docs/glossary.md');
    expect(repo.prs[0].body).toContain('after Rita marked this paragraph as wrong');
    expect(repo.prs[0].body).toContain('found the text misdescribes it (“Node has an estimate field.”)');
    // The files the check read are the PR's sources.
    expect(repo.prs[0].body).toContain('Sources: `src/node.ts`');
    // The checker saw the new paragraph and its sources, never the reader's words.
    expect(checker.turns[0].messages[0].content).toContain('A node is a task. Its estimate is in hours.');
    expect(checker.turns[0].messages[0].content).not.toContain('Nodes do have estimates.');
    // No ticket.
    expect((await db.select().from(nodes)).map((n) => n.text)).toEqual(['Navy']);
    expect((await listDocChanges(mapId)).map((c) => c.id)).toEqual([out.docChange.id]);

    // The owner reverts it: the revert PR puts the paragraph back.
    const reverted = await revertDocChange(mapId, owner, out.docChange.id);
    expect(reverted.revertPr).toMatchObject({ number: 2 });
    expect(repo.prs[1].body).toContain('puts the paragraph of `docs/glossary.md` back');
    expect(repo.forge.putFile.mock.calls.at(-1)![2].content).toEqual(new TextEncoder().encode(GLOSSARY));
  });

  it('text: a failed second check makes it a PR that waits for a person', async () => {
    const checker = stubModel({ verdict: 'fail', reasons: ['src/node.ts shows no hours'] });
    const out = await reportWrong(
      mapId,
      reader,
      { docPath: PAGE, quote: PARA, wanted: 'x', case: 'text', proposedText: 'A node is a task. Its estimate is in hours.' },
      { checker: checker.provider, io },
    );
    if (!('docChange' in out)) throw new Error('expected a docs change');
    expect(out.docChange).toMatchObject({ status: 'waiting', reasons: ['check: src/node.ts shows no hours'], pr: { number: 1 } });
    expect(repo.forge.mergePullRequest).not.toHaveBeenCalled();
    expect(repo.main().get(PAGE)).toBe(GLOSSARY);
    expect(repo.prs[0].body).toContain('**Waits for a person**');
  });

  it('"Only the text" against a "matches the code" verdict: allowed, the PR says the reader disagreed, and it never merges on its own', async () => {
    const checker = stubModel({ verdict: 'pass', reasons: [] });
    const out = await reportWrong(
      mapId,
      reader,
      {
        docPath: PAGE,
        quote: PARA,
        wanted: 'Say that a node may carry an estimate.',
        case: 'text',
        proposedText: 'A node is a task. It may carry an estimate.',
        files: ['./src/node.ts:3'],
        reason: 'The text matches the code.',
        checkVerdict: 'product',
      },
      { checker: checker.provider, io },
    );
    if (!('docChange' in out)) throw new Error('expected a docs change');
    expect(out.docChange).toMatchObject({ status: 'waiting', sources: ['src/node.ts'] });
    expect(out.docChange.reasons).toContain('the reader overrode the check, which found the text matches the code — a person decides');
    expect(repo.forge.mergePullRequest).not.toHaveBeenCalled();
    const body = repo.prs[0].body;
    expect(body).toContain('the reader disagreed with the check');
    expect(body).toContain('(“The text matches the code.”)');
    expect(body).not.toContain('found the text misdescribes it');
    expect(body).toContain('Sources: `src/node.ts`');
  });

  it('a report on a table filed under the paragraph after it: the check moves it to the table, a text fix of the table', async () => {
    const TABLE = '| Column | Values |\n| --- | --- |\n| boat_rows | 4–10 |';
    const ENUMS = 'Status is an enum of open and closed.';
    const MODEL = `# Data model\n\n${TABLE}\n\n## Enums\n\n${ENUMS}\n`;
    repo = memoryForge({ 'docs/data-model.md': MODEL, 'src/rows.ts': 'export const BOAT_ROWS = [5, 6, 10];' });
    forgeState.ctx = { forge: repo.forge, owner: 'o', repo: 'r', token: 't' };
    _resetRepoDocsCacheForTests();
    const fixed = '| Column | Values |\n| --- | --- |\n| boat_rows | 5, 6 or 10 |';
    const { provider } = stubModel({
      reason: 'The API accepts only 5, 6 or 10 boat rows (src/rows.ts); the table says 4–10.',
      textMatchesCode: true,
      verdict: 'product',
      anchor: '| boat_rows | 4–10 |',
      title: 'Docs: boat_rows is 5, 6 or 10',
      proposedText: fixed,
      files: ['src/rows.ts'],
    });
    const check = await checkWrong(mapId, reader, { docPath: 'docs/data-model.md', quote: ENUMS, wanted: 'boat_rows is 5, 6 or 10, not 4–10' }, { provider, io });
    expect(check).toMatchObject({ verdict: 'text', quote: TABLE, proposedText: fixed });
    expect(check.reason).toMatch(/^This is about another part of the page/);

    const checker = stubModel({ verdict: 'pass', reasons: [] });
    const out = await reportWrong(
      mapId,
      reader,
      { docPath: 'docs/data-model.md', quote: check.quote!, wanted: 'boat_rows is 5, 6 or 10, not 4–10', case: 'text', proposedText: fixed, files: check.files, reason: check.reason, checkVerdict: check.verdict },
      { checker: checker.provider, io },
    );
    if (!('docChange' in out)) throw new Error('expected a docs change');
    expect(out.docChange).toMatchObject({ replaced: TABLE, section: fixed, heading: 'Data model' });
    // The table is fixed; the Enums paragraph and no ticket.
    expect(repo.main().get('docs/data-model.md')).toBe(MODEL.replace(TABLE, fixed));
    expect((await db.select().from(nodes)).map((n) => n.text)).toEqual(['Navy']);
  });

  it('product: a ticket reported by the reader, badged on that paragraph for every reader until done, then gone', async () => {
    const out = await reportWrong(mapId, reader, {
      docPath: PAGE,
      quote: PARA,
      wanted: 'Nodes should have no estimate at all.',
      case: 'product',
      title: 'Drop estimates from nodes',
      reason: 'The code has an estimate; removing it is a product change.',
      files: ['src/node.ts'],
    });
    if (out.case !== 'product') throw new Error('expected a ticket');
    expect(out.waitsForApproval).toBe(true);
    expect(out.request).toMatchObject({ docPath: PAGE, quote: PARA, showcaseId: null, chapterId: null, paragraph: null, diveId: null, doneAt: null });
    const ticket = await node(out.node.id);
    expect(ticket.text).toBe('Drop estimates from nodes');
    expect(ticket.reportedBy).toEqual({ kind: 'user', userId: reader });
    expect(ticket.tags).toContain(SHOWCASE_CHANGE_TAG);
    const desc = String(ticket.description);
    expect(desc).toContain('A reader of the wiki says');
    expect(desc).toContain(`> ${PARA}`);
    expect(desc).toContain(`/?map=${mapId}&view=wiki&page=docs%2Fglossary.md`);

    // Every reader sees the badge on that paragraph.
    const open = await listWikiChangeRequests(mapId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ docPath: PAGE, quote: PARA, nodeId: ticket.id });
    expect(changeRequestBadge(open[0])).toBe('Change requested · “Drop estimates from nodes”');

    // The ticket is done: the badge goes, once.
    await db.update(nodes).set({ completedAt: new Date() }).where(eq(nodes.id, ticket.id));
    expect(await listWikiChangeRequests(mapId)).toEqual([]);
    expect(await listWikiChangeRequests(mapId)).toEqual([]);
  });

  it('No AI on the map: no check, and only a ticket can be filed', async () => {
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, mapId));
    const { provider, turns } = stubModel({ verdict: 'text' });
    const check = await checkWrong(mapId, reader, { docPath: PAGE, quote: PARA, wanted: 'Nodes have estimates.' }, { provider, io });
    expect(check).toMatchObject({ verdict: null, proposedText: null, title: 'Nodes have estimates.' });
    expect(check.reason).toMatch(/filed as a ticket/);
    expect(turns).toHaveLength(0);

    await expect(reportWrong(mapId, reader, { docPath: PAGE, quote: PARA, wanted: 'x', case: 'text', proposedText: 'New.' })).rejects.toMatchObject({
      status: 409,
      code: 'NO_AI',
    });
    expect(repo.forge.createBranch).not.toHaveBeenCalled();
    const out = await reportWrong(mapId, reader, { docPath: PAGE, quote: PARA, wanted: 'Nodes have estimates.', case: 'product' });
    expect(out.case).toBe('product');
    expect(await listWikiChangeRequests(mapId)).toHaveLength(1);
  });

  it('refuses a page that is not there, and a paragraph the page no longer holds', async () => {
    await expect(checkWrong(mapId, reader, { docPath: 'docs/none.md', quote: PARA, wanted: 'x' }, { io })).rejects.toMatchObject({ status: 404 });
    await expect(reportWrong(mapId, reader, { docPath: PAGE, quote: 'A node is something else.', wanted: 'x', case: 'product' })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    });
    await expect(reportWrong(mapId, reader, { docPath: PAGE, wanted: 'x', case: 'product' })).rejects.toMatchObject({ status: 400 });
  });
});
