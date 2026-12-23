import { describe, expect, it } from 'vitest';
import { matchWikiQuestions, parseWikiQuestions, sameWikiQuestion } from '../wikiQuestions.js';

const questions = (text: string) => parseWikiQuestions(text).map((q) => q.question);

describe('parseWikiQuestions', () => {
  it('reads one question per list item, under the three headings only', () => {
    const page = [
      '# Offices', '- not a question', '', '## To confirm', 'Some words first.', '',
      '- This **address** is listed twice. Which one is', '  right?', '* Who has the [key](keys.md)?', '1. Since when?', '',
      '### Zurich', '- Still open?', '', '## Contacts', '- Rita', '', '## 4. Offene Fragen:', '- Wer bezahlt?', '', 'Open questions', '---', '- Until when?', '', 'The end.',
    ].join('\n');
    expect(parseWikiQuestions(page)).toEqual([
      { section: 'To confirm', question: 'This address is listed twice. Which one is right?' },
      { section: 'To confirm', question: 'Who has the key?' },
      { section: 'To confirm', question: 'Since when?' },
      { section: 'To confirm', question: 'Still open?' },
      { section: 'Offene Fragen', question: 'Wer bezahlt?' },
      { section: 'Open questions', question: 'Until when?' },
    ]);
  });

  it('leaves out done items, code, comments and "none"', () => {
    const page = [
      '## To confirm', '- [x] Done?', '  - under a done one', '- [ ] Open?', '- None.', '',
      '```md', '- in a fence', '## Contacts', '```', '', '<!--', '- in a comment', '-->', '- After the code?', '', '      - indented code', '',
      '~~~', '- in another', '~~~',
    ].join('\r\n');
    expect(questions(page)).toEqual(['Open?', 'After the code?']);
    expect(questions('## To confirm\n\n    - code block')).toEqual([]);
    expect(questions('```\n## To confirm\n- no\n```')).toEqual([]);
  });

  it('keeps the points under a question with it, without the done ones', () => {
    expect(questions('## To confirm\n- Which one?\n  - Bahnhofstrasse 1\n  - [x] Seeweg 2\n    more on that\n  - Marktplatz 3\n- Next?')).toEqual(['Which one?\n- Bahnhofstrasse 1\n- Marktplatz 3', 'Next?']);
  });

  it('a heading that only contains the words is another section', () => {
    expect(questions('## How to confirm an order\n- Click')).toEqual([]);
    expect(questions('## To confirm\ntext, no list')).toEqual([]);
  });
});

describe('matchWikiQuestions', () => {
  const k = (id: string, question: string, over: { docPath?: string; closed?: boolean } = {}) => ({ id, question, docPath: 'docs/a.md', closed: false, ...over });
  const ids = (known: ReturnType<typeof k>[], found: Array<{ docPath: string; question: string }>) => matchWikiQuestions(known, found).map((m) => m?.id ?? null);
  const at = (question: string, docPath = 'docs/a.md') => ({ question, docPath });

  it('knows a question whose wording changed a little, and one that moved in the page', () => {
    const known = [k('1', 'This address is listed twice. Which one is right?'), k('2', 'Who has the key?')];
    expect(ids(known, [at('Who has the key?'), at('The address is listed twice. Which is right?')])).toEqual(['2', '1']);
  });

  it('another question is new, and so is one with another number', () => {
    expect(ids([k('1', 'Is the price for 10 users right?')], [at('Is the price for 50 users right?')])).toEqual([null]);
    expect(ids([k('1', 'Who has the key?')], [at('When does the lease end?')])).toEqual([null]);
  });

  it('uses each known one once, the same words first', () => {
    const known = [k('1', 'Who pays for the servers?')];
    expect(ids(known, [at('Who pays for the server?'), at('Who pays for the servers?')])).toEqual([null, '1']);
  });

  it('follows the same words to another page, but not from a question closed before', () => {
    expect(ids([k('1', 'Who has the key?')], [at('Who has the key?', 'docs/b.md')])).toEqual(['1']);
    expect(ids([k('1', 'Who has the key?', { closed: true })], [at('Who has the key?', 'docs/b.md')])).toEqual([null]);
    expect(ids([k('1', 'Who has the key?', { closed: true })], [at('Who has the key?')])).toEqual(['1']);
  });
});

describe('sameWikiQuestion', () => {
  it.each([
    ['Is the address of the north office right?', 'is the address of the  North Office right', true],
    ['Send an e-mail?\n- to Rita', 'Send an email? To Rita', true],
    ['Is the address of the north office right?', 'Is the address of the south office right?', false],
    ['Who has the key?', 'Who has the keys?', false],
    ['Is it 1.5 m?', 'Is it 15 m?', false],
    ['Is it -5 degrees?', 'Is it 5 degrees?', false],
    ['Is it €5?', 'Is it $5?', false],
  ])('%j and %j: %s', (a, b, same) => expect(sameWikiQuestion(a, b)).toBe(same));
});
