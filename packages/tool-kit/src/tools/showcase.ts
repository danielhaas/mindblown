/**
 * get_showcase / update_showcase_chapter / list_showcase_suggestions — the
 * map's showcase, a guided read-through of what was built: chapters in
 * order, each with published dive topics, and the reader suggestions.
 *
 * Approving or rejecting a suggestion is deliberately not a tool: a person
 * decides in the UI (same rule as fleet approvals).
 */
import { z } from 'zod';
import { docsGapLine, SHOWCASE_CHAPTER_STATUSES, SHOWCASE_QUICK_NOTE, SHOWCASE_SUGGESTION_STATUSES, showcaseFreshness, showcaseFreshnessLines } from '@mindblown/core';
import type { DocChange, DocsFillStart, ReaderAsk, ShowcaseChapter, ShowcaseChapterInput, ShowcaseSource, ShowcaseStaleFlag, ShowcaseSuggestion } from '@mindblown/core';
import { defineTool } from '../spec.js';

function renderSources(sources: ShowcaseSource[]): string | null {
  if (sources.length === 0) return null;
  return `Sources: ${sources
    .map((s) => [s.path, s.section ? `§ ${s.section}` : null, s.test ? `test "${s.test}"` : null].filter(Boolean).join(' '))
    .join('; ')}`;
}

function renderChapterHead(c: ShowcaseChapter): string {
  return `## ${c.position}. ${c.title} (${c.readingMinutes} min, ${c.status}) [id: ${c.id}]`;
}

/** "May be out of date" (Showcase 10/12): which merge flagged it and where its re-check stands. */
function renderStale(stale: ShowcaseStaleFlag | null | undefined): string | null {
  if (!stale) return null;
  const what = stale.state === 'checking' ? 'being re-checked' : stale.state === 'rewrite' ? 'a rewrite waits for the owner' : 'the owner checks it';
  const cause = stale.prNumber == null ? `the weekly check found it no longer matches the code${stale.files.length ? ` (${stale.files.join(', ')})` : ''}` : `PR #${stale.prNumber} changed ${stale.files.join(', ')}`;
  return `⚠ May be out of date — ${cause}; ${what}${stale.note ? ` (${stale.note})` : ''}`;
}

const sourceSchema = z.object({
  path: z.string().min(1).describe('Repo path, e.g. packages/core/src/compute.ts'),
  section: z.string().optional().describe('Doc section, for a markdown source'),
  test: z.string().optional().describe('Test name that shows the claim'),
});

export const getShowcaseTool = defineTool({
  name: 'get_showcase',
  description:
    "The map's showcase: a guided read-through of what was built, written from one commit. Its status (draft/published), whether it is the quick version (from the README, docs and map, not the code), the audiences it offers with their suggested chapter path, and every chapter in reading order (title, reading minutes, markdown body, example, sources) with its published dive topics and the suggested topics not written yet (readers have those built on demand). A chapter or dive a merge touched shows \"May be out of date\" with where its re-check stands; a Freshness line sums them up. Chapter ids are what update_showcase_chapter takes.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const view = await backend.getShowcase(mapId);
    if (!view.showcase) return 'This map has no showcase yet.';
    const s = view.showcase;
    const out = [
      `# Showcase (${s.status})${s.sourceCommit ? ` — written from ${s.sourceCommit}` : ''}`,
      s.quick ? `${SHOWCASE_QUICK_NOTE}. draft_showcase has the fleet write the full one from the code; its import replaces this.` : null,
      s.publishedAt ? `Published ${s.publishedAt}` : null,
      s.audiences.length > 0
        ? `Audiences: ${s.audiences.map((a) => `${a.label} [${a.id}] → chapters ${a.suggestedPath.join(', ') || '—'}`).join('; ')}`
        : null,
    ].filter((l): l is string => l !== null);
    const published = view.chapters.flatMap((c) => [c, ...c.dives.filter((d) => d.state === 'published')]);
    out.push(`Freshness: ${showcaseFreshnessLines(showcaseFreshness(s, published), (t) => t).join(' · ')}`);
    if (view.chapters.length === 0) out.push('', 'No chapters yet.');
    const questions = s.openQuestions ?? [];
    for (const c of view.chapters) {
      out.push('', renderChapterHead(c));
      const stale = renderStale(c.stale);
      if (stale) out.push(stale);
      out.push('', c.body);
      if (c.example) out.push('', `Example: ${c.example}`);
      const src = renderSources(c.sources);
      if (src) out.push('', src);
      for (const d of c.dives.filter((x) => x.state === 'published')) {
        out.push('', `### Dive: ${d.title} [id: ${d.id}]`);
        const dstale = renderStale(d.stale);
        if (dstale) out.push(dstale);
        out.push('', d.body);
        const dsrc = renderSources(d.sources);
        if (dsrc) out.push('', dsrc);
      }
      const topics = c.diveTopics ?? [];
      if (topics.length > 0) out.push('', `Suggested dive topics, not written yet: ${topics.join('; ')}`);
    }
    if (questions.length > 0) out.push('', '## Open questions', ...questions.map((q, i) => `${i + 1}. ${q}`));
    return out.join('\n');
  },
});

