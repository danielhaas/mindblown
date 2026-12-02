import { describe, expect, it } from 'vitest';
import { buildWiki, searchWiki, wikiReadsText, wikiTitle, type WikiDocInput } from '../wiki.js';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

const doc = (path: string, text: string | null = null): WikiDocInput => ({ path, text });

describe('buildWiki', () => {
  const repo: WikiDocInput[] = [
    doc('README.md', `# Navy\n\n${words(60)}`),
    doc('NEXT_STEPS.md'),
    doc('packages/app/README.md'),
    doc('docs/overview.md', `# Overview\n\n${words(80)}`),
    doc('docs/glossary.md', '# Glossary\n\n- **A** — a\n- **B** — b\n- **C** — c'),
    doc('docs/api.md', '# API\n\n- GET /a\n'),
    doc('docs/architecture.md', '# Architecture\n\n```mermaid\ngraph TD\n  A-->B\n```'),
    doc('docs/data-model.md', '# Data model'),
    doc('docs/development.md', '# Development\n\n`pnpm test`'),
    doc('docs/multi-team-isolation.md', '# Multi-team isolation'),
    doc('docs/showcase-draft.md', '# Draft'),
    doc('docs/feature-tour/README.md', '# Feature tour'),
    doc('docs/feature-tour/kanban.md', '# Kanban board'),
    doc('docs/feature-tour/cockpit.md', null),
  ];

  it('orders the reference pages as the docs fill does, then the other docs/ pages by folder, then the rest', () => {
    const w = buildWiki(repo);
    expect(w.reference.map((r) => [r.title, r.path])).toEqual([
      ['Overview', 'README.md'],
      ['Architecture', 'docs/architecture.md'],
      ['API', 'docs/api.md'],
      ['Data model', 'docs/data-model.md'],
      ['Setup, run and test', 'docs/development.md'],
      ['Glossary', 'docs/glossary.md'],
    ]);
    expect(w.groups.map((g) => [g.dir, g.pages.map((p) => p.title)])).toEqual([
      ['', ['Multi-team isolation', 'Overview']],
      ['feature-tour', ['Feature tour', 'cockpit', 'Kanban board']],
    ]);
    expect(w.home).toBe('README.md');
    expect(w.other.map((o) => o.path)).toEqual(['NEXT_STEPS.md', 'packages/app/README.md']);
  });

  it('opens on the page the docs fill treats as the overview', () => {
    const w = buildWiki(repo.filter((d) => d.path !== 'README.md'));
    expect(w.home).toBe('docs/overview.md');
    expect(w.reference[0]).toEqual({ kind: 'overview', path: 'docs/overview.md', title: 'Overview' });
  });

  it('never lists the showcase draft', () => {
    const w = buildWiki(repo);
    const all = [...w.reference, ...w.groups.flatMap((g) => g.pages), ...w.other].map((p) => p.path);
    expect(all).not.toContain('docs/showcase-draft.md');
  });

  it('shows only the reference pages that exist, and names the missing ones', () => {
    const w = buildWiki([doc('docs/architecture.md', '# Arch'), doc('docs/notes.md', '# Notes')]);
    expect(w.reference.map((r) => r.kind)).toEqual(['architecture']);
    expect(w.missing).toEqual(expect.arrayContaining(['overview', 'api', 'data-model', 'setup', 'glossary']));
    // No overview: it still opens on a page, without calling it the Overview.
    expect(w.home).toBe('docs/architecture.md');
  });

  it('falls back to docs/README.md, docs/index.md, then README.md for home', () => {
    expect(buildWiki([doc('docs/README.md', '# Docs'), doc('docs/index.md', '# Idx'), doc('docs/tests/x.md', '# T')]).home).toBe('docs/README.md');
    expect(buildWiki([doc('docs/a.md', '# A'), doc('docs/index.md', '# Idx')]).home).toBe('docs/index.md');
    // A README about running the tests is no overview for the docs fill — still the fallback home.
    const w = buildWiki([doc('README.md', '# Running the tests'), doc('docs/a.md', '# A')]);
    expect(w.home).toBe('README.md');
    expect(w.reference[0]).toEqual({ kind: 'overview', path: 'README.md', title: 'Overview' });
  });

  it('opens on some page whenever the repo has markdown', () => {
    expect(buildWiki([doc('docs/a/b.md', '# B')]).home).toBe('docs/a/b.md');
    expect(buildWiki([doc('src/NOTES.md')]).home).toBe('src/NOTES.md');
    expect(buildWiki([]).home).toBeNull();
  });
});

describe('wikiTitle', () => {
  it('takes the first # heading outside code fences, else the file name', () => {
    expect(wikiTitle('docs/a.md', '```\n# not this\n```\n## Sub\n# The title #')).toBe('The title');
    expect(wikiTitle('docs/my-page.md', 'no heading')).toBe('my-page');
    expect(wikiTitle('docs/x.markdown', null)).toBe('x');
  });
});

describe('wikiReadsText', () => {
  it('reads the wiki pages and the root markdown, nothing else', () => {
    expect(wikiReadsText('docs/a/b.md')).toBe(true);
    expect(wikiReadsText('README.md')).toBe(true);
    expect(wikiReadsText('docs/showcase-draft.md')).toBe(false);
    expect(wikiReadsText('packages/x/README.md')).toBe(false);
  });
});

describe('searchWiki', () => {
  const pages = [
    { path: 'docs/api.md', title: 'API', text: '# API\n\nThe sync endpoint takes a token.' },
    { path: 'docs/sync.md', title: 'Sync', text: '# Sync\n\nHow it works.' },
    { path: 'NEXT_STEPS.md', title: 'NEXT_STEPS.md', text: null },
  ];

  it('finds titles first, then text, case-insensitive, with a snippet', () => {
    const hits = searchWiki(pages, 'SYNC');
    expect(hits.map((h) => h.path)).toEqual(['docs/sync.md', 'docs/api.md']);
    expect(hits[1].snippet).toContain('sync endpoint');
  });

  it('matches the paths of unread files and nothing on an empty query', () => {
    expect(searchWiki(pages, 'next_').map((h) => h.path)).toEqual(['NEXT_STEPS.md']);
    expect(searchWiki(pages, '  ')).toEqual([]);
  });
});
