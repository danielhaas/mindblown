/**
 * Showcase: a map's guided read-through of what was built. At most one per
 * map, written from one commit of the map's repo: chapters in order, each
 * with optional deeper "dive" topics, and the reader suggestions the owner
 * decides on (a dive to keep, a text fix).
 *
 * Who sees and writes what (the REST routes and services/showcase.ts):
 *   - view: read the showcase, its chapters and the published dives; say
 *     "This is wrong" (a change ticket or a text fix — showcaseWrong.ts);
 *   - edit: build a private dive (only its creator sees it), ask to keep it,
 *     propose a text fix;
 *   - admin: publish, edit chapters, decide suggestions.
 */

import type { ShowcaseChangeRequest } from './showcaseWrong.js';

export type ShowcaseStatus = 'draft' | 'published';
export type ShowcaseChapterStatus = 'draft' | 'published';
/**
 * published — part of the showcase, everyone sees it;
 * private — built for one reader, only they see it;
 * suggested — that reader asked to keep it, it waits for the owner;
 * rejected — the owner said no; back to only its creator.
 */
export type ShowcaseDiveState = 'published' | 'private' | 'suggested' | 'rejected';
export type ShowcaseSuggestionKind = 'keep-dive' | 'text-fix';
export type ShowcaseSuggestionStatus = 'pending' | 'approved' | 'rejected';

export const SHOWCASE_STATUSES: readonly ShowcaseStatus[] = ['draft', 'published'];
export const SHOWCASE_CHAPTER_STATUSES: readonly ShowcaseChapterStatus[] = ['draft', 'published'];
export const SHOWCASE_DIVE_STATES: readonly ShowcaseDiveState[] = ['published', 'private', 'suggested', 'rejected'];
export const SHOWCASE_SUGGESTION_KINDS: readonly ShowcaseSuggestionKind[] = ['keep-dive', 'text-fix'];
export const SHOWCASE_SUGGESTION_STATUSES: readonly ShowcaseSuggestionStatus[] = ['pending', 'approved', 'rejected'];

/** A reading audience the showcase offers ("teammate", "product manager") and the chapters it suggests, by index. */
export interface ShowcaseAudience {
  id: string;
  label: string;
  suggestedPath: number[];
}

/** Where a chapter's or dive's claims come from: a repo path, optionally a doc section or a test name. */
export interface ShowcaseSource {
  path: string;
  section?: string | null;
  test?: string | null;
  /** No longer set: a source hidden from readers is left out of what a reader gets (services/showcase readerRedactor). Kept for stored data. */
  internal?: boolean;
}

