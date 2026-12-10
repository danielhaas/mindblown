/**
 * A hold the fleet does not end (core noteHold.ts): a worker picked a note
 * to the agent up, but no push came — its fix run decided nothing needs to
 * change, failed or timed out, or the claim was dropped. Every merge path
 * then waits on a push that never comes.
 *
 * Every STUCK_NOTE_SWEEP_MS this looks at the open notes picked up more
 * than STUCK_NOTE_AFTER_MS ago (and less than LOOK_BACK_MS) and marks the
 * ones that still hold their ticket's PR (`stuck_on_pr`) — their author gets
 * the derived ask `stuck-note-<comment>` (services/derivedAsks.ts): "The
 * fleet took your note on PR #N but pushed nothing — withdraw it to merge,
 * or send another note". One per note: the ask id is the note's, and an
 * answered one stays answered. A push since (or a closed PR) clears the mark
 * — a marked note is looked at on every sweep, however old its pickup.
 */
import * as commentDb from '../db/comments.js';
import { STUCK_NOTE_AFTER_MS } from '@mindblown/core';
import { locate } from './prMerge.js';
import { noteHoldInput, stuckNotes } from './noteHold.js';

export const STUCK_NOTE_SWEEP_MS = 15 * 60 * 1000;
/** Older pickups are not looked at again, unless marked stuck — the ask was had, or the ticket moved on. */
const LOOK_BACK_MS = 14 * 24 * 60 * 60 * 1000;

export interface StuckNoteOutcome {
  checked: number;
  /** Notes newly marked stuck. */
  stuck: number;
}

export async function runStuckNoteChecks(now: Date = new Date()): Promise<StuckNoteOutcome> {
  const rows = await commentDb.pickedUpOpenNotes(new Date(now.getTime() - LOOK_BACK_MS), new Date(now.getTime() - STUCK_NOTE_AFTER_MS));
  const byNode = new Map<string, typeof rows>();
  for (const r of rows) byNode.set(r.nodeId, [...(byNode.get(r.nodeId) ?? []), r]);
  let stuck = 0;
  for (const [nodeId, notes] of byNode) {
    let held: { number: number; ids: Set<string> };
    try {
      const loc = await locate(notes[0].mapId, nodeId);
      if ('status' in loc) {
        if (loc.status === 502) continue; // the forge did not answer: decide next time
        held = { number: 0, ids: new Set() }; // no open PR (or no forge): nothing is held
      } else {
        const detail = await loc.ctx.forge.getPullRequestDetail(loc.ctx.owner, loc.ctx.repo, loc.number);
        const open = detail.state === 'open' && !detail.merged;
        const hold = open ? await noteHoldInput(nodeId, { number: loc.number, headSha: detail.headSha, head: detail.head }, loc.ctx) : null;
        held = { number: loc.number, ids: new Set(stuckNotes(hold, now).flatMap((n) => (n.id ? [n.id] : []))) };
      }
    } catch (err) {
      console.warn(`[note-hold] stuck check of ${nodeId} skipped:`, err instanceof Error ? err.message : err);
      continue;
    }
    for (const n of notes) {
      const want = held.ids.has(n.id) ? held.number : null;
      if (n.stuckOnPr === want) continue;
      await commentDb.setNoteStuck(n.id, want);
      if (want !== null) {
        stuck += 1;
        console.info(`[note-hold] note ${n.id} on ${nodeId} holds PR #${want} with no push since its pickup — its author is asked`);
      }
    }
  }
  return { checked: rows.length, stuck };
}
