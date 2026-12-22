import { describe, expect, it } from 'vitest';
import { htmlImagesToMarkdown, markdownToPlain } from '../markdownText.js';
import { indexWiki, searchWiki } from '../wikiSearch.js';

describe('markdownToPlain — snippets and quotes show words, not syntax', () => {
  it('drops emphasis, code ticks, link targets, headings, quotes and list markers', () => {
    expect(markdownToPlain('## Setup\n\n**Run** `pnpm dev` and see [the guide](docs/guide.md).')).toBe('Setup\n\nRun pnpm dev and see the guide.');
    expect(markdownToPlain('> quoted *thing* and _this_ and ~~gone~~')).toBe('quoted thing and this and gone');
    expect(markdownToPlain('- one\n- [x] two\n1. three')).toBe('one\ntwo\nthree');
  });

  it('a picture becomes its alt text, other HTML goes', () => {
    expect(markdownToPlain('<p align="center"><img src="shots/a.png" alt="The board" width="600"></p> Then')).toBe('The board Then');
    expect(markdownToPlain('![Kanban](shots/k.png) next')).toBe('Kanban next');
  });

  it('keeps snake_case words and lone asterisks', () => {
    expect(markdownToPlain('set max_retry_count to 2 * 3')).toBe('set max_retry_count to 2 * 3');
  });

  it('keeps the code itself, without fences', () => {
    expect(markdownToPlain('Run:\n\n```sh\npnpm **dev**\n```\n')).toBe('Run:\n\npnpm **dev**\n');
  });
});

describe('htmlImagesToMarkdown — an <img> in a page is drawn, not printed', () => {
  it('turns <img> into a markdown image and drops the wrapper', () => {
    expect(htmlImagesToMarkdown('<p align="center">\n  <img src="shots/kanban 1.png" alt="Kanban [board]" width="700">\n</p>')).toBe(
      '\n  ![Kanban board](shots/kanban%201.png)\n',
    );
  });

  it('leaves code alone', () => {
    const code = 'Use `<img src="x.png">` like:\n\n```html\n<img src="y.png">\n```\n';
    expect(htmlImagesToMarkdown(code)).toBe(code);
  });

  it('no HTML: the same string', () => {
    const t = '# Title\n\nText';
    expect(htmlImagesToMarkdown(t)).toBe(t);
  });
});

describe('searchWiki snippets', () => {
  it('quote the words around the match without markdown', () => {
    const [hit] = searchWiki(indexWiki([{ path: 'docs/a.md', title: 'A', text: 'Intro. The **billing import** reads `invoices.csv` each night.' }]), 'billing');
    expect(hit.snippet).toBe('Intro. The billing import reads invoices.csv each night.');
  });
});
