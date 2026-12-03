/**
 * "Draft a showcase": the map's fleet writes it from the code, MindBlown
 * imports it as a draft for the owner.
 *
 *   draft   → a ticket on THIS map (tag SHOWCASE_DRAFT_TAG), its brief from
 *             the template below: the fleet works it in its own checkout of
 *             the map's repo, so the code never leaves the machine the map
 *             already trusts (an `aiPolicy: local` map included), and writes
 *             `docs/showcase-draft.md` (core showcaseDraft.ts has the format)
 *   merge   → the forge webhook / merge_pr reports the ticket's PR merged
 *             (sync/prMerged.ts): the file is read from the default branch
 *             (the Docs tab's read, services/repoDocs.ts), parsed, and stored
 *             as the map's `draft` showcase — replacing an older draft,
 *             never a published one. The source commit is the merge commit.
 *   asks    → each open question of the draft is a row on the Questions
 *             card for the map owner (services/derivedAsks.ts).
 *
 * A map without a repo or a fleet cannot draft; readiness says why, and the
 * owner can start an empty showcase instead.
 */
import {
  buildIsDonePredicate,
  parseShowcaseDraft,
  SHOWCASE_DEFAULT_AUDIENCE,
  SHOWCASE_DRAFT_PATH,
  SHOWCASE_DRAFT_TAG,
  LIVE_BLOCKS_GUIDE,
  ShowcaseDraftParseError,
  userReporter,
  type Node as CoreNode,
  type ParsedShowcaseDraft,
  type Showcase,
  type ShowcaseDraftReadiness,
  type DocsFillStart,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as showcaseDb from '../db/showcase.js';
import { recordEvent } from '../db/events.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, readerOnlyBriefRule, readRepoDoc } from './repoDocs.js';
import { docsLinksForDraft, fillWithFirstDraft } from './docsFill.js';

export class ShowcaseDraftError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: 'NO_REPO' | 'NO_FLEET' | 'PUBLISHED' | 'NOT_FOUND' | 'VALIDATION_ERROR',
    message: string,
  ) {
    super(message);
  }
}

const MAX_AUDIENCE = 200;

/** The ticket's title. */
export function showcaseDraftTicketTitle(mapName: string): string {
  return `Showcase draft: write a short guided introduction to ${mapName} from the code`;
}

/**
 * The ticket's brief — the same for every map. Based on the brief that
 * wrote the first draft (Navy, danielhaas/navy-app PR #165); the parser
 * (core showcaseDraft.ts) reads what it asks for.
 */
export function showcaseDraftBrief(ctx: {
  mapName: string;
  audience: string;
  path?: string;
  /** The reference pages (Showcase 16 docs fill): each chapter links the ones it touches. */
  docsPages?: Array<{ title: string; path: string; pending: boolean }>;
  /** The "only from files readers may see" rule with the map's hidden paths (repoDocs readerOnlyBriefRule). */
  readerOnly?: string[];
}): string {
  const path = ctx.path ?? SHOWCASE_DRAFT_PATH;
  const docsPages = ctx.docsPages ?? [];
  const docsLinks =
    docsPages.length > 0
      ? [
          '   The reference pages, for "Read more": in each chapter\'s `docs:` group, name the ones that chapter touches (the architecture page in the chapter on how it is built, and so on):',
          ...docsPages.map((p) => `   - ${p.title}: \`${p.path}\`${p.pending ? ' (written in a separate docs PR at the same time — link it anyway)' : ''}`),
        ]
      : [];
  return [
    `Write a short guided introduction to ${ctx.mapName} for **${ctx.audience}**, from the code in this repository, as \`${path}\`. MindBlown imports the file as the map's draft showcase when this PR merges, and the owner reviews it before anyone else sees it.`,
    '',
    '## What to write',
    '',
    `1. A \`# ${ctx.mapName}: a guided introduction\` title, then one italic line: \`*Draft for ${ctx.audience}. Written from the code on <branch> (<version if any>), <month year>.*\``,
    '2. **5–7 chapters**, each a `## N. Title` heading, in the order a newcomer should read them: what it is and who it is for, how it is used (one chapter per main kind of user), how it is built, how the team works on it and where it stands.',
    '3. Each chapter: a few short paragraphs in plain words for this audience — what it does and why, not how every function works. Name things the way the product names them.',
    '4. Each chapter has one `**Example.**` paragraph: a real example taken from the code or the tests (a value, a rule a test pins down, an API call) — never an invented one.',
    '5. Each chapter ends with a `Where this lives:` line: the files, back-ticked (`path/to/file.ts`), then `test` / `tests` with the test files that show it, then `docs:` with docs and their sections (`` `README.md` → "Section" ``). Separate the groups with `;`.',
    ...docsLinks,
    '6. **One Mermaid diagram** (a ```mermaid block) in the chapter on how it is built: the parts and what talks to what, external services included.',
    `7. **Status goes live, not into text.** Wherever a chapter would say how far along something is — progress, health, dates, what is open, which version — put a live-block marker on its own line instead of writing the numbers (the list follows). MindBlown fills it from the map, so it never goes stale. Facts from the code (what is built, what is switched off) are text.`,
    '',
    LIVE_BLOCKS_GUIDE,
    '',
    '8. After each chapter\'s `Where this lives:` line, **3 suggested dive-in topics** for a reader who wants more, each:',
    '   ```',
    '   ### Dive: <title>',
    '   - 3–5 points, each one sentence',
    '   Sources: `path/to/file.ts`, `other.ts`',
    '   ```',
    '   Further topics worth a dive that you did not write out: only the `### Dive: <title>` heading, nothing under it — a reader opens it and has it built then.',
    '9. A last `## Open questions` section: a numbered list of what the code leaves unclear or where code and docs disagree — `1. **Short label.** The question, with the files that raise it.` Each becomes a question to the map owner.',
    '',
    '## Rules',
    '',
    '- **The code is the truth.** Docs, READMEs and comments can be stale: check every claim against the code, and where a doc disagrees, write what the code does and add an open question.',
    '- Only what is in the repository. No guesses about plans, users or numbers the code does not show.',
    ...(ctx.readerOnly ?? []),
    '- Short: a chapter reads in 2–4 minutes. Plain words; explain a term the first time it appears.',
    '- **Link the wiki, do not repeat it.** The repo\'s `docs/` pages are the map\'s wiki, and the showcase is read as a tour through it: every `docs/` page in a chapter\'s `docs:` group shows as a "Read more in the wiki" link. Where a docs page already explains something, say in a sentence or two what it is and link the page — do not retell it.',
    `- Change only \`${path}\` — no code, no other docs.`,
    '',
    `Done when: \`${path}\` follows the shape above (title and audience line, 5–7 chapters each with an example, a \`Where this lives:\` line and 3 dive-in topics, one Mermaid diagram, live-block markers for status, open questions at the end), every example and path is real, and the PR is open.`,
  ].join('\n');
}

