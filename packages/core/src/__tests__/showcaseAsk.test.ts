import { describe, expect, it } from 'vitest';
import { parseShowcaseAnswer, readerAskOutcome, shouldAddAnswerToDocs, showcaseAnswerText, showcaseReadPaths, showcaseToolLabel } from '../showcaseAsk.js';

const chapters = [
  { id: 'c0', title: 'What it is', position: 0 },
  { id: 'c1', title: 'How pushes work', position: 1 },
  { id: 'c2', title: 'Storage, sync and you', position: 2 },
];

describe('parseShowcaseAnswer', () => {
  it('reads the Sources line: chapters by title, repo paths with sections and line refs', () => {
    const p = parseShowcaseAnswer(
      'Pushes go through a queue.\n\nSources: chapter "How pushes work"; `lib/push-core.ts:12-40`; docs/arch.md § Queue',
      chapters,
    );
    expect(p.body).toBe('Pushes go through a queue.');
    expect(p.unanswered).toBeNull();
    expect(p.sources).toEqual([
      { kind: 'chapter', chapterId: 'c1', title: 'How pushes work' },
      { kind: 'file', path: 'lib/push-core.ts', section: null },
      { kind: 'file', path: 'docs/arch.md', section: 'Queue' },
    ]);
  });

  it('takes a bullet list under a bare Sources line, a chapter by number, a title with a comma', () => {
    const p = parseShowcaseAnswer('Answer.\n\n**Sources:**\n- Chapter 1\n- chapter: Storage, sync and you\n- [README.md](README.md)', chapters);
    expect(p.body).toBe('Answer.');
    expect(p.sources).toEqual([
      { kind: 'chapter', chapterId: 'c0', title: 'What it is' },
      { kind: 'chapter', chapterId: 'c2', title: 'Storage, sync and you' },
      { kind: 'file', path: 'README.md', section: null },
    ]);
  });

  it('adds the files the tools read that the line left out, once', () => {
    const p = parseShowcaseAnswer('Yes.\nSources: lib/a.ts', chapters, ['lib/a.ts', './lib/b.ts']);
    expect(p.sources.map((s) => (s.kind === 'file' ? s.path : s.kind === 'chapter' ? s.title : 'map'))).toEqual(['lib/a.ts', 'lib/b.ts']);
  });

  it('keeps a mermaid block in the body', () => {
    const text = 'Here:\n\n```mermaid\ngraph TD; A-->B\n```\n\nSources: chapter "What it is"';
    const p = parseShowcaseAnswer(text, chapters);
    expect(p.body).toContain('```mermaid\ngraph TD; A-->B\n```');
    expect(p.sources).toHaveLength(1);
  });

  it('the UNANSWERED marker: the reason, no sources from what was read', () => {
    const p = parseShowcaseAnswer('UNANSWERED: nothing in the docs or code says who the customers are.', chapters, ['README.md']);
    expect(p.unanswered).toBe('nothing in the docs or code says who the customers are.');
    expect(p.body).toBe('');
    expect(p.sources).toEqual([]);
  });

  it('ignores an unknown chapter and words that are not paths', () => {
    const p = parseShowcaseAnswer('A.\nSources: chapter "Nope"; general knowledge', chapters);
    expect(p.sources).toEqual([]);
    // "the map" names the map of the work since #817 (a status answer).
    expect(parseShowcaseAnswer('A.\nSources: the map', chapters).sources).toEqual([{ kind: 'map' }]);
  });
});

describe('showcaseToolLabel / showcaseReadPaths', () => {
  it('says what is being read', () => {
    expect(showcaseToolLabel('read_repo_file', { path: 'lib/push-core.ts' })).toBe('Reading lib/push-core.ts…');
    expect(showcaseToolLabel('search_repo', { query: 'retry' })).toBe('Searching the code for "retry"…');
    expect(showcaseToolLabel('get_showcase')).toBe('Reading the showcase…');
    expect(showcaseToolLabel('search_nodes', { query: 'x' })).toBe('Looking through the map…');
  });

  it('lists the files read', () => {
    expect(
      showcaseReadPaths([
        { name: 'read_doc', args: { path: 'README.md' } },
        { name: 'search_repo', args: { query: 'x' } },
        { name: 'read_repo_file', args: { path: 'lib/a.ts' } },
        { name: 'read_doc', args: { path: 'README.md' } },
      ]),
    ).toEqual(['README.md', 'lib/a.ts']);
  });
});

describe('showcaseAnswerText', () => {
  it('text, tool call, text: the answer is the text after the last tool call', () => {
    expect(showcaseAnswerText(["I'll check the docs first.", '## The HTTP API\n\nThree routes.'])).toBe('## The HTTP API\n\nThree routes.');
    expect(showcaseAnswerText(['Looking.', '', 'It syncs.'])).toBe('It syncs.');
  });

  it('nothing after the last tool call yet: what there is, a blank line between turns', () => {
    expect(showcaseAnswerText(["I'll check the docs first.", ''])).toBe("I'll check the docs first.");
    expect(showcaseAnswerText(['First.', 'Second.', ''])).toBe('First.\n\nSecond.');
    expect(showcaseAnswerText(['Plain answer.'])).toBe('Plain answer.');
    expect(showcaseAnswerText([])).toBe('');
  });
});

describe('readerAskOutcome (#811)', () => {
  it('names how an Ask ended', () => {
    expect(readerAskOutcome('Via push().\n\nSources: lib/push.ts')).toBe('answered');
    expect(readerAskOutcome('Via push().\n\nCovered by the docs: docs/api.md § Push\nSources: docs/api.md')).toBe('covered');
    expect(readerAskOutcome('UNANSWERED: nothing says.')).toBe('unanswered');
    expect(readerAskOutcome('', { stepLimit: true })).toBe('step_limit');
    expect(readerAskOutcome('', { stopped: true })).toBe('stopped');
    expect(readerAskOutcome('half', { error: 'AI_TIMEOUT' })).toBe('error');
  });
});

describe('shouldAddAnswerToDocs (#814)', () => {
  it('a real answer with a source that no doc covers goes into the wiki', () => {
    const a = 'Via push().\n\nSources: lib/push.ts';
    expect(shouldAddAnswerToDocs(a, readerAskOutcome(a))).toBe(true);
  });

  it('a file the tools read counts as a source even when the Sources line is missing', () => {
    expect(shouldAddAnswerToDocs('Via push().', 'answered', ['lib/push.ts'])).toBe(true);
    expect(shouldAddAnswerToDocs('Via push().', 'answered')).toBe(false);
  });

  it('covered, unanswered, cut off or failed answers do not', () => {
    const covered = 'Via push().\n\nCovered by the docs: docs/api.md § Push\nSources: docs/api.md';
    expect(shouldAddAnswerToDocs(covered, readerAskOutcome(covered))).toBe(false);
    expect(shouldAddAnswerToDocs('UNANSWERED: x', 'unanswered')).toBe(false);
    expect(shouldAddAnswerToDocs('', 'step_limit')).toBe(false);
    expect(shouldAddAnswerToDocs('Via push().\n\nSources: lib/push.ts', 'error')).toBe(false);
  });
});
