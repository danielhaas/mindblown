/**
 * Slack DMs for what waits on a person (#690) — the pure half.
 *
 * A person links their Slack account once (a code DM'd to that account
 * proves it is theirs). From then on a sweep sends them one DM per open
 * item that waits on them, on every map they can view: asks filed under
 * their answerer name, tickets they may approve. When an item stops
 * waiting — answered anywhere, approved or rejected, access to the map
 * lost — its DM is edited to say so. A muted map's items are not posted
 * (and an earlier DM of one stays as it is: it still waits). Pushover
 * and the daily mail keep running; this is another channel, not a
 * replacement.
 *
 * With a signing secret the DMs carry buttons (#691): an ask's options,
 * Answer…, Later, Obsolete and Check again; Approve / Reject on a ticket. A click acts as the
 * MindBlown user the clicking Slack account is linked to.
 *
 * Server side: services/slack.ts (the sweep, linking), lib/slack.ts (the
 * Web API), routes/slack.ts (/api/me/slack).
 */
import type { AskRow } from './asks.js';
import { isNoQuestion, isObsoleteAnswer } from './asks.js';
import type { PendingApproval } from './approval.js';
import type { PrSummary, PrWaiting } from './prMerge.js';
import { BLOCKER_ASK_PREFIX, GATE_ASK_PREFIX, STEP_ASK_PREFIX } from './humanSteps.js';
import { LINT_ASK_PREFIX } from './lint.js';
import { askCheckTime, mootText } from './askCheck.js';
import { isReplacedAnswer, REPLACED_OUTCOME } from './askObsolete.js';
import { NOTE_HOLD_WAY_OUT } from './noteHold.js';

/** A person's Slack link as the API returns it. */
export interface SlackLinkView {
  slackUserId: string;
  /** Null while the code sent to that Slack account has not been entered. */
  verifiedAt: string | null;
  /** Maps whose items are not DM'd. */
  mutedMapIds: string[];
  /** The daily digest (the 08:00 mail's content) also comes as one DM (#712). Off by default; independent of the mail. */
  digest: boolean;
}

export interface SlackSettings {
  /** The server has a Slack bot token; false = Slack DMs are off on this install. */
  configured: boolean;
  link: SlackLinkView | null;
}

/** Slack member ids: U… (or W… on Enterprise Grid), upper-case letters and digits. */
export function validateSlackUserId(id: unknown): string | null {
  if (typeof id !== 'string' || !/^[UW][A-Z0-9]{6,20}$/.test(id.trim())) {
    return 'slackUserId must be a Slack member ID like U012AB3CD (Slack: your profile → ⋮ → Copy member ID)';
  }
  return null;
}

/** The link code a person types back: six digits. */
export function validateSlackCode(code: unknown): string | null {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim()) ? null : 'code must be the six digits Slack sent you';
}

/** What a DM's buttons act on (#691): the ask by its inbox key, or the ticket at the revision the DM showed. */
export type SlackItemRef =
  | { kind: 'ask'; fleetId: string; mapId: string | null; askId: string }
  | { kind: 'approval'; mapId: string; nodeId: string; revision: number }
  /** A fleet PR waiting on a person (#711): the ticket's node and the PR number the DM showed. */
  | { kind: 'pr'; mapId: string; nodeId: string; number: number }
  /** A map's deploy (#713): merged work not live, or finished tickets waiting for "Mark deployed". */
  | { kind: 'deploy'; mapId: string };

/** One thing that waits on the person and gets its own DM. */
export interface SlackItem {
  /** Stable across sweeps: the DM ledger's key. */
  key: string;
  kind: 'ask' | 'approval' | 'pr' | 'deploy';
  ref: SlackItemRef;
  /** A PR's page (#711) — the View button. */
  prUrl?: string | null;
  /** A PR the forge would merge if a person says so (not CI red / a conflict) — the Review & merge button. */
  mergeable?: boolean;
  /** A PR with merge conflicts — a Review… button: the dialog says who resolves them, and offers "Send back to the fleet" once the fleet gave up. */
  conflict?: boolean;
  /** A PR on hold for a note to the agent — a Review… button: the dialog shows the note and offers "Withdraw note". */
  held?: boolean;
  /** A deploy item with a "Mark deployed" button (#713). */
  markable?: boolean;
  /**
   * Not a DM: a marker that the source behind this key prefix could not be
   * read (not checked since a restart, a failed probe / fetch). Open DMs
   * whose key starts with it are left as they are — unknown is not "nothing
   * waits" (#713).
   */
  holdPrefix?: string;
  /** An approval's ticket text, shortened — what an Approve in Slack approves. */
  detail?: string | null;
  /** `detail` is only the start of the ticket text. */
  detailCut?: boolean;
  /** Null for a fleet-level ask. */
  mapId: string | null;
  /** The map's name, or the fleet's for a fleet-level ask. */
  groupName: string;
  /** What is asked. */
  question: string;
  /** The ticket / node it is about, if known. */
  title: string | null;
  options: string[];
  /** Waiting since (ISO); null = unknown. */
  since: string | null;
  url: string;
  /** The tickets it is about: an ask's node, a PR's tickets (#752 — a PR DM takes in their blocker asks). */
  nodeIds?: string[];
  /** An ask's moot verdict, "Probably obsolete: <reason> (checked <time>)" — a context line next to the buttons. */
  obsoleteHint?: string | null;
  /** A person's step (a needs-human ticket, an ops task), not a question: headed "Step for you" (#853). */
  step?: boolean;
}

