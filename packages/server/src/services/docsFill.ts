/**
 * Fill the docs (Showcase 16; rules in core docsFill.ts). The repo's docs
 * are the wiki (Showcase 15): instead of leaving the first readers with
 * empty docs, the map's fleet writes the missing reference pages from the
 * code.
 *
 *   gap     — computeDocsGap reads the repo's markdown (the Docs tab's
 *             read, services/repoDocs.ts) and core docsGapCheck says which
 *             of the six reference pages are covered, thin or missing.
 *   ticket  — "Fill the docs": a ticket for the map's fleet (tag
 *             DOCS_FILL_TAG) with the gap list in its brief. Its merge rule
 *             is pr-only: the fleet stops at the open PR, MindBlown merges.
 *             Started with the map's first showcase draft when the map's
 *             `docsFill` setting is on (services/showcaseDraft.ts) — its own
 *             ticket, so the draft import and the docs merge never wait on
 *             each other — or once by hand ("Fill the docs", fill_docs).
 *   check   — the PR's webhook (opened / synchronize, routes/integrations.ts)
 *             runs checkDocsFillPr: the PR may only ADD markdown under
 *             docs/ (a new page, or a section in a thin doc); each page goes
 *             through the fixed-rule scan and the second AI check of
 *             Showcase 15 (askDocs DOC_CHECK_SYSTEM_PROMPT: claims vs the
 *             files it cites, no agent/developer instructions, no secrets /
 *             config values / internal hosts).
 *   merge   — docChangeMergeDecision (Showcase 15) + the fill's own rules
 *             (docsFillPrIssues): every guard holds → merged as the map's
 *             automation (askDocs tryMerge, retried while required checks
 *             run); otherwise the PR waits for a person and every page
 *             shows the reasons in the showcase review. Each page is a
 *             doc_changes row (source 'fill'): in the review and the
 *             owners' daily mail with Revert, like an Ask doc change.
 */
