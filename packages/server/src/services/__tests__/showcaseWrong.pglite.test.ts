/**
 * "This is wrong" (Showcase 8/12) end to end on PGlite with a stubbed
 * model: the check reads the code and calls the case; the product case
 * files a ticket on the map reported by the reader (an untrusted reader's
 * waits for approval), badges the paragraph for every reader until the
 * ticket is done, then flags the chapter for a rewrite; the text case
 * stores a text-fix suggestion the owner decides. No AI: no check, the
 * reader picks.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../routes/nodes.js', () => ({ syncNodeToGitHub: vi.fn(async () => {}) }));
vi.mock('../../lib/githubContext.js', () => ({ getGitHubContextForMap: vi.fn(async () => null) }));
const resolveProviderForMap = vi.hoisted(() => vi.fn());
vi.mock('../../ai/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/policy.js')>()),
  resolveProviderForMap,
}));

import { SHOWCASE_CHANGE_TAG, SHOWCASE_CHANGES_PARENT, changeRequestBadge } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, nodes, showcaseChapters, users, workspaces } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import * as showcaseDb from '../../db/showcase.js';
import * as showcase from '../showcase.js';
import { checkWrong, reportWrong, ShowcaseWrongError } from '../showcaseWrong.js';
import type { ChatProvider, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';

const BODY = 'Rollups add up effort.\n\nExports are CSV only — there is no PDF.\n\nDone nodes count fully.';

/** A model that reads one file, then answers `reply`. */
function stubModel(reply: Record<string, unknown>) {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name: 'anthropic',
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent> {
      turns.push(opts);
      if (turns.length === 1) {
        yield { type: 'tool_call', toolCall: { id: 't1', name: 'read_repo_file', args: { path: 'src/export.ts' } } };
      } else {
        yield { type: 'text_delta', text: JSON.stringify(reply) };
      }
      yield { type: 'turn_end', reason: 'stop' };
    },
  };
  return { provider, turns };
}

const io = { executeTool: vi.fn(async () => 'export function toCsv() {}') };

let owner: string;
let reader: string;
let mapId: string;
let chapterId: string;

beforeEach(async () => {
  await truncateAll(db);
  vi.clearAllMocks();
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Rita' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Shop', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'view' },
  ]);
  await db.insert(nodes).values({ mapId: m.id, text: 'Shop', createdBy: o.id });
  const sc = await showcaseDb.upsertShowcase(m.id, { status: 'published' });
  const ch = await showcaseDb.insertChapter(sc.id, { position: 0, title: 'Exports', body: BODY, sources: [{ path: 'src/export.ts' }], status: 'published' });
  owner = o.id;
  reader = r.id;
  mapId = m.id;
  chapterId = ch.id;
});

const node = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0];

