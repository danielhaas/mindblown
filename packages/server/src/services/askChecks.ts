/**
 * The check an open ask shows (`row.check`, core askCheck.ts): the newer of
 * the fleet's check pass (db/askChecks.ts, written by services/recommendAsk.ts)
 * and the daily AI check's "Probably obsolete" (services/askObsoleteCheck.ts).
 */
import { askCheckFingerprint, askCheckStale, currentAskCheck, mootFromHint, openRecheck } from '@mindblown/core';
import type { AskCheck, AskObsoleteHint, AskRecheck, AskRow } from '@mindblown/core';
import * as checksDb from '../db/askChecks.js';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** `map|ask` */
export const checkKey = (r: Pick<AskRow, 'ask' | 'mapId'>) => `${r.mapId ?? ''}|${r.ask.id}`;

/**
 * Set `check` on the open rows of one fleet. `hints` = the daily AI check's
 * verdicts still current, keyed by checkKey. A side signal: when the stored
 * checks can't be read, the rows show the daily one alone.
 */
export async function attachChecks(fleetId: string, rows: AskRow[], hints: Map<string, AskObsoleteHint>, now: Date = new Date()): Promise<void> {
  const open = rows.filter((r) => r.status === 'open');
  if (open.length === 0) return;
  const written = await writtenChecks(fleetId, open, now).catch((err) => {
    console.warn(`[asks] checks unavailable: ${err instanceof Error ? err.message : err}`);
    return new Map<string, AskCheck>();
  });
  const rechecks = await recheckRequests(fleetId, open).catch((err) => {
    console.warn(`[asks] re-check requests unavailable: ${err instanceof Error ? err.message : err}`);
    return new Map<string, AskRecheck>();
  });
  for (const r of open) {
    const hint = hints.get(checkKey(r));
    r.check = currentAskCheck(written.get(checkKey(r)) ?? null, hint ? mootFromHint(hint, now) : null);
    // Open until the check pass writes a newer check (the daily AI check is not the check pass).
    const recheck = openRecheck(rechecks.get(checkKey(r)) ?? null, written.get(checkKey(r))?.checkedAt);
    if (recheck) r.recheck = recheck;
  }
}

async function recheckRequests(fleetId: string, rows: AskRow[]): Promise<Map<string, AskRecheck>> {
  const stored = await checksDb.listAskRechecks(fleetId, [...new Set(rows.map((r) => r.ask.id))]);
  return new Map(stored.map((c) => [`${c.mapId ?? ''}|${c.askId}`, { question: c.question, requestedBy: c.requestedBy, requestedAt: c.requestedAt.toISOString() }]));
}

/** The check of one row with this verdict of the daily AI check (null = it has none). */
export async function checkOfRow(fleetId: string, row: AskRow, hint: AskObsoleteHint | null, now: Date = new Date()): Promise<AskCheck | null> {
  const copy = { ...row };
  await attachChecks(fleetId, [copy], hint ? new Map([[checkKey(row), hint]]) : new Map(), now);
  return copy.check ?? null;
}

async function writtenChecks(fleetId: string, rows: AskRow[], now: Date): Promise<Map<string, AskCheck>> {
  const stored = new Map((await checksDb.listAskChecks(fleetId, [...new Set(rows.map((r) => r.ask.id))])).map((c) => [`${c.mapId ?? ''}|${c.askId}`, c]));
  const out = new Map<string, AskCheck>();
  const checked = rows.filter((r) => stored.has(checkKey(r)));
  if (checked.length === 0) return out;
  // A pushed node id is the collector's text: only a uuid can name a node.
  const nodeIds = checked.map((r) => r.ask.unblocks?.node_id).filter((id): id is string => !!id && UUID.test(id));
  const nodeAt = await checksDb.nodesChangedAt([...new Set(nodeIds)]);
  for (const r of checked) {
    const c = stored.get(checkKey(r))!;
    const at = c.checkedAt.getTime();
    // Its last change: other wording or options, asked anew since (first seen later), or its ticket edited.
    const changed =
      c.fingerprint !== askCheckFingerprint(r.ask) ||
      Date.parse(r.firstSeenAt) > at ||
      (nodeAt.get(r.ask.unblocks?.node_id?.toLowerCase() ?? '')?.getTime() ?? 0) > at;
    out.set(checkKey(r), {
      verdict: c.verdict,
      recommendation: c.recommendation,
      reason: c.reason,
      evidence: c.evidence,
      checkedAt: c.checkedAt.toISOString(),
      checkedBy: c.checkedBy,
      stale: askCheckStale(c.checkedAt.toISOString(), changed, now),
    });
  }
  return out;
}
