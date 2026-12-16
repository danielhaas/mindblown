/**
 * A Claude refusal that keeps coming back (server ai/providers/fallback.ts).
 *
 * The fallback treats each access / billing / key refusal as a 15-minute
 * outage and lets the local model answer. When the same refusal keeps
 * opening windows (3 within 6 h, or on 2 different days) it is no outage
 * but a standing problem — from 09.12.2026 prod's new IP got 403s for 7 days
 * and nobody saw it. Then it is shown: on the AI config, in the AI settings,
 * in setup_status, and as one ops-task ask to the instance admin, which goes
 * away by itself after the next successful Claude call.
 */
import type { Ask } from './asks.js';

/** One recurring refusal, as the config route and setup_status show it. */
export interface ClaudeRefusalView {
  /** In plain words, e.g. "Claude: access refused". */
  reason: string;
  /** The first refusal of this run (ISO). */
  firstAt: string;
  /** The newest (ISO). */
  lastAt: string;
  /** Refusals since `firstAt` — each one a call the local model redid. */
  count: number;
  /** Claude's own error message of the newest one. */
  lastMessage: string;
}

export const CLAUDE_REFUSAL_ASK_PREFIX = 'claude-refused-';

/** dd.mm of an ISO time, in UTC. */
function dayMonth(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** "Claude refused 31× since 09.12 — running on local model (Claude: access refused)" */
export function claudeRefusalLine(r: ClaudeRefusalView): string {
  return `Claude refused ${r.count}× since ${dayMonth(r.firstAt)} — running on local model (${r.reason})`;
}

/** One id per reason and run: a new run after a success is a new ask. */
export function claudeRefusalAskId(r: Pick<ClaudeRefusalView, 'reason' | 'firstAt'>): string {
  const slug = r.reason
    .replace(/^Claude:\s*/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${CLAUDE_REFUSAL_ASK_PREFIX}${slug}-${Date.parse(r.firstAt)}`;
}

export function isClaudeRefusalAskId(askId: string): boolean {
  return askId.startsWith(CLAUDE_REFUSAL_ASK_PREFIX) && askId.length > CLAUDE_REFUSAL_ASK_PREFIX.length;
}

/** The fleet-level ops-task to the instance admin. */
export function buildClaudeRefusalAsk(r: ClaudeRefusalView, answerer: string): Ask {
  const first = new Date(r.firstAt).toISOString().slice(0, 16).replace('T', ' ');
  return {
    id: claudeRefusalAskId(r),
    ticket: null,
    requirement: null,
    title: `${r.reason} — keeps coming back`,
    url: null,
    sources: ['mindblown-ai'],
    question:
      `${claudeRefusalLine(r)}. First seen ${first} UTC, ${r.count} refusals so far; the last said: "${r.lastMessage}". ` +
      'Meanwhile the AI runs on the local model, and Claude-only features (prior art) fail. ' +
      'Check the account, the API key and where the server reaches Anthropic from. This goes away by itself after the next successful Claude call.',
    question_author: 'MindBlown',
    options: [],
    answerer,
    hint: 'ops-task',
    priority: null,
    milestone: null,
    needs_version: false,
    idle_hours: null,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
    moot: false,
  };
}
