import { describe, it, expect } from 'vitest';
import { buildWeeklyDigest, shippedThisWeek, weeklySubject, weeklyText, WEEKLY_SECTION_MAX, type WeeklyInput } from '../weeklyDigest.js';

const NOW = new Date('2026-12-04T08:00:00Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const urls: WeeklyInput['urls'] = {
  wiki: 'https://mb/?map=m&view=wiki',
  page: (p) => `https://mb/?map=m&view=wiki&page=${encodeURIComponent(p)}`,
  proposal: (id) => `https://mb/?map=m&view=wiki&proposal=${id}`,
  decisions: 'https://mb/?map=m&view=wiki',
};

const empty: WeeklyInput = {
  mapId: 'm', mapName: 'Navy', now: NOW, nodes: [], docChanges: [], proposals: [], mine: new Set(), decisions: [], waiting: [], urls,
};

describe('shippedThisWeek', () => {
  const nodes = [
    { id: 'root', parentId: null, text: 'Navy', completedAt: ago(1) },
    { id: 'billing', parentId: 'root', text: 'Billing', completedAt: ago(2) },
    { id: 'import', parentId: 'billing', text: 'Import old invoices', completedAt: ago(3) },
    { id: 'login', parentId: 'root', text: 'Login', completedAt: null },
    { id: 'reset', parentId: 'login', text: 'Password reset', completedAt: ago(1) },
    { id: 'old', parentId: 'login', text: 'Remember me', completedAt: ago(9) },
  ];

  it('topmost done-this-week only, with the area; never the root, never last week', () => {
    const out = shippedThisWeek(nodes, new Date(NOW.getTime() - 7 * DAY), NOW);
    expect(out.map((x) => [x.node.text, x.area])).toEqual([
      ['Password reset', 'Login'],
      ['Billing', null],
    ]);
  });
});

describe('buildWeeklyDigest', () => {
  it('an empty week has no sections — nothing to send', () => {
    expect(buildWeeklyDigest(empty).sections).toEqual([]);
    // Old activity only: still empty.
    const old = buildWeeklyDigest({
      ...empty,
      nodes: [{ id: 'r', parentId: null, text: 'Navy', completedAt: null }, { id: 'a', parentId: 'r', text: 'A', completedAt: ago(8) }],
      docChanges: [{ path: 'docs/a.md', heading: 'A', created: false, source: 'ask', mergedAt: ago(10), reverted: false }],
      decisions: [{ id: 'd', source: 'ask', title: 'T', decision: 'Yes', reason: null, by: null, at: ago(30), nodeId: null }],
    });
    expect(old.sections).toEqual([]);
  });

  it('builds each section in order, links into the wiki, no node ids in the words', () => {
    const d = buildWeeklyDigest({
      ...empty,
      nodes: [
        { id: 'root', parentId: null, text: 'Navy', completedAt: null },
        { id: 'n-1', parentId: 'root', text: 'Billing import', completedAt: ago(2) },
      ],
      docChanges: [
        { path: 'docs/billing.md', heading: 'Import', created: false, source: 'fill', mergedAt: ago(1), reverted: false },
        { path: 'docs/billing.md', heading: 'Export', created: false, source: 'wrong', mergedAt: ago(2), reverted: false },
        { path: 'docs/new.md', heading: '', created: true, source: 'ask', mergedAt: ago(3), reverted: false },
        { path: 'docs/gone.md', heading: 'X', created: false, source: 'ask', mergedAt: ago(1), reverted: true },
      ],
      proposals: [
        { nodeId: 'p-mine', title: 'Rename tasks', stage: 'declined', createdAt: ago(5), supporters: 0 },
        { nodeId: 'p-a', title: 'Dark mode', stage: 'proposed', createdAt: ago(2), supporters: 1 },
        { nodeId: 'p-b', title: 'CSV export', stage: 'proposed', createdAt: ago(3), supporters: 4 },
        { nodeId: 'p-c', title: 'Old idea', stage: 'proposed', createdAt: ago(20), supporters: 9 },
      ],
      mine: new Set(['p-mine']),
      decisions: [
        { id: 'proposal:p-mine', source: 'proposal', title: 'Rename tasks', decision: 'Declined', reason: 'Customers say tasks', by: 'Owner', at: ago(1), nodeId: 'p-mine' },
        { id: 'ask:x', source: 'ask', title: 'Region', decision: 'eu-west', reason: null, by: 'Dan', at: ago(2), nodeId: null },
      ],
      waiting: [{ question: 'Which invoices count?', title: 'Billing import', askedBy: 'worker', urgent: false }],
    });

    expect(d.sections.map((s) => s.key)).toEqual(['shipped', 'wiki', 'proposals', 'waiting', 'decisions']);
    const [shipped, wiki, proposals, waiting, decisions] = d.sections;
    expect(shipped.lines).toEqual([{ text: 'Billing import', detail: null, url: urls.wiki }]);
    expect(shipped.lines[0].text).not.toContain('n-1');

    expect(wiki.lines.map((l) => l.text)).toEqual(['docs/billing.md', 'docs/new.md']);
    expect(wiki.lines[0].detail).toBe('filled from the code, a paragraph fixed · "Import", "Export"');
    expect(wiki.lines[0].url).toBe(urls.page('docs/billing.md'));
    expect(wiki.lines[1].detail).toBe('new page');

    expect(proposals.lines.map((l) => l.text)).toEqual([
      'Your proposal “Rename tasks”: Declined',
      'New proposal: “CSV export”',
      'New proposal: “Dark mode”',
    ]);
    expect(proposals.lines[0]).toMatchObject({ detail: 'Reason: Customers say tasks', url: urls.proposal('p-mine') });
    expect(proposals.lines[1].detail).toBe('4 × +1');

    expect(waiting.lines[0]).toMatchObject({ text: 'Which invoices count?', detail: 'Billing import · asked by worker', url: urls.wiki });

    // The member's own decided proposal is not repeated under decisions.
    expect(decisions.lines.map((l) => l.text)).toEqual(['Region: eu-west']);

    expect(weeklySubject(d)).toBe('Navy this week: 1 shipped, 2 wiki pages changed, 1 waiting on you');
    const text = weeklyText(d, 'footer');
    expect(text).toContain('## Shipped this week');
    expect(text).toContain('view=wiki');
    expect(text).not.toContain('view=mindmap');
  });

  it('caps a section and counts the rest', () => {
    const nodes: WeeklyInput['nodes'] = [{ id: 'r', parentId: null, text: 'Navy', completedAt: null }];
    for (let i = 0; i < WEEKLY_SECTION_MAX + 3; i++) nodes.push({ id: `n${i}`, parentId: 'r', text: `Task ${i}`, completedAt: ago(1) });
    const s = buildWeeklyDigest({ ...empty, nodes }).sections[0];
    expect(s.lines).toHaveLength(WEEKLY_SECTION_MAX);
    expect(s.more).toBe(3);
  });
});