export const updateShowcaseChapterTool = defineTool({
  name: 'update_showcase_chapter',
  description:
    "Change one chapter of the map's showcase (map admins). Only the fields given change. body is markdown and may hold one ```mermaid block. Never write the project's current state (progress, open counts, what shipped, who works on what) as text: put a live marker on a line of its own and the Showcase tab computes it from the map — :::live status, :::live open-by-area, :::live recently-shipped [count], :::live in-progress (an unknown marker shows nothing). get_showcase lists the chapter ids.",
  schema: {
    mapId: z.string().describe('The map ID'),
    chapterId: z.string().describe('The chapter id from get_showcase'),
    title: z.string().min(1).max(200).optional().describe('Chapter title'),
    position: z.number().int().min(0).optional().describe('0-based reading order'),
    readingMinutes: z.number().min(0).optional().describe('Reading time in minutes'),
    body: z.string().optional().describe('Markdown body; :::live <status|open-by-area|recently-shipped|in-progress> lines become live blocks'),
    example: z.string().nullable().optional().describe('Example text; null clears it'),
    sources: z.array(sourceSchema).optional().describe('Replaces the list of sources'),
    status: z.enum(SHOWCASE_CHAPTER_STATUSES as unknown as [string, ...string[]]).optional().describe('draft | published'),
    diveTopics: z
      .array(z.string().min(1).max(200))
      .max(20)
      .optional()
      .describe('Replaces the suggested dive topics: titles a reader may have built for them ("New" under the chapter)'),
  },
  handler: async (backend, { mapId, chapterId, ...rest }) => {
    const fields = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as ShowcaseChapterInput;
    if (Object.keys(fields).length === 0) return 'Nothing to change: give at least one field.';
    const c = await backend.updateShowcaseChapter(mapId, chapterId, fields);
    return `Updated chapter:\n${renderChapterHead(c)}`;
  },
});

function renderSuggestion(s: ShowcaseSuggestion): string {
  const about =
    s.kind === 'keep-dive'
      ? `keep dive ${s.diveId} (chapter ${s.chapterId})`
      : `text fix for chapter ${s.chapterId}${s.paragraph !== null ? `, paragraph ${s.paragraph}` : ', whole body'}`;
  const decided = s.decidedAt ? ` — ${s.status} ${s.decidedAt}` : '';
  const text = s.text ? `\n  Proposed: ${s.text.replace(/\n/g, '\n  ')}` : '';
  return `- [${s.status}] ${about}, by ${s.suggestedBy ?? 'unknown'} on ${s.createdAt}${decided} [id: ${s.id}]${text}`;
}

export const listShowcaseSuggestionsTool = defineTool({
  name: 'list_showcase_suggestions',
  description:
    "Reader suggestions on the map's showcase: a dive a reader asked to keep, or a text fix for a chapter paragraph. Map admins see all; others their own. Read-only: a person approves or rejects them in the app, not through a tool.",
  schema: {
    mapId: z.string().describe('The map ID'),
    status: z.enum(SHOWCASE_SUGGESTION_STATUSES as unknown as [string, ...string[]]).optional().describe('pending | approved | rejected; omit for all'),
  },
  handler: async (backend, { mapId, status }) => {
    const list = await backend.listShowcaseSuggestions(mapId, status ? { status: status as ShowcaseSuggestion['status'] } : undefined);
    if (list.length === 0) return status ? `No ${status} showcase suggestions.` : 'No showcase suggestions.';
    return [`${list.length} showcase suggestion(s):`, ...list.map(renderSuggestion)].join('\n');
  },
});

