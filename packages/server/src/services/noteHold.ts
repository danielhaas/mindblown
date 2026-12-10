/**
 * A PR on hold for a note to the agent (core noteHold.ts): the server side
 * reads what the rule needs — the ticket's open (not withdrawn) notes and
 * when the PR's head was pushed — and hands it to core `mergeRefusal`, so
 * every person's merge path (mergePr, the Slack dialog, merge when CI
 * passes and its sweep, prs_waiting) refuses on the same rule.
 *
 * The head's time is the mirror's push time (`headSince`, this PR and head only —
 * headTime is the one helper every path reads it through). Only where no
 * push time is known is the forge asked for the head commit's date: a
 * commit made before the note can be pushed after it, so a commit date
 * never ends a hold the push time knows about.
 *
 * Only the fleet's own PR (a `fleet/…` branch) is held: the fleet
 * never pushes to a person's PR, so nothing would end the hold there.
 */
import { fleetPushesTo, holdingNotes, mirrorPushTime, STUCK_NOTE_AFTER_MS, type LinkedPrState, type NoteHoldInput, type PendingNote } from '@mindblown/core';
import * as commentDb from '../db/comments.js';
import * as nodeDb from '../db/nodes.js';
import type { ForgeMapContext } from '../lib/githubContext.js';

/** The open notes to the agent per ticket, as core reads them (oldest first). */
export async function openNotesByNode(nodeIds: string[]): Promise<Map<string, PendingNote[]>> {
  const out = new Map<string, PendingNote[]>();
  for (const n of await commentDb.openFleetNotes([...new Set(nodeIds)])) {
    const note: PendingNote = { id: n.id, by: n.userName ?? null, at: n.createdAt.toISOString(), deliveredAt: n.deliveredAt ? n.deliveredAt.toISOString() : null };
    out.set(n.nodeId, [...(out.get(n.nodeId) ?? []), note]);
  }
  return out;
}

/**
 * When PR #`number`'s head was pushed, from the ticket's mirror: its
 * `headSince` when the mirror is of this PR — and, `headSha` given (the
 * PR's head on the forge), of this very commit — else null (not known).
 * Pass the mirror when it was read already.
 */
export async function headTime(nodeId: string, number: number, mirror?: LinkedPrState | null, headSha?: string | null): Promise<string | null> {
  const pr = mirror === undefined ? ((await nodeDb.getNode(nodeId))?.linkedPr ?? null) : mirror;
  return mirrorPushTime(pr, number, headSha);
}

/**
 * The hold input for one PR, or null when its ticket has no open note, or
 * the PR is not the fleet's (`head`: its branch; unknown counts as the
 * fleet's). `headSha` null: read from the forge when it is needed.
 * `headSince` absent: read from the mirror (headTime). A commit date the
 * forge can't give leaves no head time — then the note holds.
 */
export async function noteHoldInput(
  nodeId: string,
  pr: { number: number; headSha: string | null; head?: string | null; headSince?: string | null },
  ctx: ForgeMapContext | null,
  notes?: PendingNote[],
): Promise<NoteHoldInput | null> {
  const open = notes ?? (await openNotesByNode([nodeId])).get(nodeId) ?? [];
  if (open.length === 0) return null;
  if (!fleetPushesTo(pr.head)) return null;
  let headAt = pr.headSince === undefined ? await headTime(nodeId, pr.number, undefined, pr.headSha) : pr.headSince;
  if (!headAt && ctx?.forge.getCommitDate) {
    try {
      const sha = pr.headSha ?? (await ctx.forge.getPullRequestDetail(ctx.owner, ctx.repo, pr.number)).headSha;
      headAt = await ctx.forge.getCommitDate(ctx.owner, ctx.repo, sha);
    } catch (err) {
      console.warn(`[note-hold] head time of PR #${pr.number} not read:`, err instanceof Error ? err.message : err);
    }
  }
  return { notes: open, headAt: headAt ?? null };
}

/**
 * The notes of this hold a worker picked up more than STUCK_NOTE_AFTER_MS
 * ago with no push since — the fleet answered them without a push (a fix
 * run that changed nothing, failed, or a dropped claim), so nothing ends
 * the hold by itself.
 */
export function stuckNotes(hold: NoteHoldInput | null, now: Date = new Date()): PendingNote[] {
  if (!hold) return [];
  return holdingNotes(hold.notes, hold.headAt).filter((n) => n.deliveredAt && now.getTime() - Date.parse(n.deliveredAt) > STUCK_NOTE_AFTER_MS);
}
