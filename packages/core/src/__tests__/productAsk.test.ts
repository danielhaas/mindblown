import { describe, expect, it } from 'vitest';
import { namedProductRefs, parseProductRef, productAnswer, productAnswerText, productDocsTargets, productRefsForModel } from '../productAsk.js';
import { productPageHref, productPageKey } from '../productWiki.js';

const maps = [
  { ref: 'map1', id: 'a', name: 'Alpha' },
  { ref: 'map2', id: 'b', name: 'Beta [old]' },
];
const known = new Map([
  [productPageKey('a', 'docs/x.md'), { kind: 'page' as const, url: productPageHref('p', 'a', 'docs/x.md') }],
  [productPageKey('b', 'docs/y.md'), { kind: 'page' as const, url: productPageHref('p', 'b', 'docs/y.md') }],
  [productPageKey('b', 'docs/x.md'), { kind: 'page' as const, url: productPageHref('p', 'b', 'docs/x.md') }],
  [productPageKey('b', 'src/z.ts'), { kind: 'file' as const, url: 'https://web.example/z' }],
]);
const parse = (raw: string, read: string[] = []) => productAnswer(raw, { productId: 'p', maps, known, read });

describe('parseProductRef', () => {
  it('takes only a path on a map it knows', () => {
    expect(parseProductRef('/map2/docs/y.md', maps)).toEqual({ map: maps[1], path: 'docs/y.md' });
    for (const bad of ['docs/y.md', 'map3/docs/y.md', 'map1', 'map1/']) expect(parseProductRef(bad, maps)).toBeNull();
  });
});

describe('namedProductRefs', () => {
  const href = (mapId: string, path: string) => known.get(productPageKey(mapId, path))?.url ?? null;

  it('names the map of each file, and links the files it has a link for', () => {
    expect(namedProductRefs('See `map1/docs/x.md`, map2/src/z.ts. Not map1/docs/secret.md; map2 only.', maps, href)).toBe(
      `See [docs/x.md (Alpha)](${href('a', 'docs/x.md')}), [src/z.ts (Beta old)](https://web.example/z). Not \`docs/secret.md\` (Alpha); Beta old only.`,
    );
  });

  it('turns a link to a file into a real one, and leaves other links alone', () => {
    expect(namedProductRefs('[the page](map2/src/z.ts) [gone](map2/no.ts) [web](https://e.example/map1/a)', maps, href)).toBe('[the page](https://web.example/z) gone [web](https://e.example/map1/a)');
  });

  it('leaves code blocks and unknown maps alone', () => {
    const text = '```ts\nimport "map1/docs/x.md"\n```\nmap9/a.ts';
    expect(namedProductRefs(text, maps, href)).toBe(text);
  });
});

describe('productAnswer', () => {
  it('keeps the sources it was given, and drops the others', () => {
    const { sources } = parse('Text.\n\nSources: map1/docs/x.md § How it works; map2/src/z.ts; map1/docs/secret.md; map3/docs/x.md');
    expect(sources.map((s) => [s.mapName, s.path, s.section])).toEqual([['Alpha', 'docs/x.md', 'How it works'], ['Beta [old]', 'src/z.ts', null]]);
    expect(sources[0].url).toBe(productPageHref('p', 'a', 'docs/x.md', 'how-it-works'));
  });

  it('takes a path without its map only when one map has it', () => {
    expect(parse('Text.\n\nSources: docs/y.md; docs/x.md').sources.map((s) => [s.mapId, s.path])).toEqual([['b', 'docs/y.md']]);
  });

  it('adds the files it opened, and the maps whose tickets it links', () => {
    expect(parse('[T](/?map=b&node=n1) is open.', ['map1/docs/x.md']).sources.map((s) => [s.kind, s.mapId])).toEqual([['page', 'a'], ['tickets', 'b']]);
  });

  it('an unanswered question has no sources', () => {
    const p = parse('UNANSWERED: Who runs map2?', ['map1/docs/x.md']);
    expect(p).toMatchObject({ unanswered: 'Who runs Beta old?', sources: [], coveredBy: null });
    expect(productAnswerText(p)).toBe('UNANSWERED: Who runs Beta old?');
  });
});

it('productRefsForModel undoes the links of an earlier answer', () => {
  expect(productRefsForModel(parse('See map2/docs/y.md.').body, maps)).toBe('See map2/docs/y.md.');
});

describe('productDocsTargets', () => {
  const page = (mapId: string, path: string) => ({ kind: 'page' as const, mapId, path });
  const main = { mapId: 'a', path: 'docs/x.md', main: { mapId: 'b', path: 'docs/y.md' } };

  it('the map with the main page wins over the one with most sources', () => {
    expect(productDocsTargets([page('a', 'docs/x.md'), page('a', 'docs/w.md')], [main])).toEqual(['b']);
  });
  it('else the map most sources came from; tickets do not count', () => {
    expect(productDocsTargets([page('a', '1'), page('a', '2'), page('b', '3')], [])).toEqual(['a']);
    expect(productDocsTargets([page('a', '1'), { kind: 'tickets', mapId: 'b', path: null }], [])).toEqual(['a']);
  });
  it('a tie leaves the choice open; no sources, no map', () => {
    expect(productDocsTargets([page('a', '1'), page('b', '3')], [])).toEqual(['a', 'b']);
    expect(productDocsTargets([], [])).toEqual([]);
  });
});
