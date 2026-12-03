/**
 * Closing the loop (Contributions 5/5): the proposer hears what became of
 * their proposal, and the wiki credits them.
 *
 *   decision — once, when a decider accepts, merges or declines (with the
 *              reason): one message to the proposer (claimDecisionNotice).
 *   ship     — runProposalShipping, on a timer: a decided proposal whose
 *              node (a merged one: the target) is done is claimed once
 *              (claimShipped). An accepted one gets the docs update through
 *              the Showcase 15 path with the credit line (askDocs
 *              shipProposalDocs); then one message to the proposer and one
 *              to each supporter. A proposal merged into another proposal
 *              sends nothing of its own: its proposer and supporters were
 *              carried onto the target, whose ship tells them.
 *
 * The channel is the person's own: a Slack DM when they linked Slack (and
 * did not mute the map there), else mail. Never a message per comment.
 */
import { eq } from 'drizzle-orm';
import {
  proposalCreditLine,
  proposalDecisionNotice,
  proposalShippedNotice,
  proposalUrl,
  slackEscape,
  type Proposal,
  type ProposalNotice,
} from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps, users } from '../db/schema.js';
import * as permDb from '../db/permissions.js';
import * as proposalDb from '../db/proposals.js';
import * as slackDb from '../db/slack.js';
import { escapeHtml, sendEmail } from '../lib/email.js';
import { postDm, slackConfigured } from '../lib/slack.js';
import { assembleProposals } from './proposals.js';
import { shipProposalDocs, type AskDocsOptions } from './askDocs.js';
import { broadcast } from '../ws.js';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5180';

/**
 * One message to one person over their channel: Slack when linked (and the
 * map not muted there), else mail. Only someone who can still view the map.
 * Returns the channel used, or null when nothing went out.
 */
export async function tellPerson(userId: string, mapId: string, notice: ProposalNotice): Promise<'slack' | 'mail' | null> {
  const [u] = await db.select({ email: users.email, kind: users.kind }).from(users).where(eq(users.id, userId));
  if (!u || u.kind !== 'person') return null;
  if (!(await permDb.getPermission(mapId, userId))) return null;
  if (slackConfigured()) {
    const link = await slackDb.getLink(userId);
    if (link?.verifiedAt && !(link.mutedMapIds ?? []).includes(mapId)) {
      const text = `${notice.subject}\n\n${notice.text}`;
      const r = await postDm(link.slackUserId, { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: slackEscape(text) } }] });
      if (r.ok) return 'slack';
    }
  }
  if (!u.email) return null;
  const html = escapeHtml(notice.text)
    .split('\n')
    .map((l) => (/^https?:\/\//.test(l) || /: https?:\/\//.test(l) ? l.replace(/(https?:\/\/\S+)/g, '<a href="$1">$1</a>') : l))
    .join('<br>');
  const r = await sendEmail({ to: u.email, subject: notice.subject.slice(0, 200), text: notice.text, html: `<p>${html}</p>` });
  return r.ok ? 'mail' : null;
}

async function mapName(mapId: string): Promise<string> {
  const [m] = await db.select({ name: maps.name }).from(maps).where(eq(maps.id, mapId));
  return m?.name ?? 'the map';
}

async function proposalOf(mapId: string, nodeId: string): Promise<Proposal | null> {
  const row = await proposalDb.getProposal(nodeId);
  if (!row || row.mapId !== mapId) return null;
  return (await assembleProposals(mapId, [row]))[0] ?? null;
}

/** The decision, told to the proposer once. False when it was told already, or nobody to tell. */
export async function notifyDecision(mapId: string, nodeId: string): Promise<boolean> {
  const p = await proposalOf(mapId, nodeId);
  if (!p || p.stage === 'proposed' || p.proposer?.kind !== 'user') return false;
  if (!(await proposalDb.claimDecisionNotice(nodeId))) return false;
  const notice = proposalDecisionNotice(p, await mapName(mapId), proposalUrl(FRONTEND_URL, mapId, nodeId));
  return (await tellPerson(p.proposer.userId, mapId, notice)) !== null;
}

export interface ShippingResult {
  shipped: number;
  messages: number;
  docChanges: number;
}

export interface ShippingOptions extends AskDocsOptions {
  /** Test seam: the docs update. */
  shipDocs?: typeof shipProposalDocs;
}

/**
 * Every decided proposal that is done now: claimed once, the docs update
 * for an accepted one, one message per person. Called on a timer (index.ts).
 */
export async function runProposalShipping(opts: ShippingOptions = {}): Promise<ShippingResult> {
  const result: ShippingResult = { shipped: 0, messages: 0, docChanges: 0 };
  const shipDocs = opts.shipDocs ?? shipProposalDocs;
  const byMap = new Map<string, proposalDb.ProposalRow[]>();
  for (const row of await proposalDb.listShipCandidates()) byMap.set(row.mapId, [...(byMap.get(row.mapId) ?? []), row]);
  for (const [mapId, rows] of byMap) {
    const done = (await assembleProposals(mapId, rows)).filter((p) => p.stage === 'done');
    if (done.length === 0) continue;
    const name = await mapName(mapId);
    const allProposals = new Set((await proposalDb.listProposals(mapId)).map((r) => r.nodeId));
    // One message per person and shipped node — two proposals merged into one ticket tell a supporter of both once.
    const told = new Set<string>();
    for (const p of done) {
      if (!(await proposalDb.claimShipped(p.nodeId, opts.now))) continue;
      result.shipped++;
      broadcast(mapId, { type: 'proposals:updated', nodeId: p.nodeId });
      if (!p.mergedInto && p.proposer?.kind === 'user') {
        try {
          const url = proposalUrl(FRONTEND_URL, mapId, p.nodeId);
          const proposer = p.proposerName ?? 'a reader';
          const change = await shipDocs(
            mapId,
            { nodeId: p.nodeId, kind: p.kind, anchor: p.anchor, title: p.title, description: p.description, proposerId: p.proposer.userId, credit: proposalCreditLine(proposer, url) },
            opts,
          );
          if (change) {
            await proposalDb.setShipDocChange(p.nodeId, change.id);
            result.docChanges++;
            broadcast(mapId, { type: 'proposals:updated', nodeId: p.nodeId });
          }
        } catch (err) {
          console.warn(`[proposals] the docs update for shipped proposal ${p.nodeId} failed:`, err instanceof Error ? err.message : err);
        }
      }
      // Merged into another proposal: everyone here was carried there, and its ship tells them.
      if (p.mergedInto && allProposals.has(p.mergedInto.nodeId)) continue;
      const shipped = (await proposalOf(mapId, p.nodeId)) ?? p;
      const event = p.mergedInto?.nodeId ?? p.nodeId;
      const url = proposalUrl(FRONTEND_URL, mapId, p.nodeId);
      const people: Array<{ userId: string; role: 'proposer' | 'supporter' }> = [
        ...(p.proposer?.kind === 'user' ? [{ userId: p.proposer.userId, role: 'proposer' as const }] : []),
        ...shipped.supporters.map((s) => ({ userId: s.userId, role: 'supporter' as const })),
      ];
      for (const person of people) {
        const key = `${person.userId}:${event}`;
        if (told.has(key)) continue;
        told.add(key);
        try {
          if (await tellPerson(person.userId, mapId, proposalShippedNotice(shipped, name, url, person.role))) result.messages++;
        } catch (err) {
          console.warn(`[proposals] telling ${person.userId} about shipped ${p.nodeId} failed:`, err instanceof Error ? err.message : err);
        }
      }
    }
  }
  return result;
}
