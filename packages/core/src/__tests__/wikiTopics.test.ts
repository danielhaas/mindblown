import { describe, expect, it } from 'vitest';
import { buildWiki, wikiSidebarPages, type WikiDocInput } from '../wiki.js';
import { parseWikiStructureReply, parseWikiTopicsReply, splitWikiSortReply, wikiStructureMessage, wikiStructurePrompt, wikiTopicNameProblem, wikiTopicsMessage, wikiTopicSharingText, WIKI_START_TOPICS, type WikiTopic } from '../wikiTopics.js';

describe('wikiTopicSharingText', () => {
  it('says who gets the name and where it came from', () => {
    expect(wikiTopicSharingText({ forProduct: true, from: ['Beta'], fromOthers: 0, ai: 'any' })).toMatch(/^For the whole product: everyone who can edit/);
    expect(wikiTopicSharingText({ forProduct: false, from: ['Beta'], fromOthers: 1, ai: 'local' })).toBe(
      "Came from Beta, a map you can't open or that no longer exists. Others see it only when they may see a page in it. Only a local AI gets the name.",
    );
    expect(wikiTopicSharingText({ forProduct: false, from: [], fromOthers: 0, ai: 'none' })).toMatch(/^No map is known that it came from\..*No AI gets the name\.$/);
  });
});

const HOW: WikiTopic = { id: 't-how', name: 'How it works' };
const OPS: WikiTopic = { id: 't-ops', name: 'Infrastructure' };
const EMPTY: WikiTopic = { id: 't-empty', name: 'Testing' };

const doc = (path: string, title: string, topicId?: string): WikiDocInput => ({ path, text: `# ${title}`, topicId });
const REPO: WikiDocInput[] = [
  doc('README.md', 'Navy', 't-how'),
  doc('NOTES.md', 'Notes'),
  doc('docs/architecture.md', 'Architecture', 't-how'),
  doc('docs/zebra.md', 'Zebra', 't-ops'),
  doc('docs/ops/backup.md', 'Backup', 't-ops'),
  doc('docs/loose.md', 'Loose page'),
  doc('docs/showcase-draft.md', 'Draft', 't-ops'),
];
const shape = (docs: WikiDocInput[], topics: WikiTopic[]) => buildWiki(docs, topics).topics.map((g) => [g.topic?.name ?? null, g.pages.map((p) => p.title)]);

describe('buildWiki with topics', () => {
  it('groups every page under its topic by its own title, in the map order, reference pages too, unsorted last, empty topics left out', () => {
    const w = buildWiki(REPO, [OPS, EMPTY, HOW]);
    expect(w.topics.map((g) => [g.topic?.name ?? null, g.pages.map((p) => p.title)])).toEqual([
      ['Infrastructure', ['Backup', 'Zebra']],
      ['How it works', ['Navy', 'Architecture']],
      [null, ['Loose page']],
    ]);
    expect(w.reference).toEqual([]);
    expect(w.groups).toEqual([]);
    expect(w.other.map((p) => p.path)).toEqual(['NOTES.md']);
    expect(w.overview).toBe('README.md');
    // The map's order, not the alphabet.
    expect(shape(REPO, [HOW, OPS]).map(([name]) => name)).toEqual(['How it works', 'Infrastructure', null]);
  });

  it('without topics the wiki is as before, whatever is stored on the pages', () => {
    const plain = buildWiki(REPO.map(({ path, text }) => ({ path, text })));
    expect(buildWiki(REPO, [])).toEqual(plain);
    expect(plain.topics).toEqual([]);
    expect(plain.reference.map((r) => r.title)).toEqual(['Overview', 'Architecture']);
  });

  it('a deleted topic leaves its pages under "Not sorted yet"; no page is lost', () => {
    expect(shape(REPO, [HOW])).toEqual([
      ['How it works', ['Navy', 'Architecture']],
      [null, ['Backup', 'Loose page', 'Zebra']],
    ]);
    const all = (topics: WikiTopic[]) => wikiSidebarPages(buildWiki(REPO, topics)).map((p) => p.path).sort();
    expect(all([HOW])).toEqual(all([]));
  });

  it('a renamed file leaves no ghost and shows unsorted under its new path', () => {
    const renamed = REPO.filter((d) => d.path !== 'docs/zebra.md').concat(doc('docs/zebra-2.md', 'Zebra'));
    const paths = buildWiki(renamed, [OPS, HOW]).topics.map((g) => [g.topic?.name ?? null, g.pages.map((p) => p.path)]);
    expect(paths[0]).toEqual(['Infrastructure', ['docs/ops/backup.md']]);
    expect(paths[2]).toEqual([null, ['docs/loose.md', 'docs/zebra-2.md']]);
  });

  it('a root file with a topic is a page of the wiki', () => {
    const w = buildWiki(REPO.map((d) => (d.path === 'NOTES.md' ? { ...d, topicId: 't-ops' } : d)), [OPS]);
    expect(w.topics[0].pages.map((p) => p.title)).toContain('Notes');
    expect(w.other).toEqual([]);
  });
});

describe('topic names', () => {
  it('refuses an empty, an overlong and the reserved name', () => {
    expect(wikiTopicNameProblem('How it works')).toBeNull();
    expect(wikiTopicNameProblem('')).toBeTruthy();
    expect(wikiTopicNameProblem('x'.repeat(61))).toBeTruthy();
    expect(wikiTopicNameProblem('not sorted YET')).toBeTruthy();
  });
});

