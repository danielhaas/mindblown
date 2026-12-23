/**
 * New wiki pages sort themselves: the map's AI puts a page without a topic
 * into one of the topics the map HAS (its product's, when the maps of the
 * product share one list), and the page shows "sorted by AI"
 * until a person chooses or confirms its topic. A new topic is only ever
 * suggested, through the same suggestion a person approves in "Edit topics".
 *
 * The AI also says when a page only half fits. After the sort the structure
 * check looks at those pages, at the ones it found no topic for, and at
 * large topics, and asks once whether a new topic or a split would help a
 * reader. Its answer is such a suggestion too: no page moves by it.
 *
 * Runs soon after the default branch moved (services/wikiTopicQueue) and
 * once a day for every map (index.ts), for repos that send no webhook.
 *
 * Left alone: what a person sorted or cleared, and a page the AI found no
 * topic for, until its text or the topic list changes. A failure stores
 * nothing, so the next run asks again.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  buildWiki,
  canHaveWikiTopic,
  isDroppedWikiSuggestion,
  parseWikiSplitReply,
  splitWikiSortReply,
  wikiSidebarPages,
  wikiSplitMessage,
  wikiTitle,
  wikiTopicKey,
  wikiTopicsMaxTokens,
  wikiTopicsMessage,
  WIKI_SORT_SYSTEM_PROMPT,
  WIKI_SPLIT_SYSTEM_PROMPT,
  WIKI_SUGGEST_PAGES_MAX,
  WIKI_TOPIC_LARGE,
  WIKI_TOPICS_MAX,
  type WikiSuggestPage,
  type WikiTopic,
  type WikiTopicSuggestion,
} from '@mindblown/core';
import { AiPolicyError, consumerOf, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as topicsDb from '../db/wikiTopics.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, listRepoDocs, readRepoDoc, RepoDocsError } from './repoDocs.js';
import { askWikiAi, openSuggestion, pageStates } from './wikiTopics.js';
import { topicsForAi } from './wikiTopicSharing.js';

const READS_AT_ONCE = 6;

/** What the AI is asked about: the page's text and the topics to choose from, whatever their order. */
function askedForKey(docSha: string, topics: readonly WikiTopic[]): string {
  const names = topics.map((t) => wikiTopicKey(t.name)).sort();
  return createHash('sha256').update(JSON.stringify([docSha, names])).digest('hex');
}

/** A page too large to read is sorted by its title; one the forge did not hand out is left for the next run. */
async function readPages(mapId: string, paths: string[]): Promise<WikiSuggestPage[]> {
  const pages: WikiSuggestPage[] = [];
  for (let i = 0; i < paths.length; i += READS_AT_ONCE) {
    const batch = await Promise.all(
      paths.slice(i, i + READS_AT_ONCE).map(async (path) => {
        try {
          const { text } = await readRepoDoc(mapId, path);
          return { path, title: wikiTitle(path, text), text };
        } catch (err) {
          return err instanceof RepoDocsError && err.code === 'TOO_LARGE' ? { path, title: wikiTitle(path, null), text: null } : null;
        }
      }),
    );
    pages.push(...batch.filter((p) => p !== null));
  }
  return pages;
}

/**
 * Of a product's shared topics, those a page of this map may get without a
 * click: the map's AI may get the name, and it is for the whole product or
 * the map's own (it came from it, or has a page of it). Any other would show
 * its name to everyone who sees the page, and nobody would have decided that.
 */
async function topicsToOffer(productId: string, mapId: string, provider: ChatProvider, onMap: ReadonlySet<string | null | undefined>): Promise<WikiTopic[]> {
  const known = (await topicsDb.listSharedTopics(productId)).filter((t) => t.forProduct || t.fromMaps.includes(mapId) || onMap.has(t.id));
  return topicsForAi(known, consumerOf(provider));
}

/** What one run works with: the list the map uses, the AI its policy allows, and the topics that one may get. */
interface Run {
  mapId: string;
  list: topicsDb.TopicList;
  provider: ChatProvider;
  topics: WikiTopic[];
}

