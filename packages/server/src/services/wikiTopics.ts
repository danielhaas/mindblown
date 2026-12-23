/**
 * Wiki topics — the one place REST and the chat backend share (rules in
 * core wikiTopics.ts):
 *
 *   - the doc list a person gets, with the map's topics and each page's
 *     topic on it. The list is what they may see (services/repoDocs), so a
 *     page that is hidden, deleted, or not merged yet never shows up by its
 *     topic; a reader also gets no topic that only such pages have;
 *   - add / rename / move / delete a topic, set one page's topic, propose a
 *     new page with its topic (kept by path, so it applies once the file is
 *     on the default branch);
 *   - "Suggest topics": the model the map's AI policy allows reads title and
 *     start of every page without a topic. The answer is only stored. It
 *     changes the wiki when a person approves it, as they reviewed it.
 *
 * New pages are sorted into the topics there are without a click:
 * services/wikiTopicSort.
 *
 * All but the list need edit on the map: the route / chat guard checks it.
 * An editor sees every page, so a suggestion shows them nothing new.
 */
import {
  buildWiki,
  canHaveWikiTopic,
  cleanWikiTopicName,
  parseWikiTopicsReply,
  wikiSidebarPages,
  wikiTitle,
  wikiTopicKey,
  wikiTopicNameProblem,
  wikiTopicsMaxTokens,
  wikiTopicsMessage,
  WIKI_SUGGEST_PAGES_MAX,
  WIKI_TOPICS_MAX,
  WIKI_TOPICS_SYSTEM_PROMPT,
  type WikiSuggestPage,
  type WikiTopic,
  type WikiTopicSuggestion,
} from '@mindblown/core';
import type { ProposeDocEditInput, ProposeDocEditResult, RepoDocsList } from '@mindblown/tool-kit';
import * as db from '../db/wikiTopics.js';
import { resolveProviderForMap, AiPolicyError } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { broadcast } from '../ws.js';
import { isReader } from './readerVisibility.js';
import { listRepoDocs, proposeRepoDocEdit, readRepoDoc } from './repoDocs.js';

export class WikiTopicError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 502 | 503,
    readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'EXISTS' | 'NOTHING_TO_SORT' | 'AI_FAILED' | 'AI_UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message: string) => new WikiTopicError(400, 'VALIDATION_ERROR', message);
const noTopic = (id: unknown) => new WikiTopicError(404, 'NOT_FOUND', `This map has no topic ${String(id)}`);

/** Open wikis re-list. Says only that something changed: readers of the map hear it too. */
const changed = (mapId: string) => broadcast(mapId, { type: 'docs:updated' });

/** `listRepoDocs` for a person (null = not signed in), with the pages' titles and the topics they may see. */
export async function listDocsWithTopics(mapId: string, viewer: string | null): Promise<RepoDocsList> {
  const [list, topics, byPath] = await Promise.all([listRepoDocs(mapId, viewer, { titles: true }), db.listTopics(mapId), db.pageTopics(mapId)]);
  const reader = !viewer || (await isReader(mapId, viewer));
  const docs = list.docs.map((d): RepoDocsList['docs'][number] => {
    const row = canHaveWikiTopic(d.path) ? byPath.get(d.path) : undefined;
    if (!row?.topicId) return d;
    return { ...d, topicId: row.topicId, ...(row.setBy === 'ai' && !reader ? { topicByAi: true as const } : {}) };
  });
  if (reader) {
    const seen = new Set(docs.map((d) => d.topicId));
    return { ...list, docs, topics: topics.filter((t) => seen.has(t.id)) };
  }
  return { ...list, docs, topics, ...((await openSuggestion(mapId, docs)) ? { topicSuggestionWaits: true as const } : {}) };
}

/** The suggestion that waits, without the pages that are gone or have a topic by now; null when nothing is left to decide. */
export async function openSuggestion(mapId: string, docs: RepoDocsList['docs']): Promise<WikiTopicSuggestion | null> {
  const s = await db.getSuggestion(mapId);
  if (!s) return null;
  const open = new Set(docs.filter((d) => !d.topicId).map((d) => d.path));
  const pages = s.pages.filter((p) => open.has(p.path));
  return pages.length > 0 ? { ...s, pages } : null;
}

// ── The topic list ────────────────────────────────────────────────

function topicName(value: unknown): string {
  if (typeof value !== 'string') throw invalid('A topic needs a name');
  const name = cleanWikiTopicName(value);
  const problem = wikiTopicNameProblem(name);
  if (problem) throw invalid(problem);
  return name;
}

/** Throws when a name is there already (whatever its case) or the list gets too long. */
function checkNew(names: string[], current: WikiTopic[]): void {
  const have = new Set(current.map((t) => wikiTopicKey(t.name)));
  for (const name of names) {
    if (have.has(wikiTopicKey(name))) throw new WikiTopicError(409, 'EXISTS', `There is already a topic "${name}"`);
    have.add(wikiTopicKey(name));
  }
  if (current.length + names.length > WIKI_TOPICS_MAX) throw invalid(`A map has at most ${WIKI_TOPICS_MAX} topics`);
}