export interface Showcase {
  id: string;
  mapId: string;
  status: ShowcaseStatus;
  audiences: ShowcaseAudience[];
  /** The commit the showcase was written from; null = not recorded. */
  sourceCommit: string | null;
  /** The draft's open questions (core showcaseDraft.ts); each is an ask to the map owner. */
  openQuestions: string[];
  /**
   * The quick version (Showcase 13, core showcaseQuick.ts): written from the
   * README, docs and map, not from the code. The fleet's draft replaces it.
   */
  quick: boolean;
  /** When a merge was last compared with the sections' sources (Showcase 10/12); null = never. */
  freshnessCheckedAt: string | null;
  /** The merge commit last compared — a webhook replay of it changes nothing. */
  freshnessMerge: string | null;
  publishedBy: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShowcaseChapter {
  id: string;
  showcaseId: string;
  /** 0-based reading order. */
  position: number;
  title: string;
  readingMinutes: number;
  /** Markdown; may hold one ```mermaid block and live-block markers. */
  body: string;
  example: string | null;
  sources: ShowcaseSource[];
  status: ShowcaseChapterStatus;
  /** The commit this chapter was last confirmed against; null = the showcase's sourceCommit. */
  sourceCommit: string | null;
  /** Set when a merge touched its sources: "may be out of date" (Showcase 10/12). */
  stale: ShowcaseStaleFlag | null;
  /**
   * Dive topics suggested for this chapter that nobody wrote yet (a draft's
   * `### Dive:` heading without points). A reader opening one has it built
   * for them (Showcase 7/12); the reader sees it as "New" until then.
   */
  diveTopics: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ShowcaseDive {
  id: string;
  chapterId: string;
  title: string;
  body: string;
  sources: ShowcaseSource[];
  state: ShowcaseDiveState;
  createdBy: string | null;
  /** How often readers opened it (POST …/dives/:id/opened) — the owner promotes popular private ones. */
  opens: number;
  /** The commit this dive was last confirmed against; null = the showcase's sourceCommit. */
  sourceCommit: string | null;
  /** Set when a merge touched its sources (published dives only). */
  stale: ShowcaseStaleFlag | null;
  /**
   * The dive this one is a reader's copy of: another reader built the same
   * topic first, so it was reused, not built again (Showcase 7/12). Opening
   * the copy counts on the original too. null = built for its reader.
   */
  reusedFrom: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShowcaseSuggestion {
  id: string;
  showcaseId: string;
  kind: ShowcaseSuggestionKind;
  /** The chapter a text fix is about (a keep-dive: the dive's chapter). */
  chapterId: string | null;
  /** 0-based paragraph of the chapter body (showcaseParagraphs); null = the whole chapter. */
  paragraph: number | null;
  /** The dive a keep-dive is about; on a text fix: the dive whose body it rewrites (the re-check's rewrite). */
  diveId: string | null;
  /** The proposed text (a text fix); null for a keep-dive. */
  text: string | null;
  suggestedBy: string | null;
  status: ShowcaseSuggestionStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface ShowcaseChapterView extends ShowcaseChapter {
  /** The dives this reader may see (see canSeeDive). */
  dives: ShowcaseDive[];
}

/** GET /api/maps/:id/showcase. `showcase` null = the map has none yet. */
export interface ShowcaseView {
  showcase: Showcase | null;
  chapters: ShowcaseChapterView[];
  /** Open "This is wrong" change tickets (Showcase 8/12), shown on their paragraph to every reader. */
  changeRequests?: ShowcaseChangeRequest[];
}

/** Fields of a chapter a write may set; every one optional on an update. */
export interface ShowcaseChapterInput {
  title?: string;
  position?: number;
  readingMinutes?: number;
  body?: string;
  example?: string | null;
  sources?: ShowcaseSource[];
  status?: ShowcaseChapterStatus;
  diveTopics?: string[];
}

export interface ShowcaseDiveInput {
  title: string;
  body: string;
  sources?: ShowcaseSource[];
}

export type ShowcaseSuggestionInput =
  | { kind: 'keep-dive'; diveId: string }
  | { kind: 'text-fix'; chapterId: string; paragraph?: number | null; text: string };

/**
 * The owner's decision on a suggestion (POST …/suggestions/:id/decision).
 * Approve with edits: a text fix's `text`, a kept dive's `title` / `body`
 * replace what the reader proposed before it goes live.
 */
export interface ShowcaseDecisionInput {
  decision: 'approve' | 'reject';
  text?: string;
  title?: string;
  body?: string;
}

/** A pending suggestion with what it changes, for the owner's review. */
export interface ShowcaseReviewItem {
  suggestion: ShowcaseSuggestion;
  chapterTitle: string | null;
  /** The text a text fix replaces: the paragraph, or the whole body; null when it is gone. */
  current: string | null;
  /** The dive a keep-dive would publish (a dive rewrite: the dive it rewrites). */
  dive: ShowcaseDive | null;
  /** The re-check's flag, when this suggestion is its rewrite (Showcase 10/12): which merge, why. */
  stale: ShowcaseStaleFlag | null;
}

/** A private dive (any reader's) and how often it was opened — the owner may promote it. */
export interface ShowcaseReviewDive extends ShowcaseDive {
  chapterTitle: string;
}

/** GET /api/maps/:id/showcase/review (admin). */
export interface ShowcaseReview {
  pending: ShowcaseReviewItem[];
  /** Private and suggested dives, most opened first. */
  dives: ShowcaseReviewDive[];
}

/** One line naming a suggestion, for the Review list, waiting_on_humans and the daily mail. */
export function showcaseSuggestionLabel(
  s: Pick<ShowcaseSuggestion, 'kind' | 'paragraph'>,
  chapterTitle: string | null,
  diveTitle: string | null,
): string {
  const chapter = chapterTitle ? `“${chapterTitle}”` : 'a chapter';
  if (s.kind === 'keep-dive') return `Keep the dive “${diveTitle ?? 'untitled'}” in ${chapter}`;
  if (s.kind === 'text-fix' && diveTitle) return `Rewrite of the dive “${diveTitle}” in ${chapter}`;
  if (s.kind === 'text-fix') return s.paragraph == null ? `Rewrite of ${chapter}` : `Text fix in ${chapter}, paragraph ${s.paragraph + 1}`;
  return `Suggestion on ${chapter}`;
}

/** Why this decision is not acceptable, or null. Edits only with approve, and only the ones that fit the kind. */
export function validateShowcaseDecisionInput(input: unknown, kind: ShowcaseSuggestionKind): string | null {
  if (!isObject(input)) return 'a decision is an object';
  if (input.decision !== 'approve' && input.decision !== 'reject') return 'decision is approve or reject';
  const edits = (['text', 'title', 'body'] as const).filter((k) => input[k] !== undefined);
  if (edits.length === 0) return null;
  if (input.decision !== 'approve') return 'edits come only with approve';
  if (kind === 'text-fix') {
    if (edits.some((k) => k !== 'text')) return 'a text fix takes only text';
    if (typeof input.text !== 'string' || !input.text.trim()) return 'text must not be empty';
    if (input.text.length > MAX_BODY) return `text is at most ${MAX_BODY} characters`;
    return null;
  }
  if (edits.includes('text')) return 'a kept dive takes title and body, not text';
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || !input.title.trim()) return 'title must not be empty';
    if (input.title.length > MAX_TITLE) return `title is at most ${MAX_TITLE} characters`;
  }
  if (input.body !== undefined) {
    if (typeof input.body !== 'string' || !input.body.trim()) return 'body must not be empty';
    if (input.body.length > MAX_BODY) return `body is at most ${MAX_BODY} characters`;
  }
  return null;
}

export interface ShowcaseSettingsInput {
  status?: ShowcaseStatus;
  audiences?: ShowcaseAudience[];
  sourceCommit?: string | null;
}

/** May this reader see this dive? Published: everyone. Suggested: its creator and the map's admins. Else: its creator. */
export function canSeeDive(dive: Pick<ShowcaseDive, 'state' | 'createdBy'>, userId: string | null, isAdmin: boolean): boolean {
  if (dive.state === 'published') return true;
  if (userId != null && dive.createdBy === userId) return true;
  return dive.state === 'suggested' && isAdmin;
}

/** A chapter body's paragraphs: the blocks between blank lines, trimmed, empty ones dropped. */
export function showcaseParagraphs(body: string): string[] {
  return body
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** The body with paragraph `index` replaced by `text`; null when there is no such paragraph. */
export function replaceShowcaseParagraph(body: string, index: number, text: string): string | null {
  const paragraphs = showcaseParagraphs(body);
  if (!Number.isInteger(index) || index < 0 || index >= paragraphs.length) return null;
  paragraphs[index] = text.trim();
  return paragraphs.join('\n\n');
}

const MAX_TITLE = 200;
const MAX_BODY = 100_000;
const MAX_SOURCES = 50;
const MAX_DIVE_TOPICS = 20;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why these sources are not acceptable, or null. */
export function validateShowcaseSources(sources: unknown): string | null {
  if (!Array.isArray(sources)) return 'sources must be a list';
  if (sources.length > MAX_SOURCES) return `at most ${MAX_SOURCES} sources`;
  for (const s of sources) {
    if (!isObject(s) || typeof s.path !== 'string' || !s.path.trim()) return 'each source needs a repo path';
    if (s.section != null && typeof s.section !== 'string') return 'a source section must be text';
    if (s.test != null && typeof s.test !== 'string') return 'a source test name must be text';
  }
  return null;
}

/** Why these audiences are not acceptable, or null. */
export function validateShowcaseAudiences(audiences: unknown): string | null {
  if (!Array.isArray(audiences)) return 'audiences must be a list';
  const ids = new Set<string>();
  for (const a of audiences) {
    if (!isObject(a) || typeof a.id !== 'string' || !a.id.trim()) return 'each audience needs an id';
    if (typeof a.label !== 'string' || !a.label.trim()) return 'each audience needs a label';
    if (!Array.isArray(a.suggestedPath) || !a.suggestedPath.every((i) => Number.isInteger(i) && (i as number) >= 0)) {
      return 'an audience suggestedPath is a list of chapter indexes';
    }
    if (ids.has(a.id)) return `audience id ${a.id} is used twice`;
    ids.add(a.id);
  }
  return null;
}

/** Why this chapter input is not acceptable, or null. `creating` = title and body are required. */
export function validateShowcaseChapterInput(input: unknown, creating: boolean): string | null {
  if (!isObject(input)) return 'a chapter is an object';
  const { title, position, readingMinutes, body, example, sources, status, diveTopics } = input;
  if (creating || title !== undefined) {
    if (typeof title !== 'string' || !title.trim()) return 'title is required';
    if (title.length > MAX_TITLE) return `title is at most ${MAX_TITLE} characters`;
  }
  if (creating || body !== undefined) {
    if (typeof body !== 'string') return 'body is required (markdown)';
    if (body.length > MAX_BODY) return `body is at most ${MAX_BODY} characters`;
  }
  if (position !== undefined && (!Number.isInteger(position) || (position as number) < 0)) return 'position is a whole number from 0';
  if (readingMinutes !== undefined && (typeof readingMinutes !== 'number' || !Number.isFinite(readingMinutes) || readingMinutes < 0)) {
    return 'readingMinutes is a number from 0';
  }
  if (example !== undefined && example !== null && typeof example !== 'string') return 'example must be text';
  if (sources !== undefined) {
    const err = validateShowcaseSources(sources);
    if (err) return err;
  }
  if (status !== undefined && !SHOWCASE_CHAPTER_STATUSES.includes(status as ShowcaseChapterStatus)) {
    return `status is one of ${SHOWCASE_CHAPTER_STATUSES.join(', ')}`;
  }
  if (diveTopics !== undefined) {
    if (!Array.isArray(diveTopics)) return 'diveTopics must be a list';
    if (diveTopics.length > MAX_DIVE_TOPICS) return `at most ${MAX_DIVE_TOPICS} dive topics`;
    for (const t of diveTopics) {
      if (typeof t !== 'string' || !t.trim()) return 'each dive topic is a title';
      if (t.length > MAX_TITLE) return `a dive topic is at most ${MAX_TITLE} characters`;
    }
  }
  return null;
}

// ── Dive in (Showcase 7/12) ─────────────────────────────────────

/**
 * A dive topic's title as it is matched: two readers asking the same
 * topic on the same chapter get the one dive (built once, reused).
 * Case, accents, punctuation, spacing and a leading "dive into" do not count.
 */
export function normaliseDiveTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^dive (?:in(?:to)? )?(?:on |about )?/, '')
    .trim();
}

/** Why this "dive into …" topic is not acceptable, or null. */
export function validateDiveTopic(title: unknown): string | null {
  if (typeof title !== 'string' || !title.trim()) return 'title is required';
  if (title.length > MAX_TITLE) return `title is at most ${MAX_TITLE} characters`;
  if (!normaliseDiveTitle(title)) return 'title needs a word';
  return null;
}

/** POST …/chapters/:chapterId/dives/open: the dive this reader gets for a topic, or null = build it. */
export interface ShowcaseDiveOpenResult {
  dive: ShowcaseDive | null;
  /** How the dive came: already in the showcase, the reader's own, or another reader's reused. */
  via: 'published' | 'own' | 'reused' | null;
}

/** How a topic under "Dive in more" shows to its reader. */
export type DiveTopicMark = 'in-showcase' | 'new' | 'yours' | 'suggested' | 'not-kept';

export interface DiveTopicItem {
  title: string;
  mark: DiveTopicMark;
  /** The dive behind it; null = a "New" topic nobody built for this reader yet. */
  dive: ShowcaseDive | null;
}

const OWN_MARK: Record<ShowcaseDiveState, DiveTopicMark> = {
  published: 'in-showcase',
  private: 'yours',
  suggested: 'suggested',
  rejected: 'not-kept',
};

/**
 * The "Dive in more" list under a chapter, for this reader: the published
 * dives ("In the showcase"), the chapter's suggested topics — "New" until
 * this reader built one, then their dive — and the reader's own other
 * dives. One entry per topic (normaliseDiveTitle); another reader's dive
 * never shows (an admin's view holds suggested ones — not here).
 */
export function diveTopicItems(chapter: Pick<ShowcaseChapterView, 'dives' | 'diveTopics'>, userId: string | null): DiveTopicItem[] {
  const out: DiveTopicItem[] = [];
  const seen = new Set<string>();
  const add = (title: string, mark: DiveTopicMark, dive: ShowcaseDive | null) => {
    const key = normaliseDiveTitle(title);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ title, mark, dive });
  };
  const own = chapter.dives.filter((d) => d.state !== 'published' && userId != null && d.createdBy === userId);
  for (const d of chapter.dives) if (d.state === 'published') add(d.title, 'in-showcase', d);
  for (const t of chapter.diveTopics ?? []) {
    const mine = own.find((d) => normaliseDiveTitle(d.title) === normaliseDiveTitle(t));
    add(mine?.title ?? t, mine ? OWN_MARK[mine.state] : 'new', mine ?? null);
  }
  for (const d of own) add(d.title, OWN_MARK[d.state], d);
  return out;
}

