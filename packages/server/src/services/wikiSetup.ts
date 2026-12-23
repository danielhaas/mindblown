/**
 * The Wiki setup card (rules in core wikiSetup.ts): what is still open
 * before a map's wiki is ready for readers, read from the services that
 * own each piece — the repo binding, the AI policy, the docs gap check
 * (services/docsFill.ts), the tour and its draft ticket
 * (services/showcaseDraft.ts), the weekly docs check, the weekly mail, and
 * what readers may see (services/readerVisibility.ts).
 *
 *   wikiSetupStatus(mapId)          — every step, done / open / not possible (admin; the route asks)
 *   scanReaderCitations(mapId)      — what readers do not see, and the reader-visible docs
 *                                     and tour sections that name one of those files anyway
 *   fileReaderFix(mapId, userId)    — "File a fix": a ticket for the map's fleet to rewrite them
 *   setWikiSetupDismissed(mapId, …) — the steps the owner does not want
 *
 * Every repo read goes through the map's ForgeClient (services/repoDocs
 * snapshot): a GitHub App repo and a Gitea one read the same way.
 */
import { eq } from 'drizzle-orm';
import {
  buildIsDonePredicate,
  checkWikiSetupDismissed,
  hiddenProbePath,
  pathsNamedIn,
  readerHiddenByPath,
  readerHiddenPathReason,
  readWikiSetupDismissed,
  userReporter,
  wikiSetupSteps,
  WIKI_READER_FIX_TAG,
  SHOWCASE_DRAFT_TAG,
  type DocsGap,
  type Node as CoreNode,
  type WikiCitationHit,
  type WikiReaderSummary,
  type WikiSetupStatus,
  type WikiSetupStepId,
  type WikiSetupTicket,
} from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as fleetDb from '../db/fleets.js';
import * as showcaseDb from '../db/showcase.js';
import * as weeklyDb from '../db/weeklyDigests.js';
import { recordEvent } from '../db/events.js';
import { resolveProviderForPolicy } from '../ai/policy.js';
import { getMapForgeKind } from '../lib/githubContext.js';
import { forgeProblemForMap } from '../lib/forgeProblem.js';
import { broadcast } from '../ws.js';
import { computeDocsGap, docsFillReadiness } from './docsFill.js';
import { getReaderVisibility } from './readerVisibility.js';
import { blob, DOC_PATH, hiddenReasons, readerGateForMap, readerOnlyBriefRule, snapshot } from './repoDocs.js';
import { wikiStructureState } from './wikiTopics.js';
import { showcaseDraftReadiness } from './showcaseDraft.js';

export class WikiSetupError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 502,
    readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'NO_REPO' | 'NO_FLEET' | 'NO_ROOT' | 'REPO_UNREADABLE',
    message: string,
  ) {
    super(message);
  }
}

/** Docs the citation scan reads at most, and their size. */
const SCAN_MAX_DOCS = 200;
const SCAN_MAX_BYTES = 200_000;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The folder or rule a path is hidden by, as the card groups them: `deploy/`, `matches **\/.env{,.*}`. */
function pathReasonLabel(reason: string): string {
  const m = /^it sits in (\S+), which is hidden from readers$/.exec(reason);
  return m ? m[1] : reason.replace(/^it /, '');
}

/** The hidden paths among `named` (a folder probed by a file in it), on one reader gate. */
async function hiddenAmong(gate: Awaited<ReturnType<typeof readerGateForMap>>, named: string[]): Promise<Set<string>> {
  const unique = [...new Set(named)];
  const reasons = await hiddenReasons(gate, unique.map(hiddenProbePath));
  return new Set(unique.filter((_, i) => reasons[i]));
}

/**
 * The `readers` step: the repo's files hidden from readers, by reason, and every
 * reader-visible doc, tour chapter and published dive that names one of
 * them — in its text, its links or its "Where this lives" / sources (the
 * leak the writers' gate closes for new text; this finds the old one).
 * Throws when the repo cannot be read.
 */
