/**
 * The doc-drift sweep end to end on PGlite with a stubbed model: a stale
 * doc gets one ticket (and no second while it is open), a clean doc none,
 * a contradiction without evidence in the repo none; the opt-in, the AI
 * policy and the weekly rhythm are respected; every run is stored. The
 * repo (repoDocs / repoCode) and the socket are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db/connection.js', async () =>
  (await import('../../test/pgliteDb.js')).pgliteConnection());
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));

const repo = vi.hoisted(() => {
  const docs: Record<string, string> = {
    'README.md': '# Navy\n\nSign-in uses Clerk. Payments go through Stripe.',
    'docs/setup.md': '# Setup\n\nRun `pnpm dev`.',
    'docs/guess.md': '# Guess\n\nThe queue is Kafka.',
    'CHANGELOG.md': '# Changes\n\n- used Clerk once',
  };
  const code = ['src/auth/keycloak.ts', 'package.json'];
  return { docs, code };
});

vi.mock('../repoDocs.js', () => ({
  listRepoDocs: vi.fn(async () => ({
    repo: { owner: 'o', name: 'navy', branch: 'main', webUrl: 'https://github.com/o/navy' },
    treeSha: 't1',
    docs: Object.keys(repo.docs).map((path) => ({ path, sha: `sha-${path}`, size: repo.docs[path].length })),
    truncated: false,
  })),
  readRepoDoc: vi.fn(async (_mapId: string, path: string) => ({ path, sha: `sha-${path}`, size: 1, text: repo.docs[path], utf8: true, webUrl: `https://github.com/o/navy/blob/main/${path}` })),
  snapshot: vi.fn(async () => ({
    owner: 'o',
    repo: 'navy',
    branch: 'main',
    // The branch head the sweep checks against (showcaseFreshness headCommit).
    forge: { requestJson: async () => ({ commit: { sha: 'head1234567890' } }) },
    files: new Map([...Object.keys(repo.docs), ...repo.code].map((p) => [p, { path: p, sha: `sha-${p}`, size: 10 }])),
  })),
  webUrl: vi.fn((_snap: unknown, path?: string) => `https://github.com/o/navy/blob/main/${path ?? ''}`),
}));

const searchRepo = vi.hoisted(() => vi.fn());
vi.mock('../repoCode.js', () => ({
  readRepoFile: vi.fn(),
  searchRepo,
}));

const resolveProviderForMap = vi.hoisted(() => vi.fn());
vi.mock('../../ai/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/policy.js')>()),
  resolveProviderForMap,
}));

import { db } from '../../db/connection.js';
import { users, workspaces, maps, nodes, docDriftRuns } from '../../db/schema.js';
import { truncateAll } from '../../test/pgliteDb.js';
import { runDocDriftForMap, runDocDriftSweep, startDocDriftRun } from '../docDrift.js';
import type { ChatProvider, NormalizedMessage, ProviderEvent, RunTurnOptions } from '../../ai/providers/types.js';

const NOW = new Date('2026-12-02T10:00:00Z');
const DAY = 86_400_000;

const STALE_REPLY = JSON.stringify({
  summary: 'describes Clerk and Stripe; the code uses Keycloak and has no card payments',
  contradictions: [
    {
      claim: 'Sign-in uses Clerk',
      actual: 'Sign-in is Keycloak',
      evidence: [{ path: 'src/auth/keycloak.ts', line: 3, detail: 'creates the Keycloak client' }],
    },
    {
      claim: 'Payments go through Stripe',
      actual: 'No payment code; no stripe dependency',
      evidence: [{ path: 'package.json', line: null, detail: 'no stripe package' }],
    },
  ],
});

/** A model: README → one search_repo call, then the stale answer; guess.md → evidence not in the repo; the rest clean. */
function stubProvider(name: 'anthropic' | 'ollama' = 'anthropic') {
  const turns: RunTurnOptions[] = [];
  const provider: ChatProvider = {
    name,
    model: 'stub',
    complete: vi.fn(),
    async *runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent> {
      turns.push({ ...opts, messages: [...opts.messages] });
      const first = opts.messages[0] as Extract<NormalizedMessage, { role: 'user' }>;
      const doc = /^Document: (\S+)/.exec(first.content)?.[1];
      const toolResults = opts.messages.filter((m) => m.role === 'tool');
      let text: string;
      if (doc === 'README.md' && toolResults.length === 0) {
        yield { type: 'tool_call', toolCall: { id: 'c1', name: 'search_repo', args: { query: 'clerk' } } };
        yield { type: 'turn_end', reason: 'tool_use' };
        return;
      } else if (doc === 'README.md') text = STALE_REPLY;
      else if (doc === 'docs/guess.md') {
        text = JSON.stringify({ summary: 'says Kafka', contradictions: [{ claim: 'The queue is Kafka', actual: 'Redis', evidence: [{ path: 'src/queue/redis.ts', line: 1, detail: 'made up' }] }] });
      } else text = '```json\n{"summary": "", "contradictions": []}\n```';
      yield { type: 'text_delta', text };
      yield { type: 'turn_end', reason: 'stop' };
    },
  };
  return { provider, turns };
}