describe('Suggest topics', () => {
  const page = (n: number, text: string | null = null) => ({ path: `docs/p${n}.md`, title: `Page ${n}`, text });

  it('offers the starting list on a map without topics, the own list otherwise', () => {
    expect(wikiTopicsMessage([], [page(1, 'Hello  \n world')])).toContain(JSON.stringify(WIKI_START_TOPICS));
    const own = wikiTopicsMessage(['Boats'], [page(1, 'Hello  \n world')]);
    expect(own).toContain('["Boats"]');
    expect(own).not.toContain('How it works');
    expect(own).toContain('P1 | docs/p1.md | Page 1\n    Hello world');
  });

  it('gives each page less room the more there are', () => {
    const long = 'word '.repeat(500);
    expect(wikiTopicsMessage([], Array.from({ length: 200 }, (_, i) => page(i, long))).length).toBeLessThan(75_000);
  });

  it('keeps own topics, adds used new ones, and sorts only the pages asked about', () => {
    const raw = 'Sure: {"topics":["boats","Harbours","Unused","Not sorted yet"],"pages":{"P1":"Boats","P2":"harbours","P3":"Nope","P9":"Boats"}}';
    expect(parseWikiTopicsReply(raw, ['Boats', 'Crew'], ['a.md', 'b.md', 'c.md'])).toEqual({
      topics: ['Boats', 'Crew', 'Harbours'],
      pages: [
        { path: 'a.md', topic: 'Boats' },
        { path: 'b.md', topic: 'Harbours' },
        { path: 'c.md', topic: null },
      ],
    });
  });

  it('is null for anything unusable', () => {
    for (const raw of ['', 'no json', '{"topics":[]}', '{"topics":["A"],"pages":{}}', '{"topics":["A"],"pages":{"P1":7}}', 'null']) {
      expect(parseWikiTopicsReply(raw, [], ['a.md'])).toBeNull();
    }
  });
});

describe('splitWikiSortReply', () => {
  const split = (reply: object) => splitWikiSortReply(JSON.stringify(reply), ['Boats', 'Crew'], ['a.md', 'b.md', 'c.md', 'd.md']);

  it('sorts into own topics only; a new topic is a suggestion once two pages need it', () => {
    expect(split({ topics: ['Prices', 'Alone'], pages: { P1: 'boats', P2: 'Prices', P3: 'prices', P4: 'Alone' } })).toEqual({
      sorted: [
        { path: 'a.md', topic: 'Boats' },
        { path: 'b.md', topic: null },
        { path: 'c.md', topic: null },
        { path: 'd.md', topic: null },
      ],
      suggestion: {
        topics: ['Boats', 'Crew', 'Prices'],
        pages: [
          { path: 'b.md', topic: 'Prices' },
          { path: 'c.md', topic: 'Prices' },
        ],
      },
    });
  });

  it('"none fits" is an answer, no JSON is not', () => {
    expect(split({ topics: [], pages: {} })).toMatchObject({ sorted: [{ topic: null }, { topic: null }, { topic: null }, { topic: null }], suggestion: null });
    expect(splitWikiSortReply('Sorry, no.', ['Boats'], ['a.md'])).toBeNull();
  });
});

describe('Propose a structure', () => {
  const both = { topics: true, startHere: true };
  const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'];
  const parse = (reply: object, missing = both) => parseWikiStructureReply(JSON.stringify(reply), missing, paths);

  it('asks only for what is missing', () => {
    expect(wikiStructurePrompt(both)).toMatch(/"topics".*"pages".*"startHere"/s);
    expect(wikiStructurePrompt({ topics: false, startHere: true })).not.toContain('"topics"');
    expect(wikiStructurePrompt({ topics: true, startHere: false })).not.toContain('startHere');
    expect(wikiStructureMessage({ name: 'Navy', description: 'Tracks\n fleets.' }, [{ path: 'a.md', title: 'A', text: 'x' }])).toBe('The project: Navy\n    Tracks fleets.\n\nThe pages:\nP1 | a.md | A\n    x');
  });

  it('"Start here": only pages asked about, each once, at most five, the reason on one line', () => {
    const page = (n: number) => ({ page: `P${n}`, reason: `Why\n ${n}` });
    const reply = parse({ startHere: [page(2), page(2), page(99), page(0), null, { page: 7 }, { page: 'P1' }, page(3), page(4), page(5), page(6)] })!;
    expect(reply.startHere.map((p) => p.path)).toEqual(['b.md', 'a.md', 'c.md', 'd.md', 'e.md']);
    expect(reply.startHere.slice(0, 2)).toEqual([
      { path: 'b.md', reason: 'Why 2' },
      { path: 'a.md', reason: '' },
    ]);
    expect(reply).toMatchObject({ topics: [], pages: [] });
  });

  it('leaves out what was not asked for, at most eight topics, null when nothing is usable', () => {
    const full = { topics: Array.from({ length: 10 }, (_, i) => `T${i}`), pages: Object.fromEntries(paths.map((_, i) => [`P${i + 1}`, `T${i + 3}`])), startHere: [{ page: 'P1', reason: 'x' }] };
    expect(parse(full)!.topics).toEqual(['T3', 'T4', 'T5', 'T6', 'T7']);
    expect(parse(full, { topics: false, startHere: true })).toEqual({ topics: [], pages: [], startHere: [{ path: 'a.md', reason: 'x' }] });
    expect(parse(full, { topics: true, startHere: false })!.startHere).toEqual([]);
    expect(parse({ topics: [], pages: {}, startHere: 'P1' })).toBeNull();
    expect(parseWikiStructureReply('Sorry, no.', both, paths)).toBeNull();
  });
});
