import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hideLineBreaks, withLineBreaks } from '../lineBreaks.js';

const FOUR = 'Anna\nBen\nCarla\nDan';
const FOUR_SAVED = 'Anna  \nBen  \nCarla  \nDan';
const NEW = '# Team\n\n';
const WRAPPED = `# Plan

The first line of a paragraph that somebody
wrapped by hand at a fixed width, so that it
reads well in a terminal and in a
diff.

Another paragraph, also wrapped by the same
person.
`;

describe('typed lines', () => {
  it('on a new page', () => {
    expect(withLineBreaks(NEW, NEW + FOUR)).toBe(NEW + FOUR_SAVED);
    expect(withLineBreaks('', FOUR)).toBe(FOUR_SAVED);
  });

  it('added to an existing page: as a paragraph, below a paragraph, and inside a wrapped one', () => {
    expect(withLineBreaks(WRAPPED, `${WRAPPED}\n${FOUR}\n`)).toBe(`${WRAPPED}\n${FOUR_SAVED}\n`);
    expect(withLineBreaks('Intro.\n\nEnd.\n', `Intro.\n${FOUR}\n\nEnd.\n`)).toBe(`Intro.  \n${FOUR_SAVED}\n\nEnd.\n`);
    expect(withLineBreaks('one one\ntwo two', `one one\n${FOUR}\ntwo two`)).toBe(`one one  \n${FOUR_SAVED}  \ntwo two`);
  });

  it('in place of a wrapped paragraph, also when they share a few words with it', () => {
    const typed = 'The plan\nCall somebody at the office\nwrapped gifts\nDone.';
    expect(withLineBreaks(WRAPPED, `# Plan\n\n${typed}\n`)).toBe('# Plan\n\nThe plan  \nCall somebody at the office  \nwrapped gifts  \nDone.\n');
  });

  it('a line split in two breaks there and nowhere else', () => {
    expect(withLineBreaks('aaa bbb\nccc ddd', 'aaa\nbbb\nccc ddd')).toBe('aaa  \nbbb\nccc ddd');
  });

  it('with links, bold, an e-mail address, a stray <name>, trailing blanks, and in a quote', () => {
    expect(withLineBreaks('', 'mail a@b.ch\n**x** y\n[l](u)\nDear <name>\nend')).toBe('mail a@b.ch  \n**x** y  \n[l](u)  \nDear <name>  \nend');
    expect(withLineBreaks('', 'a \nb\t\nc')).toBe('a  \nb  \nc');
    expect(withLineBreaks('', '> a\n> b')).toBe('> a  \n> b');
  });

  it('a break written by hand gets no second one', () => {
    for (const text of ['a  \nb', 'a\\\nb', 'a<br>\nb', '> [!NOTE]\n> b']) expect(withLineBreaks('', text)).toBe(text);
    expect(withLineBreaks('', 'C:\\\\\nb')).toBe('C:\\\\  \nb');
  });
});

describe('saved exactly as typed', () => {
  it.each([
    ['fenced code', '```sh\na\nb\n```'],
    ['unclosed code', '```\na\nb'],
    ['indented code', '    a\n    b'],
    ['a code span', 'x `a\nb` y'],
    ['a table', '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |'],
    ['lists', '- a\n- b\n  more\nlazy\n\n1. c\n2. d\n\n   para\n   two'],
    ['tasks', '- [ ] a\n- [x] b'],
    ['headings', '# a\n## b\ntext\n\ntwo\nlines\n==='],
    ['an HTML block', '<div>\na\nb\n</div>'],
    ['an HTML comment', 'x\n\n<!-- a\nb -->'],
    ['inline HTML', 'x <b>a\nb</b> y'],
    ['link definitions and targets', '[a]: http://x\n[b]: http://y\n\n[t](http://x\n"title")'],
  ])('%s', (_name, text) => {
    expect(withLineBreaks('', text)).toBe(text);
    expect(withLineBreaks(NEW, NEW + text)).toBe(NEW + text);
    expect(hideLineBreaks(text)).toBe(text);
  });

  it('front matter, while the text below it gets its breaks', () => {
    const front = '---\ntitle: a\ntags: b\n\nowner: c\nteam: d\n---\n\n';
    expect(withLineBreaks('', front + FOUR)).toBe(front + FOUR_SAVED);
  });

  it('trailing spaces inside code and lists are not hidden', () => {
    const text = '```\na  \nb\n```\n\n- a  \n  b\n';
    expect(hideLineBreaks(text)).toBe(text);
  });
});

