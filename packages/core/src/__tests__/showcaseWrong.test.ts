import { describe, expect, it } from 'vitest';
import {
  changeRequestBadge,
  parseShowcaseWrongReply,
  showcaseChangeTicketBody,
  showcaseWrongTitle,
  ticketRef,
  validateShowcaseWrongInput,
} from '../showcaseWrong.js';

describe('validateShowcaseWrongInput', () => {
  it('names a chapter paragraph or a dive, never both, and says how it should be', () => {
    expect(validateShowcaseWrongInput({ chapterId: 'c', paragraph: 1, wanted: 'x' }, false)).toBeNull();
    expect(validateShowcaseWrongInput({ diveId: 'd', wanted: 'x' }, false)).toBeNull();
    expect(validateShowcaseWrongInput({ chapterId: 'c', diveId: 'd', wanted: 'x' }, false)).toMatch(/either/);
    expect(validateShowcaseWrongInput({ wanted: 'x' }, false)).toMatch(/either/);
    expect(validateShowcaseWrongInput({ diveId: 'd', paragraph: 0, wanted: 'x' }, false)).toMatch(/no paragraph/);
    expect(validateShowcaseWrongInput({ chapterId: 'c', paragraph: -1, wanted: 'x' }, false)).toMatch(/whole number/);
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: ' ' }, false)).toMatch(/wanted/);
  });

  it('a report names its case; a text fix needs the new wording', () => {
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: 'x' }, true)).toMatch(/case/);
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: 'x', case: 'product' }, true)).toBeNull();
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: 'x', case: 'text' }, true)).toMatch(/proposedText/);
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: 'x', case: 'text', proposedText: 'New.' }, true)).toBeNull();
    expect(validateShowcaseWrongInput({ chapterId: 'c', wanted: 'x', case: 'product', files: [1] }, true)).toMatch(/files/);
  });
});

describe('parseShowcaseWrongReply', () => {
  it('reads the JSON (fenced or not) and drops what is not asked for', () => {
    const raw = '```json\n{"verdict":"text","reason":" r ","title":"T","proposedText":"New.","files":["a.ts",3,""]}\n```';
    expect(parseShowcaseWrongReply(raw)).toEqual({ verdict: 'text', reason: 'r', title: 'T', proposedText: 'New.', files: ['a.ts'] });
    expect(parseShowcaseWrongReply('{"verdict":"product"}')).toEqual({ verdict: 'product', reason: '', title: '', proposedText: null, files: [] });
    expect(parseShowcaseWrongReply('{"verdict":"maybe"}')).toBeNull();
    expect(parseShowcaseWrongReply('no json')).toBeNull();
  });
});

describe('the ticket and the badge', () => {
  it('the body quotes the text and the reader, names the files and the showcase', () => {
    const body = showcaseChangeTicketBody({ where: 'chapter “Exports”, paragraph 2', quote: 'CSV only.\nNo PDF.', wanted: 'PDF too.', reason: 'Only toCsv.', files: ['src/export.ts'], link: 'https://m/?map=m1&view=showcase' });
    expect(body).toContain('> CSV only.\n> No PDF.');
    expect(body).toContain('> PDF too.');
    expect(body).toContain('**The check against the code:** Only toCsv.');
    expect(body).toContain('**Files checked:** `src/export.ts`');
    expect(body).toContain('Showcase: https://m/?map=m1&view=showcase');
  });

  it('the badge names the forge issue, else the ticket title', () => {
    expect(ticketRef([{ externalId: 'o/r#856', url: 'u1', isPullRequest: true }, { externalId: 'o/r#57', url: 'u2' }])).toEqual({ ref: '#57', url: 'u2' });
    expect(changeRequestBadge({ ticket: { text: 'Export as PDF', ref: '#57', url: null } })).toBe('Change requested · #57');
    expect(changeRequestBadge({ ticket: { text: 'Export as PDF', ref: null, url: null } })).toBe('Change requested · “Export as PDF”');
    expect(showcaseWrongTitle('  a\n b ')).toBe('a b');
    expect(showcaseWrongTitle('x'.repeat(120))).toHaveLength(90);
  });
});

describe('a wiki paragraph (Wiki 4/5)', () => {
  it('is named by its page and its text, never with a chapter, a dive or a paragraph number', () => {
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', quote: 'A node is a task.', wanted: 'x' }, false)).toBeNull();
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', wanted: 'x' }, false)).toMatch(/quote/);
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', quote: '  ', wanted: 'x' }, false)).toMatch(/quote/);
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', quote: 'q', paragraph: 0, wanted: 'x' }, false)).toMatch(/not a number/);
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', quote: 'q', chapterId: 'c', wanted: 'x' }, false)).toMatch(/either/);
    expect(validateShowcaseWrongInput({ docPath: 3, quote: 'q', wanted: 'x' }, false)).toMatch(/docPath/);
    expect(validateShowcaseWrongInput({ chapterId: 'c', quote: 'q', wanted: 'x' }, false)).toMatch(/quote goes with/);
    expect(validateShowcaseWrongInput({ docPath: 'docs/glossary.md', quote: 'q', wanted: 'x', case: 'text', proposedText: 'New.' }, true)).toBeNull();
  });

  it('the ticket says it was read on the wiki and links the page', () => {
    const body = showcaseChangeTicketBody({ where: 'wiki page docs/glossary.md', quote: 'A node is a task.', wanted: 'Also a goal.', reason: null, files: [], link: 'https://m/?map=m1&view=wiki&page=docs%2Fglossary.md', from: 'wiki' });
    expect(body).toContain('A reader of the wiki says');
    expect(body).toContain('**What the wiki says** (wiki page docs/glossary.md):');
    expect(body).toContain('Wiki: https://m/?map=m1&view=wiki&page=docs%2Fglossary.md');
    expect(body).not.toContain('showcase');
  });
});
