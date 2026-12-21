/**
 * My page 2/7 — "Your ideas": each node credited to the viewer, labelled
 * built / built differently / in progress / later / dropped. Stub data only.
 */
import { describe, it, expect } from 'vitest';
import { myIdeas, ideaPrs, personOutcomeNote } from '../myIdeas.js';
import type { StatusDef } from '../types.js';

const workflow: StatusDef[] = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#999', position: 0 },
  { id: 'doing', name: 'In Progress', category: 'in_progress', color: '#00f', position: 1 },
  { id: 'done', name: 'Done', category: 'done', color: '#0f0', position: 2 },
];
const ctx = { statusWorkflow: workflow, versions: [{ id: 'v1', status: 'active' as const }, { id: 'v2', status: 'planning' as const }] };
const rita = { kind: 'user' as const, userId: 'rita' };

type N = Parameters<typeof myIdeas>[0][number];
function n(id: string, over: Partial<N> = {}): N {
  return {
    id,
    parentId: 'root',
    childrenIds: [],
    text: id,
    description: null,
    status: 'todo',
    percentComplete: null,
    versionId: null,
    reportedBy: rita,
    verificationText: null,
    verificationUrl: null,
    externalLinks: [],
    deletedAt: null,
    ...over,
  };
}

function map(...nodes: N[]): N[] {
  const root = n('root', { parentId: null, versionId: 'v1', reportedBy: null, childrenIds: nodes.filter((x) => x.parentId === 'root').map((x) => x.id) });
  return [root, ...nodes];
}

const stateById = (rows: ReturnType<typeof myIdeas>) => Object.fromEntries(rows.map((r) => [r.id, r.state]));

describe('myIdeas', () => {
  it('labels five credited nodes in different states', () => {
    const rows = myIdeas(
      map(
        n('built', { status: 'done' }),
        n('differently', { status: 'done', ideaOutcomeNote: 'A CSV export instead of a PDF — the bank reads CSV.' }),
        n('doing', { status: 'doing' }),
        n('parked', { parked: true }),
        n('next-release', { versionId: 'v2' }),
        n('trashed', { deletedAt: '2026-12-01T00:00:00Z', ideaOutcomeNote: 'Covered by the search page.' }),
        n('someone-else', { status: 'done', reportedBy: { kind: 'user', userId: 'bob' } }),
        n('forge', { reportedBy: { kind: 'forge', provider: 'github', login: 'rita' } }),
      ),
      'rita',
      ctx,
    );
    expect(stateById(rows)).toEqual({
      built: 'built',
      differently: 'built_differently',
      doing: 'in_progress',
      parked: 'later',
      'next-release': 'later',
      trashed: 'dropped',
    });
    expect(rows.find((r) => r.id === 'differently')!.note).toBe('A CSV export instead of a PDF — the bank reads CSV.');
    expect(rows.find((r) => r.id === 'trashed')!.note).toBe('Covered by the search page.');
  });

  it('an in-progress node with a note is built differently', () => {
    const rows = myIdeas(map(n('a', { status: 'doing', ideaOutcomeNote: 'Smaller first.' })), 'rita', ctx);
    expect(rows[0].state).toBe('built_differently');
  });

  it("an AI draft note is not shown and does not make it 'built differently'", () => {
    const rows = myIdeas(map(n('a', { status: 'done', ideaOutcomeNote: 'Draft', ideaOutcomeNoteSource: 'ai' })), 'rita', ctx);
    expect(rows[0]).toMatchObject({ state: 'built', note: null });
  });

  it('a todo in the active release is in progress; outside it is later', () => {
    const rows = myIdeas(map(n('in-v1'), n('in-v2', { versionId: 'v2' })), 'rita', ctx);
    expect(stateById(rows)).toEqual({ 'in-v1': 'in_progress', 'in-v2': 'later' });
  });

  it('a later branch of a parked parent is later', () => {
    const rows = myIdeas(
      map(n('p', { parked: true, reportedBy: null, childrenIds: ['c'] }), n('c', { parentId: 'p' })),
      'rita',
      ctx,
    );
    expect(rows.map((r) => [r.id, r.state])).toEqual([['c', 'later']]);
  });

  it('an idea that grew into an epic takes its state from its children and lists them', () => {
    const nodes = map(
      n('epic', { status: null, childrenIds: ['a', 'b', 'gone'] }),
      n('a', { parentId: 'epic', status: 'done', reportedBy: null }),
      n('b', { parentId: 'epic', status: 'todo', reportedBy: null }),
      n('gone', { parentId: 'epic', reportedBy: null, deletedAt: '2026-12-01T00:00:00Z' }),
    );
    const [row] = myIdeas(nodes, 'rita', ctx);
    expect(row.state).toBe('in_progress');
    expect(row.children).toEqual([
      { id: 'a', text: 'a', state: 'built' },
      { id: 'b', text: 'b', state: 'in_progress' },
    ]);
    nodes.find((x) => x.id === 'b')!.status = 'done';
    expect(myIdeas(nodes, 'rita', ctx)[0].state).toBe('built');
  });

  it('carries the description, the try-it fields and the PRs', () => {
    const [row] = myIdeas(
      map(
        n('a', {
          status: 'done',
          description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Export to CSV' }] }] } as never,
          verificationText: '1. Open Reports\n2. Click Export',
          verificationUrl: 'https://staging.example/reports',
          externalLinks: [
            { provider: 'github', externalId: 'o/r#12', url: 'https://github.com/o/r/issues/12', syncEnabled: true, lastSyncedAt: null, mergedPrNumber: 34 },
          ],
        }),
      ),
      'rita',
      ctx,
    );
    expect(row.description).toBe('Export to CSV');
    expect(row.verificationText).toBe('1. Open Reports\n2. Click Export');
    expect(row.verificationUrl).toBe('https://staging.example/reports');
    expect(row.prs).toEqual([{ number: 34, url: 'https://github.com/o/r/pull/34', state: 'merged' }]);
  });
});

describe('ideaPrs', () => {
  it('takes the live PR mirror and PR links, once each', () => {
    const prs = ideaPrs({
      linkedPr: { number: 7, repo: 'o/r', url: 'https://github.com/o/r/pull/7', head: 'h', base: 'main', author: null, draft: false, state: 'open', mergeable: null } as never,
      externalLinks: [
        { provider: 'github', externalId: 'o/r#7', url: 'https://github.com/o/r/pull/7', syncEnabled: true, lastSyncedAt: null, isPullRequest: true },
      ],
    });
    expect(prs).toEqual([{ number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' }]);
  });
});

describe('personOutcomeNote', () => {
  it('is null for none, blank, or an AI draft', () => {
    expect(personOutcomeNote({})).toBeNull();
    expect(personOutcomeNote({ ideaOutcomeNote: '  ' })).toBeNull();
    expect(personOutcomeNote({ ideaOutcomeNote: 'x', ideaOutcomeNoteSource: 'ai' })).toBeNull();
    expect(personOutcomeNote({ ideaOutcomeNote: ' x ', ideaOutcomeNoteSource: null })).toBe('x');
  });
});
