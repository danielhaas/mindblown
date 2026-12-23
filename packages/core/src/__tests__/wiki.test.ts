import { describe, expect, it } from 'vitest';
import { buildWiki, wikiReadsText, wikiTitle, type WikiDocInput } from '../wiki.js';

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
      ['Overview', 'docs/overview.md'],
      ['Architecture', 'docs/architecture.md'],
      ['API', 'docs/api.md'],
      ['Data model', 'docs/data-model.md'],
      ['Setup, run and test', 'docs/development.md'],
      ['Glossary', 'docs/glossary.md'],
    ]);
    expect(w.groups.map((g) => [g.dir, g.pages.map((p) => p.title)])).toEqual([
      ['', ['Multi-team isolation']],
      ['feature-tour', ['Feature tour', 'cockpit', 'Kanban board']],
    ]);
    expect(w.overview).toBe('docs/overview.md');
    expect(w.other.map((o) => o.path)).toEqual(['NEXT_STEPS.md', 'README.md', 'packages/app/README.md']);
  });

  it('the overview is the page whose file name says so, not one with a "What is…" heading', () => {
    const files = [
      doc('README.md', '# Harbour'),
      doc('docs/BEACON.md', `# Beacon\n\n## What is Beacon?\n\n${words(80)}`),
      doc('docs/OVERVIEW.md', '# Harbour: Overview'),
      doc('docs/index.md', '# Index'),
      doc('OVERVIEW.md', '# Root'),
    ];
    const without = (...gone: string[]) => buildWiki(files.filter((d) => !gone.includes(d.path)));
    expect(buildWiki(files).overview).toBe('docs/OVERVIEW.md');
    expect(buildWiki(files).reference[0]).toEqual({ kind: 'overview', path: 'docs/OVERVIEW.md', title: 'Overview' });
    expect(without('docs/OVERVIEW.md').overview).toBe('OVERVIEW.md');
    expect(without('docs/OVERVIEW.md', 'OVERVIEW.md').overview).toBe('docs/index.md');
    expect(without('docs/OVERVIEW.md', 'OVERVIEW.md', 'docs/index.md').overview).toBe('README.md');
    expect(without('docs/OVERVIEW.md', 'OVERVIEW.md', 'docs/index.md', 'README.md').overview).toBe('docs/BEACON.md');
  });

  it('the other reference pages go by file name too: the exact name first, whatever the texts say', () => {
    const endpoints = '- GET /a\n- GET /b\n- GET /c';
    const w = buildWiki([doc('docs/api-keys.md', `# API keys\n\n${endpoints}`), doc('docs/api.md', '# API'), doc('docs/billing.md', `# Billing\n\n## API\n\n${endpoints}`)]);
    expect(w.reference.map((r) => r.path)).toEqual(['docs/api.md']);
  });

  it('is the same from the titles alone as with the texts', () => {
    const shape = ({ missing: _, ...w }: ReturnType<typeof buildWiki>) => w;
    for (const topics of [[], [{ id: 't', name: 'T' }]]) {
      const fromList = repo.map((d) => ({ path: d.path, text: null, title: wikiTitle(d.path, d.text) }));
      expect(shape(buildWiki(fromList, topics))).toEqual(shape(buildWiki(repo, topics)));
    }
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
    expect(w.overview).toBeNull();
  });

  it('falls back to docs/README.md, docs/index.md, then README.md for the overview', () => {
    expect(buildWiki([doc('docs/README.md', '# Docs'), doc('docs/index.md', '# Idx'), doc('docs/tests/x.md', '# T')]).overview).toBe('docs/README.md');
    expect(buildWiki([doc('docs/a.md', '# A'), doc('docs/index.md', '# Idx')]).overview).toBe('docs/index.md');
    // A README about running the tests is no overview for the docs fill — still the fallback.
    const w = buildWiki([doc('README.md', '# Running the tests'), doc('docs/a.md', '# A')]);
    expect(w.overview).toBe('README.md');
    expect(w.reference[0]).toEqual({ kind: 'overview', path: 'README.md', title: 'Overview' });
  });

  it('calls no other page the overview', () => {
    expect(buildWiki([doc('docs/a/b.md', '# B')]).overview).toBeNull();
    expect(buildWiki([]).overview).toBeNull();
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
