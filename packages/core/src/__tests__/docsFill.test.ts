import { describe, it, expect } from 'vitest';
import {
  addedSection,
  citedFiles,
  DOCS_FILL_MAX_PAGES,
  DOCS_FILL_PAGES,
  docsFillPrIssues,
  docsGapCheck,
  docsGapLine,
  docsPagePath,
  isReferenceDocCandidate,
  pageForPath,
  sectionHeading,
} from '../docsFill.js';
import { docChangeLabel } from '../askDocs.js';

const README_SHORT = '# Navy\n\nA ship tracker.\n';
const LONG = Array.from({ length: 30 }, (_, i) => `word${i} and more`).join(' ');

describe('docsGapCheck', () => {
  it('an almost empty repo: every page missing, new files under docs/', () => {
    const gap = docsGapCheck([{ path: 'README.md', text: README_SHORT }]);
    expect(gap.pages.map((p) => p.kind)).toEqual(DOCS_FILL_PAGES.map((p) => p.kind));
    const overview = gap.pages.find((p) => p.kind === 'overview')!;
    // README.md is about the overview but holds one line: thin; it is outside docs/, so a new page is written.
    expect(overview).toMatchObject({ status: 'thin', doc: { path: 'README.md', heading: null }, target: 'docs/overview.md', missing: ['a description in a few sentences'] });
    expect(gap.pages.filter((p) => p.kind !== 'overview').every((p) => p.status === 'missing')).toBe(true);
    expect(gap.pages.find((p) => p.kind === 'api')!.target).toBe('docs/api.md');
    expect(gap.pages.find((p) => p.kind === 'setup')!.target).toBe('docs/development.md');
    expect(gap.toWrite).toHaveLength(6);
    expect(gap.toWrite.length).toBeLessThanOrEqual(DOCS_FILL_MAX_PAGES);
  });

  it('covered by a doc or a section, thin with what it misses', () => {
    const gap = docsGapCheck([
      { path: 'README.md', text: `# Navy\n\n${LONG}\n\n## Getting started\n\n\`\`\`\npnpm install\npnpm dev\npnpm test\n\`\`\`\n\nRun the tests with pnpm test.\n` },
      { path: 'docs/architecture.md', text: `# Architecture\n\n${LONG} ${LONG} ${LONG}\n` },
      { path: 'docs/api.md', text: '# API\n\n- `GET /api/ships` lists ships\n- `POST /api/ships` adds one\n- `DELETE /api/ships/:id` removes one\n' },
      { path: 'CLAUDE.md', text: '# Glossary\n\n- **Ship** — a boat\n- **Port** — a place\n- **Crew** — people\n' },
    ]);
    const byKind = Object.fromEntries(gap.pages.map((p) => [p.kind, p]));
    expect(byKind.overview).toMatchObject({ status: 'covered', doc: { path: 'README.md' }, target: 'README.md' });
    expect(byKind.setup).toMatchObject({ status: 'covered', doc: { path: 'README.md', heading: 'Getting started' } });
    expect(byKind.api).toMatchObject({ status: 'covered', doc: { path: 'docs/api.md', heading: null } });
    // No diagram: thin, a section goes into the doc itself (it is under docs/).
    expect(byKind.architecture).toMatchObject({ status: 'thin', target: 'docs/architecture.md', missing: ['a diagram (mermaid)'] });
    // Instructions to agents are not reference docs.
    expect(byKind.glossary).toMatchObject({ status: 'missing', doc: null });
    expect(gap.toWrite.map((p) => p.kind)).toEqual(['architecture', 'data-model', 'glossary']);
  });

  it('a glossary section with three terms covers it; the showcase draft never counts', () => {
    const gap = docsGapCheck([
      { path: 'docs/guide.md', text: '# Guide\n\n## Terms\n\n- **Ship** — a boat\n- **Port**: a place\n- **Crew** — people\n' },
      { path: 'docs/showcase-draft.md', text: '# X\n\n## 3. How it is built\n\n```mermaid\ngraph TD\nA-->B\n```\n' + LONG + LONG + LONG },
    ]);
    expect(gap.pages.find((p) => p.kind === 'glossary')).toMatchObject({ status: 'covered', doc: { path: 'docs/guide.md', heading: 'Terms' } });
    expect(gap.pages.find((p) => p.kind === 'architecture')!.status).toBe('missing');
  });

  it('new names follow the docs/ layout and never take an existing file', () => {
    expect(docsPagePath('data-model', ['docs/SETUP.md', 'docs/DEPLOY.md'])).toBe('docs/DATA_MODEL.md');
    expect(docsPagePath('data-model', ['docs/getting_started.md'])).toBe('docs/data_model.md');
    expect(docsPagePath('data-model', ['docs/getting-started.md'])).toBe('docs/data-model.md');
    expect(docsPagePath('api', ['docs/api.md'])).toBe('docs/api-2.md');
    const gap = docsGapCheck([{ path: 'docs/SETUP.md', text: 'nothing' }, { path: 'docs/DEPLOY.md', text: 'x' }]);
    expect(gap.pages.find((p) => p.kind === 'data-model')!.target).toBe('docs/DATA_MODEL.md');
  });

  it('a test or e2e README is not the overview; a README under docs/ is not the setup page', () => {
    // Navy 02.12: "Overview: covered by apps/mobile/e2e/README.md", setup thin in docs/feature-tour/README.md.
    const gap = docsGapCheck([
      { path: 'README.md', text: README_SHORT },
      { path: 'apps/mobile/e2e/README.md', text: `# Mobile app\n\n${LONG} ${LONG}\n\n## Overview\n\n${LONG}\n\n## Running\n\n\`\`\`\npnpm e2e\n\`\`\`\n\nThe tests run on a simulator.\n` },
      { path: 'apps/web/fixtures/readme.md', text: `# About\n\n${LONG} ${LONG}\n` },
      { path: 'docs/feature-tour/README.md', text: '# Feature tour\n\n## Setup\n\nScreenshots of each screen.\n' },
    ]);
    const byKind = Object.fromEntries(gap.pages.map((p) => [p.kind, p]));
    expect(byKind.overview).toMatchObject({ status: 'thin', doc: { path: 'README.md' }, target: 'docs/overview.md' });
    expect(byKind.setup).toMatchObject({ status: 'missing', doc: null, target: 'docs/development.md' });
  });

  it('the overview is the root README or a page directly under docs/, never a nested app README', () => {
    const intro = `# Navy\n\n${LONG} ${LONG}\n`;
    expect(docsGapCheck([{ path: 'apps/web/README.md', text: intro }]).pages[0]).toMatchObject({ status: 'missing', doc: null });
    expect(docsGapCheck([{ path: 'docs/index.md', text: intro }]).pages[0]).toMatchObject({ status: 'covered', doc: { path: 'docs/index.md' } });
    expect(docsGapCheck([{ path: 'docs/overview.md', text: intro }]).pages[0]).toMatchObject({ status: 'covered', doc: { path: 'docs/overview.md' } });
  });

  it('a README about tests and setup only is not the overview', () => {
    const testsOnly = `# Navy\n\nRun these first.\n\n## Installation\n\n${LONG} ${LONG}\n\n## Running the tests\n\n${LONG}\n`;
    expect(docsGapCheck([{ path: 'README.md', text: testsOnly }]).pages[0]).toMatchObject({ status: 'missing', doc: null });
    expect(docsGapCheck([{ path: 'README.md', text: `# E2E tests\n\n${LONG} ${LONG}\n` }]).pages[0]).toMatchObject({ status: 'missing' });
    // A real intro before the setup sections: still the overview.
    expect(docsGapCheck([{ path: 'README.md', text: `# Navy\n\n${LONG} ${LONG}\n\n## Installation\n\nnpm i\n` }]).pages[0]).toMatchObject({ status: 'covered', doc: { path: 'README.md' } });
  });

  it('one gap line per page', () => {
    const gap = docsGapCheck([{ path: 'README.md', text: README_SHORT }, { path: 'docs/api.md', text: '# API\n\nSoon.' }]);
    const lines = gap.pages.map(docsGapLine);
    expect(lines[0]).toBe('- **Overview**: thin — `README.md` misses a description in a few sentences; write `docs/overview.md` (`README.md` is outside docs/ and is left as it is)');
    expect(lines[2]).toBe('- **API**: thin — `docs/api.md` misses the endpoints or functions listed; add a section to `docs/api.md`');
    expect(lines[5]).toBe('- **Glossary**: missing — write `docs/glossary.md`');
  });
});

