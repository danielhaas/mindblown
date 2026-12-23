/**
 * Saving a wiki page. Every save is a branch, a commit and a PR
 * (services/repoDocs), so history and revert are the forge's. What a person
 * saves in the Wiki tab is then merged at once; core `wikiEditHold` names
 * the saves that wait instead: an agent's, a file outside docs/, and all of
 * them on a map with "Wiki edits need approval first".
 *
 * A save that is not live gets a `doc_changes` row (source 'edit'). That is
 * what the page shows as "Saved, not live yet: <reason>" after a reload, what
 * the Approvals page lists, and what retryDocChangeMerges tries again while
 * the forge does not allow the merge yet.
 */
import { eq } from 'drizzle-orm';
import { wikiEditHold, wikiTitle, type DocChangeStatus } from '@mindblown/core';
import type { ProposeDocEditInput, ProposeDocEditResult } from '@mindblown/tool-kit';
import * as docChangesDb from '../db/docChanges.js';
import { db } from '../db/connection.js';
import { isFleetUser } from '../db/fleets.js';
import { maps } from '../db/schema.js';
import { broadcast } from '../ws.js';
import { tryMerge, type MergeTry } from './askDocs.js';
import { proposerName } from './repoDocs.js';
import { proposeDocWithTopic } from './wikiTopics.js';

/** Waits between the tries when the forge says "try again": a new PR is not mergeable in its first moment. */
const SOON_MS = [500, 1000, 2000];

async function mergeNow(mapId: string, prNumber: number, headSha: string): Promise<MergeTry> {
  let r = await tryMerge(mapId, prNumber, headSha);
  for (const ms of SOON_MS) {
    if (r.status === 'merged' || !r.soon) break;
    await new Promise((resolve) => setTimeout(resolve, ms));
    r = await tryMerge(mapId, prNumber, headSha);
  }
  return r;
}

/**
 * Save a page for `userId`. `webSession`: the request came from a person's
 * browser session, as the server authenticated it; a fleet user's never counts.
 */
export async function saveWikiEdit(mapId: string, input: ProposeDocEditInput, by: { userId: string; webSession: boolean }): Promise<ProposeDocEditResult> {
  const byPerson = by.webSession && !(await isFleetUser(by.userId));
  const res = await proposeDocWithTopic(mapId, input, by.userId, await proposerName(by.userId));
  const [map] = await db.select({ needsApproval: maps.wikiEditsNeedApproval }).from(maps).where(eq(maps.id, mapId));

  let status: DocChangeStatus = 'waiting';
  let reason = wikiEditHold({ path: res.path, byPerson, needsApproval: map?.needsApproval ?? true });
  if (reason === null) {
    const merge = await mergeNow(mapId, res.pullRequest.number, res.commitSha);
    if (merge.status === 'merged') return { ...res, live: true };
    status = merge.status;
    reason = merge.status === 'merging' ? `${merge.plain}; MindBlown keeps trying` : merge.plain;
  }

  try {
    await docChangesDb.insertDocChange({
      mapId,
      source: 'edit',
      askedBy: by.userId,
      topic: input.message?.trim() || `docs: ${input.baseSha === null ? 'add' : 'update'} ${res.path}`,
      path: res.path,
      heading: wikiTitle(res.path, input.text),
      created: input.baseSha === null,
      section: '',
      sources: [],
      status,
      check: null,
      reasons: [reason],
      prNumber: res.pullRequest.number,
      prUrl: res.pullRequest.url,
      branch: res.branch,
      headSha: res.commitSha,
    });
    // Open wikis show it as waiting, the Approvals page lists it.
    broadcast(mapId, { type: 'docs:updated' });
    broadcast(mapId, { type: 'asks:updated', kind: 'doc-pr', prNumber: res.pullRequest.number });
  } catch (err) {
    // The PR is open and the answer names it: saving again would open a second one.
    console.error(`[wiki] the waiting edit of ${res.path} on map ${mapId} (PR #${res.pullRequest.number}) was not recorded:`, err instanceof Error ? err.message : err);
  }
  return { ...res, live: false, reason };
}