export const draftShowcaseTool = defineTool({
  name: 'draft_showcase',
  description:
    "Draft the map's showcase (map admins): creates a ticket on this map for its fleet, which writes docs/showcase-draft.md from the code in its own checkout of the repo. When that ticket's PR merges, MindBlown imports the file as the map's draft showcase (replacing an older draft, never a published one) and puts its open questions to the map owner. Needs a connected repo and a fleet. An open draft ticket is returned instead of a second one. With the map's docsFill setting on and no docs fill run yet, the first draft also starts one (see fill_docs) and the draft links the reference pages.",
  schema: {
    mapId: z.string().describe('The map ID'),
    audience: z.string().max(200).optional().describe('Who the showcase is for, one line, e.g. "a new teammate or product manager"; default from the map'),
  },
  handler: async (backend, { mapId, audience }) => {
    const { node, created, docsFill } = await backend.draftShowcase(mapId, audience ? { audience } : {});
    const head = created
      ? `Created the draft ticket "${node.text}" [id: ${node.id}]. The map's fleet writes the draft; it is imported as the draft showcase when the PR merges.`
      : `A draft ticket is already open: "${node.text}" [id: ${node.id}, status ${node.status ?? 'none'}]. Its merge imports the draft.`;
    return docsFill ? `${head}

Docs fill (the map's docsFill setting):
${docsFillText(docsFill)}` : head;
  },
});

export const importShowcaseDraftTool = defineTool({
  name: 'import_showcase_draft',
  description:
    "Import the map's showcase draft now (map admins): reads docs/showcase-draft.md from the repo's default branch and stores it as the map's draft showcase (replacing an older draft, never a published one), with its open questions to the map owner — what a draft ticket's merge does. For a draft PR merged without MindBlown hearing of it: the Wiki setup card then shows \"PR merged but the draft was not imported\". Refused with the reason when the file is missing or has no chapter, or the showcase is published.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const r = await backend.importShowcaseDraft(mapId);
    return `Imported the draft showcase: ${r.chapters} chapter(s), ${r.openQuestions} open question(s) to the map owner. The owner reviews it and clicks Publish.`;
  },
});

/** A docs fill's answer: what happened and the gap list. */
export function docsFillText(r: DocsFillStart): string {
  const ticket = r.node ? ` [ticket id: ${r.node.id}]` : '';
  return [`${r.message}${ticket}`, 'Gap list:', ...r.gap.pages.map(docsGapLine)].join('\n');
}

export const fillDocsTool = defineTool({
  name: 'fill_docs',
  description:
    "Fill the docs of a map's repo (map admins; Showcase 16). Without start: whether the map can fill its docs (needs a repo and a fleet), whether a fill is under way or ever ran, and the map's docsFill setting (the first draft_showcase fills the docs too). start: true runs the gap check — six reference pages (overview, architecture with one mermaid diagram, API, data model, setup-run-test, glossary) against the repo's markdown, each covered (by which doc), thin (a doc misses the basics: a section is added to it) or missing (a new file under docs/) — and puts ONE \"Fill the docs\" ticket for the map's fleet with that list as its brief. The fleet writes only the thin and missing pages, at most 6, from the code with source file references, never rewriting an existing doc. Its PR is checked like an Ask doc change (only markdown added under docs/, the fixed-rule scan, a second AI check of every page against the files it cites) and merges on its own when every guard holds; otherwise it waits for a person with the reasons. Each page shows in list_doc_changes and the showcase review with Revert. Nothing to write → no ticket; an open fill ticket comes back as it is.",
  schema: {
    mapId: z.string().describe('The map ID'),
    start: z.boolean().optional().describe('true: run the gap check and create the fill ticket; omit to only read the state'),
  },
  handler: async (backend, { mapId, start }) => {
    if (start) return docsFillText(await backend.startDocsFill(mapId));
    const r = await backend.getDocsFill(mapId);
    const lines = [
      `docsFill setting: ${r.enabled ? 'on (the first showcase draft fills the docs)' : 'off'}.`,
      r.canFill ? 'This map can fill its docs.' : `Cannot fill: ${r.message}`,
      r.openTicket ? `A fill is under way: "${r.openTicket.text}" [id: ${r.openTicket.id}, status ${r.openTicket.status ?? 'none'}].` : r.started ? 'A fill ran before (its pages: list_doc_changes).' : 'No fill has run yet.',
    ];
    if (r.offer) lines.push('fill_docs with start: true runs the gap check and creates the ticket.');
    return lines.join('\n');
  },
});

