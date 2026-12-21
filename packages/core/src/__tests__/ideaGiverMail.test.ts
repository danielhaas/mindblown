/**
 * My page 7/7 — the idea-giver's short mail: which of their ideas reached an
 * end state since the last check, and the one line it says. Stub data only.
 */
import { describe, it, expect } from 'vitest';
import { finishedIdeasSince, ideaGiverHasNews, ideaGiverLine, ideaGiverSubject } from '../ideaGiverMail.js';
import type { StatusDef } from '../types.js';

const workflow: StatusDef[] = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#999', position: 0 },
  { id: 'done', name: 'Done', category: 'done', color: '#0f0', position: 2 },
];
const ctx = { statusWorkflow: workflow, versions: [] };
const rita = { kind: 'user' as const, userId: 'rita' };

type N = Parameters<typeof finishedIdeasSince>[0][number];
function n(id: string, over: Partial<N> = {}): N {
  return {
    id, parentId: 'root', childrenIds: [], text: id, description: null, status: 'todo', percentComplete: null, versionId: null,
    reportedBy: rita, verificationText: null, verificationUrl: null, externalLinks: [], deletedAt: null, completedAt: null, ...over,
  };
}
function map(...nodes: N[]): N[] {
  const root = n('root', { parentId: null, reportedBy: null, childrenIds: nodes.filter((x) => x.parentId === 'root').map((x) => x.id) });
  return [root, ...nodes];
}

const since = new Date('2026-12-20T07:00:00Z');
const until = new Date('2026-12-21T07:00:00Z');
const today = '2026-12-20T15:00:00Z';
const lastWeek = '2026-12-10T15:00:00Z';

describe('finishedIdeasSince', () => {
  it('finds ideas built, built differently or dropped in the window — not before, not someone else\'s, not unfinished', () => {
    const got = finishedIdeasSince(
      map(
        n('built', { status: 'done', completedAt: today }),
        n('differently', { status: 'done', completedAt: today, ideaOutcomeNote: 'CSV, not PDF.' }),
        n('dropped', { deletedAt: today }),
        n('built-earlier', { status: 'done', completedAt: lastWeek }),
        n('dropped-earlier', { deletedAt: lastWeek }),
        n('open', {}),
        n('bobs', { status: 'done', completedAt: today, reportedBy: { kind: 'user', userId: 'bob' } }),
      ),
      'rita',
      ctx,
      since,
      until,
    );
    expect(got).toEqual([
      { id: 'built', text: 'built', state: 'built' },
      { id: 'differently', text: 'differently', state: 'built_differently' },
      { id: 'dropped', text: 'dropped', state: 'dropped' },
    ]);
  });

  it('an idea that grew children is finished when its last leaf is', () => {
    const nodes = map(
      n('epic', { childrenIds: ['a', 'b'] }),
      n('a', { parentId: 'epic', status: 'done', completedAt: lastWeek, reportedBy: null }),
      n('b', { parentId: 'epic', status: 'done', completedAt: today, reportedBy: null }),
    );
    expect(finishedIdeasSince(nodes, 'rita', ctx, since, until).map((i) => i.id)).toEqual(['epic']);
    // Only part done: not finished.
    nodes[3] = { ...nodes[3], status: 'todo', completedAt: null };
    expect(finishedIdeasSince(nodes, 'rita', ctx, since, until)).toEqual([]);
  });
});

describe('the line', () => {
  it('says what waits and what finished, in one line', () => {
    const news = { waiting: 2, newWaiting: 1, finished: [{ id: 'x', text: 'CSV export', state: 'built' as const }] };
    expect(ideaGiverLine(news)).toBe('2 decisions waiting · 1 idea finished: CSV export');
    expect(ideaGiverSubject('Navy', news)).toBe('Navy: 2 decisions waiting, 1 idea finished');
    expect(ideaGiverHasNews(news)).toBe(true);
  });

  it('names dropped ideas apart', () => {
    const news = { waiting: 0, newWaiting: 0, finished: [{ id: 'y', text: 'Dark mode', state: 'dropped' as const }] };
    expect(ideaGiverLine(news)).toBe('1 idea dropped: Dark mode');
    expect(ideaGiverSubject('Navy', news)).toBe('Navy: 1 idea dropped');
  });

  it('old waiting decisions alone are no news', () => {
    expect(ideaGiverHasNews({ waiting: 3, newWaiting: 0, finished: [] })).toBe(false);
  });
});
