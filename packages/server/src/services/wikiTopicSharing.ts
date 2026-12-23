/**
 * Who gets the name of a topic of a product's shared list. A name can come
 * from one map and be read on another, so every surface asks here: the docs
 * list, the product wiki, suggestions, the automatic sorting, MCP tools.
 *
 *   - A person: the product's owner gets every name. Others get a topic when
 *     a page is in it that they may see on a map they can view. Who can edit
 *     one of the maps also gets the topics the owner marked "for the whole
 *     product", to sort pages into them.
 *   - An AI: a marked topic, or one that every map the name came from allows
 *     it (ai/policy.ts). When no such map is known, no AI gets it. An AI that
 *     acts for a person gets what both rules allow.
 *
 * A map's own list is not touched by any of this.
 */
import { canHaveWikiTopic, type WikiTopic } from '@mindblown/core';
import { mapsThatMayReach, type AiConsumer } from '../ai/policy.js';
import { isAgentRequest } from '../auth.js';
import { listMapsForUser } from '../db/maps.js';
import { listSharedTopics, pagesWithTopics, type SharedBy, type SharedTopic } from '../db/wikiTopics.js';
import { listRepoDocs } from './repoDocs.js';

/** The AI a request comes from: an API key or the MCP server is one whose model MindBlown cannot know. Null = a person in the browser. */
export const aiOfRequest = (req: Parameters<typeof isAgentRequest>[0]): AiConsumer | null => (isAgentRequest(req) ? 'remote' : null);

/** Those whose name may go to this AI. */
export async function topicsForAi<T extends SharedTopic>(topics: T[], consumer: AiConsumer): Promise<T[]> {
  const allowed = await mapsThatMayReach(topics.flatMap((t) => (t.forProduct ? [] : t.fromMaps)), consumer);
  return topics.filter((t) => t.forProduct || (t.fromMaps.length > 0 && t.fromMaps.every((id) => allowed.has(id))));
}

const plain = ({ id, name }: WikiTopic): WikiTopic => ({ id, name });

/** The whole list for the product's owner, each topic with who gets its name and why. `ai`: the owner's AI asks. */
export async function sharedTopicsForOwner(productId: string, ownerId: string, ai: AiConsumer | null): Promise<WikiTopic[]> {
  const all = await listSharedTopics(productId);
  const [maps, remote, local] = await Promise.all([listMapsForUser(ownerId), topicsForAi(all, 'remote'), topicsForAi(all, 'local')]);
  const names = new Map(maps.map((m) => [m.id, m.name]));
  return (ai === null ? all : ai === 'remote' ? remote : local).map((t) => {
    const from = t.fromMaps.flatMap((id) => names.get(id) ?? []);
    return { ...plain(t), sharing: { forProduct: t.forProduct, from, fromOthers: t.fromMaps.length - from.length, ai: remote.includes(t) ? 'any' : local.includes(t) ? 'local' : 'none' } };
  });
}

/** Which of these topics have a page this person may see on a map they can view, other than `exceptMapId`. A map that can't be read right now counts as without. */
async function usedElsewhere(topics: SharedTopic[], userId: string, exceptMapId: string): Promise<Set<string>> {
  const pages = (await pagesWithTopics(topics.map((t) => t.id))).filter((p) => p.mapId !== exceptMapId && canHaveWikiTopic(p.path));
  if (pages.length === 0) return new Set();
  const viewable = new Set((await listMapsForUser(userId)).map((m) => m.id));
  const used = new Set<string>();
  await Promise.all(
    [...new Set(pages.map((p) => p.mapId))]
      .filter((id) => viewable.has(id))
      .map(async (mapId) => {
        const there = new Set(await listRepoDocs(mapId, userId).then((l) => l.docs.map((d) => d.path), () => []));
        for (const p of pages) if (p.mapId === mapId && there.has(p.path)) used.add(p.topicId);
      }),
  );
  return used;
}

/**
 * The shared topics one person gets in a map's Wiki tab. `used`: the topics
 * of the pages they may see there. Below edit on the map they get only those.
 */
export async function sharedTopicsOnMap(
  product: SharedBy,
  mapId: string,
  viewer: { userId: string | null; reader: boolean; ai: AiConsumer | null },
  used: ReadonlySet<string | undefined>,
): Promise<WikiTopic[]> {
  const { userId, reader, ai } = viewer;
  if (userId === product.ownerId) {
    const all = await sharedTopicsForOwner(product.id, userId, ai);
    return reader ? all.filter((t) => used.has(t.id)) : all;
  }
  const all = await listSharedTopics(product.id);
  const isHere = (t: SharedTopic) => used.has(t.id) || (!reader && t.forProduct);
  const elsewhere = reader || !userId ? new Set() : await usedElsewhere(all.filter((t) => !isHere(t)), userId, mapId);
  const seen = all.filter((t) => isHere(t) || elsewhere.has(t.id));
  return (ai ? await topicsForAi(seen, ai) : seen).map(plain);
}

/** The shared topics one person gets in the product's wiki. `used`: the topics of all pages they may see; `canEdit`: they may edit one of its maps. */
export async function sharedTopicsOnProduct(product: { id: string; ownerId: string }, viewer: { userId: string; canEdit: boolean; ai: AiConsumer | null }, used: ReadonlySet<string | null>): Promise<WikiTopic[]> {
  if (viewer.userId === product.ownerId) return sharedTopicsForOwner(product.id, viewer.userId, viewer.ai);
  const seen = (await listSharedTopics(product.id)).filter((t) => used.has(t.id) || (viewer.canEdit && t.forProduct));
  return (viewer.ai ? await topicsForAi(seen, viewer.ai) : seen).map(plain);
}
