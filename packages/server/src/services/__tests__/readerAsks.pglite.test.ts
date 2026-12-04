/**
 * Reader Asks (#811) and the wiki that grows from them (#814) on PGlite:
 * an Ask is the asker's and the map admins' only; an answer the docs do
 * not cover is skipped for a clear reason (no repo, daily limit, same
 * topic already written, a follow-up) or added — and the outcome of the
 * add lands on the Ask row.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/connection.js', async () => (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
const forgeState = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('../../lib/githubContext.js', () => ({
  getForgeContextForMap: async () => forgeState.ctx,
  getGitHubContextForMap: async () => forgeState.ctx,
}));

import { ASK_DOCS_PER_DAY, type DocChange } from '@mindblown/core';
import { db } from '../../db/connection.js';
import { mapPermissions, maps, readerAsks, users, workspaces } from '../../db/schema.js';
import { eq } from 'drizzle-orm';
import { truncateAll } from '../../test/pgliteDb.js';
import * as docChangesDb from '../../db/docChanges.js';
import * as readerAsksDb from '../../db/readerAsks.js';
import { AskDocsError } from '../askDocs.js';
import { addAskToDocs, autoDocsSkipReason, getReaderAsk, listReaderAsks, recordReaderAsk } from '../readerAsks.js';

let mapId: string;
let owner: string;
let reader: string;
let other: string;

const askInput = (userId: string, question = 'How does a push get sent?') => ({
  mapId,
  userId,
  question,
  answer: 'Through push().\n\nSources: lib/push.ts',
  outcome: 'answered' as const,
  toolCalls: [{ name: 'read_repo_file', args: { path: 'lib/push.ts' } }],
  steps: 2,
  error: null,
  provider: 'ollama',
  model: 'qwen',
  page: null,
  chapterId: null,
  durationMs: 4_200,
  docs: null,
  docsNote: null,
});

const docChange = (askedBy: string, topic: string) =>
  docChangesDb.insertDocChange({ mapId, askedBy, topic, path: 'docs/push.md', heading: 'Pushes', created: true, section: 'x', sources: ['lib/push.ts'], status: 'merged', check: null, reasons: [] });

beforeEach(async () => {
  await truncateAll(db as never);
  forgeState.ctx = { forge: {}, owner: 'o', repo: 'r' };
  const [o] = await db.insert(users).values({ email: 'o@test.invalid', name: 'Owner' }).returning();
  const [r] = await db.insert(users).values({ email: 'r@test.invalid', name: 'Maren' }).returning();
  const [x] = await db.insert(users).values({ email: 'x@test.invalid', name: 'Other' }).returning();
  const [w] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: o.id }).returning();
  const [m] = await db.insert(maps).values({ name: 'Sonar', createdBy: o.id, workspaceId: w.id }).returning();
  await db.insert(mapPermissions).values([
    { mapId: m.id, userId: o.id, permission: 'admin' },
    { mapId: m.id, userId: r.id, permission: 'edit' },
    { mapId: m.id, userId: x.id, permission: 'view' },
  ]);
  mapId = m.id;
  owner = o.id;
  reader = r.id;
  other = x.id;
});

describe('reader Asks — private to the asker and the map admins (#811)', () => {
  it('the asker sees their own, an admin sees all, another reader sees none of them', async () => {
    const mine = await recordReaderAsk(askInput(reader));
    await recordReaderAsk(askInput(other, 'What is it?'));

    expect((await listReaderAsks(mapId, reader)).map((a) => a.id)).toEqual([mine.id]);
    const all = await listReaderAsks(mapId, owner);
    expect(all).toHaveLength(2);
    expect(all.find((a) => a.id === mine.id)).toMatchObject({ userName: 'Maren', question: 'How does a push get sent?', steps: 2, durationMs: 4_200, toolCalls: [{ name: 'read_repo_file', args: { path: 'lib/push.ts' } }] });

    expect(await getReaderAsk(mapId, mine.id, reader)).not.toBeNull();
    expect(await getReaderAsk(mapId, mine.id, owner)).not.toBeNull();
    expect(await getReaderAsk(mapId, mine.id, other)).toBeNull();
    expect(await getReaderAsk(mapId, mine.id, null)).toBeNull();
    expect(await listReaderAsks(mapId, null)).toEqual([]);
  });
});

describe('an answer the docs do not cover goes into the wiki (#814)', () => {
  it('added: no reason to skip', async () => {
    expect(await autoDocsSkipReason(mapId, reader, 'How does a push get sent?', { followUp: false })).toBeNull();
  });

  it('skipped, with the reason: no repo, a follow-up, the daily limit, the same topic already written', async () => {
    expect(await autoDocsSkipReason(mapId, reader, 'q', { followUp: true })).toMatch(/follow-up/);
    expect(await autoDocsSkipReason(mapId, null, 'q', { followUp: false })).toMatch(/no reader/);

    await docChange(owner, 'How does a push get sent?');
    expect(await autoDocsSkipReason(mapId, reader, '  how does a PUSH get sent? ', { followUp: false })).toMatch(/already written \(docs\/push\.md\)/);

    for (let i = 0; i < ASK_DOCS_PER_DAY; i++) await docChange(reader, `topic ${i}`);
    expect(await autoDocsSkipReason(mapId, reader, 'Something new', { followUp: false })).toMatch(/today's 5 doc changes/);

    forgeState.ctx = null;
    expect(await autoDocsSkipReason(mapId, other, 'Something new', { followUp: false })).toMatch(/no repo/);
  });

  it('the same question while its add still runs is not written twice; an add cut off long ago shows as failed', async () => {
    const running = await recordReaderAsk({ ...askInput(reader), docs: 'adding' });
    expect(await autoDocsSkipReason(mapId, other, 'how does a push get sent?', { followUp: false })).toMatch(/being added/);
    expect(await autoDocsSkipReason(mapId, other, 'Something else', { followUp: false })).toBeNull();
    // A follow-up being written on its restated topic (#817) blocks a second one on the same topic.
    await recordReaderAsk({ ...askInput(reader, 'explain more'), answer: 'More.\n\nSources: lib/q.ts\nTopic: How does the queue retry?', docs: 'adding' });
    expect(await autoDocsSkipReason(mapId, other, 'How does the queue retry?', { followUp: false })).toMatch(/being added/);

    await db.update(readerAsks).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(readerAsks.id, running.id));
    expect(await autoDocsSkipReason(mapId, other, 'how does a push get sent?', { followUp: false })).toBeNull();
    expect(await readerAsksDb.getReaderAsk(mapId, running.id)).toMatchObject({ docs: 'failed', docsNote: expect.stringMatching(/interrupted/) });
  });

  it('the add\'s outcome lands on the Ask: its doc change, or why it failed — never thrown', async () => {
    const ask = await recordReaderAsk({ ...askInput(reader), docs: 'adding' });
    const change = await docChange(reader, ask.question);
    const add = vi.fn(async () => change as DocChange);
    await addAskToDocs(ask, { add });
    expect(add).toHaveBeenCalledWith(mapId, reader, { question: 'How does a push get sent?' });
    expect(await readerAsksDb.getReaderAsk(mapId, ask.id)).toMatchObject({ docs: 'added', docChangeId: change.id });

    // A follow-up or a status answer is written on its restated topic (#817).
    const followUp = await recordReaderAsk({ ...askInput(reader, 'explain more'), docs: 'adding' });
    const addTopic = vi.fn(async () => change as DocChange);
    await addAskToDocs(followUp, { add: addTopic, topic: 'How does push() queue a push?' });
    expect(addTopic).toHaveBeenCalledWith(mapId, reader, { question: 'How does push() queue a push?' });

    const second = await recordReaderAsk({ ...askInput(reader, 'Another'), docs: 'adding' });
    await addAskToDocs(second, {
      add: async () => {
        throw new AskDocsError(502, 'WRITE_FAILED', 'The AI could not write the doc change.');
      },
    });
    expect(await readerAsksDb.getReaderAsk(mapId, second.id)).toMatchObject({ docs: 'failed', docsNote: 'The AI could not write the doc change.', docChangeId: null });
  });
});