/** Add one or more at the end, in this order. Answers the whole list, as every change of it does. */
export async function addWikiTopics(mapId: string, names: unknown): Promise<WikiTopic[]> {
  if (!Array.isArray(names) || names.length === 0) throw invalid('names must be a list with at least one topic name');
  const clean = names.map(topicName);
  await db.addTopics(mapId, clean, (current) => checkNew(clean, current));
  changed(mapId);
  return db.listTopics(mapId);
}

/** Rename and/or move (`position` 1 = first). */
export async function updateWikiTopic(mapId: string, topicId: string, input: { name?: unknown; position?: unknown }): Promise<WikiTopic[]> {
  const name = input.name === undefined ? undefined : topicName(input.name);
  const position = input.position;
  if (position !== undefined && (typeof position !== 'number' || !Number.isInteger(position) || position < 1)) throw invalid('position must be a whole number from 1');
  if (name === undefined && position === undefined) throw invalid('name or position is required');
  await db.updateTopic(mapId, topicId, { name, position }, (current) => {
    if (!current.some((t) => t.id === topicId)) throw noTopic(topicId);
    if (name !== undefined) checkNew([name], current.filter((t) => t.id !== topicId));
  });
  changed(mapId);
  return db.listTopics(mapId);
}

/** Its pages go to "Not sorted yet"; no page is deleted. */
export async function deleteWikiTopic(mapId: string, topicId: string): Promise<WikiTopic[]> {
  if (!UUID.test(topicId) || !(await db.deleteTopic(mapId, topicId))) throw noTopic(topicId);
  changed(mapId);
  return db.listTopics(mapId);
}

// ── A page's topic ────────────────────────────────────────────────

async function topicOfMap(mapId: string, topicId: unknown): Promise<WikiTopic> {
  const topic = (await db.listTopics(mapId)).find((t) => t.id === topicId);
  if (!topic) throw noTopic(topicId);
  return topic;
}

const checkPath = (path: string) => {
  if (!canHaveWikiTopic(path)) throw invalid(`'${path}' can't have a topic: only pages under docs/ and Markdown files at the top of the repository can`);
};

/** `topicId: null` = not sorted. The page must be in the repo as `userId` sees it. */
export async function setWikiPageTopic(mapId: string, userId: string, input: { path?: unknown; topicId?: unknown }): Promise<{ path: string; topic: WikiTopic | null }> {
  const { path, topicId } = input;
  if (typeof path !== 'string' || !path) throw invalid('path is required');
  if (topicId !== null && typeof topicId !== 'string') throw invalid('topicId must be a topic id, or null for no topic');
  checkPath(path);
  const topic = topicId === null ? null : await topicOfMap(mapId, topicId);
  const { docs } = await listRepoDocs(mapId, userId);
  if (!docs.some((d) => d.path === path)) throw new WikiTopicError(404, 'NOT_FOUND', `No document '${path}'`);
  await db.setPageTopic(mapId, path, topic?.id ?? null);
  changed(mapId);
  return { path, topic };
}

/** `proposeRepoDocEdit`; a new page's topic is checked before and stored after its pull request is open. */
export async function proposeDocWithTopic(mapId: string, input: ProposeDocEditInput, proposedBy: string): Promise<ProposeDocEditResult> {
  const { topicId, ...edit } = input;
  if (edit.baseSha !== null) {
    if (topicId) throw invalid('topicId is for a new page (baseSha: null); an existing page has its topic changed directly');
    return proposeRepoDocEdit(mapId, edit, proposedBy);
  }
  if (topicId) {
    checkPath(edit.path);
    await topicOfMap(mapId, topicId);
  }
  const res = await proposeRepoDocEdit(mapId, edit, proposedBy);
  try {
    if (topicId) await db.setPageTopic(mapId, res.path, topicId);
    // A page deleted at this path earlier may have left something. Without a topic the page is the AI's to sort.
    else await db.forgetPageTopic(mapId, res.path);
  } catch (err) {
    // The pull request is open: that is the answer. The page comes in unsorted.
    console.warn(`[wiki] topic of the new page ${res.path} on map ${mapId} was not stored:`, err instanceof Error ? err.message : err);
  }
  return res;
}

// ── Suggest topics ────────────────────────────────────────────────

const AI_TIMEOUT_MS = 120_000;
const READS_AT_ONCE = 6;

