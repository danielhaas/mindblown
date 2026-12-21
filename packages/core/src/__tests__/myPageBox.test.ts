import { describe, it, expect } from 'vitest';
import { aboutDurationText, guessOneBoxKind, ideaTitle, isStatusQuestion, isWhereQuestion, nodeLinkRule, typicalAskMs } from '../index.js';

describe('guessOneBoxKind', () => {
  it('takes a question mark or a question word as a question', () => {
    expect(guessOneBoxKind('Where is the export?')).toBe('question');
    expect(guessOneBoxKind('where is the export')).toBe('question');
    expect(guessOneBoxKind('How do I invite someone')).toBe('question');
    expect(guessOneBoxKind('Wo ist der Export')).toBe('question');
    expect(guessOneBoxKind('the export to PDF, does it exist?')).toBe('question');
  });

  it('takes anything else as an idea', () => {
    expect(guessOneBoxKind('Export the map as PDF')).toBe('idea');
    expect(guessOneBoxKind('A dark mode for the wiki')).toBe('idea');
    expect(guessOneBoxKind('')).toBe('idea');
    // "Whereas" is no "where"; a longer text starting with "How" stays an idea.
    expect(guessOneBoxKind('Whereabouts of people on a map')).toBe('idea');
    expect(guessOneBoxKind('How about a weekly digest\nsent on Mondays')).toBe('idea');
  });
});

describe('isWhereQuestion', () => {
  it('matches a person looking for a thing', () => {
    expect(isWhereQuestion('Where is the export?')).toBe(true);
    expect(isWhereQuestion("Where's the settings page")).toBe(true);
    expect(isWhereQuestion('Wo ist der Export?')).toBe(true);
    expect(isWhereQuestion('How does the export work?')).toBe(false);
    expect(isWhereQuestion('Whereabouts?')).toBe(false);
    // Not a status question: the wiki Ask's own matching stays as it was.
    expect(isStatusQuestion('Where is the export?')).toBe(false);
  });
});

describe('ideaTitle', () => {
  it('is the first line, cut at a word', () => {
    expect(ideaTitle('  Export as PDF  \nwith the logo')).toBe('Export as PDF');
    const long = `${'word '.repeat(40)}end`;
    const t = ideaTitle(long);
    expect(t.length).toBeLessThanOrEqual(100);
    expect(t.endsWith('…')).toBe(true);
    expect(t).not.toMatch(/wor…$/);
  });
});

describe('typicalAskMs / aboutDurationText', () => {
  it('is the median, null without samples', () => {
    expect(typicalAskMs([])).toBeNull();
    expect(typicalAskMs([0, NaN])).toBeNull();
    expect(typicalAskMs([30_000, 10_000, 20_000])).toBe(20_000);
    expect(typicalAskMs([10_000, 20_000])).toBe(15_000);
  });

  it('says seconds, minutes from 90 s', () => {
    expect(aboutDurationText(200)).toBe('about 1 s');
    expect(aboutDurationText(42_400)).toBe('about 42 s');
    expect(aboutDurationText(150_000)).toBe('about 3 min');
  });
});

describe('nodeLinkRule', () => {
  it('names the link shape of a node on this map', () => {
    expect(nodeLinkRule('m1')).toContain('(/?map=m1&node=<its id>)');
  });
});
