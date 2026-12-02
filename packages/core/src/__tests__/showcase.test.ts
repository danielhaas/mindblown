import { describe, it, expect } from 'vitest';
import {
  canSeeDive,
  diveExampleQuestion,
  diveTopicItems,
  normaliseDiveTitle,
  validateDiveTopic,
  replaceShowcaseParagraph,
  showcaseParagraphs,
  showcaseFreshness,
  showcaseFreshnessLines,
  showcaseSourceHits,
  showcaseStaleCause,
  showcaseSuggestionLabel,
  showcaseTestNamed,
  validateShowcaseAudiences,
  validateShowcaseDecisionInput,
  validateShowcaseChapterInput,
  validateShowcaseDiveInput,
  validateShowcaseSettingsInput,
  validateShowcaseSuggestionInput,
} from '../showcase.js';
import type { ShowcaseDive, ShowcaseView } from '../index.js';

describe('canSeeDive', () => {
  it('published for all, private/rejected only for the creator, suggested also for admins', () => {
    expect(canSeeDive({ state: 'published', createdBy: 'a' }, null, false)).toBe(true);
    expect(canSeeDive({ state: 'private', createdBy: 'a' }, 'a', false)).toBe(true);
    expect(canSeeDive({ state: 'private', createdBy: 'a' }, 'b', true)).toBe(false);
    expect(canSeeDive({ state: 'suggested', createdBy: 'a' }, 'b', false)).toBe(false);
    expect(canSeeDive({ state: 'suggested', createdBy: 'a' }, 'b', true)).toBe(true);
    expect(canSeeDive({ state: 'rejected', createdBy: 'a' }, 'b', true)).toBe(false);
    expect(canSeeDive({ state: 'rejected', createdBy: 'a' }, 'a', false)).toBe(true);
  });
});

describe('paragraphs', () => {
  const body = 'First para\nstill first.\n\n  \n```mermaid\ngraph TD\n```\n\nLast.';
  it('splits on blank lines and drops empty ones', () => {
    expect(showcaseParagraphs(body)).toEqual(['First para\nstill first.', '```mermaid\ngraph TD\n```', 'Last.']);
  });
  it('replaces one paragraph by index; out of range is null', () => {
    expect(replaceShowcaseParagraph(body, 2, ' Fixed. ')).toBe('First para\nstill first.\n\n```mermaid\ngraph TD\n```\n\nFixed.');
    expect(replaceShowcaseParagraph(body, 3, 'x')).toBeNull();
    expect(replaceShowcaseParagraph(body, -1, 'x')).toBeNull();
  });
});

describe('validation', () => {
  it('chapters: title and body on create, partial on update', () => {
    expect(validateShowcaseChapterInput({ title: 'Intro', body: '# Hi' }, true)).toBeNull();
    expect(validateShowcaseChapterInput({ body: '# Hi' }, true)).toMatch(/title/);
    expect(validateShowcaseChapterInput({ readingMinutes: 3 }, false)).toBeNull();
    expect(validateShowcaseChapterInput({ readingMinutes: -1 }, false)).toMatch(/readingMinutes/);
    expect(validateShowcaseChapterInput({ position: 1.5 }, false)).toMatch(/position/);
    expect(validateShowcaseChapterInput({ status: 'live' }, false)).toMatch(/status/);
    expect(validateShowcaseChapterInput({ sources: [{ path: 'a.ts', test: 'it works' }] }, false)).toBeNull();
    expect(validateShowcaseChapterInput({ sources: [{ section: 'x' }] }, false)).toMatch(/path/);
  });

  it('dives, suggestions, settings', () => {
    expect(validateShowcaseDiveInput({ title: 'Why', body: 'Because' })).toBeNull();
    expect(validateShowcaseDiveInput({ title: 'Why', body: ' ' })).toMatch(/body/);
    expect(validateShowcaseSuggestionInput({ kind: 'keep-dive', diveId: 'd' })).toBeNull();
    expect(validateShowcaseSuggestionInput({ kind: 'text-fix', chapterId: 'c', paragraph: 0, text: 'x' })).toBeNull();
    expect(validateShowcaseSuggestionInput({ kind: 'text-fix', chapterId: 'c', text: '' })).toMatch(/text/);
    expect(validateShowcaseSuggestionInput({ kind: 'rename' })).toMatch(/kind/);
    expect(validateShowcaseSettingsInput({ status: 'published', sourceCommit: 'abc1234' })).toBeNull();
    expect(validateShowcaseSettingsInput({ sourceCommit: 'main' })).toMatch(/sha/);
    expect(validateShowcaseAudiences([{ id: 'pm', label: 'Product manager', suggestedPath: [0, 2] }])).toBeNull();
    expect(validateShowcaseAudiences([{ id: 'pm', label: 'PM', suggestedPath: [] }, { id: 'pm', label: 'x', suggestedPath: [] }])).toMatch(/twice/);
    expect(validateShowcaseAudiences([{ id: 'pm', label: 'PM', suggestedPath: [-1] }])).toMatch(/indexes/);
  });

  it('the view type is exported from the package root', () => {
    const view: ShowcaseView = { showcase: null, chapters: [] };
    expect(view.chapters).toEqual([]);
  });
});