/**
 * A URL from collector data, fit for a Slack `<url|label>` link: http(s)
 * and none of the characters that end or split the link. Else null.
 */
export function slackSafeUrl(url: string | null | undefined): string | null {
  return url && /^https?:\/\/[^\s|<>]+$/.test(url) ? url : null;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Slack's limit for one section / context text is 3000; a little room for safety. */
export const SLACK_TEXT_MAX = 2900;

/** Cut to `max` characters with "…" (exported for the channel messages). */
export function slackShorten(s: string, max: number = SLACK_TEXT_MAX): string {
  return shorten(s, max);
}

/** How much of a ticket an approval DM shows. */
export const APPROVAL_DETAIL_CHARS = 500;

function shorten(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Whether an ask is worth a DM of its own (#752): one that holds the fleet
 * or a ticket now (a decision, a blocker, a stalled ticket, a deploy). A
 * person's own steps (ops tasks), daily-check findings and the dispatch-gate
 * question can wait days — they go to the daily digest only, so they do not
 * bury the urgent DMs.
 */
export function slackDmWorthyAsk(ask: { id: string; hint: string }): boolean {
  if (ask.hint === 'ops-task') return false;
  return ![STEP_ASK_PREFIX, LINT_ASK_PREFIX, GATE_ASK_PREFIX].some((p) => ask.id.startsWith(p));
}

/**
 * A blocker ask that only repeats a PR DM is left out (#752): the worker's
 * note about the PR ("PR #12 is high risk … merge it by hand", "CI failed on
 * PR #12 …") on a ticket of that PR — the PR DM says the same and carries the
 * button. Any other blocker on the ticket stays a DM of its own, with its
 * answer buttons.
 */
export function foldBlockerAsksIntoPrs(items: SlackItem[]): SlackItem[] {
  const prByNode = new Map<string, number[]>();
  for (const i of items) {
    if (i.kind !== 'pr' || i.ref.kind !== 'pr') continue;
    for (const n of i.nodeIds ?? []) prByNode.set(n, [...(prByNode.get(n) ?? []), i.ref.number]);
  }
  if (prByNode.size === 0) return items;
  return items.filter((i) => {
    if (i.kind !== 'ask' || i.ref.kind !== 'ask' || !i.ref.askId.startsWith(BLOCKER_ASK_PREFIX)) return true;
    const numbers = (i.nodeIds ?? []).flatMap((n) => prByNode.get(n) ?? []);
    return !numbers.some((n) => new RegExp(`PR #${n}(?!\\d)`).test(i.question));
  });
}

/**
 * The open asks of one fleet inbox filed under `answerer` — the same rows the
 * daily mail lists (open, a real question, on a live map in `maps` or
 * fleet-level), narrowed to the person they wait on: a DM per question for
 * everyone who can see the map would be noise.
 */
export function askSlackItems(
  rows: AskRow[],
  maps: Map<string, string>,
  fleet: { id: string; name: string },
  answerer: string,
  frontendUrl: string,
): SlackItem[] {
  const out: SlackItem[] = [];
  for (const r of rows) {
    if (r.status !== 'open' || isNoQuestion(r.ask) || !sameName(String(r.ask.answerer ?? ''), answerer)) continue;
    const mapId = r.mapId ?? null;
    if (mapId && !maps.has(mapId)) continue;
    const nodeId = r.ask.unblocks?.node_id ?? null;
    out.push({
      ...(nodeId ? { nodeIds: [nodeId] } : {}),
      // Not once the ask has moved past it; the time is printed because a sent message does not age by itself.
      ...(r.check?.verdict === 'moot' && r.check.stale !== 'changed' ? { obsoleteHint: `${mootText(r.check)} (checked ${askCheckTime(r.check.checkedAt)})` } : {}),
      ...(r.ask.hint === 'ops-task' || r.ask.id.startsWith(STEP_ASK_PREFIX) ? { step: true } : {}),
      key: `ask:${mapId ?? `fleet:${fleet.id}`}:${r.ask.id}`,
      kind: 'ask',
      ref: { kind: 'ask', fleetId: fleet.id, mapId, askId: r.ask.id },
      mapId,
      groupName: mapId ? maps.get(mapId)! : fleet.name,
      question: r.ask.question,
      title: r.ask.title ?? r.ask.unblocks.node_title,
      options: r.ask.options ?? [],
      since: r.firstSeenAt ?? null,
      url: mapId ? `${frontendUrl}/?map=${mapId}&view=fleet` : slackSafeUrl(r.ask.url) ?? `${frontendUrl}/`,
    });
  }
  return out;
}

/** Tickets waiting for approval on a live map in `maps` that this person may approve. */
export function approvalSlackItems(list: PendingApproval[], maps: Map<string, string>, frontendUrl: string): SlackItem[] {
  return list
    .filter((p) => p.canApprove && maps.has(p.mapId))
    .map((p) => ({
      key: `approval:${p.nodeId}`,
      kind: 'approval' as const,
      ref: { kind: 'approval' as const, mapId: p.mapId, nodeId: p.nodeId, revision: p.revision },
      detail: shorten(p.description.trim(), APPROVAL_DETAIL_CHARS) || null,
      detailCut: p.description.trim().length > APPROVAL_DETAIL_CHARS,
      mapId: p.mapId,
      groupName: maps.get(p.mapId)!,
      question: 'Approve this ticket?',
      title: p.title,
      options: [],
      since: p.approval.at ?? null,
      url: `${frontendUrl}/?approvals`,
    }));
}

/** The fleet labels on which a merge can go through once a person says so (CI red / a conflict need work first). */
const MERGEABLE_WAITS = new Set(['Needs a human merge', 'No CI']);

const CI_WORDS: Record<string, string> = { success: 'CI green', failure: 'CI red', pending: 'CI running', none: 'no CI', unknown: 'CI unknown' };

/** "Merge risk high: database migration: db/migrate.ts; …" (#740), plain text — escaped where it is shown. */
function riskLine(risk: { tier: string; reasons: string[]; headSha: string }): string {
  const reasons = risk.reasons.slice(0, 4).join('; ');
  // The newest review of any head: say which — the merge dialog shows the current head's.
  return `Merge risk ${risk.tier} (head ${risk.headSha.slice(0, 7)})${reasons ? `: ${reasons}` : ''}${risk.reasons.length > 4 ? ` (+${risk.reasons.length - 4} more)` : ''}`;
}

/**
 * PRs waiting on a person (#711), on live maps in `maps` — the caller passes only maps whose PRs this person may merge.
 * One DM per PR (#752): a PR that closes several tickets lists them in one DM, not one each.
 */
export function prSlackItems(list: PrWaiting[], maps: Map<string, string>, frontendUrl: string): SlackItem[] {
  const groups = new Map<string, PrWaiting[]>();
  for (const p of list) {
    if (!maps.has(p.mapId) || p.mapArchived) continue;
    // A standing "merge when CI passes" waits on CI, not on anyone: no DM while it stands (one comes back when it lapses).
    if (p.approval) continue;
    // Per map (mute and the View link follow the map). A fleet row without a forge context has no repo: one DM per ticket.
    const id = p.repo ? `${p.mapId}\u0000${p.repo}#${p.number}` : `${p.nodeId}:${p.number}`;
    groups.set(id, [...(groups.get(id) ?? []), p]);
  }
  return [...groups.values()].map((ps) => {
    // A ticket on it that still needs work decides: no merge button until all are mergeable.
    const p = ps.find((x) => !MERGEABLE_WAITS.has(x.waits)) ?? ps[0];
    const mergeable = MERGEABLE_WAITS.has(p.waits);
    const tickets = ps.length > 1 ? `Tickets: ${ps.map((x) => x.ticket).join('; ')}` : p.title && p.title !== p.ticket ? `Ticket: ${p.ticket}` : null;
    const risk = ps.find((x) => x.risk)?.risk;
    return {
      // Mergeable or not is part of the key: a PR whose CI turns green gets a fresh DM with the merge button (the old one closes).
      // One ticket keeps the per-ticket key (a DM already sent stays as it is); several share one per PR.
      key: `pr:${ps.length > 1 ? `${p.repo}#${p.number}` : `${p.nodeId}:${p.number}`}:${mergeable ? 'merge' : 'fix'}`,
      kind: 'pr' as const,
      ref: { kind: 'pr' as const, mapId: p.mapId, nodeId: p.nodeId, number: p.number },
      mapId: p.mapId,
      groupName: maps.get(p.mapId)!,
      question: `PR ${p.repo ? `${p.repo}` : ''}#${p.number} — ${p.waits} · ${CI_WORDS[p.ci] ?? p.ci}`,
      title: p.title ?? (ps.length > 1 ? `${ps.length} tickets` : p.ticket),
      detail: [tickets, p.hold ? p.hold.message : null, risk ? riskLine(risk) : null].filter(Boolean).join('\n') || null,
      options: [],
      since: ps.map((x) => x.since).filter((x): x is string => !!x).sort()[0] ?? p.since,
      url: `${frontendUrl}/?map=${p.mapId}&node=${p.nodeId}`,
      prUrl: slackSafeUrl(p.url),
      mergeable,
      ...(p.waits === 'Merge conflict' ? { conflict: true } : {}),
      ...(p.hold ? { held: true } : {}),
      nodeIds: ps.map((x) => x.nodeId),
    };
  });
}

/** One map's deploy state for its admins (#713). */
export interface DeployState {
  mapId: string;
  /** Merged commits the live version lacks, oldest first — when the oldest waits past the alert threshold. */
  undeployed?: Array<{ sha: string; at: string; subject: string }>;
  /** Finished outside tickets waiting for a deploy signal (reporter check). */
  waitingDeploy?: number;
}

function hoursSince(iso: string, now: Date): string {
  const h = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 3_600_000));
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

/**
 * The admins' deploy items (#713): merged work not live past the alert
 * threshold — keyed by the oldest commit, so the DM is about that wait and
 * closes when it is live — and the finished outside tickets waiting for
 * "Mark deployed" (as the Fleet tab's button: a probe seeing the work live
 * does not ask their reporters).
 */
export function deploySlackItems(states: DeployState[], maps: Map<string, string>, frontendUrl: string, now: Date = new Date()): SlackItem[] {
  const out: SlackItem[] = [];
  for (const d of states) {
    if (!maps.has(d.mapId)) continue;
    const base = { kind: 'deploy' as const, ref: { kind: 'deploy' as const, mapId: d.mapId }, mapId: d.mapId, groupName: maps.get(d.mapId)!, options: [], url: `${frontendUrl}/?map=${d.mapId}&view=fleet` };
    const oldest = d.undeployed?.[0];
    if (oldest) {
      const n = d.undeployed!.length;
      out.push({
        ...base,
        key: `deploy:drift:${d.mapId}:${oldest.sha}`,
        title: `${n} merged ${n === 1 ? 'commit is' : 'commits are'} not live`,
        question: `Waiting ${hoursSince(oldest.at, now)} — oldest: ${oldest.subject}`,
        detail: d.undeployed!.slice(0, 5).map((c) => `${c.sha.slice(0, 7)} ${c.subject}`).join('\n'),
        since: oldest.at,
      });
    }
    if (d.waitingDeploy && d.waitingDeploy > 0) {
      out.push({
        ...base,
        key: `deploy:mark:${d.mapId}`,
        title: `${d.waitingDeploy} finished ${d.waitingDeploy === 1 ? 'ticket waits' : 'tickets wait'} for a deploy`,
        question: 'Once it is live, mark it deployed — their reporters are then asked to check the fix.',
        since: null,
        markable: true,
      });
    }
  }
  return out;
}

/** A DM already sent (or an item seen at link time), from the ledger. */
export interface SlackSentRow {
  key: string;
  /** Null = recorded without a message (seeded at link time). */
  channel: string | null;
  ts: string | null;
  summary: string;
  resolvedAt: string | null;
}

export interface SlackRoundPlan {
  /** New items to DM, oldest first, at most `cap`. */
  post: SlackItem[];
  /** Open items left for the next sweep because of the cap. */
  deferred: number;
  /** Sent rows whose item no longer waits — edit the DM, close the row. */
  resolve: SlackSentRow[];
}

/** New DMs per person and sweep; the rest follow a minute later (Slack: ~1 message/s per channel). */
export const SLACK_POSTS_PER_ROUND = 10;

/**
 * What one sweep does for one person. `open` is everything that waits on
 * them now, muted maps included: an item on a muted map is not posted,
 * but its earlier DM is not marked resolved either — it still waits.
 */
export function planSlackRound(
  open: SlackItem[],
  sent: SlackSentRow[],
  mutedMapIds: string[],
  cap: number = SLACK_POSTS_PER_ROUND,
): SlackRoundPlan {
  const openKeys = new Set(open.map((i) => i.key));
  const live = new Set(sent.filter((r) => !r.resolvedAt).map((r) => r.key));
  const muted = new Set(mutedMapIds);
  const at = (i: SlackItem) => (i.since ? Date.parse(i.since) : Number.POSITIVE_INFINITY);
  const fresh = open
    .filter((i) => !live.has(i.key) && !(i.mapId && muted.has(i.mapId)))
    .sort((a, b) => at(a) - at(b) || a.key.localeCompare(b.key));
  return {
    post: fresh.slice(0, cap),
    deferred: Math.max(0, fresh.length - cap),
    resolve: sent.filter((r) => !r.resolvedAt && !openKeys.has(r.key)),
  };
}

/** Slack mrkdwn: &, < and > are markup and must be escaped in text. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** One line naming the item — kept in the ledger to rewrite the DM once it is resolved. */
export function slackItemSummary(item: SlackItem): string {
  return `${item.groupName}: ${item.title ?? item.question}`;
}

export interface SlackMessage {
  /** Fallback text (notifications, clients without blocks). */
  text: string;
  blocks: unknown[];
}

// ── Buttons (#691) ───────────────────────────────────────────────

/** action_id prefixes; an option button is `mb_ask_option_<n>` (ids must differ within a block). */
export const SLACK_ACTION = {
  option: 'mb_ask_option_',
  answer: 'mb_ask_answer',
  later: 'mb_ask_later',
  /** "Obsolete": the question no longer applies — cleared, the ticket is not requeued. */
  obsolete: 'mb_ask_obsolete',
  approve: 'mb_approve',
  reject: 'mb_reject',
  /** Opens the merge dialog with the PR as it is now (#711). */
  merge: 'mb_pr_merge',
  /** A link button — Slack opens the URL; the click needs no handling. */
  view: 'mb_pr_view',
  /** "Mark deployed" on a map's deploy DM (#713). */
  deployed: 'mb_deployed',
  /** "Check again" on a question: re-checks it against the current state (and the AI's obsolete check). Writes nothing. */
  check: 'mb_ask_check',
  /** "Check again" in a merge dialog that shows a note instead of Merge: re-reads the PR, updates the dialog in place. */
  mergeCheck: 'mb_pr_check_again',
} as const;

/** The dialog behind "Review & merge…" (#711). */
export const SLACK_MERGE_VIEW = 'mb_pr_merge_view';

/** The dialog behind "Review…" on a conflicted fleet PR the fleet gave up on: its submit sends the PR back to the fleet. */
export const SLACK_SEND_BACK_VIEW = 'mb_pr_send_back_view';

/** The dialog behind "Review…" on a PR on hold for a note to the agent: its submit withdraws the note. */
export const SLACK_WITHDRAW_NOTE_VIEW = 'mb_pr_withdraw_note_view';

/** The modal behind "Answer…". */
export const SLACK_ANSWER_VIEW = 'mb_ask_answer_view';

/**
 * What a button carries: the item, and for an option button the answer it
 * gives. `sub` = a channel message of that webhook subscription (#692);
 * absent = a personal DM.
 */
export interface SlackActionValue {
  key: string;
  ref: SlackItemRef;
  decision?: string;
  sub?: string;
}

/** Slack caps a button value at 2000 characters, button text at 75. */
const VALUE_MAX = 2000;
const BUTTON_TEXT_MAX = 75;

export function encodeSlackAction(v: SlackActionValue): string {
  return JSON.stringify(v);
}

const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0;

/** A button value back, checked field by field; null for anything else. */
export function decodeSlackAction(raw: unknown): SlackActionValue | null {
  if (typeof raw !== 'string') return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const { key, ref, decision, sub } = v as Record<string, unknown>;
  if (!str(key) || !ref || typeof ref !== 'object') return null;
  if (decision !== undefined && !str(decision)) return null;
  if (sub !== undefined && !str(sub)) return null;
  const extra = sub ? { sub } : {};
  const r = ref as Record<string, unknown>;
  if (r.kind === 'ask' && str(r.fleetId) && str(r.askId) && (r.mapId === null || str(r.mapId))) {
    return { key, ref: { kind: 'ask', fleetId: r.fleetId, mapId: r.mapId as string | null, askId: r.askId }, ...(decision ? { decision } : {}), ...extra };
  }
  if (r.kind === 'approval' && str(r.mapId) && str(r.nodeId) && Number.isInteger(r.revision)) {
    return { key, ref: { kind: 'approval', mapId: r.mapId, nodeId: r.nodeId, revision: r.revision as number }, ...extra };
  }
  if (r.kind === 'deploy' && str(r.mapId)) return { key, ref: { kind: 'deploy', mapId: r.mapId }, ...extra };
  if (r.kind === 'pr' && str(r.mapId) && str(r.nodeId) && Number.isInteger(r.number)) {
    return { key, ref: { kind: 'pr', mapId: r.mapId, nodeId: r.nodeId, number: r.number as number }, ...extra };
  }
  return null;
}

function button(actionId: string, label: string, value: SlackActionValue, extra: Record<string, unknown> = {}) {
  return { type: 'button', action_id: actionId, text: { type: 'plain_text', text: shorten(label, BUTTON_TEXT_MAX) }, value: encodeSlackAction(value), ...extra };
}

function confirm(title: string, text: string, yes: string) {
  return {
    title: { type: 'plain_text', text: title },
    text: { type: 'mrkdwn', text: shorten(text, 300) },
    confirm: { type: 'plain_text', text: yes },
    deny: { type: 'plain_text', text: 'Cancel' },
  };
}

/** The option buttons a DM can carry: at most five, each fitting Slack's value limit. */
function optionButtons(item: SlackItem, base: SlackActionValue) {
  return item.options
    .map((o, i) => ({ o, i, value: { ...base, decision: o } }))
    .filter((x) => x.o.trim() && encodeSlackAction(x.value).length <= VALUE_MAX)
    .slice(0, 5);
}

/** The buttons under a message: an ask's options + Answer… + Later; an approval's Approve / Reject. `sub` = in a channel (#692). */
function itemActions(item: SlackItem, sub?: string): unknown[] {
  const base: SlackActionValue = { key: item.key, ref: item.ref, ...(sub ? { sub } : {}) };
  const name = slackEscape(item.title ?? item.question);
  if (item.ref.kind === 'deploy') {
    return item.markable
      ? [
          button(SLACK_ACTION.deployed, 'Mark deployed', base, {
            style: 'primary',
            confirm: confirm('Mark deployed?', `Say *${slackEscape(item.groupName)}* is deployed: the reporters of its finished tickets are asked to check the fix.`, 'Mark deployed'),
          }),
        ]
      : [];
  }
  if (item.ref.kind === 'pr') {
    const out: unknown[] = [];
    if (item.mergeable) out.push(button(SLACK_ACTION.merge, 'Review & merge…', base, { style: 'primary' }));
    else if (item.conflict || item.held) out.push(button(SLACK_ACTION.merge, 'Review…', base));
    if (item.prUrl) out.push({ type: 'button', action_id: SLACK_ACTION.view, text: { type: 'plain_text', text: 'View PR' }, url: item.prUrl });
    return out;
  }
  if (item.ref.kind === 'approval') {
    return [
      button(SLACK_ACTION.approve, 'Approve', base, {
        style: 'primary',
        confirm: confirm(
          'Approve ticket?',
          item.detailCut
            ? `Slack shows only the start of this ticket. Approving approves all of it — open it in MindBlown to read the rest. *${name}* goes to the fleet's queue.`
            : `*${name}* goes to the fleet's queue.`,
          'Approve',
        ),
      }),
      button(SLACK_ACTION.reject, 'Reject', base, { style: 'danger', confirm: confirm('Reject ticket?', `*${name}* will not be worked on.`, 'Reject') }),
    ];
  }
  const options = optionButtons(item, base).map((x) => button(`${SLACK_ACTION.option}${x.i}`, x.o, x.value));
  return [
    ...options,
    button(SLACK_ACTION.answer, 'Answer…', base),
    button(SLACK_ACTION.later, 'Later', base),
    button(SLACK_ACTION.obsolete, 'Obsolete', base),
    button(SLACK_ACTION.check, 'Check again', base),
  ];
}

/**
 * The DM for one waiting item. `interactive` (the server can verify
 * Slack's clicks) adds the buttons; without it, plain links.
 */
export function slackItemMessage(
  item: SlackItem,
  /** `channel.mention`: Slack member ids the question is for (#855) — @-mentioned in place of the answerer's name. */
  opts: { interactive?: boolean; channel?: { sub: string; answerer: string | null; mention?: string[] } } = {},
): SlackMessage {
  // In a team channel (#692) the question is for someone named, not "you"; an approval (#714) for whoever may decide.
  // A person's step is headed as one (#853): "Question for you" over a to-do read as if something were asked.
  const noun = item.step ? 'Step' : 'Question';
  const head =
    item.kind === 'approval'
      ? opts.channel
        ? 'Ticket waiting for approval'
        : 'Ticket waiting for your approval'
      : opts.channel
        ? `${noun}${opts.channel.answerer ? ` for ${opts.channel.answerer}` : ''}`
        : item.kind === 'pr'
          ? 'PR waiting for you'
          : item.kind === 'deploy'
            ? 'Deploy'
          : `${noun} for you`;
  // The answerer in the channel (#855): an @-mention, so Slack notifies them as a DM would.
  const mention = item.kind === 'ask' ? (opts.channel?.mention ?? []).filter((u) => /^[UW][A-Z0-9]+$/.test(u)) : [];
  const at = mention.length > 0 ? `${noun} for ${mention.map((u) => `<@${u}>`).join(' ')}` : null;
  const lines = [`${at ? `*${at}*` : `*${slackEscape(head)}*`} · ${slackEscape(item.groupName)}`];
  if (item.title) lines.push(`*${slackEscape(item.title)}*`);
  if (item.kind === 'ask' || item.kind === 'pr' || item.kind === 'deploy') lines.push(slackEscape(item.question));
  if (item.detail) lines.push(`>${slackEscape(item.detail).replace(/\n/g, '\n>')}`);
  // With buttons the options are the buttons — unless some didn't fit on one: then all are listed.
  const allButtons = item.kind === 'ask' && optionButtons(item, { key: item.key, ref: item.ref }).length === item.options.length;
  if (item.options.length > 0 && !(opts.interactive && allButtons)) lines.push(`Options: ${item.options.map(slackEscape).join(' · ')}`);
  const link = `<${item.url}|Open in MindBlown>`;
  // Slack refuses a section over 3000 characters — for good; a long question is cut, the link kept.
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: `${shorten(lines.join('\n'), SLACK_TEXT_MAX - link.length - 1)}\n${link}` } }];
  const actions = opts.interactive ? itemActions(item, opts.channel?.sub) : [];
  if (actions.length > 0) blocks.push({ type: 'actions', elements: actions });
  // The AI check's suggestion (never a close): next to the buttons, Obsolete among them.
  if (item.obsoleteHint) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: shorten(`⚠ ${slackEscape(item.obsoleteHint)}`, SLACK_TEXT_MAX) }] });
  return { text: `${at ?? head}: ${slackItemSummary(item)}`, blocks };
}