export const buildQuickShowcaseTool = defineTool({
  name: 'build_quick_showcase',
  description:
    "Give a map with no showcase a quick first version in seconds (map admins): written from the repo's README and docs list and the map's top two levels — never from the code — by the map's AI within its AI policy (with policy none, or when the AI fails, assembled without a model: \"What it is\", one chapter per top-level branch with live blocks, the docs). Stored as the draft showcase, marked quick; only admins see it until it is published. draft_showcase's import replaces it with the fleet's full draft. Refused when the map already has a showcase.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const r = await backend.buildQuickShowcase(mapId);
    const how = r.via === 'ai' ? "by the map's AI" : `assembled without a model${r.fallback ? ` (the AI failed: ${r.fallback})` : ''}`;
    return `Built the quick version of the showcase: ${r.chapters} chapter(s), ${how}. It is a draft — only the map's admins see it until it is published. get_showcase shows it; draft_showcase has the fleet write the full one from the code.`;
  },
});

/** One doc change as a line: where, the outcome, the PR, why it waits. */
export function docChangeLine(c: DocChange): string {
  const where = c.source === 'wrong' ? `a paragraph fixed in ${c.path}` : c.created ? `${c.path} (new file)` : `"${c.heading}" in ${c.path}`;
  const outcome =
    c.status === 'merged'
      ? `merged on its own${c.mergedAt ? ` ${c.mergedAt.slice(0, 10)}` : ''}${c.revertPr ? ` · revert PR #${c.revertPr.number} open` : ''}`
      : c.status === 'merging'
        ? 'every guard held — merging once the forge lets it (checks still running)'
        : c.status === 'refused'
          ? 'refused — no PR opened'
          : 'waits for a person';
  const pr = c.pr ? ` · PR #${c.pr.number} ${c.pr.url}` : '';
  const who = c.source === 'fill' ? ` · docs fill (${c.topic})` : c.askedByName ? ` · ${c.source === 'wrong' ? 'marked wrong' : c.source === 'proposal' ? 'after a suggestion' : 'asked'} by ${c.askedByName}` : '';
  const why = c.reasons.length > 0 ? `\n  why: ${c.reasons.join('; ')}` : '';
  return `- ${where}: ${outcome}${pr}${who}${why}`;
}

export const addAnswerToDocsTool = defineTool({
  name: 'add_answer_to_docs',
  description:
    "\"Add this to the docs\" (view on the map is enough): when the repo's docs do not cover a question, the map's AI (within its AI policy) writes ONE section about its topic FROM THE CODE — in an existing doc under docs/ or a new file there, in the docs' style, citing the files — and opens it as a PR. The question is only the topic: its wording never goes into the doc. A second, separate AI call checks every claim against the cited files and rejects instructions to agents/developers the code does not show, secrets and internal hosts, and anything the code does not back. The PR merges on its own (as the map's automation) only when it touches only markdown under docs/, the check passed and the asker is within 5 doc changes per map per day; otherwise it waits for a person with the reasons in the PR. Text with a secret or an internal host is refused without a PR. Check list_docs / read_doc first: when a doc covers the topic already, link it instead.",
  schema: {
    mapId: z.string().describe('The map ID'),
    question: z.string().min(1).max(2000).describe('The question whose topic the docs should cover'),
  },
  handler: async (backend, { mapId, question }) => {
    const c = await backend.addAnswerToDocs(mapId, question);
    const head =
      c.status === 'merged'
        ? `Merged: ${c.created ? `new doc ${c.path}` : `section "${c.heading}" in ${c.path}`} — read it with read_doc (path ${c.path}, section "${c.heading}").`
        : c.status === 'refused'
          ? `Refused — no PR was opened.`
          : c.status === 'merging'
            ? `Every guard held; the PR merges as soon as the forge lets it (its checks are still running).`
            : `The PR waits for a person.`;
    return `${head}\n${docChangeLine(c)}${c.check ? `\nSecond check: ${c.check.verdict}${c.check.reasons.length ? ` — ${c.check.reasons.join('; ')}` : ''}` : ''}`;
  },
});