describe('owner decisions', () => {
  it('approve or reject; edits only with approve and only those that fit the kind', () => {
    expect(validateShowcaseDecisionInput({ decision: 'approve' }, 'text-fix')).toBeNull();
    expect(validateShowcaseDecisionInput({ decision: 'reject' }, 'keep-dive')).toBeNull();
    expect(validateShowcaseDecisionInput({ decision: 'maybe' }, 'text-fix')).toMatch(/approve or reject/);
    expect(validateShowcaseDecisionInput({ decision: 'approve', text: 'Better.' }, 'text-fix')).toBeNull();
    expect(validateShowcaseDecisionInput({ decision: 'reject', text: 'Better.' }, 'text-fix')).toMatch(/only with approve/);
    expect(validateShowcaseDecisionInput({ decision: 'approve', text: ' ' }, 'text-fix')).toMatch(/empty/);
    expect(validateShowcaseDecisionInput({ decision: 'approve', title: 'T' }, 'text-fix')).toMatch(/only text/);
    expect(validateShowcaseDecisionInput({ decision: 'approve', title: 'T', body: 'B' }, 'keep-dive')).toBeNull();
    expect(validateShowcaseDecisionInput({ decision: 'approve', text: 'x' }, 'keep-dive')).toMatch(/title and body/);
    expect(validateShowcaseDecisionInput({ decision: 'approve', title: '' }, 'keep-dive')).toMatch(/empty/);
  });

  it('labels name the change', () => {
    expect(showcaseSuggestionLabel({ kind: 'text-fix', paragraph: 0 }, 'Rollups', null)).toBe('Text fix in “Rollups”, paragraph 1');
    expect(showcaseSuggestionLabel({ kind: 'text-fix', paragraph: null }, 'Rollups', null)).toBe('Rewrite of “Rollups”');
    expect(showcaseSuggestionLabel({ kind: 'keep-dive', paragraph: null }, null, 'Why')).toBe('Keep the dive “Why” in a chapter');
    expect(showcaseSuggestionLabel({ kind: 'text-fix', paragraph: null }, 'Rollups', 'Why')).toBe('Rewrite of the dive “Why” in “Rollups”');
  });
});

describe('showcase freshness (Showcase 10/12)', () => {
  const changed = [
    { path: 'packages/core/src/compute.ts' },
    { path: 'docs/guide/setup.md' },
    { path: 'src/new-name.ts', previousPath: 'src/old-name.ts' },
  ];

  it('a changed file hits a source by its path, under a source directory, or by a renamed file\'s old path', () => {
    expect(showcaseSourceHits([{ path: 'packages/core/src/compute.ts' }], changed)).toEqual(['packages/core/src/compute.ts']);
    expect(showcaseSourceHits([{ path: './packages/core/src/compute.ts' }], changed)).toEqual(['packages/core/src/compute.ts']);
    expect(showcaseSourceHits([{ path: 'docs/' }], changed)).toEqual(['docs/guide/setup.md']);
    expect(showcaseSourceHits([{ path: 'docs/guide' }], changed)).toEqual(['docs/guide/setup.md']);
    expect(showcaseSourceHits([{ path: 'src/old-name.ts' }], changed)).toEqual(['src/new-name.ts']);
    // A prefix that is not a directory is no hit; nor is an untouched file.
    expect(showcaseSourceHits([{ path: 'packages/core/src/comp' }, { path: 'README.md' }], changed)).toEqual([]);
    expect(showcaseSourceHits([], changed)).toEqual([]);
  });

  it('a test is named while its file still has the name', () => {
    expect(showcaseTestNamed("it('rolls up by effort', …)", 'rolls up by effort')).toBe(true);
    expect(showcaseTestNamed("it('rolls up by count', …)", 'rolls up by effort')).toBe(false);
    expect(showcaseTestNamed('anything', '  ')).toBe(true);
  });

  it('the Freshness box counts flagged sections by state; nothing flagged is "Up to date"', () => {
    const flag = (state: 'checking' | 'rewrite' | 'owner') => ({
      stale: { state, flaggedAt: 'x', prNumber: 1, mergeCommit: null, files: [], suggestionId: null, note: null },
    });
    const f = showcaseFreshness({ freshnessCheckedAt: '2026-12-02T12:00:00Z' }, [flag('checking'), flag('checking'), flag('rewrite'), { stale: null }]);
    expect(f).toEqual({ checking: 2, rewrites: 1, owner: 0, checkedAt: '2026-12-02T12:00:00Z' });
    expect(showcaseFreshnessLines(f, () => 'today 12:00')).toEqual(['2 sections being re-checked', '1 rewrite waiting', 'Last checked today 12:00']);
    expect(showcaseFreshnessLines(showcaseFreshness({ freshnessCheckedAt: null }, [{ stale: null }, flag('owner')]), String)).toEqual([
      '1 section for the owner to check',
      'Not checked against a merge yet',
    ]);
    expect(showcaseFreshnessLines(showcaseFreshness({ freshnessCheckedAt: null }, []), String)[0]).toBe('Up to date');
  });
});

