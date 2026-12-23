/**
 * "The default branch of this map's repo moved": sort its new wiki pages
 * soon (services/wikiTopicSort). Called on a push and after every merge
 * MindBlown makes or notices. It returns at once and never throws, so the
 * webhook or the save does not wait for the AI, nor fail with it.
 *
 * Several calls within the wait are one run. A restart loses what waits
 * here; the daily run picks it up.
 */

/** Long enough that several pages saved in a row go to the AI together. */
const WAIT_MS = 15_000;

const waiting = new Map<string, ReturnType<typeof setTimeout>>();

async function run(mapId: string): Promise<void> {
  waiting.delete(mapId);
  try {
    // Loaded here: the sorter reads the repo through services/repoDocs, which calls this file.
    const { sortNewWikiPages } = await import('./wikiTopicSort.js');
    await sortNewWikiPages(mapId);
  } catch (err) {
    console.warn(`[wiki-sort] map ${mapId}:`, err instanceof Error ? err.message : err);
  }
}

export function sortNewWikiPagesSoon(mapId: string): void {
  if (waiting.has(mapId)) return;
  const timer = setTimeout(() => void run(mapId), WAIT_MS);
  timer.unref();
  waiting.set(mapId, timer);
}

/** Test seam: run what waits now. Answers how many maps that were. */
export async function _runWaitingSortsForTests(): Promise<number> {
  const ids = [...waiting.keys()];
  for (const timer of waiting.values()) clearTimeout(timer);
  await Promise.all(ids.map(run));
  return ids.length;
}
