/**
 * The showcase draft parser (core showcaseDraft.ts): the Navy draft
 * (danielhaas/navy-app PR #165) as it is, and the template's additions —
 * dive-in topics and live-block markers.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  buildShowcaseQuestionAsk,
  parseShowcaseDraft,
  parseShowcaseSources,
  showcaseQuestionAskId,
  showcaseQuestionAskMapId,
  ShowcaseDraftParseError,
} from '../showcaseDraft.js';
import { isDerivedAsk } from '../humanSteps.js';

const NAVY = readFileSync(new URL('./fixtures/navy-showcase-draft.md', import.meta.url), 'utf8');

describe('parseShowcaseDraft — the Navy draft', () => {
  const d = parseShowcaseDraft(NAVY);

  it('title, audience, six chapters in order, five open questions', () => {
    expect(d.title).toBe('Navy: a guided introduction');
    expect(d.audience).toBe('a new teammate or product manager');
    expect(d.chapters.map((c) => c.title)).toEqual([
      'What Navy is',
      'A season in the app',
      "The coach's side",
      "The paddler's side",
      'How it is built',
      'How we work on it and where it stands',
    ]);
    expect(d.openQuestions).toHaveLength(5);
    expect(d.openQuestions[0]).toMatch(/^\*\*Score formula\.\*\* `packages\/shared\/src\/scoring\.ts` defines/);
    expect(d.openQuestions[4]).toContain('Supporter and guest roles');
  });

  it('each chapter: its example out of the body, its sources out of "Where this lives", a reading time', () => {
    for (const c of d.chapters) {
      expect(c.example).toBeTruthy();
      expect(c.body).not.toContain('**Example.**');
      expect(c.body).not.toMatch(/Where this lives/);
      expect(c.sources.length).toBeGreaterThan(0);
      expect(c.readingMinutes).toBeGreaterThanOrEqual(1);
      expect(c.dives).toEqual([]);
    }
    expect(d.chapters[0].example).toMatch(/^The boat is a fixed shape in the code/);
    expect(d.chapters[0].sources).toEqual([
      { path: 'packages/shared/src/lineups.ts' },
      { path: 'packages/db/src/schema/' },
      { path: 'README.md' },
      { path: 'docs/feature-tour/README.md', section: 'Why Navy' },
    ]);
  });

  it('a bare file name sits in the directory of the path before it; a symbol is not a source', () => {
    const paths = d.chapters[1].sources.map((s) => s.path);
    expect(paths).toEqual(
      expect.arrayContaining(['apps/web/src/lib/recruits.ts', 'apps/web/src/lib/invites.ts', 'apps/web/src/lib/waiver.ts', 'apps/web/src/__tests__/recruits.test.ts']),
    );
    expect(d.chapters[2].sources.map((s) => s.path)).not.toContain('autofillLineup');
    expect(d.chapters[4].sources.map((s) => s.path)).toEqual(expect.arrayContaining(['deploy/navy-web.service', 'deploy/ingress.caddy']));
  });

  it('the Mermaid diagram stays in its chapter body, whole', () => {
    const built = d.chapters[4];
    expect(built.body).toMatch(/```mermaid\nflowchart LR[\s\S]*web --> teamsnap\n```/);
    expect(d.chapters.filter((c) => c.body.includes('```mermaid'))).toHaveLength(1);
  });

  it('the status list stays in the body', () => {
    expect(d.chapters[5].body).toContain('- **Live** at navy.njoerd.com');
  });
});

describe('parseShowcaseDraft — the template additions', () => {
  const md = [
    '# Shop: a guided introduction',
    '',
    '*Draft for a product manager. Written from the code on `main`.*',
    '',
    '## 1. What it is',
    '',
    'A shop.',
    '',
    '<!-- live: progress -->',
    '',
    '**Example.** `GET /api/cart` returns the cart.',
    '',
    'Where this lives: `src/cart.ts`, `checkout.ts`; tests `src/__tests__/cart.test.ts`',
    '',
    '### Dive: The cart',
    '- Kept per session.',
    '- Totals in cents.',
    'Sources: `src/cart.ts`, `money.ts`',
    '',
    '### Dive in: Checkout',
    '- One page.',
    '',
    '## Open questions',
    '',
    '- Is the coupon code still used?',
    '  It is read in one place.',
    '- Who owns refunds?',
  ].join('\n');

  it('dives come with their points and sources; a live marker stays in the body', () => {
    const d = parseShowcaseDraft(md);
    expect(d.audience).toBe('a product manager');
    const [c] = d.chapters;
    expect(c.body).toBe('A shop.\n\n<!-- live: progress -->');
    expect(c.example).toBe('`GET /api/cart` returns the cart.');
    expect(c.sources).toEqual([{ path: 'src/cart.ts' }, { path: 'src/checkout.ts' }, { path: 'src/__tests__/cart.test.ts' }]);
    expect(c.dives).toEqual([
      { title: 'The cart', body: '- Kept per session.\n- Totals in cents.', sources: [{ path: 'src/cart.ts' }, { path: 'src/money.ts' }] },
      { title: 'Checkout', body: '- One page.', sources: [] },
    ]);
    expect(d.openQuestions).toEqual(['Is the coupon code still used? It is read in one place.', 'Who owns refunds?']);
  });

  it('a dive heading with nothing under it is a suggested topic, not a dive (Showcase 7/12)', () => {
    const d = parseShowcaseDraft('## One\n\nText.\n\n### Dive: Written\n- a point\n\n### Dive: Not yet\n\n### Dive into: Also not yet\n');
    const [c] = d.chapters;
    expect(c.dives.map((x) => x.title)).toEqual(['Written']);
    expect(c.diveTopics).toEqual(['Not yet', 'Also not yet']);
  });

  it('a file without a chapter is refused', () => {
    expect(() => parseShowcaseDraft('# Title\n\nJust text.\n\n## Open questions\n\n1. Why?')).toThrow(ShowcaseDraftParseError);
  });

  it('a heading inside a code fence is not a chapter', () => {
    const d = parseShowcaseDraft('## One\n\n```md\n## Not a chapter\n```\n');
    expect(d.chapters.map((c) => c.title)).toEqual(['One']);
  });
});

describe('parseShowcaseSources', () => {
  it('keeps a section, drops duplicates and non-paths', () => {
    expect(parseShowcaseSources('Where this lives: `a/b.ts` (`fn`), `a/b.ts`; docs: `README.md` → "Setup"')).toEqual([
      { path: 'a/b.ts' },
      { path: 'README.md', section: 'Setup' },
    ]);
  });
});

describe('showcase question asks', () => {
  const mapId = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
  it('the id carries the map and a fingerprint of the question; it is a derived ask', () => {
    const id = showcaseQuestionAskId(mapId, 'Who owns refunds?');
    expect(showcaseQuestionAskMapId(id)).toBe(mapId);
    expect(showcaseQuestionAskId(mapId, 'Who owns refunds?')).toBe(id);
    expect(showcaseQuestionAskId(mapId, 'Another?')).not.toBe(id);
    expect(showcaseQuestionAskMapId(`deploy-probe-${mapId}`)).toBeNull();
    expect(isDerivedAsk({ id })).toBe(true);
  });

  it('the ask is titled by the question\'s bold label, to the given answerer', () => {
    const ask = buildShowcaseQuestionAsk({ id: mapId, name: 'Navy' }, '**Score formula.** Is it dropped?', 'Dan', { sourceCommit: 'abcdef1234' });
    expect(ask).toMatchObject({ title: 'Showcase draft: Score formula', answerer: 'Dan', map_id: mapId, hint: 'decision' });
    expect(ask.question).toContain("Navy's showcase draft, written from abcdef1");
  });
});