/** The DM rewritten once its item no longer waits on the person. */
export function slackResolvedMessage(summary: string): SlackMessage {
  return {
    text: shorten(`No longer waiting on you: ${summary}`, SLACK_TEXT_MAX),
    // A context element takes 3000 characters at most: a long question failed every edit (msg_too_long).
    blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `✓ No longer waiting on you — ~${shorten(slackEscape(summary), SLACK_TEXT_MAX - 40)}~` }] }],
  };
}

/**
 * A time in Slack's date token: each reader sees it on their own clock
 * (`{time}` = HH:MM); `fallback` is what clients without it show (UTC).
 */
export function slackTime(iso: string): { mrkdwn: string; plain: string } {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return { mrkdwn: slackEscape(iso), plain: iso };
  const plain = `${new Date(ms).toISOString().slice(11, 16)} UTC`;
  return { mrkdwn: `<!date^${Math.floor(ms / 1000)}^{time}|${plain}>`, plain };
}

/**
 * The DM rewritten after a click in Slack: who did what. `outcome` e.g. "Dan answered: Yes".
 * `{ text, mrkdwn }` = an outcome with markup of its own (a slackTime), already escaped.
 */
export function slackDoneMessage(summary: string, outcome: string | { text: string; mrkdwn: string }): SlackMessage {
  const plain = typeof outcome === 'string' ? outcome : outcome.text;
  const mrkdwn = typeof outcome === 'string' ? slackEscape(outcome) : outcome.mrkdwn;
  return {
    text: `${plain} — ${summary}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: shorten(`✓ *${mrkdwn}*`, SLACK_TEXT_MAX) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: shorten(slackEscape(summary), SLACK_TEXT_MAX) }] },
    ],
  };
}

/** Where the "Answer…" modal writes back to: the button's value and the DM to rewrite. */
export interface SlackAnswerContext {
  value: SlackActionValue;
  channel: string;
  ts: string;
}

/** The "Answer…" modal: one free-text field. private_metadata carries the context (Slack caps it at 3000). */
export function slackAnswerView(ctx: SlackAnswerContext, question: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: SLACK_ANSWER_VIEW,
    // ids and keys only (the Answer… button carries no decision): far below the cap.
    private_metadata: JSON.stringify(ctx),
    title: { type: 'plain_text', text: 'Answer' },
    submit: { type: 'plain_text', text: 'Send answer' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: shorten(slackEscape(question), 2900) } },
      {
        type: 'input',
        block_id: 'answer',
        label: { type: 'plain_text', text: 'Your answer' },
        element: { type: 'plain_text_input', action_id: 'text', multiline: true, max_length: 3000 },
      },
    ],
  };
}

export function parseSlackAnswerContext(raw: unknown): SlackAnswerContext | null {
  if (typeof raw !== 'string') return null;
  try {
    const c = JSON.parse(raw) as Record<string, unknown>;
    const value = decodeSlackAction(JSON.stringify(c.value));
    return value && str(c.channel) && str(c.ts) ? { value, channel: c.channel, ts: c.ts } : null;
  } catch {
    return null;
  }
}

/**
 * The "Check again" button of a merge dialog that shows a note instead of
 * Merge: it carries the dialog's DM (the button, channel and ts) — the
 * dialog is re-filled from it (parseSlackAnswerContext reads it back).
 * `checked` = a context line under it ("Checked 12:30 — still …"), mrkdwn.
 */
export function slackCheckAgainBlocks(ctx: SlackAnswerContext, checked?: string | null): unknown[] {
  const value = JSON.stringify({ value: { key: ctx.value.key, ref: ctx.value.ref, ...(ctx.value.sub ? { sub: ctx.value.sub } : {}) }, channel: ctx.channel, ts: ctx.ts });
  return [
    { type: 'actions', elements: [{ type: 'button', action_id: SLACK_ACTION.mergeCheck, text: { type: 'plain_text', text: 'Check again' }, value }] },
    ...(checked ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: shorten(checked, SLACK_TEXT_MAX) }] }] : []),
  ];
}

/**
 * The line a question's message is rewritten to once it was answered
 * (any surface) — "Dan answered: Yes", "Dan: later" …; null while open.
 */
export function slackAnsweredLine(row: Pick<AskRow, 'status' | 'answeredBy' | 'answer'>): string | null {
  const by = row.answeredBy ?? 'Someone';
  if (row.status === 'answered' && isReplacedAnswer(row.answer)) return REPLACED_OUTCOME;
  if (row.status === 'answered' && isObsoleteAnswer(row.answer)) return `${by} marked this obsolete`;
  if (row.status === 'answered') return `${by} answered: ${row.answer?.decision ?? ''}`.trim();
  if (row.status === 'later') return `${by}: later`;
  if (row.status === 'delegated') return `${by} handed it to ${row.answer?.delegateTo ?? 'someone else'}`;
  return null;
}

/** Where the merge dialog's Merge writes back to (#711): the button's value, the DM, and the head the dialog showed. */
export interface SlackMergeContext {
  value: SlackActionValue;
  channel: string;
  ts: string;
  headSha: string;
  /** The dialog offered "Merge when CI passes" (CI ran when it opened): the submit approves instead of being refused. */
  whenCiPasses?: boolean;
  /** Withdraw note: the notes (comment ids) that held the PR when the dialog opened — the submit withdraws only these. */
  noteIds?: string[];
}

/** CI still runs and nothing else stands in the way: the merge dialog offers "Merge when CI passes". */
export function slackOffersWhenCiPasses(pr: Pick<PrSummary, 'ci' | 'draft' | 'mergeable' | 'state'>): boolean {
  return pr.state === 'open' && pr.ci === 'pending' && !pr.draft && pr.mergeable !== false;
}

/**
 * "Review & merge…" (#711): the PR as the forge has it right now — head,
 * every check, the files — and a Merge button pinned to that head. A merge
 * of something the person did not see is refused (HEAD_MOVED).
 */
export function slackMergeView(ctx: SlackMergeContext, pr: PrSummary): Record<string, unknown> {
  const icon: Record<string, string> = { success: '✅', failure: '❌', pending: '⏳', neutral: '⚪' };
  const checks = pr.checks.length
    ? pr.checks.slice(0, 15).map((c) => `${icon[c.state] ?? '•'} ${slackEscape(c.name)}`).join('\n') + (pr.checks.length > 15 ? `\n… ${pr.checks.length - 15} more` : '')
    : '_No CI checks reported._';
  const files = pr.files
    .slice(0, 12)
    .map((f) => `\`${slackEscape(f.path)}\` +${f.additions} −${f.deletions}`)
    .join('\n');
  const head = [
    `*<${pr.url}|${slackEscape(`${pr.repo}#${pr.number}`)}>* · ${slackEscape(pr.title)}`,
    `${slackEscape(pr.head)} → ${slackEscape(pr.base)} · head \`${pr.headSha.slice(0, 7)}\`${pr.author ? ` · by ${slackEscape(pr.author)}` : ''}`,
    `${pr.filesTotal} files · +${pr.additions} −${pr.deletions}${pr.draft ? ' · *draft*' : ''}${pr.mergeable === false ? ' · *conflicts*' : ''}`,
  ].join('\n');
  // #740: why this head waits for a person, and what the fleet's review said.
  const risk = pr.risk
    ? [`*Merge risk: ${pr.risk.tier}*`, ...pr.risk.reasons.map((r) => `• ${slackEscape(r)}`), ...(pr.risk.summary ? [`_${slackEscape(pr.risk.summary)}_`] : [])].join('\n')
    : null;
  const later = !!ctx.whenCiPasses;
  const pin = later
    ? `CI is still running. *Merge when CI passes* approves head \`${pr.headSha.slice(0, 7)}\`: MindBlown merges it as you once CI is green. A push, red CI, a conflict or 24 h without green CI drop the approval, and you get the PR again.`
    : `Merges exactly head \`${pr.headSha.slice(0, 7)}\`. If the PR changes before you press Merge, nothing is merged.`;
  return {
    type: 'modal',
    callback_id: SLACK_MERGE_VIEW,
    private_metadata: JSON.stringify(ctx),
    title: { type: 'plain_text', text: 'Merge PR' },
    submit: { type: 'plain_text', text: later ? 'Merge when CI passes' : 'Merge' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: shorten(head, SLACK_TEXT_MAX) } },
      ...(risk ? [{ type: 'section', text: { type: 'mrkdwn', text: shorten(risk, SLACK_TEXT_MAX) } }] : []),
      { type: 'section', text: { type: 'mrkdwn', text: shorten(`*Checks*\n${checks}`, SLACK_TEXT_MAX) } },
      ...(files ? [{ type: 'section', text: { type: 'mrkdwn', text: shorten(`*Files*\n${files}${pr.filesTotal > 12 ? `\n… ${pr.filesTotal - 12} more` : ''}`, SLACK_TEXT_MAX) } }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: pin }] },
    ],
  };
}