describe('a page wrapped by hand', () => {
  it.each([
    ['a word in a line', 'fixed width', 'given width'],
    ['the first word', 'The first', 'A first'],
    ['the last word of a line', 'somebody\n', 'someone\n'],
    ['a line of one word', '\ndiff.', '\npatch.'],
    ['words at both ends of a newline', 'somebody\nwrapped', 'someone\nfolded'],
    ['words in two paragraphs', /by hand|the same/g, 'by'],
    ['a line taken out', 'wrapped by hand at a fixed width, so that it\n', ''],
    ['a paragraph taken out', /\nAnother[\s\S]*/, ''],
  ])('%s changed: no break added, nothing else touched', (_name, from, to) => {
    const draft = WRAPPED.replace(from as string, to);
    expect(draft).not.toBe(WRAPPED);
    expect(withLineBreaks(WRAPPED, draft)).toBe(draft);
  });

  it('a paragraph moved elsewhere stays wrapped', () => {
    const [title, one, two] = WRAPPED.trimEnd().split('\n\n');
    const draft = [title, two, one].join('\n\n');
    expect(withLineBreaks(WRAPPED, draft)).toBe(draft);
  });

  it('a word changed and lines added in one edit', () => {
    const draft = `${WRAPPED.replace('fixed', 'given')}\n${FOUR}\n`;
    expect(withLineBreaks(WRAPPED, draft)).toBe(`${WRAPPED.replace('fixed', 'given')}\n${FOUR_SAVED}\n`);
  });
});

describe('editing again', () => {
  const saved = `${WRAPPED}\n${FOUR_SAVED}\n`;

  it('shows the text without marks, and saves the same marks', () => {
    const shown = hideLineBreaks(saved);
    expect(shown).toBe(`${WRAPPED}\n${FOUR}\n`);
    expect(withLineBreaks(saved, shown)).toBe(saved);
    const edited = withLineBreaks(saved, shown.replace('Ben', 'Bert').replace('Dan', 'Dan\nEve'));
    expect(edited).toBe(saved.replace('Ben', 'Bert').replace('Dan', 'Dan  \nEve'));
    expect(withLineBreaks(edited, hideLineBreaks(edited))).toBe(edited);
  });

  it('a line removed leaves the others apart; the last one keeps no mark', () => {
    expect(withLineBreaks(FOUR_SAVED, 'Anna\nCarla')).toBe('Anna  \nCarla');
  });

  it('marks somebody else wrote stay as they are on lines not touched', () => {
    const source = 'a   \nb\\\nc\\  \nd  \ne\n\nend';
    expect(hideLineBreaks(source)).toBe('a\nb\\\nc\\  \nd\ne\n\nend');
    expect(withLineBreaks(source, hideLineBreaks(source).replace('end', 'fin'))).toBe(source.replace('end', 'fin'));
  });
});

it("this repo's own pages: a line added at the end changes nothing else", () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const pages = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  expect(pages.length).toBeGreaterThan(5);
  for (const page of pages) {
    const source = readFileSync(resolve(root, page), 'utf8').replace(/\r\n/g, '\n');
    const shown = hideLineBreaks(source);
    // An edit at both ends, so every line in between goes through the comparison.
    expect(withLineBreaks(source, `New first line.\n\n${shown}\n\nNew last line.\n`), page).toBe(`New first line.\n\n${source}\n\nNew last line.\n`);
  }
});