export async function scanReaderCitations(mapId: string): Promise<WikiReaderSummary> {
  const snap = await snapshot(mapId);
  const { setting } = await getReaderVisibility(mapId);
  const gate = await readerGateForMap(mapId, null);

  const byReason = new Map<string, number>();
  const count = (label: string) => byReason.set(label, (byReason.get(label) ?? 0) + 1);
  let hiddenFiles = 0;
  const docs: string[] = [];
  for (const path of snap.files.keys()) {
    if (readerHiddenByPath(path, setting)) {
      hiddenFiles++;
      count(pathReasonLabel(readerHiddenPathReason(path, setting)!));
    } else if (DOC_PATH.test(path)) {
      docs.push(path);
    }
  }
  // The text rule: a doc whose text holds a secret or an internal host.
  const docReasons = await hiddenReasons(gate, docs);
  const visibleDocs: string[] = [];
  docs.forEach((path, i) => {
    const reason = docReasons[i];
    if (reason) {
      hiddenFiles++;
      count(pathReasonLabel(reason));
    } else visibleDocs.push(path);
  });

  // Reader-visible docs: what they name.
  const readable = visibleDocs.filter((p) => snap.files.get(p)!.size <= SCAN_MAX_BYTES).sort((a, b) => a.localeCompare(b));
  const toScan = readable.slice(0, SCAN_MAX_DOCS);
  const skippedDocs = visibleDocs.length - toScan.length;
  const candidates: Array<Omit<WikiCitationHit, 'paths'> & { named: string[] }> = [];
  const decoder = new TextDecoder();
  for (const path of toScan) {
    const text = decoder.decode(await blob(snap, snap.files.get(path)!));
    candidates.push({ kind: 'doc', id: path, title: path, named: pathsNamedIn(text) });
  }

  // The tour: every chapter and every published dive (what readers read).
  let chapters = 0;
  let dives = 0;
  const showcase = await showcaseDb.getShowcase(mapId);
  if (showcase) {
    const chs = await showcaseDb.listChapters(showcase.id);
    chapters = chs.length;
    const sourcesOf = (sources: Array<{ path: string }>) => sources.map((s) => s.path.trim().replace(/^\.?\/+/, '')).filter(Boolean);
    for (const c of chs) {
      candidates.push({ kind: 'chapter', id: c.id, title: c.title, named: [...pathsNamedIn([c.body, c.example ?? ''].join('\n')), ...sourcesOf(c.sources)] });
    }
    const published = (await showcaseDb.listDives(chs.map((c) => c.id))).filter((d) => d.state === 'published');
    dives = published.length;
    for (const d of published) {
      candidates.push({ kind: 'dive', id: d.id, chapterId: d.chapterId, title: d.title, named: [...pathsNamedIn(d.body), ...sourcesOf(d.sources)] });
    }
  }

  const hidden = await hiddenAmong(gate, candidates.flatMap((c) => c.named));
  const hits: WikiCitationHit[] = [];
  for (const { named, ...c } of candidates) {
    const paths = [...new Set(named.filter((p) => hidden.has(p)))].sort((a, b) => a.localeCompare(b));
    if (paths.length > 0) hits.push({ ...c, paths });
  }
  return {
    hiddenFiles,
    byReason: [...byReason].map(([reason, n]) => ({ reason, count: n })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    scanned: { docs: toScan.length, chapters, dives },
    skippedDocs,
    hits,
  };
}

function openTickets(nodes: CoreNode[], tag: string, isDone: (s: string | null) => boolean): CoreNode[] {
  return nodes
    .filter((n) => !n.deletedAt && n.tags.includes(tag) && !isDone(n.status) && n.status !== 'cancelled')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The map's tickets with this tag that are done, newest first. */
function doneTickets(nodes: CoreNode[], tag: string, isDone: (s: string | null) => boolean): CoreNode[] {
  return nodes.filter((n) => !n.deletedAt && n.tags.includes(tag) && isDone(n.status)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const ticketOf = (n: CoreNode | undefined | null): WikiSetupTicket | null => (n ? { id: n.id, text: n.text, status: n.status } : null);

async function readDismissed(mapId: string): Promise<WikiSetupStepId[]> {
  const [row] = await db.select({ v: maps.wikiSetupDismissed }).from(maps).where(eq(maps.id, mapId));
  return readWikiSetupDismissed(row?.v);
}

/** Every step of the card; null = no such map. */
export async function wikiSetupStatus(mapId: string): Promise<WikiSetupStatus | null> {
  const data = await mapDb.getMap(mapId);
  if (!data) return null;
  const { map, nodes } = data;
  const isDone = buildIsDonePredicate(map.statusWorkflow ?? []);
  const hasRepo = !!(map.githubRepoOwner && map.githubRepoName);
  const aiPolicy = map.aiPolicy ?? 'any';

  const [forgeKind, problem, fleet, aiModel, docsFill, draft, showcase, weekly, dismissed, structure] = await Promise.all([
    getMapForgeKind(mapId).catch(() => null),
    hasRepo ? forgeProblemForMap(map).catch(() => null) : Promise.resolve(null),
    map.fleetId ? fleetDb.getFleet(map.fleetId) : Promise.resolve(null),
    aiPolicy === 'none' ? Promise.resolve(null) : resolveProviderForPolicy(aiPolicy).then((p) => p.model, () => null),
    docsFillReadiness(mapId),
    showcaseDraftReadiness(mapId),
    showcaseDb.getShowcase(mapId),
    weeklyDb.getMapWeekly(mapId),
    readDismissed(mapId),
    map.archivedAt ? null : wikiStructureState(mapId),
  ]);

  // The repo reads: only when the map names a repo it can reach.
  let gap: DocsGap | null = null;
  let gapError: string | null = null;
  let readers: WikiReaderSummary | null = null;
  let readersError: string | null = null;
  if (hasRepo && !problem) {
    [gap, readers] = await Promise.all([
      computeDocsGap(mapId).catch((err) => {
        gapError = errorText(err);
        return null;
      }),
      scanReaderCitations(mapId).catch((err) => {
        readersError = errorText(err);
        return null;
      }),
    ]);
  } else if (problem) {
    gapError = readersError = problem.message;
  }

  const steps = wikiSetupSteps({
    repo: hasRepo ? { owner: map.githubRepoOwner!, name: map.githubRepoName!, forgeKind, problem: problem?.message ?? null } : null,
    fleet: fleet ? { name: fleet.name } : null,
    aiPolicy,
    aiModel,
    gap,
    gapError,
    docsFillTicket: docsFill?.openTicket ?? null,
    structure,
    tour: showcase ? { status: showcase.status === 'published' ? 'published' : 'draft' } : null,
    tourTicket: draft?.openTicket ?? null,
    tourTicketDone: ticketOf(doneTickets(nodes, SHOWCASE_DRAFT_TAG, isDone)[0]),
    docDriftSweep: map.docDriftSweep === true,
    weekly: weekly ?? { enabled: false, weekday: 5 },
    readers,
    readersError,
    readerFixTicket: ticketOf(openTickets(nodes, WIKI_READER_FIX_TAG, isDone)[0]),
    dismissed,
  });
  return { mapId, mapName: map.name, ...steps, aiModel, weekly: weekly ?? { enabled: false, weekday: 5 }, gap, readers };
}

/** Save the steps the owner does not want; returns the new list. */
export async function setWikiSetupDismissed(mapId: string, input: unknown): Promise<WikiSetupStepId[]> {
  const r = checkWikiSetupDismissed(input);
  if ('error' in r) throw new WikiSetupError(400, 'VALIDATION_ERROR', r.error);
  const updated = await db.update(maps).set({ wikiSetupDismissed: r.value }).where(eq(maps.id, mapId)).returning({ id: maps.id });
  if (updated.length === 0) throw new WikiSetupError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  return r.value;
}

/** The fix ticket's title. */
export function readerFixTicketTitle(mapName: string, hits: number): string {
  return `Wiki: rewrite ${hits === 1 ? 'the section' : `${hits} sections`} of ${mapName} that cite${hits === 1 ? 's' : ''} files hidden from readers`;
}

const tick = (p: string) => `\`${p}\``;

/** The fix ticket's brief: what cites what, and how to rewrite each from files readers may see. */
export function readerFixBrief(ctx: { mapId: string; mapName: string; hits: WikiCitationHit[]; readerOnly: string[] }): string {
  const docs = ctx.hits.filter((h) => h.kind === 'doc');
  const tour = ctx.hits.filter((h) => h.kind !== 'doc');
  const lines = [
    `Some docs and tour sections of ${ctx.mapName} name files that readers of the wiki may not see. Everyone the map is shared with reads them. Rewrite these sections from files readers may see.`,
    '',
    '## What cites a hidden file',
    '',
    ...docs.map((h) => `- Doc ${tick(h.id)} names ${h.paths.map(tick).join(', ')}`),
    ...tour.map((h) =>
      h.kind === 'chapter'
        ? `- Tour chapter “${h.title}” (chapter id ${tick(h.id)}) names ${h.paths.map(tick).join(', ')}`
        : `- Tour dive “${h.title}” (dive id ${tick(h.id)}, in chapter ${tick(h.chapterId ?? '')}) names ${h.paths.map(tick).join(', ')}`,
    ),
    '',
    '## What to do',
    '',
  ];
  let n = 1;
  if (docs.length > 0) {
    lines.push(
      `${n++}. **Docs.** In each doc listed, rewrite the passages that name these files: say what a reader needs to know from files they may see, or leave it out. Remove links to the hidden files and their entries in \`Sources:\` lines. Keep the rest of each doc as it is. Change only these markdown files, and open a PR.`,
    );
  }
  if (tour.some((h) => h.kind === 'chapter')) {
    lines.push(
      `${n++}. **Tour chapters.** The tour lives in MindBlown, not in the repo. Rewrite each chapter's text and its "Where this lives" sources without the hidden files with \`update_showcase_chapter\` (mapId ${tick(ctx.mapId)}, the chapter id above; \`get_showcase\` shows the chapter as it is). It needs admin on the map: if it is refused, put the rewritten chapter text in a comment on this ticket for the owner.`,
    );
  }
  if (tour.some((h) => h.kind === 'dive')) {
    lines.push(`${n++}. **Tour dives.** No tool changes a dive: put the rewritten dive text in a comment on this ticket for the owner.`);
  }
  lines.push(
    '',
    '## Rules',
    '',
    ...ctx.readerOnly,
    '- Never write secrets, tokens, keys, passwords, internal hostnames or IP addresses, or values from env/config files.',
    '- No code changes, no change to CI files.',
    '',
    'Done when: no listed doc or tour section names a file hidden from readers, and the docs PR is open (or there were no docs to change).',
  );
  return lines.join('\n');
}

/**
 * "File a fix" (admin): a ticket for the map's fleet to rewrite every doc
 * and tour section that cites a file hidden from readers. An open fix
 * ticket comes back as it is (`created: false`); nothing to fix → no ticket.
 */
export async function fileReaderFix(mapId: string, userId: string | null): Promise<{ node: CoreNode | null; created: boolean; hits: WikiCitationHit[]; message: string }> {
  const data = await mapDb.getMap(mapId);
  if (!data) throw new WikiSetupError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  const { map, nodes } = data;
  if (!map.githubRepoOwner || !map.githubRepoName) throw new WikiSetupError(409, 'NO_REPO', 'This map has no repository connected');
  if (!map.fleetId) throw new WikiSetupError(409, 'NO_FLEET', 'No fleet works this map — rewrite the sections by hand');
  let summary: WikiReaderSummary;
  try {
    summary = await scanReaderCitations(mapId);
  } catch (err) {
    throw new WikiSetupError(502, 'REPO_UNREADABLE', `Could not read the repository: ${errorText(err)}`);
  }
  const open = openTickets(nodes, WIKI_READER_FIX_TAG, buildIsDonePredicate(map.statusWorkflow ?? []))[0];
  if (open) return { node: open, created: false, hits: summary.hits, message: `A fix is under way: “${open.text}”.` };
  if (summary.hits.length === 0) return { node: null, created: false, hits: [], message: 'No doc or tour section cites a file hidden from readers — nothing to fix.' };
  if (!map.rootNodeId) throw new WikiSetupError(409, 'NO_ROOT', 'The map has no root node to put the ticket under');
  const reporter = userId ?? map.createdBy;
  let node = await nodeDb.createNode({
    mapId,
    parentId: map.rootNodeId,
    text: readerFixTicketTitle(map.name, summary.hits.length),
    description: readerFixBrief({ mapId, mapName: map.name, hits: summary.hits, readerOnly: await readerOnlyBriefRule(mapId) }),
    tags: [WIKI_READER_FIX_TAG],
    createdBy: reporter,
    reportedBy: userReporter(reporter),
  });
  // Like the docs fill: the fleet stops at the open PR, so the docs check (hidden citations) runs before it merges.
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
  return { node, created: true, hits: summary.hits, message: `Ticket created: “${node.text}”.` };
}