/** The example under the "Or dive into …" box: one question about this chapter. */
export function diveExampleQuestion(chapter: Pick<ShowcaseChapter, 'title' | 'sources'>): string {
  const file = chapter.sources.find((s) => /\.[A-Za-z0-9]+$/.test(s.path))?.path;
  return file ? `What does ${file.split('/').pop()} do, step by step?` : `How does “${chapter.title}” work under the hood?`;
}

/** Why this dive input is not acceptable, or null. */
export function validateShowcaseDiveInput(input: unknown): string | null {
  if (!isObject(input)) return 'a dive is an object';
  if (typeof input.title !== 'string' || !input.title.trim()) return 'title is required';
  if (input.title.length > MAX_TITLE) return `title is at most ${MAX_TITLE} characters`;
  if (typeof input.body !== 'string' || !input.body.trim()) return 'body is required (markdown)';
  if (input.body.length > MAX_BODY) return `body is at most ${MAX_BODY} characters`;
  if (input.sources !== undefined) return validateShowcaseSources(input.sources);
  return null;
}

/** Why this suggestion input is not acceptable, or null. */
export function validateShowcaseSuggestionInput(input: unknown): string | null {
  if (!isObject(input)) return 'a suggestion is an object';
  if (input.kind === 'keep-dive') {
    return typeof input.diveId === 'string' && input.diveId ? null : 'diveId is required';
  }
  if (input.kind === 'text-fix') {
    if (typeof input.chapterId !== 'string' || !input.chapterId) return 'chapterId is required';
    if (input.paragraph != null && (!Number.isInteger(input.paragraph) || (input.paragraph as number) < 0)) {
      return 'paragraph is a whole number from 0';
    }
    if (typeof input.text !== 'string' || !input.text.trim()) return 'text is required';
    if (input.text.length > MAX_BODY) return `text is at most ${MAX_BODY} characters`;
    return null;
  }
  return `kind is one of ${SHOWCASE_SUGGESTION_KINDS.join(', ')}`;
}