describe('"This is wrong" (PGlite, stubbed model)', () => {
  it('product: the check says the text matches the code → a ticket reported by the reader, badged until done, then a rewrite flag', async () => {
    const { provider, turns } = stubModel({
      verdict: 'product',
      reason: 'toCsv is the only exporter: the text is right, PDF would be new.',
      title: 'Export the map as PDF',
      proposedText: '',
      files: ['src/export.ts', 'src/routes/export.ts'],
    });
    const check = await checkWrong(mapId, reader, { chapterId, paragraph: 1, wanted: 'Readers should be able to export PDF.' }, { provider, io });
    expect(check).toEqual({
      verdict: 'product',
      reason: 'toCsv is the only exporter: the text is right, PDF would be new.',
      title: 'Export the map as PDF',
      proposedText: null,
      files: ['src/export.ts', 'src/routes/export.ts'],
    });
    // The model got the paragraph, its sources and the reader's words, and read the code.
    const msg = turns[0].messages[0].content;
    expect(msg).toContain('Exports are CSV only — there is no PDF.');
    expect(msg).not.toContain('Rollups add up effort.');
    expect(msg).toContain('Anchored to: src/export.ts');
    expect(msg).toContain('Readers should be able to export PDF.');
    expect(io.executeTool).toHaveBeenCalledWith('read_repo_file', { path: 'src/export.ts' });

    const out = await reportWrong(mapId, reader, {
      chapterId,
      paragraph: 1,
      wanted: 'Readers should be able to export PDF.',
      case: 'product',
      title: 'Export the map as PDF (edited)',
      files: check.files,
      reason: check.reason,
    });
    if (out.case !== 'product') throw new Error('expected a ticket');
    // The reader is the reporter, and not trusted on the map: the ticket waits for approval.
    expect(out.waitsForApproval).toBe(true);
    const ticket = await node(out.node.id);
    expect(ticket.text).toBe('Export the map as PDF (edited)');
    expect(ticket.createdBy).toBe(reader);
    expect(ticket.reportedBy).toEqual({ kind: 'user', userId: reader });
    expect((ticket.approval as { state: string }).state).toBe('proposed');
    expect(ticket.tags).toContain(SHOWCASE_CHANGE_TAG);
    const desc = String(ticket.description);
    expect(desc).toContain('> Exports are CSV only — there is no PDF.');
    expect(desc).toContain('> Readers should be able to export PDF.');
    expect(desc).toContain('`src/routes/export.ts`');
    expect(desc).toContain(`/?map=${mapId}&view=showcase`);
    expect(desc).toContain('toCsv is the only exporter');
    expect((await node(ticket.parentId!)).text).toBe(SHOWCASE_CHANGES_PARENT);

    // Every reader sees the badge on that paragraph — the owner too.
    for (const who of [reader, owner]) {
      const view = await showcase.getShowcaseView(mapId, who);
      expect(view.changeRequests).toHaveLength(1);
      expect(view.changeRequests![0]).toMatchObject({ chapterId, paragraph: 1, nodeId: ticket.id, doneAt: null });
      expect(changeRequestBadge(view.changeRequests![0])).toBe('Change requested · “Export the map as PDF (edited)”');
    }
    // Once the ticket has a forge issue, the badge names it.
    await db
      .update(nodes)
      .set({ externalLinks: [{ provider: 'github', externalId: 'o/shop#57', url: 'https://github.com/o/shop/issues/57', syncEnabled: true, lastSyncedAt: null }] })
      .where(eq(nodes.id, ticket.id));
    const linked = await showcase.getShowcaseView(mapId, reader);
    expect(changeRequestBadge(linked.changeRequests![0])).toBe('Change requested · #57');

    // Done: the badge goes, the chapter is flagged for a rewrite — once.
    await db.update(nodes).set({ status: 'done', percentComplete: 100, completedAt: new Date() }).where(eq(nodes.id, ticket.id));
    const after = await showcase.getShowcaseView(mapId, reader);
    expect(after.changeRequests).toEqual([]);
    const flagged = after.chapters[0].stale!;
    expect(flagged.state).toBe('owner');
    expect(flagged.changeRequest).toMatchObject({ nodeId: ticket.id, ref: '#57', paragraph: 1 });
    expect(flagged.note).toContain('#57');
    expect(flagged.note).toContain('paragraph 2');
    await showcase.markSectionFresh(mapId, 'chapter', chapterId);
    expect((await showcase.getShowcaseView(mapId, reader)).chapters[0].stale).toBeNull();
  });

  it('text: the check says the text misdescribes the code → a text-fix suggestion with the AI wording, for the owner', async () => {
    const { provider } = stubModel({
      verdict: 'text',
      reason: 'toPdf exists next to toCsv: the text is out of step with the code.',
      title: 'Fix the export paragraph',
      proposedText: 'Exports are CSV or PDF.',
      files: [],
    });
    const check = await checkWrong(mapId, reader, { chapterId, paragraph: 1, wanted: 'There is a PDF export.' }, { provider, io });
    expect(check.verdict).toBe('text');
    expect(check.proposedText).toBe('Exports are CSV or PDF.');
    expect(check.files).toEqual(['src/export.ts']);

    const out = await reportWrong(mapId, reader, { chapterId, paragraph: 1, wanted: 'There is a PDF export.', case: 'text', proposedText: check.proposedText! });
    if (out.case !== 'text' || !('suggestion' in out)) throw new Error('expected a suggestion');
    expect(out.suggestion).toMatchObject({ kind: 'text-fix', chapterId, paragraph: 1, diveId: null, text: 'Exports are CSV or PDF.', suggestedBy: reader, status: 'pending' });
    // No ticket, no badge.
    expect((await showcase.getShowcaseView(mapId, reader)).changeRequests).toEqual([]);
    expect((await db.select().from(nodes)).map((n) => n.text)).toEqual(['Shop']);

    // The owner approves it: the paragraph reads that way now.
    await showcase.decideSuggestion(mapId, owner, out.suggestion.id, 'approve');
    const [ch] = await db.select().from(showcaseChapters).where(eq(showcaseChapters.id, chapterId));
    expect(ch.body).toBe('Rollups add up effort.\n\nExports are CSV or PDF.\n\nDone nodes count fully.');
  });

  it('a dive is reported as a whole: its text fix rewrites the dive', async () => {
    const dive = await showcaseDb.insertDive(chapterId, { title: 'CSV details', body: 'Semicolons.', sources: [], state: 'published', createdBy: owner });
    const out = await reportWrong(mapId, reader, { diveId: dive.id, wanted: 'commas', case: 'text', proposedText: 'Commas.' });
    if (out.case !== 'text' || !('suggestion' in out)) throw new Error('expected a suggestion');
    expect(out.suggestion).toMatchObject({ chapterId, diveId: dive.id, paragraph: null, text: 'Commas.' });
  });

  it('No AI on the map: no check, the reader picks; a failing model is the same', async () => {
    await db.update(maps).set({ aiPolicy: 'none' }).where(eq(maps.id, mapId));
    const { provider, turns } = stubModel({ verdict: 'text' });
    const none = await checkWrong(mapId, reader, { chapterId, paragraph: 0, wanted: 'Rollups should weight by risk.' }, { provider, io });
    expect(none).toMatchObject({ verdict: null, title: 'Rollups should weight by risk.', proposedText: null, files: ['src/export.ts'] });
    expect(none.reason).toMatch(/no AI/);
    expect(turns).toHaveLength(0);

    await db.update(maps).set({ aiPolicy: 'any' }).where(eq(maps.id, mapId));
    const broken: ChatProvider = {
      name: 'anthropic',
      model: 'stub',
      complete: vi.fn(),
      // eslint-disable-next-line require-yield
      async *runTurn(): AsyncIterable<ProviderEvent> {
        throw new Error('model down');
      },
    };
    expect((await checkWrong(mapId, reader, { chapterId, paragraph: 0, wanted: 'x' }, { provider: broken, io })).verdict).toBeNull();
  });

  it('refuses what a reader cannot see or name', async () => {
    await expect(checkWrong(mapId, reader, { chapterId, paragraph: 9, wanted: 'x' }, { io })).rejects.toMatchObject({ status: 400 });
    await expect(reportWrong(mapId, reader, { chapterId, wanted: 'x', case: 'text' })).rejects.toBeInstanceOf(ShowcaseWrongError);
    await expect(reportWrong(mapId, reader, { chapterId, diveId: 'd', wanted: 'x', case: 'product' })).rejects.toMatchObject({ status: 400 });
    // A draft showcase is the owner's: a reader cannot report on it.
    await showcaseDb.upsertShowcase(mapId, { status: 'draft' });
    await expect(reportWrong(mapId, reader, { chapterId, wanted: 'x', case: 'product' })).rejects.toMatchObject({ status: 404 });
  });
});
