/**
 * "This is wrong" (Showcase 8/12; core showcaseWrong.ts). A reader says how
 * a chapter paragraph (or a dive) should be:
 *
 *   check  — the map's AI (within its aiPolicy) reads the text, its sources
 *            and, with the read-only repo tools, the code, and says which
 *            case it is: the text matches the code → a change to the
 *            product; the text misdescribes the code → a text fix (with
 *            its wording). No AI on the map, or the model fails: no
 *            verdict, the reader picks.
 *   report — the reader's confirmed case:
 *              product → a normal ticket on this map under "Change requests
 *                        from the showcase", created and reported by the
 *                        reader — so the map's trust policy stamps it
 *                        (an untrusted reader's ticket waits for approval).
 *                        The paragraph shows "Change requested · #N" to
 *                        every reader until the ticket is done; then the
 *                        section is flagged for a rewrite (Showcase 10/12's
 *                        flag, state owner) — see settleChangeRequests.
 *              text    → a text-fix suggestion for the owner (Showcase 9/12).
 *
 * View on the map is enough for both: saying "this is wrong" is what a
 * reader does; the owner (suggestion) or the trust policy (ticket) decides.
 *
 * Wiki 4/5: the same on a paragraph of a wiki page (`{ docPath, quote }`,
 * any markdown file of the repo the Wiki tab shows — no showcase needed):
 *   product → the same ticket; the badge on that paragraph comes from
 *             listWikiChangeRequests, which clears it once the ticket is
 *             done (a doc has no rewrite flag).
 *   text    → a docs change through the Showcase 15 path
 *             (askDocs.fixDocParagraph: same guards, merged on its own or a PR).
 *   aiPolicy none → no check, and only a ticket can be filed.
 */
