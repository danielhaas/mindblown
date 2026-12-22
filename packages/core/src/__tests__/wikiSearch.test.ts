import { describe, expect, it } from 'vitest';
import { indexWiki, searchWiki, type WikiSearchHit } from '../wikiSearch.js';

type Page = { path: string; title: string; text: string | null };
const page = (name: string, text: string, title = name): Page => ({ path: `docs/${name}.md`, title, text });
const search = (pages: Page[], query: string) => searchWiki(indexWiki(pages), query);
const paths = (hits: WikiSearchHit[]) => hits.map((h) => h.path.replace(/^docs\/|\.md$/g, ''));
const exact = (hits: WikiSearchHit[]) => paths(hits.filter((h) => !h.close));
const close = (hits: WikiSearchHit[]) => paths(hits.filter((h) => h.close));
const marked = (h: WikiSearchHit) => h.marks.map(([a, b]) => h.snippet!.slice(a, b));

describe('searchWiki', () => {
  it('finds titles first, then text, case-insensitive, with a snippet', () => {
    const hits = search([page('api', '# API\n\nThe sync endpoint takes a token.'), page('sync', '# Sync\n\nHow it works.')], 'SYNC');
    expect(exact(hits)).toEqual(['sync', 'api']);
    expect(hits[1].snippet).toContain('sync endpoint');
  });

  it('finds nothing on an empty query', () => {
    const pages = [page('api', 'text')];
    for (const q of ['', '  ', '"', '""']) expect(search(pages, q)).toEqual([]);
  });

  it('finds words that stand apart, in any order', () => {
    const pages = [page('net', 'The documentation lists every host with its IP.'), page('other', 'Nothing here.')];
    expect(exact(search(pages, 'IP documentation'))).toEqual(['net']);
    expect(exact(search(pages, 'documentation ip'))).toEqual(['net']);
  });

  it('ranks title phrase, title words, headings, text, then pages with only some of the words', () => {
    const pages = [
      page('some', 'Only the backup is told here.'),
      page('text', 'The backup follows a plan.'),
      page('headings', '# X\n\n## Backup\n\n## The plan\n\nMore.'),
      page('words', 'x', 'Plan for the backup'),
      page('phrase', 'x', 'Our backup plan'),
      page('none', 'x'),
    ];
    const hits = search(pages, 'backup plan');
    expect(exact(hits)).toEqual(['phrase', 'words', 'headings', 'text']);
    expect(close(hits)).toEqual(['some']);
  });

  it('puts every page with all words before one with only some, even in its title', () => {
    const pages = [page('a', 'x', 'Backup'), page('b', 'Restore from a backup.')];
    expect(paths(search(pages, 'backup restore'))).toEqual(['b', 'a']);
  });

  it('ranks partial matches by the rarer word', () => {
    const pages = [page('a', 'about the car'), page('b', 'about the bus'), page('c', 'a turbine'), page('d', 'about the sea')];
    expect(close(search(pages, 'the turbine xyz'))[0]).toBe('c');
  });

  it('keeps text in quotes an exact phrase the page must have', () => {
    const pages = [page('apart', 'The backup has a plan.'), page('phrase', 'A backup\nplan for the host.')];
    expect(paths(search(pages, '"backup plan"'))).toEqual(['phrase']);
    expect(paths(search(pages, '„Backup plan“ host'))).toEqual(['phrase']);
    expect(paths(search(pages, '"backup pl'))).toEqual(['phrase']);
    expect(search(pages, '"bakcup"')).toEqual([]);
  });

  it('ignores accents and umlauts both ways', () => {
    const pages = [page('a', 'Die Übersicht der Straße im Café.'), page('b', 'Eine Ubersicht.')];
    expect(exact(search(pages, 'ubersicht')).sort()).toEqual(['a', 'b']);
    expect(exact(search(pages, 'ÜBERSICHT')).sort()).toEqual(['a', 'b']);
    // Decomposed letters, as macOS types them in file names.
    expect(exact(search(pages, 'Cafe\u0301'))).toEqual(['a']);
    const [hit] = search(pages, 'strasse cafe');
    expect(marked(hit)).toEqual(['Straße', 'Café']);
  });

  it('forgives a small typo, below real matches and as a close match', () => {
    const pages = [page('typo', 'x', 'Severs'), page('real', 'All about servers.')];
    const hits = search(pages, 'servers');
    expect(exact(hits)).toEqual(['real']);
    expect(close(hits)).toEqual(['typo']);
    const text = [page('a', 'The documentation of the server.')];
    expect(close(search(text, 'documetnaton'))).toEqual(['a']);
    expect(close(search(text, 'sevrer'))).toEqual(['a']);
    expect(marked(search(text, 'sevrer')[0])).toEqual(['server']);
    // Two edits in a word shorter than nine letters.
    expect(search(text, 'zevzer')).toEqual([]);
  });

  it('puts a full match with a typo before a partial one', () => {
    const pages = [page('some', 'x', 'Backup'), page('typo', 'Restore the backup.')];
    expect(close(search(pages, 'backup restroe'))).toEqual(['typo', 'some']);
  });

  it('takes no typo in short words, numbers, addresses or names with digits', () => {
    const pages = [page('a', 'The port 12345 on host42 at 10.0.3.12, see plan.')];
    for (const q of ['pord', '12346', 'host43', '10.0.4.12', '10.0.3.13']) expect(search(pages, q)).toEqual([]);
  });

  it('finds partial IP addresses, the complete part first', () => {
    const pages = [page('longer', 'At 10.0.30.7.'), page('host', 'At 10.0.3.12.'), page('else', 'At 110.0.3.1.')];
    expect(exact(search(pages, '10.0.3'))).toEqual(['host', 'longer']);
  });

  it('matches one and two letters only at the start of a word', () => {
    const pages = [page('a', 'A description of the script.'), page('b', 'Its IPv4 range.')];
    expect(paths(search(pages, 'ip'))).toEqual(['b']);
    expect(paths(search(pages, 'script'))).toEqual(['a']);
  });

  it('finds pages by path, also those listed without their text', () => {
    const pages: Page[] = [page('guides/setup', 'x', 'Start'), { path: 'NEXT_STEPS.md', title: 'NEXT_STEPS.md', text: null }];
    expect(paths(search(pages, 'docs/'))).toEqual(['guides/setup']);
    expect(paths(search(pages, 'guides'))).toEqual(['guides/setup']);
    expect(paths(search(pages, 'setup.md'))).toEqual(['guides/setup']);
    const [hit] = search(pages, 'next_');
    expect(hit).toEqual({ path: 'NEXT_STEPS.md', title: 'NEXT_STEPS.md', snippet: null, marks: [], close: false });
  });

  it('shows the spot with the most of the words, highlighted', () => {
    const filler = 'Lorem ipsum dolor sit amet. '.repeat(20);
    const [hit] = search([page('a', `The backup.\n\n${filler}\n\nEvery **backup** keeps the last restore point.\n\n${filler}`)], 'restore backup');
    expect(hit.snippet).toMatch(/^….*Every backup keeps the last restore point\..*…$/);
    expect(marked(hit)).toEqual(['backup', 'restore']);
  });

  it('prefers the spot where the words stand together', () => {
    const filler = 'Lorem ipsum dolor sit amet. '.repeat(20);
    const [hit] = search([page('a', `A plan or a backup.\n\n${filler} This is the backup plan.`)], 'backup plan');
    expect(hit.snippet).toContain('This is the backup plan.');
  });
});
