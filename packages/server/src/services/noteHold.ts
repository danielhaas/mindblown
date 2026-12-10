/**
 * A PR on hold for a note to the agent (core noteHold.ts): the server side
 * reads what the rule needs — the ticket's open (not withdrawn) notes and
 * when the PR's head was made — and hands it to core `mergeRefusal`, so
 * every person's merge path (mergePr, the Slack dialog, merge when CI
 * passes, prs_waiting) refuses on the same rule.
 *
 * The head's time is the later of the mirror's push time (`headSince`, this
 * PR only) and the head commit's date from the forge. The forge is asked only
 * when a note is open and the push time does not already settle it.
 */
import type { NoteHoldInput, PendingNote } from '@mindblown/core';
import * as commentDb from '../db/comments.js';
import type { ForgeMapContext } from '../lib/githubContext.js';

/** The open notes to the agent per ticket, as core reads them (oldest first). */
export async function openNotesByNode(nodeIds: string[]): Promise<Map<string, PendingNote[]>> {
  const out = new Map<string, PendingNote[]>();
  for (const n of await commentDb.openFleetNotes([...new Set(nodeIds)])) {
    out.set(n.nodeId, [...(out.get(n.nodeId) ?? []), { by: n.userName ?? null, at: n.createdAt.toISOString() }]);
  }
  return out;
}

function later(a: string | null | undefined, b: string | null | undefined): string | null {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (Number.isNaN(ta)) return Number.isNaN(tb) ? null : b!;
  if (Number.isNaN(tb)) return a!;
  return ta >= tb ? a! : b!;
}

/**
 * The hold input for one PR, or null when its ticket has no open note.
 * `headSha` null: read from the forge when it is needed. A commit date the
 * forge can't give leaves the push time (or nothing — then the note holds).
 */
export async function noteHoldInput(
  nodeId: string,
  pr: { number: number; headSha: string | null; headSince?: string | null },
  ctx: ForgeMapContext | null,
  notes?: PendingNote[],
): Promise<NoteHoldInput | null> {
  const open = notes ?? (await openNotesByNode([nodeId])).get(nodeId) ?? [];
  if (open.length === 0) return null;
  const newest = Math.max(...open.map((n) => Date.parse(n.at)));
  let headAt = pr.headSince ?? null;
  const settled = headAt !== null && Date.parse(headAt) > newest;
  if (!settled && ctx?.forge.getCommitDate) {
    try {
      const sha = pr.headSha ?? (await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, pr.number)).headSha;
      headAt = later(headAt, await ctx.forge.getCommitDate(ctx.owner, ctx.repo, sha));
    } catch (err) {
      console.warn(`[note-hold] head time of PR #${pr.number} not read:`, err instanceof Error ? err.message : err);
    }
  }
  return { notes: open, headAt };
}
