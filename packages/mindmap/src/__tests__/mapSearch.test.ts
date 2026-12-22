import { describe, expect, it } from 'vitest';
import { indexWiki, type Node } from '@mindblown/core';
import { collectFileRows } from '../files.js';
import { GROUP_SIZE, indexFiles, indexTickets, matchingSection, searchGroups } from '../mapSearch.js';

const node = (id: string, text: string, extra: Partial<Node> = {}) => ({ id, text, parentId: id === 'root' ? null : 'root', childrenIds: [], attachments: [], ...extra }) as unknown as Node;
const file = (id: string, title: string, url = `https://mb.example/api/media/${'a'.repeat(40)}/${title}`) => ({ id, kind: 'file' as const, title, url, addedAt: '2026-01-01' });

const filesOf = (...nodes: Node[]) => indexFiles(collectFileRows(Object.fromEntries(nodes.map((n) => [n.id, n])), 'root'));

describe('map-wide search — grouping and ranking', () => {
  it('groups as wiki pages, files, tickets; every kind matches any word, typos and accents alike', () => {
    const indexes = {
      pages: indexWiki([{ path: 'docs/ip.md', title: 'IP documentation', text: 'Addresses of the servers.' }]),
      files: filesOf(node('root', 'Plan', { attachments: [file('f1', 'Documentation IP.pdf')] })),
      tickets: indexTickets([node('n1', 'Write the IP documentation'), node('n2', 'Paint the door')]),
    };
    expect(searchGroups(indexes, 'ip documentation').map((g) => [g.kind, g.hits.map((h) => h.path), g.close])).toEqual([
      ['pages', ['docs/ip.md'], false],
      ['files', ['f1'], false],
      ['tickets', ['n1'], false],
    ]);
    const typo = searchGroups(indexes, 'documentaton');
    expect(typo.map((g) => g.kind)).toEqual(['pages', 'files', 'tickets']);
    expect(typo.every((g) => g.close)).toBe(true);
  });

  it('a group with only close matches comes after one that has the words', () => {
    const groups = searchGroups(
      {
        pages: indexWiki([{ path: 'docs/a.md', title: 'Backup', text: 'nightly' }]),
        tickets: indexTickets([node('n1', 'Backup rotation')]),
      },
      'backup rotation',
    );
    expect(groups.map((g) => [g.kind, g.close])).toEqual([['tickets', false], ['pages', true]]);
  });

  it('files match on title, file name and the node they hang on', () => {
    const index = filesOf(node('root', 'Plan'), node('n1', 'Kitchen', { attachments: [file('f1', 'Offer', `https://mb.example/api/media/${'a'.repeat(40)}/quote-2026.pdf`)] }));
    for (const q of ['offer', 'quote-2026.pdf', 'kitchen']) expect(searchGroups({ files: index }, q).flatMap((g) => g.hits.map((h) => h.path))).toEqual(['f1']);
  });

  it('a ticket: title before description; its id is not searched', () => {
    const index = indexTickets([node('a42f', 'Roof', { description: 'the gutter leaks' }), node('b', 'Gutter')]);
    expect(searchGroups({ tickets: index }, 'gutter')[0].hits.map((h) => h.path)).toEqual(['b', 'a42f']);
    expect(searchGroups({ tickets: index }, 'a42f')).toEqual([]);
  });

  it('lists a few and says there are more', () => {
    const index = indexTickets(Array.from({ length: GROUP_SIZE + 2 }, (_, i) => node(`n${i}`, `Gutter ${i}`)));
    expect(searchGroups({ tickets: index }, 'gutter')[0]).toMatchObject({ more: true, hits: { length: GROUP_SIZE } });
    expect(searchGroups({ tickets: index }, 'gutter', new Set(['tickets']))[0]).toMatchObject({ more: false, hits: { length: GROUP_SIZE + 2 } });
  });
});

describe('matchingSection — where in the page', () => {
  const page = '# Servers\n\nAll of them.\n\n## Backup\n\nNightly at two.\n\n```\n## not a heading\n```\n\n## Backup\n\nRestore with borg.\n';
  it('names the heading as the rendered page does, repeats numbered', () => {
    expect(matchingSection(page, 'nightly')).toBe('backup');
    expect(matchingSection(page, 'borg')).toBe('backup-1');
  });
  it('the page title and the text under it are the top', () => {
    expect(matchingSection(page, 'servers')).toBeNull();
    expect(matchingSection(page, 'all of them')).toBeNull();
    expect(matchingSection(page, 'nowhere')).toBeNull();
  });
});