import {
  canSeeDive,
  cleanRepoPath,
  CODE_OVER_COMMENTS_RULE,
  reanchorWrongReport,
  showcaseChangeTicketBody,
  showcaseParagraphs,
  showcaseWrongTitle,
  parseShowcaseWrongReply,
  SHOWCASE_CHANGE_TAG,
  SHOWCASE_CHANGES_PARENT,
  userReporter,
  validateShowcaseWrongInput,
  type Node as CoreNode,
  type ShowcaseChangeRequest,
  type ShowcaseChapter,
  type ShowcaseDive,
  type ShowcaseStaleFlag,
  type ShowcaseWrongCheck,
  type ShowcaseWrongCheckInput,
  type ShowcaseWrongInput,
  type ShowcaseWrongOutcome,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as permDb from '../db/permissions.js';
import * as showcaseDb from '../db/showcase.js';
import { AskDocsError, fixDocParagraph, type AskDocsOptions } from './askDocs.js';
import { readRepoDoc, RepoDocsError } from './repoDocs.js';
import { recordEvent } from '../db/events.js';
import { getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { broadcast } from '../ws.js';
import { readerRepoToolIo, runRepoToolTurns, type DocCheckIo } from './docDrift.js';

export class ShowcaseWrongError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';
/** Rough tokens one check may use before the model must answer. */
export const WRONG_CHECK_TOKEN_BUDGET = 40_000;
const SECTION_TEXT_MAX = 12_000;

export const WRONG_CHECK_SYSTEM_PROMPT = `You check a reader's report against a software project's code. The project has a showcase: a guided read-through of what was built, written from the code, each section anchored to the repository files it was written from.

A reader read one paragraph (or one deeper "dive" section) — or one paragraph of a page of the project's docs, its wiki — and says "this is not how it should be", then how it should be. Find out which case it is:

- "product": the text describes the code correctly — the code really does what the text says. What the reader wants is a CHANGE TO THE PRODUCT. Draft a short ticket title for that change (imperative, at most 80 characters, e.g. "Let readers export the map as PDF").
- "text": the text misdescribes the code — the code does not do what the text says. What is needed is a TEXT FIX. Give the corrected text in "proposedText": the same markdown, length and tone, only what is untrue changed, describing what the code actually does (not what the reader wishes). For a paragraph give only that paragraph; for a dive its full text.

Read the anchored files (read_repo_file) and search the code (search_repo) before you decide; never decide from the text alone. Never invent: only what the code shows. ${CODE_OVER_COMMENTS_RULE}

A wiki page comes whole, with the paragraph the reader's link sat under. The link may sit under the paragraph AFTER the one they mean — e.g. their complaint is about a table, a list or a code block above it. If the complaint is about another part of the page, put a verbatim piece of that part (a line of it, exactly as the page has it) in "anchor", and judge THAT part: it is then a text fix of that part. Otherwise leave "anchor" empty.

Write the reason first, then decide: "textMatchesCode" is true when the text (the anchored part, if any) says what the code does, false when it does not — and the verdict must follow from it (true → "product", false → "text"). The reason must say the same.

Answer with ONLY this JSON object, no markdown fences:
{"reason": "<one or two sentences: what the code does, and so which case>", "textMatchesCode": true | false, "verdict": "product" | "text", "anchor": "<a verbatim line of the part the complaint is really about; empty when it is the paragraph given>", "title": "<ticket title; also for text>", "proposedText": "<corrected text of the paragraph (or the anchored part); empty for product>", "files": ["<repo paths you checked>"]}`;

interface Section {
  /** null for a wiki page. */
  chapter: ShowcaseChapter | null;
  dive: ShowcaseDive | null;
  paragraph: number | null;
  /** The wiki page; null for a chapter or a dive. */
  docPath: string | null;
  /** The text the reader says is wrong. */
  quote: string;
  /** "chapter “X”, paragraph 2" — for the ticket and the prompt. */
  where: string;
  sources: string[];
  /** A wiki page: the whole page, so the check can tell which part the complaint is about. */
  pageText?: string;
}

async function isAdmin(mapId: string, userId: string): Promise<boolean> {
  return permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin');
}

/** The wiki paragraph the reader means: it must stand in the page as it is on the branch now. */
async function resolveDocSection(mapId: string, docPath: string, quote: string, viewer: string): Promise<Section> {
  let text: string;
  try {
    // A page hidden from this reader is no page for them (Onboarding 2/6).
    const doc = await readRepoDoc(mapId, docPath, viewer);
    text = doc.text;
  } catch (err) {
    if (err instanceof RepoDocsError) throw new ShowcaseWrongError(err.status === 404 ? 404 : err.status, err.code, err.message);
    throw err;
  }
  if (!text.includes(quote)) {
    throw new ShowcaseWrongError(409, 'CONFLICT', `'${docPath}' changed since you read it — that paragraph is no longer in it. Reload the page.`);
  }
  return { chapter: null, dive: null, paragraph: null, docPath, quote, where: `wiki page ${docPath}`, sources: [], pageText: text };
}

/** The paragraph or dive the reader means, as they may see it. */
async function resolveSection(mapId: string, userId: string, input: ShowcaseWrongCheckInput): Promise<Section> {
  if (input.docPath) return resolveDocSection(mapId, input.docPath, input.quote!, userId);
  const showcase = await showcaseDb.getShowcase(mapId);
  const admin = await isAdmin(mapId, userId);
  // A draft is the owner's: a reader cannot see it, so cannot report on it.
  if (!showcase || (showcase.status !== 'published' && !admin)) throw new ShowcaseWrongError(404, 'NOT_FOUND', `Map ${mapId} has no showcase`);
  if (input.diveId) {
    const dive = await showcaseDb.getDiveOnMap(mapId, input.diveId);
    if (!dive || !canSeeDive(dive, userId, admin)) throw new ShowcaseWrongError(404, 'NOT_FOUND', `Dive ${input.diveId} not found`);
    const chapter = await showcaseDb.getChapterOnMap(mapId, dive.chapterId);
    if (!chapter) throw new ShowcaseWrongError(404, 'NOT_FOUND', `Dive ${input.diveId} not found`);
    return {
      chapter,
      dive,
      paragraph: null,
      docPath: null,
      quote: dive.body,
      where: `dive “${dive.title}” in the chapter “${chapter.title}”`,
      sources: (dive.sources.length > 0 ? dive.sources : chapter.sources).map((s) => s.path),
    };
  }
  const chapter = await showcaseDb.getChapterOnMap(mapId, input.chapterId!);
  if (!chapter || (chapter.status === 'draft' && !admin)) throw new ShowcaseWrongError(404, 'NOT_FOUND', `Chapter ${input.chapterId} not found`);
  const paragraph = input.paragraph ?? null;
  let quote = chapter.body;
  if (paragraph !== null) {
    const p = showcaseParagraphs(chapter.body)[paragraph];
    if (p === undefined) throw new ShowcaseWrongError(400, 'VALIDATION_ERROR', `Chapter ${chapter.id} has no paragraph ${paragraph}`);
    quote = p;
  }
  return {
    chapter,
    dive: null,
    paragraph,
    docPath: null,
    quote,
    where: paragraph === null ? `chapter “${chapter.title}”` : `chapter “${chapter.title}”, paragraph ${paragraph + 1}`,
    sources: chapter.sources.map((s) => s.path),
  };
}

function check(input: unknown, confirmed: boolean): void {
  const err = validateShowcaseWrongInput(input, confirmed);
  if (err) throw new ShowcaseWrongError(400, 'VALIDATION_ERROR', err);
}

const unique = (xs: string[]) => [...new Set(xs.map(cleanRepoPath).filter(Boolean))];

export function wrongCheckMessage(section: Section, wanted: string): string {
  const text = section.quote.length > SECTION_TEXT_MAX ? `${section.quote.slice(0, SECTION_TEXT_MAX)}\n[… the rest is cut]` : section.quote;
  return [
    `The ${section.dive ? 'dive' : 'paragraph'} (${section.where}):`,
    '',
    text,
    '',
    ...(section.docPath
      ? [
          `It is a page of the docs, ${section.docPath} — search the code for what it describes.`,
          ...(section.pageText
            ? [
                '',
                'The whole page (the reader may mean another part of it — see "anchor"):',
                '',
                '<page>',
                section.pageText.length > SECTION_TEXT_MAX ? `${section.pageText.slice(0, SECTION_TEXT_MAX)}\n[… the rest is cut]` : section.pageText,
                '</page>',
              ]
            : []),
        ]
      : [`Anchored to: ${section.sources.length > 0 ? section.sources.join(', ') : '(no sources recorded — search the code)'}`]),
    '',
    'The reader says it should be:',
    '',
    wanted.trim(),
  ].join('\n');
}

export interface WrongCheckOptions {
  /** Test seam: the model; otherwise the one the map's AI policy allows. */
  provider?: ChatProvider;
  /** Test seam: the repo tools for the model. */
  io?: DocCheckIo;
}

/** Check the reader's report against the code: which case it is. Never throws for the model: no verdict instead. */
export async function checkWrong(mapId: string, userId: string, input: ShowcaseWrongCheckInput, opts: WrongCheckOptions = {}): Promise<ShowcaseWrongCheck> {
  check(input, false);
  const section = await resolveSection(mapId, userId, input);
  const fallback = (reason: string, files: string[] = []): ShowcaseWrongCheck => ({
    verdict: null,
    reason,
    title: showcaseWrongTitle(input.wanted),
    proposedText: null,
    files: unique([...section.sources, ...files]),
  });
  if ((await getMapAiPolicy(mapId)) === 'none') {
    return fallback(
      section.docPath
        ? 'This map uses no AI, so nothing checked the text against the code — it is filed as a ticket.'
        : 'This map uses no AI, so nothing checked the text against the code. Pick the case yourself.',
    );
  }
  const read: string[] = [];
  try {
    const provider = opts.provider ?? (await resolveProviderForMap(mapId));
    const io = opts.io ?? readerRepoToolIo(mapId, provider);
    const recording: DocCheckIo = {
      executeTool(name, args) {
        if (name === 'read_repo_file' && typeof args.path === 'string') read.push(args.path);
        return io.executeTool(name, args);
      },
    };
    const { answer } = await runRepoToolTurns(provider, WRONG_CHECK_SYSTEM_PROMPT, wrongCheckMessage(section, input.wanted), recording, WRONG_CHECK_TOKEN_BUDGET);
    const parsed = parseShowcaseWrongReply(answer);
    if (!parsed) return fallback('The check did not answer as asked. Pick the case yourself.', read);
    const files = unique([...section.sources, ...read, ...parsed.files]);
    // The complaint is about another part of the wiki page: the report moves there, as a text fix.
    const moved = section.pageText ? reanchorWrongReport(section.pageText, section.quote, parsed.anchor) : null;
    if (moved) {
      return {
        verdict: 'text',
        reason: `This is about another part of the page, not the paragraph the link sat under — the report moves there.${parsed.reason ? ` ${parsed.reason}` : ''}`,
        title: parsed.title || showcaseWrongTitle(input.wanted),
        proposedText: parsed.proposedText,
        files,
        quote: moved,
      };
    }
    return {
      verdict: parsed.verdict,
      reason: parsed.reason,
      title: parsed.title || showcaseWrongTitle(input.wanted),
      proposedText: parsed.proposedText,
      files,
    };
  } catch (err) {
    console.warn(`[showcase] "This is wrong" check on map ${mapId} failed:`, err instanceof Error ? err.message : err);
    return fallback('The check against the code failed. Pick the case yourself.', read);
  }
}

async function created(mapId: string, userId: string, node: CoreNode): Promise<void> {
  broadcast(mapId, { type: 'node:created', node });
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
}

/** File the reader's confirmed case: a change ticket on the map, or a text-fix suggestion (a wiki page: a docs change). */
export async function reportWrong(mapId: string, userId: string, input: ShowcaseWrongInput, opts: AskDocsOptions = {}): Promise<ShowcaseWrongOutcome> {
  check(input, true);
  const section = await resolveSection(mapId, userId, input);
  const showcase = section.chapter ? (await showcaseDb.getShowcase(mapId))! : null;

  if (input.case === 'text' && section.docPath) {
    // The Showcase 15 path: the same guards, merged on its own or a PR. No AI: a ticket only.
    if ((await getMapAiPolicy(mapId)) === 'none') {
      throw new ShowcaseWrongError(409, 'NO_AI', 'This map uses no AI, so a wiki text fix cannot be checked against the code — file it as a ticket.');
    }
    try {
      const docChange = await fixDocParagraph(
        mapId,
        userId,
        {
          path: section.docPath,
          quote: section.quote,
          text: input.proposedText!,
          wanted: input.wanted,
          sources: input.files ?? [],
          checkVerdict: input.checkVerdict ?? null,
          checkReason: input.reason?.trim() || null,
        },
        opts,
      );
      return { case: 'text', docChange };
    } catch (err) {
      if (err instanceof AskDocsError) throw new ShowcaseWrongError(err.status, err.code, err.message);
      throw err;
    }
  }

  if (input.case === 'text' && showcase && section.chapter) {
    const suggestion = await showcaseDb.insertSuggestion({
      showcaseId: showcase.id,
      kind: 'text-fix',
      chapterId: section.chapter.id,
      paragraph: section.dive ? null : section.paragraph,
      diveId: section.dive?.id ?? null,
      text: input.proposedText!.trim(),
      suggestedBy: userId,
    });
    broadcast(mapId, { type: 'showcase:updated' });
    return { case: 'text', suggestion };
  }

  const data = await mapDb.getMap(mapId);
  if (!data) throw new ShowcaseWrongError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  const root = data.nodes.find((n) => n.parentId === null);
  if (!root) throw new ShowcaseWrongError(409, 'NO_ROOT', 'The map has no root node to file the ticket under.');
  let parent = data.nodes.find((n) => n.parentId === root.id && n.text === SHOWCASE_CHANGES_PARENT && n.tags.includes(SHOWCASE_CHANGE_TAG));
  if (!parent) {
    parent = await nodeDb.createNode({
      mapId,
      parentId: root.id,
      text: SHOWCASE_CHANGES_PARENT,
      description: 'Changes to the product readers of the showcase asked for ("This is wrong"). Each ticket quotes the text it is about.',
      tags: [SHOWCASE_CHANGE_TAG],
      createdBy: userId,
      reportedBy: userReporter(userId),
    });
    await created(mapId, userId, parent);
  }

  const title = (input.title?.trim() || showcaseWrongTitle(input.wanted)).slice(0, 200);
  const node = await nodeDb.createNode({
    mapId,
    parentId: parent.id,
    text: title,
    description: showcaseChangeTicketBody({
      where: section.where,
      quote: section.quote,
      wanted: input.wanted,
      reason: input.reason?.trim() || null,
      files: unique([...section.sources, ...(input.files ?? [])]),
      link: section.docPath
        ? `${FRONTEND_URL}/?map=${mapId}&view=wiki&page=${encodeURIComponent(section.docPath)}`
        : `${FRONTEND_URL}/?map=${mapId}&view=showcase`,
      from: section.docPath ? 'wiki' : 'showcase',
    }),
    tags: [SHOWCASE_CHANGE_TAG],
    createdBy: userId,
    // The reader, never anyone else: the map's trust policy stamps it (#492).
    reportedBy: userReporter(userId),
  });
  await created(mapId, userId, node);

  await showcaseDb.insertChangeRequest(
    section.docPath
      ? { showcaseId: null, chapterId: null, paragraph: null, diveId: null, mapId, docPath: section.docPath, quote: section.quote, nodeId: node.id, requestedBy: userId }
      : {
          showcaseId: showcase!.id,
          chapterId: section.chapter!.id,
          paragraph: section.dive ? null : section.paragraph,
          diveId: section.dive?.id ?? null,
          nodeId: node.id,
          requestedBy: userId,
        },
  );
  const rows = section.docPath ? await showcaseDb.listDocChangeRequests(mapId) : await showcaseDb.listChangeRequests(showcase!.id);
  const request = rows.find((r) => r.request.nodeId === node.id)!.request;
  broadcast(mapId, { type: section.docPath ? 'docs:updated' : 'showcase:updated' });
  return {
    case: 'product',
    node: { id: node.id, text: node.text },
    request,
    waitsForApproval: node.approval?.state === 'proposed',
  };
}

/**
 * The showcase's change requests still open, for every reader's badges.
 * A request whose ticket is done is settled here, once: its section is
 * flagged for a rewrite — it describes the behaviour the ticket changed —
 * and its badge goes. A section already flagged keeps its flag.
 */
export async function settleChangeRequests(mapId: string, showcaseId: string, now: Date = new Date()): Promise<{ open: ShowcaseChangeRequest[]; settled: number }> {
  const rows = await showcaseDb.listChangeRequests(showcaseId, { open: true });
  const open: ShowcaseChangeRequest[] = [];
  let settled = 0;
  for (const row of rows) {
    if (!row.done) {
      open.push(row.request);
      continue;
    }
    if (!(await showcaseDb.markChangeRequestDone(row.request.id, now))) continue;
    settled++;
    const r = row.request;
    const kind = r.diveId ? 'dive' : 'chapter';
    const section = r.diveId ? await showcaseDb.getDiveOnMap(mapId, r.diveId) : r.chapterId ? await showcaseDb.getChapterOnMap(mapId, r.chapterId) : null;
    if (!section || section.stale) continue;
    const label = r.ticket.ref ?? `“${r.ticket.text}”`;
    const flag: ShowcaseStaleFlag = {
      state: 'owner',
      flaggedAt: now.toISOString(),
      prNumber: row.mergedPrNumber ?? 0,
      mergeCommit: null,
      files: [],
      suggestionId: null,
      note: `The change ${label} a reader asked for here is done — rewrite ${r.paragraph !== null ? `paragraph ${r.paragraph + 1}` : 'it'} to describe the new behaviour.`,
      changeRequest: { nodeId: r.nodeId, text: r.ticket.text, ref: r.ticket.ref, paragraph: r.paragraph },
    };
    await showcaseDb.setSectionStale(kind, section.id, flag);
  }
  return { open, settled };
}

/**
 * The map's open change requests on wiki paragraphs, for every reader's
 * badges (Wiki 4/5). A request whose ticket is done is settled here, once:
 * its badge goes. (A wiki page has no rewrite flag: the doc-drift sweep
 * and the next reader keep it true.)
 */
export async function listWikiChangeRequests(mapId: string, now: Date = new Date()): Promise<ShowcaseChangeRequest[]> {
  const open: ShowcaseChangeRequest[] = [];
  for (const row of await showcaseDb.listDocChangeRequests(mapId, { open: true })) {
    if (!row.done) open.push(row.request);
    else await showcaseDb.markChangeRequestDone(row.request.id, now);
  }
  return open;
}