/** `interactive`: a person waits for the answer. */
export async function askForTopics(provider: ChatProvider, topics: readonly string[], pages: readonly WikiSuggestPage[], interactive: boolean): Promise<string> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), AI_TIMEOUT_MS);
  try {
    return await provider.complete({
      systemPrompt: WIKI_TOPICS_SYSTEM_PROMPT,
      parts: [{ text: wikiTopicsMessage(topics, pages) }],
      format: 'json',
      temperature: 0,
      maxTokens: wikiTopicsMaxTokens(pages.length),
      signal: abort.signal,
      ...(interactive ? { interactive } : {}),
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Ask the map's AI and store what it proposes, in place of an earlier suggestion. Changes no topic. */
export async function suggestWikiTopics(mapId: string, userId: string):Promise<WikiTopicSuggestion | null> {
  let provider: ChatProvider;
  try {
    // First, so that no page is read on a map whose policy forbids AI.
    provider = await resolveProviderForMap(mapId);
  } catch (err) {
    if (err instanceof AiPolicyError) throw err;
    throw new WikiTopicError(503, 'AI_UNAVAILABLE', 'No AI is set up on this server. You can still sort the pages by hand.');
  }
  const list = await listDocsWithTopics(mapId, userId);
  const readable = list.docs.filter((d) => canHaveWikiTopic(d.path));
  const texts = new Map<string, string | null>();
  for (let i = 0; i < readable.length; i += READS_AT_ONCE) {
    await Promise.all(
      readable.slice(i, i + READS_AT_ONCE).map(async ({ path }) => {
        texts.set(path, await readRepoDoc(mapId, path, userId).then((d) => d.text, () => null));
      }),
    );
  }
  const sorted = new Set(list.docs.filter((d) => d.topicId).map((d) => d.path));
  // What the sidebar would list as "Not sorted yet", by the pages' own titles.
  const pages = wikiSidebarPages(buildWiki(readable.map((d) => ({ path: d.path, text: texts.get(d.path) ?? null }))))
    .filter((p) => !sorted.has(p.path))
    .slice(0, WIKI_SUGGEST_PAGES_MAX)
    .map(({ path }) => ({ path, title: wikiTitle(path, texts.get(path) ?? null), text: texts.get(path) ?? null }));
  if (pages.length === 0) throw new WikiTopicError(409, 'NOTHING_TO_SORT', 'Every page already has a topic.');

  const topics = (list.topics ?? []).map((t) => t.name);
  let raw: string;
  try {
    raw = await askForTopics(provider, topics, pages, true);
  } catch (err) {
    console.warn(`[wiki] topic suggestion for map ${mapId} failed:`, err instanceof Error ? err.message : err);
    throw new WikiTopicError(502, 'AI_FAILED', 'The AI did not answer. Try again later, or sort the pages by hand.');
  }
  const reply = parseWikiTopicsReply(raw, topics, pages.map((p) => p.path));
  if (!reply) throw new WikiTopicError(502, 'AI_FAILED', 'The AI gave no usable answer. Try again, or sort the pages by hand.');
  await db.saveSuggestion(mapId, reply);
  changed(mapId);
  return getWikiTopicSuggestion(mapId, userId);
}

export async function getWikiTopicSuggestion(mapId: string, userId: string): Promise<WikiTopicSuggestion | null> {
  return openSuggestion(mapId, (await listDocsWithTopics(mapId, userId)).docs);
}

const decided = () => new WikiTopicError(404, 'NOT_FOUND', 'This suggestion no longer waits: someone approved or dropped it, or asked for a new one.');

/** Apply what the person reviewed: their topic names, and the pages they gave a topic (`topic: null` = leave it unsorted). */
export async function approveWikiTopicSuggestion(mapId: string, userId: string, id: string, input: { topics?: unknown; pages?: unknown }): Promise<WikiTopic[]> {
  if (!Array.isArray(input.topics) || !Array.isArray(input.pages)) throw invalid('topics (names) and pages ({ path, topic }) are required lists');
  const topics = input.topics.map(topicName);
  const names = new Set(topics.map(wikiTopicKey));
  const pages: WikiTopicSuggestion['pages'] = [];
  for (const p of input.pages as Array<{ path?: unknown; topic?: unknown } | null>) {
    if (typeof p?.path !== 'string') throw invalid('Each page needs a path');
    const topic = p.topic === null ? null : topicName(p.topic);
    if (topic !== null && !names.has(wikiTopicKey(topic))) throw invalid(`"${topic}" is not one of the topics sent along`);
    pages.push({ path: p.path, topic });
  }
  if (!UUID.test(id)) throw decided();
  const { docs } = await listRepoDocs(mapId, userId);
  const there = new Set(docs.map((d) => d.path).filter(canHaveWikiTopic));
  const ok = await db.applySuggestion(mapId, id, { topics, pages: pages.filter((p) => there.has(p.path)) }, (current, added) => checkNew(added, current));
  if (!ok) throw decided();
  changed(mapId);
  return db.listTopics(mapId);
}

export async function dropWikiTopicSuggestion(mapId: string, id: string): Promise<void> {
  if (!UUID.test(id) || !(await db.dropSuggestion(mapId, id))) throw decided();
  changed(mapId);
}