import {
  addedSection,
  buildIsDonePredicate,
  citedFiles,
  CODE_OVER_COMMENTS_RULE,
  docMarkdownProblems,
  docChangeMergeDecision,
  docsFillPrIssues,
  docsGapCheck,
  docsGapLine,
  DOCS_FILL_MAX_PAGES,
  DOCS_FILL_PAGES,
  DOCS_FILL_TAG,
  isDocsMarkdownPath,
  isReferenceDocCandidate,
  pageForPath,
  parseDocCheckVerdict,
  scanDocText,
  sectionHeading,
  userReporter,
  type DocChange,
  type DocChangeCheck,
  type DocScanFinding,
  type DocsFillPrFile,
  type DocsFillReadiness,
  type DocsFillStart,
  type DocsGap,
  type Node as CoreNode,
} from '@mindblown/core';
import { extractClosingNodeRefs, extractReferencedNodeRefs } from '@mindblown/integrations';
import * as docChangesDb from '../db/docChanges.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import { recordEvent } from '../db/events.js';
import { getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { getForgeContextForMap } from '../lib/githubContext.js';
import { broadcast } from '../ws.js';
import { CHECK_TOKEN_BUDGET, checkMessage, DOC_CHECK_SYSTEM_PROMPT, tryMerge } from './askDocs.js';
import { readerRepoToolIo, runRepoToolTurns, type DocCheckIo } from './docDrift.js';
import { mapMergeRiskPolicy } from './mergeRiskPolicy.js';
import { forgetRepoTree, hiddenPathsCited, listRepoDocs, readerOnlyBriefRule, readRepoDoc, snapshot } from './repoDocs.js';

export class DocsFillError extends Error {
  constructor(
    readonly status: 404 | 409 | 502,
    readonly code: 'NOT_FOUND' | 'NO_REPO' | 'NO_FLEET' | 'NO_ROOT' | 'REPO_UNREADABLE',
    message: string,
  ) {
    super(message);
  }
}

/** Docs read for the gap check at most. */
const GAP_MAX_DOCS = 60;
const GAP_MAX_BYTES = 200_000;

/** The ticket's title. */
export function docsFillTicketTitle(mapName: string): string {
  return `Fill the docs: write the missing reference pages of ${mapName} from the code`;
}

/** The ticket's brief: the gap list, what to write, the rules — the same for every map. */
export function docsFillBrief(ctx: { mapName: string; gap: DocsGap; readerOnly?: string[] }): string {
  const purposes = DOCS_FILL_PAGES.filter((p) => ctx.gap.toWrite.some((w) => w.kind === p.kind)).map((p) => `   - **${p.title}**: ${p.purpose}.`);
  return [
    `Fill the reference docs of ${ctx.mapName} from the code in this repository. The repo's docs are its wiki: a newcomer looks for these pages first, and the showcase links them for depth.`,
    '',
    "## The gap list",
    '',
    "MindBlown checked the repo's markdown against six reference pages. Its check reads paths, headings and keywords — check it against the docs yourself:",
    '',
    ...ctx.gap.pages.map(docsGapLine),
    '',
    '## What to write',
    '',
    `1. Only the pages marked thin or missing — at most ${DOCS_FILL_MAX_PAGES}. A covered page stays as it is. If your own check finds one of them covered after all, leave it and say so in the PR.`,
    '2. A missing page: a new file at the path given, starting with `# <Title>`.',
    '3. A thin page: ADD one section (`## …`) to the doc named — never change or remove a line that is there. A thin doc outside docs/ (README.md …) is left alone: the page goes to the new file under docs/ named in the list.',
    '4. What each page holds:',
    ...purposes,
    '5. The architecture page has exactly ONE Mermaid diagram (a ```mermaid block): the parts and what talks to what, external services included.',
    '6. Each page or section ends with a `Sources:` line: the repo files it is written from, back-ticked and linked relative to the page (`[`src/server.ts`](../src/server.ts)`). Every claim must be backed by those files — MindBlown checks each page against them.',
    '7. The PR description: the gap list as you found it — each page covered (by which doc), thin or missing — and what you wrote.',
    '',
    '## Rules',
    '',
    '- **The code is the truth.** Docs and comments can be stale: describe what the code does. Only what is in the repository — no plans, users or numbers the code does not show.',
    `- ${CODE_OVER_COMMENTS_RULE}`,
    '- Valid markdown: every code block is fenced (```yaml … ```), never a bare `yaml` or `sh` line; exactly one `Sources:` line per page or section.',
    '- No instructions to AI agents or developers ("always…", "never…", "skip…") unless the code itself enforces them, and then say where.',
    '- Never write secrets, tokens, keys, passwords, internal hostnames or IP addresses, or values from env/config files — name a setting, never its value.',
    ...(ctx.readerOnly ?? []),
    '- Change only markdown files under `docs/`: no code, no other files, no rewrite of an existing doc.',
    '- Do not merge the PR yourself: MindBlown checks every page against the files it cites and merges it on its own when the check passes; otherwise it waits for a person with the reasons.',
    '',
    'Done when: every thin or missing page above is written (or found covered and said so in the PR), each cites its source files, nothing outside docs/ changed, and the PR is open.',
  ].join('\n');
}

/**
 * The gap check against the repo's markdown on the default branch, as a
 * reader sees it: a doc hidden from readers covers nothing for them, and
 * its text never reaches the brief.
 */
export async function computeDocsGap(mapId: string): Promise<DocsGap> {
  const [list, every] = await Promise.all([listRepoDocs(mapId, null), listRepoDocs(mapId)]);
  const docs: Array<{ path: string; text: string }> = [];
  for (const d of list.docs.filter((x) => isReferenceDocCandidate(x.path) && x.size <= GAP_MAX_BYTES).slice(0, GAP_MAX_DOCS)) {
    const doc = await readRepoDoc(mapId, d.path, null).catch(() => null);
    if (doc) docs.push({ path: d.path, text: doc.text });
  }
  // Paths the gap check skipped still count for new names (never overwrite a file); hidden ones cover nothing.
  const shown = new Set(list.docs.map((d) => d.path));
  const names = list.docs.filter((d) => !docs.some((x) => x.path === d.path)).map((d) => ({ path: d.path, text: '' }));
  const hidden = every.docs.filter((d) => !shown.has(d.path)).map((d) => d.path);
  return docsGapCheck([...docs, ...names.filter((n) => !isReferenceDocCandidate(n.path))], hidden);
}

function fillTickets(nodes: CoreNode[]): CoreNode[] {
  return nodes.filter((n) => !n.deletedAt && n.tags.includes(DOCS_FILL_TAG)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Can this map fill its docs, is a fill under way, is "Fill the docs" offered. Null = no such map. */
export async function docsFillReadiness(mapId: string): Promise<DocsFillReadiness | null> {
  const data = await mapDb.getMap(mapId);
  if (!data) return null;
  const { map, nodes } = data;
  const isDone = buildIsDonePredicate(map.statusWorkflow ?? []);
  const tickets = fillTickets(nodes);
  const open = tickets.find((n) => !isDone(n.status) && n.status !== 'cancelled') ?? null;
  const base = {
    enabled: map.docsFill === true,
    openTicket: open ? { id: open.id, text: open.text, status: open.status } : null,
    started: tickets.length > 0,
  };
  if (!map.githubRepoOwner || !map.githubRepoName) {
    return { ...base, canFill: false, reason: 'no-repo', message: 'This map has no repository connected — the fleet writes the docs from the code.', offer: false };
  }
  if (!map.fleetId) {
    return { ...base, canFill: false, reason: 'no-fleet', message: 'No fleet works this map — the fleet writes the docs in its checkout of the repository.', offer: false };
  }
  return { ...base, canFill: true, reason: null, message: null, offer: tickets.length === 0 };
}

/**
 * "Fill the docs" (admin): the gap check, then a ticket for the map's fleet
 * with the gap list as its brief — none when every page is covered. An open
 * fill ticket is returned as it is (`created: false`).
 */
export async function startDocsFill(mapId: string, userId: string | null): Promise<DocsFillStart> {
  const ready = await docsFillReadiness(mapId);
  if (!ready) throw new DocsFillError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  if (!ready.canFill) throw new DocsFillError(409, ready.reason === 'no-repo' ? 'NO_REPO' : 'NO_FLEET', ready.message ?? 'This map cannot fill its docs');
  let gap: DocsGap;
  try {
    gap = await computeDocsGap(mapId);
  } catch (err) {
    throw new DocsFillError(502, 'REPO_UNREADABLE', `Could not read the repository's docs: ${err instanceof Error ? err.message : String(err)}`);
  }
  const data = (await mapDb.getMap(mapId))!;
  if (ready.openTicket) {
    const node = data.nodes.find((n) => n.id === ready.openTicket!.id) ?? null;
    return { node, created: false, gap, message: `A docs fill is under way: “${ready.openTicket.text}”.` };
  }
  if (gap.toWrite.length === 0) {
    return { node: null, created: false, gap, message: 'The docs already cover every reference page — nothing to fill.' };
  }
  const { map } = data;
  if (!map.rootNodeId) throw new DocsFillError(409, 'NO_ROOT', 'The map has no root node to put the ticket under');
  const reporter = userId ?? map.createdBy;
  let node = await nodeDb.createNode({
    mapId,
    parentId: map.rootNodeId,
    text: docsFillTicketTitle(map.name),
    description: docsFillBrief({ mapName: map.name, gap, readerOnly: await readerOnlyBriefRule(mapId) }),
    tags: [DOCS_FILL_TAG],
    createdBy: reporter,
    reportedBy: userReporter(reporter),
  });
  // The fleet stops at the open PR: MindBlown merges it after the check.
  if (node.approval && node.approval.merge !== 'pr-only') {
    node = (await nodeDb.setApproval(node.id, { ...node.approval, merge: 'pr-only' }, node.approval.state)) ?? node;
  }
  broadcast(mapId, { type: 'node:created', node });
  await recordEvent({
    mapId,
    nodeId: node.id,
    userId,
    eventType: 'node.created',
    newValue: { parentId: node.parentId, text: node.text, effortEstimate: null, priority: null, versionId: node.versionId ?? null },
  }).catch(() => {});
  return {
    node,
    created: true,
    gap,
    message: `Ticket created: “${node.text}” — ${gap.toWrite.length} page${gap.toWrite.length === 1 ? '' : 's'} to write. The fleet writes them from the code; they merge on their own when the check passes.`,
  };
}

/**
 * With the map's first showcase draft (showcaseDraft.startShowcaseDraft):
 * when the map's `docsFill` is on and no fill ever ran, start one. Best
 * effort — the draft never fails for it. Null when nothing was started.
 */
export async function fillWithFirstDraft(mapId: string, userId: string | null): Promise<DocsFillStart | null> {
  try {
    const ready = await docsFillReadiness(mapId);
    if (!ready || !ready.enabled || !ready.canFill || ready.started) return null;
    return await startDocsFill(mapId, userId);
  } catch (err) {
    console.warn(`[docs-fill] with the first draft on map ${mapId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** The gap list's targets, for the draft brief's "Where this lives" docs links. */
export function docsLinksForDraft(gap: DocsGap): Array<{ title: string; path: string; pending: boolean }> {
  return gap.pages.map((p) => ({ title: p.title, path: p.target, pending: p.status !== 'covered' }));
}

export interface DocsFillPr {
  number: number;
  title: string;
  body: string | null;
  url: string;
  headSha: string;
  headRef: string;
  /** owner/name of the repo the head branch lives in (a fork's differs); null when the forge did not say. */
  headRepo: string | null;
}

/**
 * Only the fleet's own branch for the fill ticket counts: a branch in the
 * same repo (so pushed by someone with write access — the fleet) named
 * `fleet/<first 8 of the ticket id>-…`, as the fleet names its branches.
 * Naming the ticket in a PR's text is not enough: on a public repo anyone
 * can open a PR from a fork that names it, and the fill merges on its own.
 */
export function isFleetFillBranch(repoFullName: string, pr: Pick<DocsFillPr, 'headRef' | 'headRepo'>, ticketId: string): boolean {
  if (!pr.headRepo || pr.headRepo.toLowerCase() !== repoFullName.toLowerCase()) return false;
  return pr.headRef.startsWith(`fleet/${ticketId.slice(0, 8)}-`);
}

export interface DocsFillCheckOptions {
  /** Test seam: the checker's model; otherwise the one the map's AI policy allows. */
  checker?: ChatProvider;
  /** Test seam: the repo tools for the model. */
  io?: DocCheckIo;
}

/** The docs fill ticket a PR names (`MindBlown: <id>` / `MindBlown refs: <id>`), on a map bound to this repo. */
async function fillTicketOf(repoFullName: string, pr: Pick<DocsFillPr, 'title' | 'body'>): Promise<CoreNode | null> {
  const text = `${pr.title}\n${pr.body ?? ''}`;
  for (const ref of new Set([...extractClosingNodeRefs(text), ...extractReferencedNodeRefs(text)])) {
    for (const id of await nodeDb.findNodeIdsByIdOnRepoMaps(ref, repoFullName)) {
      const node = await nodeDb.getNode(id);
      if (node && !node.deletedAt && node.tags.includes(DOCS_FILL_TAG)) return node;
    }
  }
  return null;
}

const decoder = new TextDecoder();
/** PR heads being checked now — `opened` and `synchronize` can arrive together. */
const inFlight = new Set<string>();

/**
 * A docs fill PR was opened or pushed: check every page and merge it as the
 * map's automation when every guard holds, else record why it waits. Null
 * when the PR is not a docs fill's. A head already checked is not checked
 * again; a merged fill is left alone.
 */
export async function checkDocsFillPr(repoFullName: string, pr: DocsFillPr, opts: DocsFillCheckOptions = {}): Promise<DocChange[] | null> {
  const ticket = await fillTicketOf(repoFullName, pr);
  if (!ticket) return null;
  if (!isFleetFillBranch(repoFullName, pr, ticket.id)) {
    console.warn(`[docs-fill] PR #${pr.number} on ${repoFullName} names fill ticket ${ticket.id} but is not the fleet's branch (${pr.headRepo ?? '?'}:${pr.headRef}) — not checked, waits for a person`);
    return null;
  }
  const key = `${ticket.mapId}#${pr.number}@${pr.headSha}`;
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  try {
    return await checkFillPr(repoFullName, ticket.mapId, pr, opts);
  } finally {
    inFlight.delete(key);
  }
}

async function checkFillPr(repoFullName: string, mapId: string, pr: DocsFillPr, opts: DocsFillCheckOptions): Promise<DocChange[] | null> {
  const before = await docChangesDb.listForPr(mapId, pr.number);
  if (before.some((c) => c.status === 'merged') || (before.length > 0 && before.every((c) => c.headSha === pr.headSha))) return before;

  const ctx = await getForgeContextForMap(mapId).catch(() => null);
  if (!ctx) {
    console.warn(`[docs-fill] map ${mapId} has no forge connection — PR #${pr.number} waits for a person`);
    return null;
  }
  const { forge, owner, repo } = ctx;

  // What the PR changes, read at the head the guards see.
  forgetRepoTree(mapId);
  const snap = await snapshot(mapId);
  const stats = await forge.listPullRequestFileStats(owner, repo, pr.number);
  const headTree = await forge.getRepoTree(owner, repo, pr.headSha);
  const headFiles = new Map(headTree.files.map((f) => [f.path, f]));
  const files: Array<DocsFillPrFile & { base: string | null }> = [];
  for (const s of stats) {
    const head = headFiles.get(s.path);
    if (!head) {
      files.push({ path: s.path, previousPath: s.previousPath, section: null, removed: true, base: null });
      continue;
    }
    if (!isDocsMarkdownPath(s.path)) {
      files.push({ path: s.path, previousPath: s.previousPath, section: null, base: null });
      continue;
    }
    const headText = decoder.decode(await forge.getBlob(owner, repo, head.sha));
    const base = snap.files.has(s.path) ? (await readRepoDoc(mapId, s.path)).text : null;
    files.push({ path: s.path, previousPath: s.previousPath, section: addedSection(base, headText), base });
  }

  const gap = await computeDocsGap(mapId).catch(() => null);
  const repoFiles = new Set(snap.files.keys());
  const pages = files.filter((f): f is typeof f & { section: string } => isDocsMarkdownPath(f.path) && !f.removed && !f.previousPath && f.section !== null);
  const noAi = (await getMapAiPolicy(mapId)) === 'none';
  const checker = noAi ? null : (opts.checker ?? (await resolveProviderForMap(mapId).catch(() => null)));

  const perPage: Array<{ file: (typeof pages)[number]; sources: string[]; scan: DocScanFinding[]; check: DocChangeCheck | null; hidden: string[] }> = [];
  for (const file of pages) {
    const sources = citedFiles(file.section, repoFiles);
    const scan = scanDocText(file.section, '');
    const hidden = await hiddenPathsCited(mapId, [file.section], sources);
    let check: DocChangeCheck | null = null;
    if (checker && sources.length > 0 && !scan.some((f) => f.blocking)) {
      try {
        const { answer } = await runRepoToolTurns(checker, DOC_CHECK_SYSTEM_PROMPT, checkMessage(file.path, file.section, sources), opts.io ?? readerRepoToolIo(mapId, checker), CHECK_TOKEN_BUDGET);
        check = parseDocCheckVerdict(answer);
      } catch (err) {
        console.warn(`[docs-fill] check of ${file.path} (PR #${pr.number}) failed:`, err instanceof Error ? err.message : err);
      }
    }
    perPage.push({ file, sources, scan, check, hidden });
  }

  // One decision for the PR: it merges whole or waits whole.
  const checks = perPage.map((p) => p.check);
  const combined: DocChangeCheck | null =
    checks.length === 0 || checks.some((c) => c === null)
      ? null
      : checks.some((c) => c!.verdict === 'fail')
        ? { verdict: 'fail', reasons: perPage.flatMap((p) => (p.check!.verdict === 'fail' ? p.check!.reasons.map((r) => `${p.file.path}: ${r}`) : [])) }
        : { verdict: 'pass', reasons: [] };
  const decision = docChangeMergeDecision({
    files: stats.map((s) => ({ path: s.path, additions: s.additions, deletions: s.deletions, ...(s.previousPath ? { previousPath: s.previousPath } : {}) })),
    policy: await mapMergeRiskPolicy(mapId),
    check: combined,
    scan: perPage.flatMap((p) => p.scan.map((f) => ({ ...f, reason: `of ${p.file.path} ${f.reason}` }))),
    usedToday: 0,
    hiddenCited: [...new Set(perPage.flatMap((p) => p.hidden))],
    markdown: perPage.flatMap((p) => docMarkdownProblems(p.file.section).map((m) => `${p.file.path}: ${m}`)),
  });
  const reasons = [
    ...docsFillPrIssues(files),
    ...perPage.filter((p) => p.sources.length === 0).map((p) => `${p.file.path} cites no file of the repo`),
    ...(noAi ? ["the map uses no AI, so the second check cannot run"] : []),
    ...decision.reasons.filter((r) => !(noAi && r === 'the second check did not answer')),
  ];

  let status: DocChange['status'] = 'waiting';
  let why = reasons;
  let mergeCommit: string | null = null;
  let mergedAt: Date | null = null;
  if (reasons.length === 0 && perPage.length > 0) {
    const merged = await tryMerge(mapId, pr.number, pr.headSha);
    if (merged.status === 'merged') {
      status = 'merged';
      mergeCommit = merged.mergeCommit;
      mergedAt = new Date();
    } else {
      status = merged.status;
      why = [merged.reason];
    }
  }

  await docChangesDb.deleteUnmergedForPr(mapId, pr.number);
  const out: DocChange[] = [];
  for (const p of perPage) {
    out.push(
      await docChangesDb.insertDocChange({
        mapId,
        source: 'fill',
        askedBy: null,
        topic: pageForPath(gap, p.file.path)?.title ?? 'Reference page',
        path: p.file.path,
        heading: sectionHeading(p.file.section, p.file.path),
        created: p.file.base === null,
        section: p.file.section,
        sources: p.sources,
        status,
        check: p.check,
        reasons: why,
        prNumber: pr.number,
        prUrl: pr.url,
        branch: pr.headRef,
        headSha: pr.headSha,
        mergeCommit,
        mergedAt,
      }),
    );
  }
  console.log(`[docs-fill] PR #${pr.number} on ${repoFullName}: ${perPage.length} page(s), ${status}${why.length ? ` — ${why.join('; ')}` : ''}`);
  broadcast(mapId, { type: 'showcase:updated' });
  return out;
}