async function sortNow(mapId: string): Promise<number> {
  const [map] = await db.select({ on: maps.aiSortWikiPages, archivedAt: maps.archivedAt, repo: maps.githubRepoName }).from(maps).where(eq(maps.id, mapId));
  if (!map?.on || map.archivedAt || !map.repo) return 0;
  const { list, product } = await topicsDb.topicListOf(mapId);
  if ((await topicsDb.listTopics(list)).length === 0) return 0;
  let provider: ChatProvider;
  try {
    // Before any page is read: the policy may forbid AI.
    provider = await resolveProviderForMap(mapId);
  } catch (err) {
    if (!(err instanceof AiPolicyError)) console.warn(`[wiki-sort] no AI for map ${mapId}:`, err instanceof Error ? err.message : err);
    return 0;
  }

  forgetRepoTree(mapId);
  const [{ docs }, rows] = await Promise.all([listRepoDocs(mapId), topicsDb.pageTopics(list, mapId)]);
  const topics = product ? await topicsToOffer(product.id, mapId, provider, new Set(docs.map((d) => rows.get(d.path)?.topicId))) : await topicsDb.listTopics(list);
  if (topics.length === 0) return 0;
  const run: Run = { mapId, list, provider, topics };
  const sorted = await sortOpenPages(run, docs, rows);
  try {
    await checkStructure(run);
  } catch (err) {
    // The pages are sorted: that stands. Nothing was stored, so the next run asks again.
    console.warn(`[wiki-sort] structure check of map ${mapId}:`, err instanceof Error ? err.message : err);
  }
  return sorted;
}

type Docs = Awaited<ReturnType<typeof listRepoDocs>>['docs'];

async function sortOpenPages({ mapId, list, provider, topics }: Run, docs: Docs, rows: Map<string, topicsDb.PageTopicRow>): Promise<number> {
  const askedFor = new Map(docs.map((d) => [d.path, askedForKey(d.sha, topics)]));
  const isOpen = (path: string) => {
    const row = rows.get(path);
    return !row || (row.setBy === 'ai' && row.topicId === null && row.askedFor !== askedFor.get(path));
  };
  // What the sidebar would list as "Not sorted yet"; no text is needed to know that.
  const listed = wikiSidebarPages(buildWiki(docs.filter((d) => canHaveWikiTopic(d.path)).map((d) => ({ path: d.path, text: null }))));
  const open = listed.map((p) => p.path).filter(isOpen).slice(0, WIKI_SUGGEST_PAGES_MAX);
  if (open.length === 0) return 0;
  const pages = await readPages(mapId, open);
  if (pages.length === 0) return 0;

  const names = topics.map((t) => t.name);
  const raw = await askWikiAi(provider, WIKI_SORT_SYSTEM_PROMPT, wikiTopicsMessage(names, pages), wikiTopicsMaxTokens(pages.length), false);
  const reply = splitWikiSortReply(raw, names, pages.map((p) => p.path));
  if (!reply) throw new Error('the AI gave no usable answer');

  // The map uses another list by now (its product's switched on or off, or it moved): the next run asks with that one.
  if ((await topicsDb.topicListOf(mapId)).list.id !== list.id) return 0;
  const idOf = new Map(topics.map((t) => [t.name, t.id]));
  const sorted = await topicsDb.savePagesSortedByAi(
    list,
    mapId,
    reply.sorted.map(({ path, topic, weak }) => ({ path, topicId: topic === null ? null : idOf.get(topic)!, askedFor: askedFor.get(path)!, weakFit: weak })),
  );
  const suggested = reply.suggestion !== null && (await suggest(list, mapId, { ...reply.suggestion, reason: 'Several new pages belong together and fit none of the topics.' }));
  if (sorted > 0 || suggested) broadcast(mapId, { type: 'docs:updated' });
  return sorted;
}

/** Whether a suggestion waits for a person. One with nothing left to decide goes: nobody is shown it any more. */
async function suggestionWaits(scope: topicsDb.SuggestionScope, docs: Docs, rows: Map<string, topicsDb.PageTopicRow>): Promise<boolean> {
  const old = await topicsDb.getSuggestion(scope);
  if (!old) return false;
  if (await openSuggestion(scope, docs.map((d) => ({ ...d, topicId: rows.get(d.path)?.topicId ?? undefined })))) return true;
  await topicsDb.dropSuggestion(scope, old.id);
  return false;
}

/** Store the new topics for a person to approve, unless a suggestion already waits or a person has dropped this one. */
async function suggest(list: topicsDb.TopicList, mapId: string, suggestion: Pick<WikiTopicSuggestion, 'topics' | 'pages' | 'reason'>): Promise<boolean> {
  const scope = { list, mapId };
  const [{ docs }, rows, all, { dropped }] = await Promise.all([
    listRepoDocs(mapId, undefined, { titles: true }),
    topicsDb.pageTopics(list, mapId),
    topicsDb.listTopics(list),
    topicsDb.getStructureCheck(list, mapId),
  ]);
  if (await suggestionWaits(scope, docs, rows)) return false;
  const moving = new Set(suggestion.pages.map((p) => p.path));
  if (isDroppedWikiSuggestion(pageStates(docs, rows, all).filter((p) => moving.has(p.path)), dropped)) return false;
  return topicsDb.saveSuggestionIfNone(scope, suggestion);
}