/** Why these showcase settings are not acceptable, or null. */
export function validateShowcaseSettingsInput(input: unknown): string | null {
  if (!isObject(input)) return 'settings are an object';
  if (input.status !== undefined && !SHOWCASE_STATUSES.includes(input.status as ShowcaseStatus)) {
    return `status is one of ${SHOWCASE_STATUSES.join(', ')}`;
  }
  if (input.audiences !== undefined) {
    const err = validateShowcaseAudiences(input.audiences);
    if (err) return err;
  }
  if (input.sourceCommit !== undefined && input.sourceCommit !== null) {
    if (typeof input.sourceCommit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(input.sourceCommit)) return 'sourceCommit is a commit sha';
  }
  return null;
}

// ── Live blocks (Showcase 3/12) ──────────────────────────────────
//
// "Where it stands" is never written text that goes stale: a chapter body
// holds a marker line and the Showcase tab draws the block from the map
// when the reader opens it.

export type LiveBlockKind = 'status' | 'open-by-area' | 'recently-shipped' | 'in-progress';
export const LIVE_BLOCK_KINDS: readonly LiveBlockKind[] = ['status', 'open-by-area', 'recently-shipped', 'in-progress'];

/** How many deliveries `:::live recently-shipped` lists without a count. */
export const LIVE_RECENTLY_SHIPPED_DEFAULT = 5;
export const LIVE_RECENTLY_SHIPPED_MAX = 20;

