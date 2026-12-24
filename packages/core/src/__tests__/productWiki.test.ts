import { describe, expect, it } from 'vitest';
import { parseProductPageKey, productPageKey, productWikiPages, productWikiStructure, type ProductWikiPage } from '../productWiki.js';

const OPS = { id: 't-ops', name: 'Operations' };
const HOW = { id: 't-how', name: 'How it works' };
const maps = [
  { id: 'm1', name: 'Alpha', canEdit: true },
  { id: 'm2', name: 'Beta', canEdit: false },
];
const page = (mapId: string, path: string, title: string, topicId: string | null = null): ProductWikiPage => ({ mapId, path, title, topicId });

describe('page keys', () => {
  it('a key is the map and the path, and comes apart again', () => {
    expect(productPageKey('m1', 'docs/a/b.md')).not.toBe(productPageKey('m2', 'docs/a/b.md'));
    expect(parseProductPageKey(productPageKey('m1', 'docs/a/b.md'))).toEqual({ mapId: 'm1', path: 'docs/a/b.md' });
  });
  it.each(['', 'm1', '/docs/a.md', 'm1/'])('%j is none', (key) => expect(parseProductPageKey(key)).toBeNull());
});

describe('productWikiPages', () => {
  it("lists a map's docs with its titles; files outside the wiki are left out, an unknown topic is none", () => {
    const pages = productWikiPages(
      'm1',
      [
        { path: 'docs/a.md', text: '# Backups', topicId: OPS.id },
        { path: 'docs/b.md', text: '# Deploys', topicId: 'gone' },
        { path: 'src/notes.md', text: '# Notes' },
      ],
      [OPS],
    );
    expect(pages.map((p) => [p.path, p.title, p.topicId])).toEqual([
      ['docs/a.md', 'Backups', OPS.id],
      ['docs/b.md', 'Deploys', null],
    ]);
  });
});

describe('productWikiStructure', () => {
  const pages = [page('m1', 'docs/same.md', 'Setup', OPS.id), page('m1', 'docs/x.md', 'Loose'), page('m2', 'docs/same.md', 'Setup', OPS.id)];

  it('one list: by topic in its order, equal titles told apart by their map, the rest last, empty topics left out', () => {
    const s = productWikiStructure({ sharedTopics: true, topics: [HOW, OPS], maps, pages, mainPages: [] });
    expect(s.topics.map((t) => [t.topic?.name ?? null, t.pages.map((p) => `${p.title}|${p.label}|${p.path}`)])).toEqual([
      ['Operations', ['Setup|Alpha|m1/docs/same.md', 'Setup|Beta|m2/docs/same.md']],
      [null, ['Loose|Alpha|m1/docs/x.md']],
    ]);
    expect(s.groups).toEqual([]);
  });

  it('no shared list: by map', () => {
    const s = productWikiStructure({ sharedTopics: false, topics: [], maps, pages, mainPages: [] });
    expect(s.topics).toEqual([]);
    expect(s.groups.map((g) => [g.dir, g.pages.length])).toEqual([['Alpha', 2], ['Beta', 1]]);
  });

  it('a main page stands before the page it covers', () => {
    const mainPages = [{ id: 'g', mapId: 'm1', path: 'docs/same.md', main: { mapId: 'm2', path: 'docs/same.md', title: 'Setup' } }];
    const s = productWikiStructure({ sharedTopics: true, topics: [HOW, OPS], maps, pages, mainPages });
    expect(s.topics[0].pages.map((p) => p.label)).toEqual(['Beta', 'Alpha']);
  });
});

describe('the first pages of a shared topic', () => {
  it('lead it over all maps, also before a main page; without a shared list they mean nothing', () => {
    const pages = [page('m1', 'docs/a.md', 'A', OPS.id), { ...page('m1', 'docs/b.md', 'B', OPS.id), topicFirst: 2 }, { ...page('m2', 'docs/c.md', 'C', OPS.id), topicFirst: 1 }];
    const mainPages = [{ id: 'g', mapId: 'm2', path: 'docs/c.md', main: { mapId: 'm1', path: 'docs/a.md', title: 'A' } }];
    const s = productWikiStructure({ sharedTopics: true, topics: [OPS], maps, pages, mainPages });
    expect(s.topics[0].pages.map((p) => p.title)).toEqual(['C', 'B', 'A']);
    expect(productWikiStructure({ sharedTopics: false, topics: [], maps, pages, mainPages: [] }).groups.map((g) => g.pages.map((p) => p.title))).toEqual([['A', 'B'], ['C']]);
  });
});
