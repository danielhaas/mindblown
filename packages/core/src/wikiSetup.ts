/**
 * The Wiki setup card (server services/wikiSetup.ts): what is still open
 * before a map's wiki is ready for readers, step by step, and the one
 * action that finishes each step. The same card for every map — a GitHub
 * App repo or a Gitea one, with or without a fleet — so rolling the wiki
 * out needs no hand work.
 *
 *   1. repo          — a repository is connected (GitHub App or Gitea): without one there is no wiki.
 *   2. ai            — the map's AI policy is not `none`; which model answers.
 *   3. docs          — the gap check (core docsFill.ts) finds every reference page covered.
 *   4. structure     — the wiki has topics and "Start here" pages; the AI proposes them, a person approves. Not on an archived map.
 *   5. tourDraft     — a tour (showcase) exists, drafted by the fleet ("Draft the tour").
 *   6. tourPublished — the tour is published; Publish is always the owner's click.
 *   7. docCheck      — the weekly docs check (`docDriftSweep`) is on.
 *   8. weeklyMail    — the weekly "what changed" mail (`weekly_digest`) is on.
 *   9. readers       — no reader-visible doc or tour chapter cites a file hidden from readers.
 *
 * Each step is `done`, `open` (with the action, or what is under way) or
 * `unavailable` (with why). The owner dismisses steps they do not want
 * (stored per map); the wiki is ready when every step not dismissed is done.
 *
 * `wikiSetupSteps` is pure: the server reads the state, this decides.
 */
import type { AiPolicy, ForgeKindName } from './types.js';
import type { DocsGap } from './docsFill.js';
import { WEEKDAY_NAMES } from './weeklyDigest.js';

export const WIKI_SETUP_STEPS = ['repo', 'ai', 'docs', 'structure', 'tourDraft', 'tourPublished', 'docCheck', 'weeklyMail', 'readers'] as const;
export type WikiSetupStepId = (typeof WIKI_SETUP_STEPS)[number];

export function isWikiSetupStepId(v: unknown): v is WikiSetupStepId {
  return typeof v === 'string' && (WIKI_SETUP_STEPS as readonly string[]).includes(v);
}

export type WikiSetupState = 'done' | 'open' | 'unavailable';

/**
 * What the step's button does — each one an existing action:
 *   connect-repo → the map's repository settings
 *   ai-policy    → Settings → AI policy
 *   fill-docs    → POST /api/maps/:id/showcase/docs-fill
 *   propose-structure → POST /api/maps/:id/wiki/topic-suggestion { structure: true }, then the review
 *   review-structure  → the review of the proposal that waits; nothing changes before "Approve" there
 *   draft-tour   → POST /api/maps/:id/showcase/draft
 *   import-tour  → POST /api/maps/:id/showcase/draft/import (the draft ticket is done, nothing was imported)
 *   open-tour    → the tour, for review; Publish stays the owner's click there
 *   doc-check    → update the map: docDriftSweep true
 *   weekly-mail  → PUT /api/maps/:id/weekly-digest { enabled, weekday }
 *   file-fix     → POST /api/maps/:id/wiki-setup/reader-fix
 */
export type WikiSetupAction = 'connect-repo' | 'ai-policy' | 'fill-docs' | 'propose-structure' | 'review-structure' | 'draft-tour' | 'import-tour' | 'open-tour' | 'doc-check' | 'weekly-mail' | 'file-fix';

export interface WikiSetupTicket {
  id: string;
  text: string;
  status: string | null;
}

export interface WikiSetupStep {
  id: WikiSetupStepId;
  label: string;
  state: WikiSetupState;
  /** What is the case now, in one line. */
  detail: string;
  /** unavailable: why it is not possible. */
  reason: string | null;
  /** The button that finishes it; null when there is none now (done, under way, not possible). */
  action: WikiSetupAction | null;
  /** A ticket working on it now (docs fill, tour draft, reader fix). */
  underWay: WikiSetupTicket | null;
  /** The owner does not want this step: it does not count against "Wiki ready". */
  dismissed: boolean;
}

/** A reader-visible text that names a file hidden from readers. */
export interface WikiCitationHit {
  kind: 'doc' | 'chapter' | 'dive';
  /** The doc's path, or the chapter / dive id. */
  id: string;
  /** The doc's path, or the chapter / dive title. */
  title: string;
  /** For a dive: its chapter's id. */
  chapterId?: string;
  /** The hidden paths it names, in its text or its "Where this lives" / sources. */
  paths: string[];
}

