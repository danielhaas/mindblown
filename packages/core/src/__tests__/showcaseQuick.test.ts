import { describe, it, expect } from 'vitest';
import {
  assembleQuickShowcase,
  parseShowcaseDraft,
  pickReadme,
  quickDocSummary,
  quickShowcaseAnswer,
  quickShowcaseBranches,
  quickShowcasePrompt,
  quickShowcaseReplaceNote,
  QUICK_SHOWCASE_SYSTEM_PROMPT,
  readmeOpening,
  showcaseEditedChapters,
  splitLiveMarkers,
  SHOWCASE_DRAFT_TAG,
  type QuickShowcaseInput,
} from '../index.js';

const README = `<p align="center"><img src="logo.png"></p>

# Navy

[![CI](https://x/badge.svg)](https://x)

Navy plans a sailing club's season: crews, boats and races.
Coaches use it on the dock.

## Install

pnpm install
`;

const node = (id: string, parentId: string | null, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  parentId,
  text,
  description: null as string | null,
  tags: [] as string[],
  deletedAt: null as string | null,
  childrenIds: [] as string[],
  ...extra,
});

describe('readmeOpening', () => {
  it('takes the text after the title up to the next heading, without badges, logos or HTML', () => {
    expect(readmeOpening(README)).toBe("Navy plans a sailing club's season: crews, boats and races.\nCoaches use it on the dock.");
  });

  it('a README with no title starts at its first prose; one with only headings has none', () => {
    expect(readmeOpening('Just a tool.\n\n## Usage\nrun it')).toBe('Just a tool.');
    expect(readmeOpening('# Title\n\n## Usage\n')).toBeNull();
    expect(readmeOpening('')).toBeNull();
  });

  it('a setext title counts as a heading', () => {
    expect(readmeOpening('Navy\n====\n\nPlans seasons.\n\nUsage\n-----\nx')).toBe('Plans seasons.');
  });
});

describe('quickDocSummary / pickReadme', () => {
  it('a doc is its first heading and first line of prose; without a heading, its file name', () => {
    expect(quickDocSummary('docs/arch.md', '# Architecture\n\n![d](x.png)\n\nThree packages talk over REST.\nMore.')).toEqual({
      title: 'Architecture',
      firstLine: 'Three packages talk over REST.',
    });
    expect(quickDocSummary('docs/notes.md', '')).toEqual({ title: 'notes', firstLine: null });
  });

  it('the root README first, then the shallowest', () => {
    expect(pickReadme(['docs/README.md', 'README.md', 'a.md'])).toBe('README.md');
    expect(pickReadme(['packages/x/README.md', 'docs/readme.md'])).toBe('docs/readme.md');
    expect(pickReadme(['a.md'])).toBeNull();
  });
});

describe('quickShowcaseBranches', () => {
  it("the root's children that hold children, in the root's order — inbox, parked, deleted and the draft ticket left out", () => {
    const nodes = [
      node('r', null, 'Navy', { childrenIds: ['b', 'a', 'inbox', 'p', 'leaf', 'draft', 'gone'] }),
      node('a', 'r', 'Crews', { description: '<p>Who sails <b>what</b>.</p>', childrenIds: ['a2', 'a1'] }),
      node('a1', 'a', 'Crew list'),
      node('a2', 'a', 'Crew swap'),
      node('b', 'r', 'Races'),
      node('b1', 'b', 'Start list'),
      node('inbox', 'r', 'Issue inbox'),
      node('i1', 'inbox', 'Bug'),
      node('p', 'r', 'Later', { parked: true }),
      node('p1', 'p', 'Someday'),
      node('leaf', 'r', 'A loose ticket'),
      node('draft', 'r', 'Showcase draft', { tags: [SHOWCASE_DRAFT_TAG] }),
      node('d1', 'draft', 'x'),
      node('gone', 'r', 'Deleted', { deletedAt: '2026-01-01' }),
      node('g1', 'gone', 'y'),
    ];
    expect(quickShowcaseBranches(nodes, 'r', 'inbox')).toEqual([
      { title: 'Races', description: null, children: ['Start list'] },
      { title: 'Crews', description: 'Who sails what.', children: ['Crew swap', 'Crew list'] },
    ]);
    expect(quickShowcaseBranches(nodes, null, null)).toEqual([]);
  });
});

const INPUT: QuickShowcaseInput = {
  mapName: 'Navy',
  mapDescription: 'The club app.',
  readme: { path: 'README.md', text: README },
  docs: [
    { path: 'README.md', title: 'Navy', firstLine: 'Navy plans …', url: 'https://forge/navy/blob/main/README.md' },
    { path: 'docs/arch.md', title: 'Architecture', firstLine: null, url: null },
    { path: 'docs/showcase-draft.md', title: 'Draft', firstLine: null, url: null },
  ],
  branches: [
    { title: 'Crews', description: 'Who sails what.', children: ['Crew list', 'Crew swap'] },
    { title: 'Races', description: null, children: [] },
  ],
};