/**
 * The markers, for whoever writes a chapter body (the draft brief points
 * the AI here; update_showcase_chapter repeats the short form).
 */
export const LIVE_BLOCKS_GUIDE = `Live blocks — numbers computed from the map when the reader opens the chapter. Never write "where it stands" (progress, counts, what shipped, who works on what) as text: it goes stale. Put a marker on a line of its own instead:

:::live status            progress of the active version (the root when there is none), open leaves, parked leaves, delivered in the last 7 days
:::live open-by-area      open leaves per top-level branch of the map (the issue inbox listed last, parked branches left out)
:::live recently-shipped  the last deliveries with their PR; add a count for more or fewer (":::live recently-shipped 10", at most 20)
:::live in-progress       the tickets claimed right now, with the worker and fleet that hold them

Every chapter already opens with a status strip; use :::live status only where the chapter's text talks about the numbers. A marker inside a code block is text. An unknown marker shows nothing.`;

export type ShowcaseBodyPart =
  | { type: 'markdown'; text: string }
  | { type: 'live'; kind: LiveBlockKind; count: number | null };

const LIVE_MARKER = /^ {0,3}:::live(?:\s(.*))?$/;
/**
 * The first drafts (Showcase 4/12 brief before this) wrote
 * `<!-- live: progress|health|schedule|open-work|versions -->`; they still
 * render, mapped onto today's kinds.
 */