/** The `readers` step's read: what readers do not see, and who cites it anyway. */
export interface WikiReaderSummary {
  /** Files of the repo hidden from readers. */
  hiddenFiles: number;
  /** By rule or reason, most first. */
  byReason: Array<{ reason: string; count: number }>;
  /** What the scan read. */
  scanned: { docs: number; chapters: number; dives: number };
  /** Docs left out of the scan (too many or too large) — the result may miss some. */
  skippedDocs: number;
  hits: WikiCitationHit[];
}

export interface WikiSetupInput {
  repo: { owner: string; name: string; forgeKind: ForgeKindName | null; problem: string | null } | null;
  fleet: { name: string | null } | null;
  aiPolicy: AiPolicy;
  /** The model that answers on this map; null = none is configured for its policy. */
  aiModel: string | null;
  gap: DocsGap | null;
  /** The docs could not be read for the gap check. */
  gapError: string | null;
  docsFillTicket: WikiSetupTicket | null;
  /** How many topics, "Start here" pages and pages there are (null = not readable), and whether a proposal for what is missing waits. Null = not offered: the map is archived. */
  structure: { topics: number; startHere: number; pages: number | null; waits: boolean } | null;
  tour: { status: 'draft' | 'published' } | null;
  tourTicket: WikiSetupTicket | null;
  /**
   * The newest draft ticket that is done. With no tour, its PR merged but
   * the draft was never imported (a merge MindBlown did not hear of).
   */
  tourTicketDone: WikiSetupTicket | null;
  docDriftSweep: boolean;
  weekly: { enabled: boolean; weekday: number };
  readers: WikiReaderSummary | null;
  readersError: string | null;
  readerFixTicket: WikiSetupTicket | null;
  dismissed: readonly string[];
}

/** GET /api/maps/:id/wiki-setup */
export interface WikiSetupStatus {
  mapId: string;
  mapName: string;
  steps: WikiSetupStep[];
  /** Every step not dismissed is done. */
  ready: boolean;
  /** Steps done / steps wanted (not dismissed). */
  done: number;
  wanted: number;
  /** The first open or unavailable step not dismissed. */
  next: WikiSetupStepId | null;
  aiModel: string | null;
  weekly: { enabled: boolean; weekday: number };
  gap: DocsGap | null;
  readers: WikiReaderSummary | null;
}

/** The ticket tag of "File a fix" (the `readers` step). */
export const WIKI_READER_FIX_TAG = 'wiki-reader-fix';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const forge = (k: ForgeKindName | null) => (k === 'gitea' ? 'Gitea' : 'GitHub');

type Draft = Omit<WikiSetupStep, 'id' | 'label' | 'dismissed' | 'reason' | 'action' | 'underWay'> &
  Partial<Pick<WikiSetupStep, 'reason' | 'action' | 'underWay'>>;

const LABELS: Record<WikiSetupStepId, string> = {
  repo: 'Repository connected',
  ai: 'AI on for this map',
  docs: 'Docs filled',
  structure: 'Structure',
  tourDraft: 'Tour drafted',
  tourPublished: 'Tour published',
  docCheck: 'Weekly docs check on',
  weeklyMail: 'Weekly "what changed" mail on',
  readers: 'What readers see',
};

function repoStep(i: WikiSetupInput): Draft {
  if (!i.repo) return { state: 'open', detail: 'No repository connected — without a repo there is no wiki.', action: 'connect-repo' };
  const name = `${i.repo.owner}/${i.repo.name}`;
  if (i.repo.problem) return { state: 'open', detail: `${name} cannot be reached: ${i.repo.problem}`, action: 'connect-repo' };
  return { state: 'done', detail: `${name} on ${forge(i.repo.forgeKind)}.` };
}

function aiStep(i: WikiSetupInput): Draft {
  if (i.aiPolicy === 'none') return { state: 'open', detail: 'AI is off for this map: no Ask, no docs check, no doc or tour writing.', action: 'ai-policy' };
  if (!i.aiModel) {
    return {
      state: 'unavailable',
      detail: i.aiPolicy === 'local' ? 'This map allows only a local model.' : 'This map may use any model.',
      reason: i.aiPolicy === 'local' ? 'no local model is configured on this server' : 'no AI model is configured on this server',
    };
  }
  if (i.aiPolicy === 'local') return { state: 'done', detail: `Answers come from the local model ${i.aiModel} — slower answers, the code stays on your machines.` };
  return { state: 'done', detail: `Answers come from ${i.aiModel}.` };
}