describe('isReferenceDocCandidate', () => {
  it('skips agent instructions, history, vendored and CI files', () => {
    expect(isReferenceDocCandidate('docs/api.md')).toBe(true);
    expect(isReferenceDocCandidate('README.md')).toBe(true);
    expect(isReferenceDocCandidate('CLAUDE.md')).toBe(false);
    expect(isReferenceDocCandidate('AGENTS.md')).toBe(false);
    expect(isReferenceDocCandidate('CHANGELOG.md')).toBe(false);
    expect(isReferenceDocCandidate('node_modules/x/README.md')).toBe(false);
    expect(isReferenceDocCandidate('.github/pull_request_template.md')).toBe(false);
    expect(isReferenceDocCandidate('src/a.ts')).toBe(false);
  });
});

describe('addedSection', () => {
  it('a new file is all added', () => {
    expect(addedSection(null, '# API\n\nText.\n')).toBe('# API\n\nText.');
    expect(addedSection(null, '  \n')).toBeNull();
  });
  it('a section added to an existing doc, anywhere, keeping every line', () => {
    const base = '# Guide\n\nIntro.\n\n## Deploy\n\nShip it.\n';
    expect(addedSection(base, '# Guide\n\nIntro.\n\n## Deploy\n\nShip it.\n\n## Diagram\n\n```mermaid\nA-->B\n```\n')).toBe('## Diagram\n\n```mermaid\nA-->B\n```');
    expect(addedSection(base, '# Guide\n\nIntro.\n\n## Setup\n\nRun it.\n\n## Deploy\n\nShip it.\n')).toBe('## Setup\n\nRun it.');
  });
  it('a changed or removed line is a rewrite: null', () => {
    const base = '# Guide\n\nIntro.\n\n## Deploy\n\nShip it.\n';
    expect(addedSection(base, '# Guide\n\nBetter intro.\n\n## Deploy\n\nShip it.\n\n## New\n\nX\n')).toBeNull();
    expect(addedSection(base, '# Guide\n\n## Deploy\n\nShip it.\n')).toBeNull();
    expect(addedSection(base, base)).toBeNull();
  });
});