/**
 * The merge dialog of a conflicted fleet PR the fleet gave up on: no Merge,
 * a "Send back to the fleet" submit instead — the answer "Fleet can fix it"
 * on the worker's conflict blocker. The context is the merge dialog's.
 */
export function slackSendBackView(ctx: SlackMergeContext, pr: Pick<PrSummary, 'number' | 'base'>): Record<string, unknown> {
  const text = [
    `PR #${pr.number} has merge conflicts with its base \`${slackEscape(pr.base)}\` — it can't be merged.`,
    'The fleet gave up on resolving the conflicts.',
    '*Send back to the fleet* answers its blocker "Fleet can fix it": the fleet works on the PR again, and a new message comes once it can be merged.',
  ].join('\n');
  return {
    type: 'modal',
    callback_id: SLACK_SEND_BACK_VIEW,
    private_metadata: JSON.stringify(ctx),
    title: { type: 'plain_text', text: 'Merge PR' },
    submit: { type: 'plain_text', text: 'Send back to the fleet' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
  };
}

/**
 * The merge dialog of a PR on hold for a note to the agent: no Merge, the
 * note and what ends the hold — the fleet's push, or *Withdraw note* (a
 * person with edit; the same withdrawal as the card's). The context is the
 * merge dialog's, with the notes that hold the PR now (`noteIds`): the
 * submit withdraws those, never a note written after the dialog opened.
 */
export function slackWithdrawNoteView(ctx: SlackMergeContext, pr: Pick<PrSummary, 'number'>, holdMessage: string): Record<string, unknown> {
  const note = holdMessage.replace(` — ${NOTE_HOLD_WAY_OUT}`, '');
  const older = (ctx.noteIds?.length ?? 0) - 1;
  const text = [
    `PR #${pr.number} can't be merged now. ${slackEscape(note)}${older > 0 ? ` — and ${older} older note${older === 1 ? '' : 's'}, withdrawn with it` : ''}.`,
    'The hold ends with the fleet\'s new commit — a new message comes once it pushed its fixes and CI passed.',
    'Or withdraw the note (on the ticket card, or here): *Withdraw note* ends the hold now — the fleet won\'t get the note, and the PR can be merged without its fixes.',
  ].join('\n');
  return {
    type: 'modal',
    callback_id: SLACK_WITHDRAW_NOTE_VIEW,
    private_metadata: JSON.stringify(ctx),
    title: { type: 'plain_text', text: 'Merge PR' },
    submit: { type: 'plain_text', text: 'Withdraw note' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
  };
}

export function parseSlackMergeContext(raw: unknown): SlackMergeContext | null {
  if (typeof raw !== 'string') return null;
  try {
    const c = JSON.parse(raw) as Record<string, unknown>;
    const value = decodeSlackAction(JSON.stringify(c.value));
    const noteIds = Array.isArray(c.noteIds) ? c.noteIds.filter((id): id is string => typeof id === 'string') : null;
    return value && value.ref.kind === 'pr' && str(c.channel) && str(c.ts) && str(c.headSha)
      ? { value, channel: c.channel, ts: c.ts, headSha: c.headSha, ...(c.whenCiPasses === true ? { whenCiPasses: true } : {}), ...(noteIds ? { noteIds } : {}) }
      : null;
  } catch {
    return null;
  }
}

/** The one DM after linking: what is already open stays where it is; new items come here. */
export function slackLinkedMessage(openCount: number, frontendUrl: string): SlackMessage {
  const text =
    openCount > 0
      ? `MindBlown is linked. ${openCount} ${openCount === 1 ? 'item already waits' : 'items already wait'} for you — see <${frontendUrl}/?approvals|MindBlown>. New questions and approvals will arrive here.`
      : 'MindBlown is linked. New questions and tickets waiting for your approval will arrive here.';
  return { text: text.replace(/<([^|>]+)\|([^>]+)>/g, '$2'), blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] };
}