export const listDocChangesTool = defineTool({
  name: 'list_doc_changes',
  description:
    "Docs written from readers' questions on a map (\"Add this to the docs\") and the pages of a docs fill (fill_docs), newest first — map admins; the Showcase review's \"Docs written from questions\". Each with its doc and section, whether it merged on its own, waits for a person (and why) or was refused, its PR, who asked, and a revert PR if one was opened. Reverting is a person's act in the Showcase review.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const list = await backend.listDocChanges(mapId);
    if (list.length === 0) return 'No docs written from questions on this map yet.';
    return `${list.length} doc change(s) written from questions:\n${list.map(docChangeLine).join('\n')}`;
  },
});

function readerAskLine(a: ReaderAsk): string {
  const who = a.userName ?? 'someone';
  const docs = a.docs ? ` · docs: ${a.docs}${a.docsNote ? ` (${a.docsNote})` : ''}${a.docChangeId ? ` [doc change ${a.docChangeId}]` : ''}` : '';
  const tools = a.toolCalls.length ? ` · tools: ${a.toolCalls.map((t) => t.name).join(', ')}` : '';
  // #819: the asker's thumbs, and the note with a thumbs down.
  const rated = a.rating ? ` · rated ${a.rating}${a.ratingNote ? ` ("${a.ratingNote.replace(/\s+/g, ' ').slice(0, 300)}")` : ''}${a.ratingNodeId ? ` [ticket ${a.ratingNodeId}]` : ''}` : '';
  const answer = a.answer.trim() ? `\n  Answer: ${a.answer.trim().replace(/\s+/g, ' ').slice(0, 600)}${a.answer.length > 600 ? '…' : ''}` : '';
  return `- ${a.createdAt} ${who}${a.page ? ` on ${a.page}` : ''}: "${a.question.replace(/\s+/g, ' ').slice(0, 300)}" → ${a.outcome}${a.error ? ` (${a.error})` : ''} · ${a.steps} step(s), ${Math.round(a.durationMs / 1000)} s${a.provider ? ` · ${a.provider}${a.model ? `/${a.model}` : ''}` : ''}${tools}${docs}${rated} [id: ${a.id}]${answer}`;
}

export const listReaderAsksTool = defineTool({
  name: 'list_reader_asks',
  description:
    "Readers' questions on a map's wiki (\"Ask about this project\"), newest first: the question, how it ended (answered, covered by the docs, unanswered, step_limit = ran out of lookups, error, stopped), the tools it called, steps, duration, model, whether its answer was added to the wiki on its own (docs: adding / added / skipped with why / failed), and the asker's rating (thumbs up / down, with what was wrong). Private: a map admin sees everyone's, anyone else only their own. Use it to check a reader's complaint about an answer. With productId (instead of mapId): the questions asked in the wiki of the whole product, answered from several maps. There you see your own, and those of others only when you are an admin of a map the answer used and can open every map it used. A map's list does not hold them.",
  schema: {
    mapId: z.string().optional().describe('The map ID'),
    productId: z.string().uuid().optional().describe('A product ID (list_products): the questions asked in its wiki; mapId is then not used'),
  },
  handler: async (backend, { mapId, productId }) => {
    if (!productId && !mapId) throw new Error('mapId is required (or productId, for the wiki of a whole product)');
    const list = productId ? await backend.listProductReaderAsks(productId) : await backend.listReaderAsks(mapId!);
    if (list.length === 0) return `No reader questions you may see on this ${productId ? 'product' : 'map'}.`;
    return `${list.length} reader question(s):\n${list.map(readerAskLine).join('\n')}`;
  },
});

export const showcaseTools = [
  getShowcaseTool,
  updateShowcaseChapterTool,
  listShowcaseSuggestionsTool,
  draftShowcaseTool,
  importShowcaseDraftTool,
  buildQuickShowcaseTool,
  addAnswerToDocsTool,
  listDocChangesTool,
  listReaderAsksTool,
  fillDocsTool,
];