describe('citedFiles, sectionHeading, pageForPath', () => {
  it('back-ticked and linked paths the repo has', () => {
    const files = new Set(['src/server.ts', 'src/db/schema.ts']);
    expect(citedFiles('See `src/server.ts:12` and [schema](../src/db/schema.ts), not `src/gone.ts` or `npm test`.', files)).toEqual(['src/server.ts', 'src/db/schema.ts']);
  });
  it('the first heading, else the file name', () => {
    expect(sectionHeading('Intro\n\n## REST API\n\nx', 'docs/api.md')).toBe('REST API');
    expect(sectionHeading('no heading', 'docs/api.md')).toBe('api');
  });
  it('the gap page a path is', () => {
    const gap = docsGapCheck([]);
    expect(pageForPath(gap, 'docs/api.md')?.kind).toBe('api');
    expect(pageForPath(gap, 'docs/other.md')).toBeNull();
    expect(pageForPath(null, 'docs/api.md')).toBeNull();
  });
});

describe('docsFillPrIssues', () => {
  it('adds only: no deletes, renames, rewrites, or too many pages', () => {
    expect(docsFillPrIssues([{ path: 'docs/api.md', section: '# API' }])).toEqual([]);
    expect(docsFillPrIssues([])).toEqual(['the PR changes no file']);
    expect(docsFillPrIssues([{ path: 'docs/a.md', section: null }])).toEqual(['it rewrites existing text in docs/a.md — a fill only adds pages or sections']);
    expect(docsFillPrIssues([{ path: 'docs/a.md', section: null, removed: true }])).toEqual(['it deletes docs/a.md']);
    expect(docsFillPrIssues([{ path: 'docs/b.md', previousPath: 'docs/a.md', section: 'x' }])).toEqual(['it renames docs/a.md to docs/b.md']);
    const seven = Array.from({ length: 7 }, (_, i) => ({ path: `docs/p${i}.md`, section: 'x' }));
    expect(docsFillPrIssues(seven)).toEqual([`it writes 7 pages — a fill writes at most ${DOCS_FILL_MAX_PAGES}`]);
  });
});

describe('docChangeLabel for a fill', () => {
  it('says it was filled from the code', () => {
    expect(docChangeLabel({ path: 'docs/api.md', heading: 'API', created: true, askedByName: null, pr: { number: 3, url: 'u' }, source: 'fill' })).toBe('docs/api.md (new), filled from the code — PR #3');
  });
});
