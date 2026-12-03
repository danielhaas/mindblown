import { describe, expect, it } from 'vitest';
import {
  changeRequestBadge,
  docBlockAt,
  parseShowcaseWrongReply,
  reanchorWrongReport,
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
    expect(parseShowcaseWrongReply(raw)).toEqual({ verdict: 'text', reason: 'r', title: 'T', proposedText: 'New.', files: ['a.ts'], anchor: null });
    expect(parseShowcaseWrongReply('{"verdict":"product"}')).toEqual({ verdict: 'product', reason: '', title: '', proposedText: null, files: [], anchor: null });
    expect(parseShowcaseWrongReply('{"verdict":"maybe"}')).toBeNull();
    expect(parseShowcaseWrongReply('no json')).toBeNull();
  });

  it('a reply whose "does the text match the code" contradicts its verdict gives no verdict — the headline never says the opposite of the reason', () => {
    const contradicts = parseShowcaseWrongReply('{"reason":"The text matches the code exactly.","textMatchesCode":true,"verdict":"text"}');
    expect(contradicts?.verdict).toBeNull();
    expect(contradicts?.reason).toMatch(/^The check contradicted itself.*What it said: The text matches the code exactly\.$/);
    expect(parseShowcaseWrongReply('{"reason":"The code accepts 5, 6 or 10.","textMatchesCode":false,"verdict":"text"}')?.verdict).toBe('text');
    expect(parseShowcaseWrongReply('{"reason":"Matches.","textMatchesCode":true,"verdict":"product"}')?.verdict).toBe('product');
    expect(parseShowcaseWrongReply('{"reason":"No.","textMatchesCode":false,"verdict":"product"}')?.verdict).toBeNull();
    expect(parseShowcaseWrongReply('{"verdict":"text","anchor":"  | boat_rows | 4–10 |  "}')?.anchor).toBe('| boat_rows | 4–10 |');
  });
});

describe('a report on a table re-anchors to the table (anchor-table)', () => {
  const PAGE = [
    '# Data model',
    '',
    '| Column | Values |',
    '| --- | --- |',
    '| boat_rows | 4–10 |',
    '| status | open, closed |',
    '',
    '## Enums',
    '',
    'Status is an enum of open and closed.',
    '',
    '```sh',
    'pnpm db:migrate',
    '',
    'pnpm dev',
    '```',
    '',
  ].join('\n');
  const TABLE = PAGE.split('\n').slice(2, 6).join('\n');
  const ENUMS = 'Status is an enum of open and closed.';

  it('cuts the page into blocks as the Wiki tab does: a table whole, a heading alone, a code block whole', () => {
    expect(docBlockAt(PAGE, PAGE.indexOf('boat_rows'))).toBe(TABLE);
    expect(docBlockAt(PAGE, PAGE.indexOf('Enums'))).toBe('## Enums');
    expect(docBlockAt(PAGE, PAGE.indexOf('pnpm dev'))).toBe('```sh\npnpm db:migrate\n\npnpm dev\n```');
    expect(docBlockAt(PAGE, PAGE.length + 5)).toBeNull();
  });

  it('a complaint about a table cell filed under the paragraph after it moves to the table', () => {
    expect(reanchorWrongReport(PAGE, ENUMS, '| boat_rows | 4–10 |')).toBe(TABLE);
    // A piece of a row is enough.
    expect(reanchorWrongReport(PAGE, ENUMS, 'boat_rows | 4–10')).toBe(TABLE);
  });

  it('stays where it was filed: no anchor, the same block, or text the page does not hold', () => {
    expect(reanchorWrongReport(PAGE, ENUMS, null)).toBeNull();
    expect(reanchorWrongReport(PAGE, ENUMS, '')).toBeNull();
    expect(reanchorWrongReport(PAGE, ENUMS, 'an enum of open')).toBeNull();
    expect(reanchorWrongReport(PAGE, TABLE, '| status | open, closed |')).toBeNull();
    expect(reanchorWrongReport(PAGE, ENUMS, 'boat_rows accepts 5, 6 or 10')).toBeNull();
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