function docsStep(i: WikiSetupInput): Draft {
  if (!i.repo) return { state: 'unavailable', detail: 'The docs are read from the repository.', reason: 'no repository' };
  if (i.gapError && !i.gap) return { state: 'open', detail: `The docs could not be read: ${i.gapError}` };
  const gap = i.gap!;
  if (gap.toWrite.length === 0) return { state: 'done', detail: `All ${gap.pages.length} reference pages are covered.` };
  const missing = `${gap.toWrite.map((p) => `${p.title} (${p.status})`).join(', ')}`;
  if (i.docsFillTicket) return { state: 'open', detail: `The fleet is writing: ${missing}.`, underWay: i.docsFillTicket };
  if (!i.fleet) return { state: 'unavailable', detail: `To write: ${missing}.`, reason: 'no fleet works this map — the fleet writes the docs from the code' };
  return { state: 'open', detail: `${plural(gap.toWrite.length, 'page')} to write: ${missing}.`, action: 'fill-docs' };
}

function structureStep(i: WikiSetupInput): Draft {
  if (!i.repo) return { state: 'unavailable', detail: 'Topics and "Start here" pages sort the repository\'s docs.', reason: 'no repository' };
  const { topics, startHere, pages, waits } = i.structure!;
  if (topics > 0 && startHere > 0) return { state: 'done', detail: `${plural(topics, 'topic')} and ${plural(startHere, '"Start here" page')}.` };
  const missing = topics > 0 ? 'Nothing is pinned under "Start here"' : startHere > 0 ? 'The wiki has no topics' : 'The wiki has no topics and nothing under "Start here"';
  if (waits) return { state: 'open', detail: `${missing}. A proposal waits for your review.`, action: 'review-structure' };
  if (pages === null) return { state: 'open', detail: `${missing}. The pages could not be read.` };
  if (pages === 0) return { state: 'unavailable', detail: `${missing}.`, reason: 'the wiki has no pages yet' };
  if (i.aiPolicy === 'none' || !i.aiModel) return { state: 'open', detail: `${missing}. Without AI, add topics under More > Edit topics and pin pages for the team by hand.` };
  return { state: 'open', detail: `${missing}. The AI proposes it, you approve it once.`, action: 'propose-structure' };
}

function tourDraftStep(i: WikiSetupInput): Draft {
  if (i.tour?.status === 'published') return { state: 'done', detail: 'The tour is published.' };
  if (i.tour) return { state: 'done', detail: 'Draft waiting for you.' };
  if (i.tourTicket) return { state: 'open', detail: 'The fleet is drafting the tour; it is imported when its PR merges.', underWay: i.tourTicket };
  if (i.tourTicketDone && i.repo) {
    return { state: 'open', detail: `PR merged but the draft was not imported (ticket “${i.tourTicketDone.text}” is done) — Import now.`, action: 'import-tour' };
  }
  if (!i.repo) return { state: 'unavailable', detail: 'The tour is drafted from the code.', reason: 'no repository' };
  if (!i.fleet) return { state: 'unavailable', detail: 'The tour is drafted from the code.', reason: 'no fleet works this map — the fleet drafts the tour' };
  return { state: 'open', detail: 'No tour yet: the fleet drafts a guided read-through from the code.', action: 'draft-tour' };
}

function tourPublishedStep(i: WikiSetupInput): Draft {
  if (i.tour?.status === 'published') return { state: 'done', detail: 'Readers see the tour.' };
  if (i.tour) return { state: 'open', detail: 'The draft waits for your review — Publish is your click, never automatic.', action: 'open-tour' };
  return { state: 'unavailable', detail: 'Readers see the tour once you publish it.', reason: 'no tour yet — draft it first' };
}

function docCheckStep(i: WikiSetupInput): Draft {
  if (!i.repo) return { state: 'unavailable', detail: 'Once a week the AI checks the docs against the code.', reason: 'no repository' };
  if (i.aiPolicy === 'none') return { state: 'unavailable', detail: 'Once a week the AI checks the docs against the code.', reason: 'AI is off for this map' };
  if (i.docDriftSweep) return { state: 'done', detail: 'Once a week the AI checks the docs against the code and files a ticket per stale doc.' };
  return { state: 'open', detail: 'Off: nobody notices when a doc stops matching the code.', action: 'doc-check' };
}

