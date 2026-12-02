import { describe, it, expect } from 'vitest';
import {
  canSeeDive,
  replaceShowcaseParagraph,
  showcaseParagraphs,
  showcaseSuggestionLabel,
  validateShowcaseAudiences,
  validateShowcaseDecisionInput,
  validateShowcaseChapterInput,
  validateShowcaseDiveInput,
  validateShowcaseSettingsInput,
  validateShowcaseSuggestionInput,
} from '../showcase.js';
import type { ShowcaseView } from '../index.js';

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
  });
});
