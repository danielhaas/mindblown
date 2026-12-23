/**
 * New wiki pages sort themselves: the map's AI puts a page without a topic
 * into one of the topics the map HAS (its product's, when the maps of the
 * product share one list), and the page shows "sorted by AI"
 * until a person chooses or confirms its topic. A new topic is only ever
 * suggested, through the same suggestion a person approves in "Edit topics".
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
import { buildWiki, canHaveWikiTopic, splitWikiSortReply, wikiSidebarPages, wikiTitle, wikiTopicKey, WIKI_SUGGEST_PAGES_MAX, type WikiSuggestPage, type WikiTopic } from '@mindblown/core';
import { AiPolicyError, consumerOf, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as topicsDb from '../db/wikiTopics.js';
import { broadcast } from '../ws.js';
import { forgetRepoTree, listRepoDocs, readRepoDoc, RepoDocsError } from './repoDocs.js';
import { askForTopics, openSuggestion } from './wikiTopics.js';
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
  const raw = await askForTopics(provider, names, pages, false);
  const reply = splitWikiSortReply(raw, names, pages.map((p) => p.path));
  if (!reply) throw new Error('the AI gave no usable answer');

  // The map uses another list by now (its product's switched on or off, or it moved): the next run asks with that one.
  if ((await topicsDb.topicListOf(mapId)).list.id !== list.id) return 0;
  const idOf = new Map(topics.map((t) => [t.name, t.id]));
  const sorted = await topicsDb.savePagesSortedByAi(
    list,
    mapId,
    reply.sorted.map(({ path, topic }) => ({ path, topicId: topic === null ? null : idOf.get(topic)!, askedFor: askedFor.get(path)! })),
  );
  const suggested = reply.suggestion !== null && (await suggest(list, mapId, reply.suggestion));
  if (sorted > 0 || suggested) broadcast(mapId, { type: 'docs:updated' });
  return sorted;
}

/** Store the new topics for a person to approve, unless a suggestion already waits for one. */
async function suggest(list: topicsDb.TopicList, mapId: string, suggestion: Parameters<typeof topicsDb.saveSuggestionIfNone>[1]): Promise<boolean> {
  const scope = { list, mapId };
  const [{ docs }, rows, old] = await Promise.all([listRepoDocs(mapId), topicsDb.pageTopics(list, mapId), topicsDb.getSuggestion(scope)]);
  if (old) {
    const withTopics = docs.map((d) => ({ ...d, topicId: rows.get(d.path)?.topicId ?? undefined }));
    if (await openSuggestion(scope, withTopics)) return false;
    // All its pages are gone or sorted by now: nobody is shown it any more.
    await topicsDb.dropSuggestion(scope, old.id);
  }
  return topicsDb.saveSuggestionIfNone(scope, suggestion);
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