function weeklyStep(i: WikiSetupInput): Draft {
  const day = WEEKDAY_NAMES[i.weekly.weekday] ?? WEEKDAY_NAMES[5];
  if (i.weekly.enabled) return { state: 'done', detail: `Every member gets "what changed" on ${day}s.` };
  return { state: 'open', detail: `Off: members get no weekly "what changed" (would go out on ${day}s).`, action: 'weekly-mail' };
}

function readersStep(i: WikiSetupInput): Draft {
  if (!i.repo) return { state: 'unavailable', detail: 'Readers see the repository\'s docs.', reason: 'no repository' };
  if (!i.readers) return { state: 'open', detail: `Could not check what readers see: ${i.readersError ?? 'unknown error'}` };
  const r = i.readers;
  const hidden = r.hiddenFiles === 0 ? 'No file is hidden from readers' : `${plural(r.hiddenFiles, 'file')} hidden from readers`;
  if (r.hits.length === 0) return { state: 'done', detail: `${hidden}; no doc or tour chapter cites one.` };
  const cites = `${plural(r.hits.length, 'doc or tour section', 'docs or tour sections')} cite${r.hits.length === 1 ? 's' : ''} a hidden file`;
  if (i.readerFixTicket) return { state: 'open', detail: `${hidden}; ${cites} — the fleet is rewriting them.`, underWay: i.readerFixTicket };
  if (!i.fleet) return { state: 'open', detail: `${hidden}; ${cites}. Rewrite them by hand — no fleet works this map.` };
  return { state: 'open', detail: `${hidden}; ${cites}.`, action: 'file-fix' };
}

const RULES: Record<WikiSetupStepId, (i: WikiSetupInput) => Draft> = {
  repo: repoStep,
  ai: aiStep,
  docs: docsStep,
  structure: structureStep,
  tourDraft: tourDraftStep,
  tourPublished: tourPublishedStep,
  docCheck: docCheckStep,
  weeklyMail: weeklyStep,
  readers: readersStep,
};

/** The steps of the card, in order, and whether the wiki is ready. */
export function wikiSetupSteps(input: WikiSetupInput): Pick<WikiSetupStatus, 'steps' | 'ready' | 'done' | 'wanted' | 'next'> {
  const steps: WikiSetupStep[] = WIKI_SETUP_STEPS.filter((id) => id !== 'structure' || input.structure !== null).map((id) => {
    const d = RULES[id](input);
    return {
      id,
      label: LABELS[id],
      state: d.state,
      detail: d.detail,
      reason: d.reason ?? null,
      action: d.state === 'done' ? null : (d.action ?? null),
      underWay: d.underWay ?? null,
      dismissed: input.dismissed.includes(id),
    };
  });
  const wanted = steps.filter((s) => !s.dismissed);
  const done = wanted.filter((s) => s.state === 'done').length;
  return {
    steps,
    ready: done === wanted.length,
    done,
    wanted: wanted.length,
    next: wanted.find((s) => s.state !== 'done')?.id ?? null,
  };
}

/** Validate a dismissed-steps list a person sends. */
export function checkWikiSetupDismissed(input: unknown): { value: WikiSetupStepId[] } | { error: string } {
  if (!Array.isArray(input)) return { error: 'dismissed must be a list of step ids' };
  const out: WikiSetupStepId[] = [];
  for (const s of input) {
    if (!isWikiSetupStepId(s)) return { error: `unknown step: ${String(s)} (one of ${WIKI_SETUP_STEPS.join(', ')})` };
    if (!out.includes(s)) out.push(s);
  }
  return { value: out };
}

/** A stored list as the rules read it: anything unknown is dropped. */
export function readWikiSetupDismissed(stored: unknown): WikiSetupStepId[] {
  return Array.isArray(stored) ? [...new Set(stored.filter(isWikiSetupStepId))] : [];
}

/**
 * What a person invited now would miss (#812): the steps a reader's first
 * visit depends on — a repo, docs to read, a published tour — that are not
 * done and not dismissed. The invite form warns with these; it never blocks.
 */
export const WIKI_INVITE_STEPS: readonly WikiSetupStepId[] = ['repo', 'docs', 'tourPublished'];

export function wikiInviteGaps(status: Pick<WikiSetupStatus, 'steps'>): WikiSetupStep[] {
  return status.steps.filter((s) => WIKI_INVITE_STEPS.includes(s.id) && !s.dismissed && s.state !== 'done');
}