describe('assembleQuickShowcase (no AI)', () => {
  it('"What it is" from the README, one chapter per branch with live markers, the docs last', () => {
    const d = assembleQuickShowcase(INPUT);
    expect(d.chapters.map((c) => c.title)).toEqual(['What it is', 'Crews', 'Races', 'Read more']);
    const [what, crews, races, docs] = d.chapters;
    expect(what.body).toContain("Navy plans a sailing club's season");
    expect(what.body).toContain('organised in 2 areas: Crews, Races');
    expect(what.sources).toEqual([{ path: 'README.md' }]);
    expect(crews.body).toContain('Who sails what.');
    expect(crews.body).toContain('What it holds: Crew list, Crew swap.');
    expect(splitLiveMarkers(crews.body).filter((p) => p.type === 'live').map((p) => (p as { kind: string }).kind)).toEqual(['status', 'open-by-area']);
    expect(races.body).toContain('No description on the map for Races yet.');
    expect(docs.body).toContain('[Navy](https://forge/navy/blob/main/README.md) — `README.md`: Navy plans …');
    expect(docs.body).toContain('**Architecture** — `docs/arch.md`');
    expect(docs.body).not.toContain('showcase-draft');
    expect(docs.sources).toEqual([{ path: 'README.md' }, { path: 'docs/arch.md' }]);
    for (const c of d.chapters) expect(c.readingMinutes).toBeGreaterThanOrEqual(1);
  });

  it('no repo: the map only — its description, the branches, no docs chapter', () => {
    const d = assembleQuickShowcase({ ...INPUT, readme: null, docs: null });
    expect(d.chapters.map((c) => c.title)).toEqual(['What it is', 'Crews', 'Races']);
    expect(d.chapters[0].body).toContain('The club app.');
    expect(d.chapters[0].sources).toEqual([]);
  });

  it('an empty map still gets a chapter', () => {
    const d = assembleQuickShowcase({ mapName: 'X', mapDescription: null, readme: null, docs: null, branches: [] });
    expect(d.chapters).toHaveLength(1);
    expect(d.chapters[0].body).toContain('no README opening or map description yet');
  });
});

describe('the AI version', () => {
  it('the prompt carries the README, the docs and the top two levels', () => {
    const p = quickShowcasePrompt(INPUT);
    expect(p).toContain("Navy plans a sailing club's season");
    expect(p).toContain('- `docs/arch.md` — Architecture');
    expect(p).not.toContain('showcase-draft.md');
    expect(p).toContain('- Crews — Who sails what.\n  Crew list; Crew swap');
  });

  it('asks for short chapters that link a doc rather than repeat it, in the line the tour shows as "Read more in the wiki"', () => {
    expect(QUICK_SHOWCASE_SYSTEM_PROMPT).toContain('keep it short');
    expect(QUICK_SHOWCASE_SYSTEM_PROMPT).toContain('link it instead of repeating it');
    const d = parseShowcaseDraft('## 1. How it is built\nThe parts, in short.\n\nWhere this lives: docs: `docs/architecture.md`');
    expect(d.chapters[0].sources).toEqual([{ path: 'docs/architecture.md' }]);
    expect(d.chapters[0].body).toBe('The parts, in short.');
  });

  it('a fenced answer is unwrapped and parses as a draft', () => {
    const answer = '```markdown\n# Navy: a quick introduction\n\n## 1. What it is\nA club app.\n\n:::live status\n\n## 2. Crews\nWho sails.\n```';
    const d = parseShowcaseDraft(quickShowcaseAnswer(answer));
    expect(d.chapters.map((c) => c.title)).toEqual(['What it is', 'Crews']);
    expect(quickShowcaseAnswer('plain')).toBe('plain');
  });
});

describe('what the import replaces', () => {
  const at = (created: string, updated: string) => ({ createdAt: created, updatedAt: updated });
  const T = '2026-12-02T10:00:00.000Z';
  const LATER = '2026-12-02T11:00:00.000Z';

  it('counts the chapters the owner edited', () => {
    expect(showcaseEditedChapters([at(T, T), at(T, LATER), at(T, '2026-12-02T10:00:00.400Z')])).toBe(1);
  });

  it('says what the import replaces: nothing for a full showcase, the edits for an edited quick one, never a published one', () => {
    expect(quickShowcaseReplaceNote({ quick: false, status: 'draft' }, [])).toBeNull();
    expect(quickShowcaseReplaceNote({ quick: true, status: 'draft' }, [at(T, T)])).toBe('The fleet’s full draft replaces it when it is imported.');
    expect(quickShowcaseReplaceNote({ quick: true, status: 'draft' }, [at(T, T), at(T, LATER)])).toContain('all 2 chapters, your edits to 1 chapter included');
    expect(quickShowcaseReplaceNote({ quick: true, status: 'published' }, [at(T, LATER)])).toContain('never replaces a published showcase');
  });
});