const LEGACY_LIVE_MARKER = /^ {0,3}<!--\s*live:\s*([a-z-]+)\s*-->\s*$/;
const LEGACY_LIVE_KINDS: Record<string, LiveBlockKind> = {
  progress: 'status',
  health: 'status',
  schedule: 'status',
  versions: 'status',
  'open-work': 'open-by-area',
};
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * A chapter body cut at its `:::live <kind> [count]` marker lines (each on
 * a line of its own, outside code fences). An unknown kind is dropped —
 * rendered as nothing, never as raw text. A bare `:::` line right after a
 * marker (container-directive habit) is dropped with it.
 */
export function splitLiveMarkers(body: string): ShowcaseBodyPart[] {
  const parts: ShowcaseBodyPart[] = [];
  let buf: string[] = [];
  let fence: string | null = null;
  let afterMarker = false;
  const flush = () => {
    const text = buf.join('\n');
    if (text.trim()) parts.push({ type: 'markdown', text });
    buf = [];
  };
  for (const line of body.split('\n')) {
    const wasAfterMarker = afterMarker;
    afterMarker = false;
    if (fence) {
      buf.push(line);
      const close = FENCE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && line.trim() === close[1]) fence = null;
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = open[1];
      buf.push(line);
      continue;
    }
    const legacy = LEGACY_LIVE_MARKER.exec(line);
    if (legacy) {
      flush();
      const kind = LEGACY_LIVE_KINDS[legacy[1]];
      // Two legacy markers often stood together (progress + health): one block is enough.
      const last = parts[parts.length - 1];
      if (kind && !(last?.type === 'live' && last.kind === kind)) parts.push({ type: 'live', kind, count: null });
      continue;
    }
    const m = LIVE_MARKER.exec(line);
    if (m) {
      flush();
      const [word, arg] = (m[1] ?? '').trim().split(/\s+/);
      const kind = LIVE_BLOCK_KINDS.find((k) => k === word);
      if (kind) parts.push({ type: 'live', kind, count: arg && /^\d+$/.test(arg) ? Number(arg) : null });
      afterMarker = true;
      continue;
    }
    if (wasAfterMarker && line.trim() === ':::') continue;
    buf.push(line);
  }
  flush();
  return parts;
}

// ── Freshness (Showcase 10/12) ───────────────────────────────────
//
// Every chapter and published dive knows what it was built from (its
// sources) and the commit it was last confirmed against. A merge to the
// default branch whose changed files hit a section's sources flags that
// section — only that one — "may be out of date"; one re-check per merge
// (the map's AI, within its aiPolicy) clears the flag or leaves a rewrite
// suggestion for the owner.

/**
 * checking — flagged; the re-check of the merge has not answered yet;
 * rewrite  — the re-check found it out of date; a rewrite suggestion waits for the owner;
 * owner    — out of date or not checkable by the AI (no AI on the map, the
 *            model failed, a named test is gone with no rewrite): the owner
 *            checks it by hand (`note` says why).
 */
export type ShowcaseStaleState = 'checking' | 'rewrite' | 'owner';