async function seed(extra: Partial<typeof maps.$inferInsert> = {}) {
  const [user] = await db.insert(users).values({ email: 'dan@example.com', name: 'Dan Haas' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: user.id }).returning();
  const newMap = async (name: string, fields: Partial<typeof maps.$inferInsert>) => {
    const [map] = await db
      .insert(maps)
      .values({ workspaceId: ws.id, name, createdBy: user.id, githubRepoOwner: 'o', githubRepoName: 'navy', docDriftSweep: true, ...fields })
      .returning();
    const [root] = await db.insert(nodes).values({ mapId: map.id, text: name, createdBy: user.id }).returning();
    await db.update(maps).set({ rootNodeId: root.id }).where(eq(maps.id, map.id));
    return { map, root };
  };
  const navy = await newMap('Navy App', extra);
  return { user, navy, newMap };
}

const docTickets = async (mapId: string) =>
  (await db.select().from(nodes).where(eq(nodes.mapId, mapId))).filter((n) => n.text.startsWith('Docs: '));

describe('doc-drift sweep', () => {
  beforeEach(async () => {
    await truncateAll(db);
    vi.clearAllMocks();
    searchRepo.mockResolvedValue({ repo: { owner: 'o', name: 'navy', branch: 'main' }, query: 'clerk', pathGlob: null, method: 'tree', matches: [], filesScanned: 4, incomplete: null });
  });

  it('files one ticket per stale doc, none for a clean one or one without evidence; stores the run', async () => {
    const { navy, user } = await seed();
    const { provider } = stubProvider();
    const run = await runDocDriftForMap(navy.map.id, { now: NOW, trigger: 'manual', provider });

    expect(run!.error).toBeNull();
    expect(run!.docsTotal).toBe(4);
    const byPath = Object.fromEntries(run!.docs.map((d) => [d.path, d]));
    // The changelog is no doc about the code: not checked, not even listed.
    expect(byPath['CHANGELOG.md']).toBeUndefined();
    expect(byPath['README.md'].outcome).toBe('stale');
    expect(byPath['README.md'].contradictions).toHaveLength(2);
    expect(byPath['docs/setup.md'].outcome).toBe('clean');
    // Each page records the commit it was checked against — the wiki shows it per page (stored and read back).
    expect(byPath['docs/setup.md'].commit).toBe('head1234567890');
    expect(byPath['README.md'].commit).toBe('head1234567890');
    // Evidence that is not a file of the repo: the finding is dropped.
    expect(byPath['docs/guess.md'].outcome).toBe('clean');
    expect(run!.tokensUsed).toBeGreaterThan(0);

    const tickets = await docTickets(navy.map.id);
    expect(tickets).toHaveLength(1);
    const t = tickets[0];
    expect(t.id).toBe(byPath['README.md'].nodeId);
    expect(t.text).toBe('Docs: README.md describes Clerk and Stripe; the code uses Keycloak and has no card payments');
    expect(t.parentId).toBe(navy.root.id);
    expect(t.tags).toEqual(['doc-drift']);
    expect(t.reportedBy).toEqual({ kind: 'user', userId: user.id });
    const brief = String(t.description);
    expect(brief).toContain('The doc says: Sign-in uses Clerk');
    expect(brief).toContain('`src/auth/keycloak.ts:3`');
    expect(brief).toContain('`package.json`');
    expect(brief).toContain('Done when:');
    // The ticket sends the reader to the wiki page, not to the forge (Wiki 5/5).
    expect(brief).toContain(`/?map=${navy.map.id}&view=wiki&page=README.md`);
    expect(brief).not.toContain('github.com/o/navy/blob');

    // The model's search went to the repo tool with the map's id, as a remote consumer (Claude).
    expect(searchRepo).toHaveBeenCalledWith(navy.map.id, 'clerk', undefined, 'remote', undefined);

    const stored = await db.select().from(docDriftRuns).where(eq(docDriftRuns.mapId, navy.map.id));
    expect(stored).toHaveLength(1);
    expect(stored[0].trigger).toBe('manual');
    expect(stored[0].provider).toBe('anthropic');
  });

  it('files no second ticket while the first is open; checks the doc again once it is done', async () => {
    const { navy } = await seed();
    const { provider, turns } = stubProvider();
    await runDocDriftForMap(navy.map.id, { now: NOW, trigger: 'schedule', provider });
    const [ticket] = await docTickets(navy.map.id);

    turns.length = 0;
    const second = await runDocDriftForMap(navy.map.id, { now: new Date(NOW.getTime() + 7 * DAY), trigger: 'schedule', provider });
    const readme = second!.docs.find((d) => d.path === 'README.md')!;
    expect(readme.outcome).toBe('open');
    expect(readme.nodeId).toBe(ticket.id);
    expect(await docTickets(navy.map.id)).toHaveLength(1);
    // The open doc was not sent to the model.
    expect(turns.some((t) => (t.messages[0] as { content: string }).content.startsWith('Document: README.md'))).toBe(false);

    // Even renamed and untagged, the ticket an earlier run filed counts.
    await db.update(nodes).set({ text: 'Fix the README', tags: [] }).where(eq(nodes.id, ticket.id));
    const third = await runDocDriftForMap(navy.map.id, { now: new Date(NOW.getTime() + 14 * DAY), trigger: 'schedule', provider });
    expect(third!.docs.find((d) => d.path === 'README.md')!.outcome).toBe('open');

    await db.update(nodes).set({ status: 'done', percentComplete: 100 }).where(eq(nodes.id, ticket.id));
    const fourth = await runDocDriftForMap(navy.map.id, { now: new Date(NOW.getTime() + 21 * DAY), trigger: 'schedule', provider });
    const fresh = fourth!.docs.find((d) => d.path === 'README.md')!;
    expect(fresh.outcome).toBe('stale');
    expect(fresh.nodeId).not.toBe(ticket.id);
    expect((await docTickets(navy.map.id)).map((n) => n.id)).toEqual([fresh.nodeId]);
  });

  it('respects the AI policy: none = no model, no ticket; local = the repo tools as the local consumer', async () => {
    const none = await seed({ aiPolicy: 'none' });
    const { provider, turns } = stubProvider();
    resolveProviderForMap.mockResolvedValue(provider);
    const run = await runDocDriftForMap(none.navy.map.id, { now: NOW, trigger: 'manual' });
    expect(run!.error).toMatch(/AI policy/);
    expect(run!.docs).toEqual([]);
    expect(turns).toHaveLength(0);
    expect(resolveProviderForMap).not.toHaveBeenCalled();
    expect(await docTickets(none.navy.map.id)).toHaveLength(0);

    const local = await none.newMap('Private', { aiPolicy: 'local' });
    const ollama = stubProvider('ollama');
    resolveProviderForMap.mockResolvedValue(ollama.provider);
    const localRun = await runDocDriftForMap(local.map.id, { now: NOW, trigger: 'manual' });
    expect(localRun!.provider).toBe('ollama');
    expect(searchRepo).toHaveBeenCalledWith(local.map.id, 'clerk', undefined, 'local', undefined);
  });

  it('the schedule: only maps that opted in, with a repo, once a week', async () => {
    const { navy, newMap } = await seed();
    const off = await newMap('Not opted in', { docDriftSweep: false });
    const noRepo = await newMap('No repo', { githubRepoOwner: null, githubRepoName: null });
    const { provider } = stubProvider();
    resolveProviderForMap.mockResolvedValue(provider);

    const first = await runDocDriftSweep({ now: NOW, maxMaps: 5 });
    expect(first.runs.map((r) => r.mapName)).toEqual(['Navy App']);
    expect(await docTickets(off.map.id)).toHaveLength(0);
    expect(await docTickets(noRepo.map.id)).toHaveLength(0);

    // Six days on: not due.
    expect((await runDocDriftSweep({ now: new Date(NOW.getTime() + 6 * DAY), maxMaps: 5 })).runs).toEqual([]);
    // A week on: due again.
    const again = await runDocDriftSweep({ now: new Date(NOW.getTime() + 7 * DAY), maxMaps: 5 });
    expect(again.runs.map((r) => r.mapId)).toEqual([navy.map.id]);
  });

  it('a run on demand only on a map that opted in', async () => {
    const { newMap } = await seed();
    const off = await newMap('Not opted in', { docDriftSweep: false });
    expect(await startDocDriftRun(off.map.id)).toMatchObject({ status: 409, code: 'DOC_DRIFT_OFF' });
    expect(resolveProviderForMap).not.toHaveBeenCalled();
  });
});