/** The map's draft tickets that are not done yet, newest first. */
function openDraftTickets(nodes: CoreNode[], isDone: (s: string | null) => boolean): CoreNode[] {
  return nodes
    .filter((n) => !n.deletedAt && n.tags.includes(SHOWCASE_DRAFT_TAG) && !isDone(n.status) && n.status !== 'cancelled')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Can this map draft a showcase, and why not. Null = no such map. */
export async function showcaseDraftReadiness(mapId: string): Promise<ShowcaseDraftReadiness | null> {
  const data = await mapDb.getMap(mapId);
  if (!data) return null;
  const { map, nodes } = data;
  const showcase = await showcaseDb.getShowcase(mapId);
  const open = openDraftTickets(nodes, buildIsDonePredicate(map.statusWorkflow ?? []))[0] ?? null;
  const base = {
    defaultAudience: showcase?.audiences[0]?.label?.trim() || SHOWCASE_DEFAULT_AUDIENCE,
    openTicket: open ? { id: open.id, text: open.text, status: open.status } : null,
  };
  if (!map.githubRepoOwner || !map.githubRepoName) {
    return { ...base, canDraft: false, reason: 'no-repo', message: 'This map has no repository connected — the fleet writes the draft from the code. Connect a repository, or start an empty showcase.' };
  }
  if (!map.fleetId) {
    return { ...base, canDraft: false, reason: 'no-fleet', message: 'No fleet works this map — the fleet writes the draft in its checkout of the repository. Connect a fleet, or start an empty showcase.' };
  }
  if (showcase?.status === 'published') {
    return { ...base, canDraft: false, reason: 'published', message: 'The showcase is published — a draft never replaces it. Set it back to draft first.' };
  }
  return { ...base, canDraft: true, reason: null, message: null };
}

/**
 * "Draft a showcase" (admin): a ticket on this map with the standard brief.
 * An open draft ticket is returned as it is (`created: false`) — one at a time.
 */
export async function startShowcaseDraft(
  mapId: string,
  userId: string | null,
  input: { audience?: unknown },
): Promise<{ node: CoreNode; created: boolean; docsFill: DocsFillStart | null }> {
  if (input.audience !== undefined && input.audience !== null && typeof input.audience !== 'string') {
    throw new ShowcaseDraftError(400, 'VALIDATION_ERROR', 'audience is one line of text');
  }
  const audienceIn = typeof input.audience === 'string' ? input.audience.replace(/\s+/g, ' ').trim() : '';
  if (audienceIn.length > MAX_AUDIENCE) throw new ShowcaseDraftError(400, 'VALIDATION_ERROR', `audience is at most ${MAX_AUDIENCE} characters`);
  const ready = await showcaseDraftReadiness(mapId);
  if (!ready) throw new ShowcaseDraftError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  if (!ready.canDraft) {
    const code = ready.reason === 'no-repo' ? 'NO_REPO' : ready.reason === 'no-fleet' ? 'NO_FLEET' : 'PUBLISHED';
    throw new ShowcaseDraftError(409, code, ready.message ?? 'This map cannot draft a showcase');
  }
  const data = (await mapDb.getMap(mapId))!;
  if (ready.openTicket) {
    const node = data.nodes.find((n) => n.id === ready.openTicket!.id);
    if (node) return { node, created: false, docsFill: null };
  }
  const { map } = data;
  if (!map.rootNodeId) throw new ShowcaseDraftError(409, 'VALIDATION_ERROR', 'The map has no root node to put the ticket under');
  const audience = audienceIn || ready.defaultAudience;
  // The map's docs fill (Showcase 16, setting docsFill): its own ticket, so
  // the draft import and the docs merge never wait on each other; the draft
  // links the pages it writes.
  const docsFill = await fillWithFirstDraft(mapId, userId);
  const reporter = userId ?? map.createdBy;
  const node = await nodeDb.createNode({
    mapId,
    parentId: map.rootNodeId,
    text: showcaseDraftTicketTitle(map.name),
    description: showcaseDraftBrief({ mapName: map.name, audience, docsPages: docsFill ? docsLinksForDraft(docsFill.gap) : [], readerOnly: await readerOnlyBriefRule(mapId) }),
    tags: [SHOWCASE_DRAFT_TAG],
    createdBy: reporter,
    reportedBy: userReporter(reporter),
  });
  broadcast(mapId, { type: 'node:created', node });
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
  return { node, created: true, docsFill };
}

/** The audience a parsed draft names, as the showcase's one audience (every chapter on its path). */
function audiencesOf(parsed: ParsedShowcaseDraft) {
  if (!parsed.audience) return [];
  const id = parsed.audience.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'reader';
  return [{ id, label: parsed.audience, suggestedPath: parsed.chapters.map((_, i) => i) }];
}

export type ShowcaseImportResult =
  | { imported: true; showcase: Showcase; chapters: number; openQuestions: number }
  | { imported: false; reason: string };

/**
 * Import a draft file's text as the map's draft showcase. Refused when the
 * showcase is published or the file has no chapter.
 */
export async function importShowcaseDraftText(mapId: string, markdown: string, sourceCommit: string | null): Promise<ShowcaseImportResult> {
  let parsed: ParsedShowcaseDraft;
  try {
    parsed = parseShowcaseDraft(markdown);
  } catch (err) {
    if (err instanceof ShowcaseDraftParseError) return { imported: false, reason: err.message };
    throw err;
  }
  const commit = sourceCommit && /^[0-9a-f]{7,64}$/i.test(sourceCommit) ? sourceCommit : null;
  const showcase = await showcaseDb.replaceWithDraft(
    mapId,
    { audiences: audiencesOf(parsed), sourceCommit: commit, openQuestions: parsed.openQuestions },
    parsed.chapters,
  );
  if (!showcase) return { imported: false, reason: 'The showcase is published — a draft never replaces it' };
  broadcast(mapId, { type: 'showcase:updated' });
  return { imported: true, showcase, chapters: parsed.chapters.length, openQuestions: parsed.openQuestions.length };
}

/** Read the draft file from the map's default branch (fresh — the merge just landed) and import it. */
export async function importShowcaseDraft(mapId: string, sourceCommit: string | null): Promise<ShowcaseImportResult> {
  forgetRepoTree(mapId);
  let text: string;
  try {
    text = (await readRepoDoc(mapId, SHOWCASE_DRAFT_PATH)).text;
  } catch (err) {
    return { imported: false, reason: `Could not read ${SHOWCASE_DRAFT_PATH}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return importShowcaseDraftText(mapId, text, sourceCommit);
}

/**
 * A merged PR closed or named these nodes (sync/prMerged.ts): each one that
 * is a showcase draft ticket on a map bound to this repo has its file
 * imported. Best effort, logged — never fails the merge flow.
 */
export async function importShowcaseDraftsForMerge(
  repoFullName: string,
  nodeIds: string[],
  pr: { number: number; mergeCommitSha: string | null },
): Promise<ShowcaseImportResult[]> {
  const results: ShowcaseImportResult[] = [];
  for (const nodeId of new Set(nodeIds)) {
    try {
      const node = await nodeDb.getNode(nodeId);
      if (!node || !node.tags.includes(SHOWCASE_DRAFT_TAG)) continue;
      const data = await mapDb.getMap(node.mapId);
      const repo = data?.map.githubRepoOwner && data.map.githubRepoName ? `${data.map.githubRepoOwner}/${data.map.githubRepoName}` : null;
      if (!data || repo?.toLowerCase() !== repoFullName.toLowerCase()) continue;
      const result = await importShowcaseDraft(node.mapId, pr.mergeCommitSha);
      results.push(result);
      console.log(
        `[showcase] PR #${pr.number} on ${repoFullName} merged ${nodeId}: ${result.imported ? `draft imported (${result.chapters} chapters, ${result.openQuestions} open questions)` : `not imported — ${result.reason}`}`,
      );
    } catch (err) {
      console.warn(`[showcase] importing the draft of ${nodeId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return results;
}