export interface ShowcaseStaleFlag {
  state: ShowcaseStaleState;
  flaggedAt: string;
  /** The merge that flagged it (the latest one, when several did); null = the weekly check (doc-drift sweep, Showcase 14). */
  prNumber: number | null;
  /** The commit it was checked against: the merge's, or the default branch head the weekly check read. */
  mergeCommit: string | null;
  /** The merge's changed files that hit its sources (the weekly check: the section's sources). */
  files: string[];
  /** The rewrite suggestion waiting for the owner (state rewrite). */
  suggestionId: string | null;
  /** Why it is out of date, or why the AI could not check it. */
  note: string | null;
  /**
   * Set when a "This is wrong" change ticket on it is done (Showcase 8/12)
   * rather than a merge touching its sources: the text describes the old
   * behaviour. `prNumber` is then the ticket's merged PR, or 0.
   */
  changeRequest?: { nodeId: string; text: string; ref: string | null; paragraph: number | null } | null;
}

/** What flagged a section, for its note: "PR #42 changed the code it describes" or the weekly check. */
export function showcaseStaleCause(stale: Pick<ShowcaseStaleFlag, 'prNumber'>): string {
  return stale.prNumber == null ? 'the weekly check found it no longer matches the code' : `PR #${stale.prNumber} changed the code it describes`;
}

/** A file a merged PR changed (the forge's PR files). */
export interface ShowcaseChangedFile {
  path: string;
  /** A renamed file's old path. */
  previousPath?: string;
}

const normPath = (p: string) => p.trim().replace(/^\.?\//, '').replace(/\/+$/, '');

/** Does this changed path touch this source path (the file itself, or a file under a source directory)? */
function pathHits(source: string, changed: string): boolean {
  const s = normPath(source);
  const c = normPath(changed);
  if (!s || !c) return false;
  return c === s || c.startsWith(`${s}/`);
}

/**
 * The changed files that hit these sources, in the order they changed. A
 * renamed file hits by its old path too; a source naming a test hits when
 * its test file changes (its name may have gone with the change — the
 * re-check looks).
 */
export function showcaseSourceHits(sources: ShowcaseSource[], changed: ShowcaseChangedFile[]): string[] {
  const hits: string[] = [];
  for (const f of changed) {
    const paths = [f.path, ...(f.previousPath ? [f.previousPath] : [])];
    if (sources.some((s) => paths.some((p) => pathHits(s.path, p)))) hits.push(f.path);
  }
  return [...new Set(hits)];
}

/** Does a source file's text still name this test? A crude word match — enough to see a test renamed or removed. */
export function showcaseTestNamed(fileText: string, testName: string): boolean {
  const name = testName.trim();
  return name.length === 0 || fileText.includes(name);
}

/** The Freshness box in the left rail. */
export interface ShowcaseFreshness {
  /** Sections flagged and waiting for the re-check. */
  checking: number;
  /** Sections the re-check found out of date, a rewrite waiting for the owner. */
  rewrites: number;
  /** Sections the owner checks by hand. */
  owner: number;
  checkedAt: string | null;
}

export function showcaseFreshness(
  showcase: Pick<Showcase, 'freshnessCheckedAt'>,
  sections: Array<{ stale: ShowcaseStaleFlag | null }>,
): ShowcaseFreshness {
  const count = (state: ShowcaseStaleState) => sections.filter((s) => s.stale?.state === state).length;
  return { checking: count('checking'), rewrites: count('rewrite'), owner: count('owner'), checkedAt: showcase.freshnessCheckedAt };
}

/** The box's lines: "Up to date" or what waits, then when it was last checked. */
export function showcaseFreshnessLines(f: ShowcaseFreshness, formatTime: (iso: string) => string): string[] {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const lines: string[] = [];
  if (f.checking > 0) lines.push(`${n(f.checking, 'section', 'sections')} being re-checked`);
  if (f.rewrites > 0) lines.push(`${n(f.rewrites, 'rewrite', 'rewrites')} waiting`);
  if (f.owner > 0) lines.push(`${n(f.owner, 'section', 'sections')} for the owner to check`);
  if (lines.length === 0) lines.push('Up to date');
  lines.push(f.checkedAt ? `Last checked ${formatTime(f.checkedAt)}` : 'Not checked against a merge yet');
  return lines;
}