/**
 * Ask whether a new topic or a split would help, when there is a reason to:
 * at least two pages that fit nowhere well, or a large topic. The same
 * question is asked once, also when the answer was "no".
 */
async function checkStructure({ mapId, list, provider, topics }: Run): Promise<void> {
  const [{ docs }, rows, all] = await Promise.all([listRepoDocs(mapId), topicsDb.pageTopics(list, mapId), topicsDb.listTopics(list)]);
  const room = WIKI_TOPICS_MAX - all.length;
  if (room <= 0) return;

  const nameOf = new Map(topics.map((t) => [t.id, t.name]));
  const inTopic = new Map<string, string[]>(topics.map((t) => [t.id, []]));
  const weak = new Set<string>();
  for (const { path } of docs.filter((d) => canHaveWikiTopic(d.path))) {
    const row = rows.get(path);
    if (!row) continue;
    // A topic whose name this AI may not get is not asked about, nor are its pages.
    if (row.topicId !== null && !nameOf.has(row.topicId)) continue;
    if (row.topicId !== null) inTopic.get(row.topicId)!.push(path);
    // What a person left without a topic is their decision.
    if (row.setBy === 'ai' && (row.topicId === null || row.weakFit)) weak.add(path);
  }
  const large = [...inTopic.values()].filter((paths) => paths.length > WIKI_TOPIC_LARGE).flat();
  if (weak.size < 2 && large.length === 0) return;
  if (await suggestionWaits({ list, mapId }, docs, rows)) return;

  const concerned = [...new Set([...weak, ...large])].slice(0, WIKI_SUGGEST_PAGES_MAX).sort();
  const texts = await readPages(mapId, concerned);
  // The forge did not hand out all of them: half a question gets a wrong answer.
  if (texts.length < concerned.length) return;
  const pages = texts.map((p) => ({ ...p, topic: nameOf.get(rows.get(p.path)!.topicId ?? '') ?? null, weak: weak.has(p.path) }));
  // In the order of their names: moving a topic in the list makes no new question.
  const known = topics.map((t) => ({ name: t.name, pages: inTopic.get(t.id)!.length })).sort((a, b) => (wikiTopicKey(a.name) < wikiTopicKey(b.name) ? -1 : 1));
  const question = wikiSplitMessage(known, pages);
  const askedFor = createHash('sha256').update(JSON.stringify([WIKI_SPLIT_SYSTEM_PROMPT, question])).digest('hex');
  if ((await topicsDb.getStructureCheck(list, mapId)).askedFor === askedFor) return;

  const reply = parseWikiSplitReply(await askWikiAi(provider, WIKI_SPLIT_SYSTEM_PROMPT, question, wikiTopicsMaxTokens(pages.length), false), known, pages, room);
  if (!reply) throw new Error('the AI gave no usable answer');
  if ((await topicsDb.topicListOf(mapId)).list.id !== list.id) return;
  await topicsDb.setStructureAskedFor(list, mapId, askedFor);
  if (reply.pages.length === 0) return;
  const suggested = await suggest(list, mapId, {
    topics: [...topics.map((t) => t.name), ...reply.topics],
    pages: reply.pages.map(({ path, topic }) => {
      const topicId = rows.get(path)!.topicId;
      return { path, topic, ...(topicId === null ? {} : { from: { topicId } }) };
    }),
    ...(reply.reason ? { reason: reply.reason } : {}),
  });
  if (suggested) broadcast(mapId, { type: 'docs:updated' });
}

/** The last run per map: a second one starts after it, so no page is asked about twice. */
const runs = new Map<string, Promise<unknown>>();

/** Sort the map's new pages into its topics. Answers how many got one; throws when the repo or the AI fails. */
export function sortNewWikiPages(mapId: string): Promise<number> {
  const mine = (runs.get(mapId) ?? Promise.resolve()).then(
    () => sortNow(mapId),
    () => sortNow(mapId),
  );
  runs.set(mapId, mine);
  const done = () => {
    if (runs.get(mapId) === mine) runs.delete(mapId);
  };
  mine.then(done, done);
  return mine;
}

/** Every map, one after the other; a map without new pages costs no AI call. */
export async function runWikiTopicSort(): Promise<{ sorted: number; errors: string[] }> {
  const ids = await topicsDb.mapsToSort();
  const result = { sorted: 0, errors: [] as string[] };
  for (const id of ids) {
    try {
      result.sorted += await sortNewWikiPages(id);
    } catch (err) {
      result.errors.push(`map ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