describe('showcaseStaleCause', () => {
  it('names the merge, or the weekly check when no PR flagged it', () => {
    expect(showcaseStaleCause({ prNumber: 42 })).toBe('PR #42 changed the code it describes');
    expect(showcaseStaleCause({ prNumber: null })).toBe('the weekly check found it no longer matches the code');
  });
});

describe('Dive in more (Showcase 7/12)', () => {
  const dive = (title: string, state: ShowcaseDive['state'], createdBy: string | null, id = title): ShowcaseDive => ({
    id,
    chapterId: 'c1',
    title,
    body: '- a point',
    sources: [],
    state,
    createdBy,
    opens: 0,
    sourceCommit: null,
    stale: null,
    reusedFrom: null,
    createdAt: '',
    updatedAt: '',
  });

  it('normaliseDiveTitle: case, accents, punctuation, spacing and "dive into" do not count', () => {
    expect(normaliseDiveTitle('  Dive into: The Retry-Queue?  ')).toBe('the retry queue');
    expect(normaliseDiveTitle('the retry queue')).toBe('the retry queue');
    expect(normaliseDiveTitle('Café  rules')).toBe(normaliseDiveTitle('cafe rules'));
    expect(normaliseDiveTitle('Diving deeper')).toBe('diving deeper');
  });

  it('validateDiveTopic', () => {
    expect(validateDiveTopic('Retries')).toBeNull();
    expect(validateDiveTopic('')).toMatch(/required/);
    expect(validateDiveTopic('?!')).toMatch(/word/);
    expect(validateDiveTopic('x'.repeat(201))).toMatch(/at most/);
    expect(validateShowcaseChapterInput({ diveTopics: ['a', 'b'] }, false)).toBeNull();
    expect(validateShowcaseChapterInput({ diveTopics: 'a' }, false)).toMatch(/list/);
    expect(validateShowcaseChapterInput({ diveTopics: [' '] }, false)).toMatch(/title/);
  });

  it('diveTopicItems: published first, suggested topics New until the reader built one, then their own; one per topic', () => {
    const chapter = {
      diveTopics: ['The retry queue', 'Who gets a push', 'In the showcase already'],
      dives: [
        dive('In the showcase already', 'published', null),
        dive('the RETRY queue', 'suggested', 'me'),
        dive('My own question', 'private', 'me'),
        dive('Not kept', 'rejected', 'me'),
        dive("Someone else's", 'suggested', 'them'),
      ],
    };
    expect(diveTopicItems(chapter, 'me').map((t) => [t.title, t.mark])).toEqual([
      ['In the showcase already', 'in-showcase'],
      ['the RETRY queue', 'suggested'],
      ['Who gets a push', 'new'],
      ['My own question', 'yours'],
      ['Not kept', 'not-kept'],
    ]);
    expect(diveTopicItems(chapter, null).map((t) => t.mark)).toEqual(['in-showcase', 'new', 'new']);
  });

  it('diveExampleQuestion: about the chapter\'s first file, else its title', () => {
    expect(diveExampleQuestion({ title: 'Pushes', sources: [{ path: 'docs/' }, { path: 'lib/push-core.ts' }] })).toBe('What does push-core.ts do, step by step?');
    expect(diveExampleQuestion({ title: 'Pushes', sources: [] })).toBe('How does “Pushes” work under the hood?');
  });
});
