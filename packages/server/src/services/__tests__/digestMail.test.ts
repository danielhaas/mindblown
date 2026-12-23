/**
 * Daily mail with open questions (#597): which items go in, how they are
 * grouped, and once a day — with the clock injected. The DB state
 * (db/digestMails) is an in-memory stand-in with the same once-per-day
 * claim; the inbox and approvals are stubbed per user.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AskRow, LintRun, PendingApproval, SuggestionView } from '@mindblown/core';

const state = vi.hoisted(() => ({
  smtp: true,
  recipients: [] as Array<{
    id: string;
    email: string;
    name: string;
    enabled: boolean;
    lastSentOn: string | null;
    failedOn?: string | null;
    failures?: number;
  }>,
  maps: {} as Record<string, Array<{ id: string; name: string; archivedAt: string | null }>>,
  fleets: {} as Record<string, Array<{ id: string; name: string }>>,
  asks: {} as Record<string, AskRow[]>,
  approvals: {} as Record<string, PendingApproval[]>,
  /** map id → bound repo `owner/repo`; absent = no repo. */
  repoOf: {} as Record<string, string>,
  /** `owner/repo` → open PR rows, or an Error the forge throws. */
  prs: {} as Record<string, unknown[] | Error>,
  /** `user|map` → level; absent = admin. */
  role: {} as Record<string, 'view' | 'edit' | 'admin'>,
  /** Repos whose PR list never answers. */
  hang: new Set<string>(),
  /** map id → newest daily-check run (lint/daily.ts). */
  lintRuns: {} as Record<string, LintRun>,
  /** map id → its deploy probe's drift (services/deployProbe). */
  drift: {} as Record<string, { sha: string; repo: string | null; undeployed: Array<{ sha: string; at: string; subject: string }>; checkedAt: string }>,
  /** user id → their open setup suggestions (#723). */
  suggestions: {} as Record<string, SuggestionView[]>,
}));
vi.mock('../setupSuggestions.js', () => ({ listSuggestions: async (u: string) => ({ items: state.suggestions[u] ?? [] }) }));
vi.mock('../deployProbe.js', () => ({
  latestProbeResult: (mapId: string) => (state.drift[mapId] ? { drift: state.drift[mapId] } : undefined),
  overThreshold: (d: { undeployed: Array<{ at: string }> }, now: Date) => d.undeployed.length > 0 && now.getTime() - Date.parse(d.undeployed[0].at) >= 2 * 3_600_000,
}));
const forgeCalls = vi.hoisted(() => [] as string[]);
type SendResult = { ok: true } | { ok: false; error: string };
const sendEmail = vi.hoisted(() => vi.fn(async (): Promise<SendResult> => ({ ok: true })));

vi.mock('../../lib/email.js', () => ({
  emailConfigured: () => state.smtp,
  sendEmail,
  escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
}));
vi.mock('../../db/digestMails.js', () => ({
  listDigestRecipients: async () => state.recipients.filter((r) => r.enabled).map(({ enabled: _e, ...r }) => ({ ...r })),
  claimDigestDay: async (userId: string, day: string) => {
    const r = state.recipients.find((x) => x.id === userId)!;
    if (!r.enabled || r.lastSentOn === day) return false;
    r.lastSentOn = day;
    return true;
  },
  // Same rule as the SQL: count today's failure, give the day back below the cap.
  releaseDigestDay: async (userId: string, day: string, previous: string | null, max: number) => {
    const r = state.recipients.find((x) => x.id === userId)!;
    r.failures = r.failedOn === day ? (r.failures ?? 0) + 1 : 1;
    r.failedOn = day;
    if (r.failures < max) r.lastSentOn = previous;
    return { attempts: r.failures, released: r.lastSentOn !== day };
  },
}));
// Slack digest (#712): in-memory slack_links with the same once-per-day claim.
interface SlackLinkRow {
  userId: string;
  slackUserId: string;
  mutedMapIds: string[];
  verified: boolean;
  digest: boolean;
  lastSentOn: string | null;
  failedOn?: string | null;
  failures?: number;
}
const slack = vi.hoisted(() => ({
  configured: false,
  links: [] as SlackLinkRow[],
  postDm: vi.fn(async (_to: string, _msg: { text: string; blocks: unknown[] }): Promise<{ ok: boolean; error?: string }> => ({ ok: true })),
}));
vi.mock('../../lib/slack.js', () => ({ slackConfigured: () => slack.configured, postDm: slack.postDm }));
vi.mock('../../db/slack.js', () => ({
  listDigestRecipients: async () =>
    slack.links
      .filter((l) => l.verified && l.digest)
      .map((l) => ({ userId: l.userId, slackUserId: l.slackUserId, mutedMapIds: l.mutedMapIds, lastSentOn: l.lastSentOn })),
  claimDigestDay: async (userId: string, day: string) => {
    const l = slack.links.find((x) => x.userId === userId);
    if (!l || !l.verified || !l.digest || l.lastSentOn === day) return false;
    l.lastSentOn = day;
    return true;
  },
  releaseDigestDay: async (userId: string, day: string, previous: string | null, max: number) => {
    const l = slack.links.find((x) => x.userId === userId)!;
    l.failures = l.failedOn === day ? (l.failures ?? 0) + 1 : 1;
    l.failedOn = day;
    if (l.failures < max) l.lastSentOn = previous;
    return { attempts: l.failures, released: l.lastSentOn !== day };
  },
}));
vi.mock('../../db/maps.js', () => ({ listMapsForUser: async (u: string) => state.maps[u] ?? [] }));
vi.mock('../fleets.js', () => ({ listFleetsForUser: async (u: string) => state.fleets[u] ?? [] }));
/** Onboarding 3/6: asks routed to a person they have not heard about; `notified` records the marks. */
const routing = vi.hoisted(() => ({
  pending: {} as Record<string, Array<{ route: { mapId: string; askId: string }; row: unknown; mapName: string }>>,
  notified: [] as string[],
}));
vi.mock('../askRouting.js', () => ({
  pendingRoutedAsks: async (u: string) => routing.pending[u] ?? [],
  markRoutedNotified: async (mapId: string, askId: string) => {
    routing.notified.push(`${mapId}|${askId}`);
    routing.pending = Object.fromEntries(Object.entries(routing.pending).map(([k, v]) => [k, v.filter((x) => `${x.route.mapId}|${x.route.askId}` !== `${mapId}|${askId}`)]));
    return true;
  },
  wikiUrl: (mapId: string) => `http://app/?map=${mapId}&view=wiki`,
}));
/** Questions on wiki pages (services/wikiQuestions): asked of a person, and come back to an editor; `told` records the marks. */
const wiki = vi.hoisted(() => ({
  pending: {} as Record<string, Array<{ id: string; mapId: string; docPath: string; section: string; question: string; since: string }>>,
  returned: {} as Record<string, Array<{ mapId: string; count: number }>>,
  told: [] as string[],
}));
vi.mock('../wikiQuestions.js', () => ({
  wikiQuestionsForDigest: async (u: string) => wiki.pending[u] ?? [],
  wikiQuestionsReturned: async (u: string) => wiki.returned[u] ?? [],
  wikiAnswersToSettle: async () => [],
  markWikiQuestionNotified: async (id: string) => void wiki.told.push(id),
}));
vi.mock('../asksInbox.js', () => ({
  fleetInbox: async (u: string, fleetId: string) => ({ items: (state.asks[`${u}|${fleetId}`] ?? []) }),
}));
vi.mock('../../lib/mapAccess.js', () => ({
  checkMapAccess: async (u: string, mapId: string, level: 'view' | 'edit' | 'admin') => {
    const rank = { view: 1, edit: 2, admin: 3 };
    const has = state.role[`${u}|${mapId}`] ?? 'admin';
    return rank[has] >= rank[level] ? null : { status: 403, code: 'FORBIDDEN', message: level };
  },
}));
vi.mock('../../lib/githubContext.js', () => ({
  getGitHubContextForMap: async (mapId: string) => {
    const full = state.repoOf[mapId];
    if (!full) return null;
    const [owner, repo] = full.split('/');
    return { owner, repo, token: 't', forge: { pullRequestsListPath: (o: string, r: string) => `${o}/${r}` } };
  },
}));
vi.mock('@mindblown/integrations', () => ({
  paginateGitHub: async (path: string, _forge: unknown, opts: { onPage: (rows: unknown[]) => boolean | void; signal?: AbortSignal }) => {
    forgeCalls.push(path);
    // Ignores the signal on purpose: the service's own deadline must still let go.
    if (state.hang.has(path)) return new Promise(() => {});
    const rows = state.prs[path] ?? [];
    if (rows instanceof Error) throw rows;
    opts.onPage(rows);
    return { pages: 1, truncated: false };
  },
}));
vi.mock('../../db/lintRuns.js', () => ({
  latestRuns: async (ids: string[]) => new Map(ids.filter((id) => state.lintRuns[id]).map((id) => [id, state.lintRuns[id]])),
}));
const mergeReviewsState = vi.hoisted(() => ({ rows: [] as Array<import('@mindblown/core').MergeReview> }));
vi.mock('../../db/mergeReviews.js', () => ({
  reviewsSince: async (mapIds: string[], since: Date) =>
    mergeReviewsState.rows.filter((r) => mapIds.includes(r.mapId) && Date.parse(r.reviewedAt) >= since.getTime()),
}));
const showcaseState = vi.hoisted(() => ({ pending: [] as Array<{ mapId: string; suggestion: Record<string, unknown>; chapterTitle: string | null; diveTitle: string | null }> }));
vi.mock('../../db/showcase.js', () => ({
  listPendingSuggestionsForMaps: async (mapIds: string[]) => showcaseState.pending.filter((p) => mapIds.includes(p.mapId)),
}));
const docChangesState = vi.hoisted(() => ({ rows: [] as Array<import('@mindblown/core').DocChange> }));
vi.mock('../../db/docChanges.js', () => ({
  mergedSince: async (mapIds: string[], since: Date) =>
    docChangesState.rows.filter((c) => mapIds.includes(c.mapId) && c.status === 'merged' && Date.parse(c.mergedAt!) >= since.getTime()),
}));
vi.mock('../approvals.js', () => ({ listPendingApprovals: async (u: string) => ({ items: state.approvals[u] ?? [] }) }));
const proposalState = vi.hoisted(() => ({ open: {} as Record<string, Array<import('@mindblown/core').OpenProposal>> }));
vi.mock('../proposals.js', () => ({ listOpenProposals: async (u: string) => proposalState.open[u] ?? [] }));

import {
  askItems,
  approvalItems,
  notLiveItem,
  buildDigestMail,
  buildDigestSlack,
  SLACK_DIGEST_MAX_BLOCKS,
  digestConfig,
  hygieneLines,
  digestDue,
  groupByMap,
  localDay,
  lowRiskItems,
  newDigestRunCache,
  openItemsForUser,
  proposalItems,
  runDigestMails,
  stalePrDays,
  stalePrItems,
  waitingFor,
  STALE_PR_FETCH_TIMEOUT_MS,
  DIGEST_MAX_ATTEMPTS,
  type DigestItem,
} from '../digestMail.js';

const CFG = { hour: 8, timeZone: 'Europe/Zurich' };
// 31.10.2026 is CET (UTC+1): 07:10 UTC = 08:10 Zurich.
const MORNING = new Date('2026-10-31T07:10:00Z');
const EARLY = new Date('2026-10-31T06:50:00Z'); // 07:50 Zurich

function ask(id: string, mapId: string | null, over: Partial<AskRow['ask']> = {}, status: AskRow['status'] = 'open'): AskRow {
  return {
    ask: {
      id,
      ticket: null,
      requirement: null,
      title: `Ticket ${id}`,
      url: null,
      sources: ['worker'],
      question: `Question ${id}?`,
      question_author: null,
      options: [],
      answerer: 'Dan',
      hint: 'decision',
      priority: null,
      milestone: null,
      needs_version: false,
      idle_hours: null,
      unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
      moot: false,
      ...over,
    },
    mapId,
    status,
    pushedAt: '2026-10-30T07:00:00Z',
    firstSeenAt: '2026-10-29T07:00:00Z',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    writes: [],
    workerPending: false,
  };
}

function approval(nodeId: string, mapId: string): PendingApproval {
  return {
    mapId,
    mapName: 'ignored',
    nodeId,
    revision: 1,
    title: `Proposed ${nodeId}`,
    approval: { state: 'proposed', at: '2026-10-30T19:10:00Z' },
  } as unknown as PendingApproval;
}

beforeEach(() => {
  slack.configured = false;
  slack.links = [];
  slack.postDm.mockReset();
  slack.postDm.mockImplementation(async () => ({ ok: true }));
  state.lintRuns = {};
  state.suggestions = {};
  showcaseState.pending = [];
  docChangesState.rows = [];
  proposalState.open = {};
  routing.pending = {};
  routing.notified = [];
  wiki.pending = {};
  wiki.returned = {};
  wiki.told = [];
  sendEmail.mockReset();
  sendEmail.mockImplementation(async () => ({ ok: true }));
  state.smtp = true;
  state.recipients = [{ id: 'u1', email: 'u1@example.com', name: 'U1', enabled: true, lastSentOn: null }];
  state.maps = { u1: [{ id: 'm1', name: 'Alpha', archivedAt: null }, { id: 'm2', name: 'Beta', archivedAt: null }] };
  state.fleets = { u1: [{ id: 'f1', name: 'Fleet' }] };
  state.asks = {};
  state.approvals = {};
  state.repoOf = {};
  state.prs = {};
  state.role = {};
  state.hang = new Set();
  forgeCalls.length = 0;
});

function pr(number: number, createdAt: string, over: Record<string, unknown> = {}) {
  return { number, title: `PR title ${number}`, created_at: createdAt, html_url: `https://forge/pr/${number}`, ...over };
}

describe('selection', () => {
  const maps = new Map([['m1', 'Alpha']]);
  const fleet = { id: 'f1', name: 'Fleet' };

  it('keeps open questions on visible maps and fleet-level ones', () => {
    const items = askItems([ask('a', 'm1'), ask('b', null)], maps, fleet);
    expect(items.map((i) => [i.question, i.groupName])).toEqual([
      ['Question a?', 'Alpha'],
      ['Question b?', 'Fleet'],
    ]);
    expect(items[0].url).toContain('?map=m1&view=fleet');
  });

  it('drops answered rows, non-questions and maps the reader cannot view', () => {
    const items = askItems(
      [ask('done', 'm1', {}, 'answered'), ask('decided', 'm1', { hint: 'already-decided' }), ask('parked', 'm1', { hint: 'parked-plan' }), ask('hidden', 'secret')],
      maps,
      fleet,
    );
    expect(items).toEqual([]);
  });

  it('falls back to the blocked node title', () => {
    const [it] = askItems([ask('a', 'm1', { title: null, unblocks: { ...ask('x', null).ask.unblocks, node_title: 'Node T' } })], maps, fleet);
    expect(it.title).toBe('Node T');
  });

  it('approvals: only on visible maps, linked to the Approvals page', () => {
    const items = approvalItems([approval('n1', 'm1'), approval('n2', 'secret')], maps);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ groupName: 'Alpha', title: 'Proposed n1', since: '2026-10-30T19:10:00Z' });
    expect(items[0].url).toMatch(/\/\?approvals$/);
  });
});

describe('grouping and mail', () => {
  const item = (groupId: string, groupName: string, since: string | null, q = 'Q'): DigestItem => ({ groupId, groupName, question: q, title: 'T', since, url: 'http://x' });

  it('groups by map, maps by name, oldest first', () => {
    const groups = groupByMap([
      item('m2', 'Beta', '2026-10-30T00:00:00Z', 'b1'),
      item('m1', 'Alpha', '2026-10-30T00:00:00Z', 'a-new'),
      item('m1', 'Alpha', '2026-10-20T00:00:00Z', 'a-old'),
    ]);
    expect(groups.map((g) => [g.name, g.items.map((i) => i.question)])).toEqual([
      ['Alpha', ['a-old', 'a-new']],
      ['Beta', ['b1']],
    ]);
  });

  it('says how long an item has waited', () => {
    expect(waitingFor('2026-10-31T07:00:00Z', MORNING)).toBe('under an hour');
    expect(waitingFor('2026-10-30T19:10:00Z', MORNING)).toBe('12 hours');
    expect(waitingFor('2026-10-28T07:10:00Z', MORNING)).toBe('3 days');
    expect(waitingFor(null, MORNING)).toBeNull();
  });

  it('subject counts, body names question, title, wait and link, footer says how to stop', () => {
    const mail = buildDigestMail([item('m1', 'Alpha', '2026-10-28T07:10:00Z', 'Ship <it>?'), item('m2', 'Beta', null)], MORNING);
    expect(mail.subject).toBe('2 open items in MindBlown');
    expect(buildDigestMail([item('m1', 'Alpha', null)], MORNING).subject).toBe('1 open item in MindBlown');
    expect(mail.html).toContain('Ship &lt;it&gt;?');
    expect(mail.text).toContain('## Alpha');
    expect(mail.text).toContain('T · waiting 3 days');
    expect(mail.text).toContain('http://x');
    expect(mail.text).toContain('To turn it off, open Settings → Daily mail');
    expect(mail.text).toContain('?settings=account');
  });
});

describe('once a day', () => {
  it('due from the hour, once per local day', () => {
    expect(digestDue(EARLY, null, CFG)).toBe(false);
    expect(digestDue(MORNING, null, CFG)).toBe(true);
    expect(digestDue(MORNING, '2026-10-30', CFG)).toBe(true);
    expect(digestDue(MORNING, '2026-10-31', CFG)).toBe(false);
    // 23:30 UTC on the 31st is already 1 November in Zurich.
    expect(localDay(new Date('2026-10-31T23:30:00Z'), 'Europe/Zurich')).toBe('2026-11-01');
  });

  it('config: 08:00 Europe/Zurich unless set', () => {
    expect(digestConfig({})).toEqual({ hour: 8, timeZone: 'Europe/Zurich' });
    expect(digestConfig({ DIGEST_MAIL_HOUR: '6', DIGEST_MAIL_TZ: 'UTC' })).toEqual({ hour: 6, timeZone: 'UTC' });
    expect(digestConfig({ DIGEST_MAIL_HOUR: '25' }).hour).toBe(8);
  });

  it('two open questions: one mail listing both; a second tick the same day sends nothing', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1'), ask('b', 'm2')];
    const first = await runDigestMails(MORNING, CFG);
    expect(first).toMatchObject({ checked: 1, sent: 1, errors: [] });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = (sendEmail.mock.calls[0] as unknown as [{ to: string; subject: string; text: string }])[0];
    expect(mail.to).toBe('u1@example.com');
    expect(mail.subject).toBe('2 open items in MindBlown');
    expect(mail.text).toContain('Question a?');
    expect(mail.text).toContain('Question b?');

    const second = await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG);
    expect(second.sent).toBe(0);
    expect(sendEmail).toHaveBeenCalledTimes(1);

    // The next morning it goes again.
    await runDigestMails(new Date(MORNING.getTime() + 24 * 3_600_000), CFG);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('an ask routed to the person: one "Can you help?" line linking to the wiki, once — never again after that (Onboarding 3/6)', async () => {
    const routed = { ...ask('r1', 'm1', { question: 'Who set up billing?' }), route: { userId: 'u1' } } as unknown as AskRow;
    // The fleet inbox lists it too — routed to u1, it goes only as the routed line.
    state.asks['u1|f1'] = [routed, ask('b', 'm2')];
    routing.pending.u1 = [{ route: { mapId: 'm1', askId: 'r1' }, row: routed, mapName: 'Alpha' }];
    await runDigestMails(MORNING, CFG);
    const mail = (sendEmail.mock.calls[0] as unknown as [{ text: string }])[0];
    expect(mail.text).toContain('Can you help? Who set up billing?');
    expect(mail.text).toContain('view=wiki');
    expect(mail.text.match(/Who set up billing\?/g)).toHaveLength(1);
    expect(routing.notified).toEqual(['m1|r1']);

    await runDigestMails(new Date(MORNING.getTime() + 24 * 3_600_000), CFG);
    const next = (sendEmail.mock.calls[1] as unknown as [{ text: string }])[0];
    expect(next.text).not.toContain('Who set up billing?');
  });

  it('a routed ask stays untold when the mail fails — the next digest carries it', async () => {
    const routed = ask('r1', 'm1');
    routing.pending.u1 = [{ route: { mapId: 'm1', askId: 'r1' }, row: routed, mapName: 'Alpha' }];
    sendEmail.mockImplementation(async () => ({ ok: false, error: 'smtp down' }));
    await runDigestMails(MORNING, CFG);
    expect(routing.notified).toEqual([]);
  });

  it('a question on a wiki page: one line with page and section, marked told only when the mail went out', async () => {
    wiki.pending.u1 = [{ id: 'q1', mapId: 'm1', docPath: 'docs/a b.md', section: 'To confirm', question: 'Which address?', since: MORNING.toISOString() }];
    wiki.returned.u1 = [{ mapId: 'm1', count: 2 }];
    sendEmail.mockImplementationOnce(async () => ({ ok: false, error: 'smtp down' }));
    await runDigestMails(MORNING, CFG);
    expect(wiki.told).toEqual([]);
    await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG);
    const mail = (sendEmail.mock.calls[1] as unknown as [{ text: string }])[0];
    expect(mail.text).toContain('Can you help? Which address?');
    expect(mail.text).toContain('docs/a b.md, To confirm');
    expect(mail.text).toContain('&view=wiki&page=docs%2Fa%20b.md');
    expect(mail.text).toContain('2 questions on wiki pages came back');
    expect(wiki.told).toEqual(['q1']);
  });

  it('counts approvals with the questions', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    state.approvals.u1 = [approval('n1', 'm2')];
    await runDigestMails(MORNING, CFG);
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string; text: string }])[0];
    expect(mail.subject).toBe('2 open items in MindBlown');
    expect(mail.text).toContain('Proposed n1');
  });

  it('showcase suggestions: one line each to the map\'s admins, linked to the Showcase tab', async () => {
    const suggestion = (id: string) => ({ id, kind: 'text-fix', paragraph: 0, text: 'Better words.', createdAt: '2026-10-30T19:10:00Z' });
    showcaseState.pending = [
      { mapId: 'm1', suggestion: suggestion('s1'), chapterTitle: 'Rollups', diveTitle: null },
      { mapId: 'm2', suggestion: { ...suggestion('s2'), kind: 'keep-dive', paragraph: null, text: null }, chapterTitle: 'Gantt', diveTitle: 'Why' },
    ];
    state.role['u1|m2'] = 'edit';
    const items = await openItemsForUser('u1', MORNING);
    expect(items).toEqual([
      {
        groupId: 'm1',
        groupName: 'Alpha',
        question: 'Showcase suggestion: Text fix in “Rollups”, paragraph 1 — approve, edit or reject?',
        title: 'Better words.',
        since: '2026-10-30T19:10:00Z',
        url: expect.stringMatching(/\/\?map=m1&view=showcase$/),
      },
    ]);
  });

  it("doc changes written from questions that merged on their own: one line each to the map's admins (Showcase 15)", async () => {
    const change = (id: string, mapId: string, mergedAt: string) =>
      ({
        id,
        mapId,
        source: 'ask',
        askedBy: 'r1',
        askedByName: 'Rita',
        topic: 'Describe the API',
        path: 'docs/api.md',
        heading: 'REST API',
        anchor: 'rest-api',
        created: true,
        section: '# REST API',
        replaced: null,
        sources: ['src/index.ts'],
        status: 'merged',
        check: { verdict: 'pass', reasons: [] },
        reasons: [],
        pr: { number: 42, url: 'https://forge/pr/42' },
        branch: 'b',
        mergeCommit: 'abc',
        revertPr: null,
        createdAt: mergedAt,
        mergedAt,
      }) as import('@mindblown/core').DocChange;
    docChangesState.rows = [
      change('c1', 'm1', new Date(MORNING.getTime() - 3_600_000).toISOString()),
      change('old', 'm1', new Date(MORNING.getTime() - 3 * 86_400_000).toISOString()),
      change('c2', 'm2', new Date(MORNING.getTime() - 3_600_000).toISOString()),
    ];
    state.role['u1|m2'] = 'edit';
    const items = await openItemsForUser('u1', MORNING);
    expect(items).toEqual([
      {
        groupId: 'm1',
        groupName: 'Alpha',
        question: 'Docs written from a question, merged on its own: docs/api.md (new), asked by Rita — PR #42 — keep it or revert it?',
        title: null,
        since: docChangesState.rows[0].mergedAt,
        url: expect.stringMatching(/\/\?map=m1&view=showcase$/),
      },
    ]);
    // A page of a docs fill (Showcase 16) says so.
    docChangesState.rows = [{ ...change('f1', 'm1', new Date(MORNING.getTime() - 3_600_000).toISOString()), source: 'fill', askedBy: null, askedByName: null, topic: 'API' }];
    expect((await openItemsForUser('u1', MORNING)).map((i) => i.question)).toEqual([
      'A docs page, merged on its own: docs/api.md (new), filled from the code — PR #42 — keep it or revert it?',
    ]);
  });

  it('nothing open: no mail', async () => {
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ checked: 1, sent: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('an item on a map the user cannot view, or an archived one, never appears', async () => {
    state.maps.u1 = [{ id: 'm1', name: 'Alpha', archivedAt: null }, { id: 'old', name: 'Old', archivedAt: '2026-01-01T00:00:00Z' }];
    state.asks['u1|f1'] = [ask('mine', 'm1'), ask('theirs', 'secret'), ask('archived', 'old')];
    state.approvals.u1 = [approval('n-secret', 'secret')];
    await runDigestMails(MORNING, CFG);
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string; text: string }])[0];
    expect(mail.subject).toBe('1 open item in MindBlown');
    expect(mail.text).not.toContain('theirs');
    expect(mail.text).not.toContain('archived');
    expect(mail.text).not.toContain('n-secret');
  });

  it('before the hour nothing goes', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    expect(await runDigestMails(EARLY, CFG)).toMatchObject({ checked: 0, sent: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('switched off: no mail', async () => {
    state.recipients[0].enabled = false;
    state.asks['u1|f1'] = [ask('a', 'm1')];
    await runDigestMails(MORNING, CFG);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a failed send is an error, not sent, and the next tick tries again (#602)', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'getaddrinfo ENOTFOUND smtp.example' });
    const first = await runDigestMails(MORNING, CFG);
    expect(first.sent).toBe(0);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain('user u1');
    expect(first.errors[0]).toContain('ENOTFOUND');
    expect(state.recipients[0].lastSentOn).toBeNull();

    const second = await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG);
    expect(second).toMatchObject({ sent: 1, errors: [] });
    expect(sendEmail).toHaveBeenCalledTimes(2);

    // Sent: the rest of the day nothing more goes.
    await runDigestMails(new Date(MORNING.getTime() + 20 * 60_000), CFG);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('after DIGEST_MAX_ATTEMPTS failures nothing more is tried that day; tomorrow starts fresh', async () => {
    state.recipients[0].lastSentOn = '2026-10-30';
    state.asks['u1|f1'] = [ask('a', 'm1')];
    sendEmail.mockImplementation(async () => ({ ok: false, error: 'connection refused' }));
    const tick = (min: number) => runDigestMails(new Date(MORNING.getTime() + min * 60_000), CFG);

    for (let i = 0; i < DIGEST_MAX_ATTEMPTS; i++) {
      const r = await tick(i * 10);
      expect(r.sent).toBe(0);
      expect(r.errors).toHaveLength(1);
    }
    expect(sendEmail).toHaveBeenCalledTimes(DIGEST_MAX_ATTEMPTS);
    expect(state.recipients[0].lastSentOn).toBe('2026-10-31');

    expect(await tick(DIGEST_MAX_ATTEMPTS * 10)).toMatchObject({ checked: 0, sent: 0, errors: [] });
    expect(sendEmail).toHaveBeenCalledTimes(DIGEST_MAX_ATTEMPTS);

    // Next morning, with SMTP back: one mail.
    sendEmail.mockImplementation(async () => ({ ok: true }));
    expect(await tick(24 * 60)).toMatchObject({ sent: 1, errors: [] });
    expect(await tick(24 * 60 + 10)).toMatchObject({ sent: 0 });
    expect(sendEmail).toHaveBeenCalledTimes(DIGEST_MAX_ATTEMPTS + 1);
  });

  it('a failure while released keeps the previous day, so the person stays due', async () => {
    state.recipients[0].lastSentOn = '2026-10-30';
    state.asks['u1|f1'] = [ask('a', 'm1')];
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'boom' });
    await runDigestMails(MORNING, CFG);
    expect(state.recipients[0].lastSentOn).toBe('2026-10-30');
  });

  it('no SMTP: nothing sent, nothing fails, the day is not used up', async () => {
    state.smtp = false;
    state.asks['u1|f1'] = [ask('a', 'm1')];
    expect(await runDigestMails(MORNING, CFG)).toEqual({ checked: 0, sent: 0, slackSent: 0, errors: [] });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(state.recipients[0].lastSentOn).toBeNull();
  });
});

describe('stale pull requests', () => {
  const map = { id: 'm1', name: 'Alpha' };
  const DAY = 86_400_000;
  const ago = (ms: number) => new Date(MORNING.getTime() - ms).toISOString();

  it('builds one item per PR open more than 7 days; drafts and younger PRs left out', () => {
    const items = stalePrItems(
      [pr(499, ago(31 * DAY)), pr(500, ago(3 * DAY)), pr(501, ago(20 * DAY), { draft: true }), pr(502, ago(8 * DAY), { draft: false })],
      map,
      MORNING,
      7,
    );
    expect(items).toEqual([
      {
        groupId: 'm1',
        groupName: 'Alpha',
        question: 'PR #499 has been open 31 days — merge, update or close it?',
        title: 'PR title 499',
        since: ago(31 * DAY),
        url: 'https://forge/pr/499',
      },
      expect.objectContaining({ question: 'PR #502 has been open 8 days — merge, update or close it?' }),
    ]);
  });

  it('7-day boundary: exactly 7 days is not yet stale, a minute more is', () => {
    expect(stalePrItems([pr(1, ago(7 * DAY))], map, MORNING, 7)).toEqual([]);
    const [it] = stalePrItems([pr(1, ago(7 * DAY + 60_000))], map, MORNING, 7);
    expect(it.question).toBe('PR #1 has been open 7 days — merge, update or close it?');
  });

  it('threshold: 7 unless STALE_PR_DAYS says otherwise', () => {
    expect(stalePrDays({})).toBe(7);
    expect(stalePrDays({ STALE_PR_DAYS: '14' })).toBe(14);
    expect(stalePrDays({ STALE_PR_DAYS: '0' })).toBe(7);
    expect(stalePrDays({ STALE_PR_DAYS: 'x' })).toBe(7);
  });

  it('two maps on one repo, two people: the repo is read once per run', async () => {
    state.recipients.push({ id: 'u2', email: 'u2@example.com', name: 'U2', enabled: true, lastSentOn: null });
    state.maps.u2 = [{ id: 'm2', name: 'Beta', archivedAt: null }];
    state.repoOf = { m1: 'dan/app', m2: 'Dan/App' };
    state.prs['dan/app'] = [pr(499, ago(31 * DAY))];
    state.prs['Dan/App'] = [pr(499, ago(31 * DAY))];
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ sent: 2, errors: [] });
    expect(forgeCalls).toHaveLength(1);
    const mails = sendEmail.mock.calls.map((c) => (c as unknown as [{ subject: string; text: string }])[0]);
    // u1 sees m1 and m2 on the same repo: the PR is listed once.
    expect(mails[0].subject).toBe('1 open item in MindBlown');
    expect(mails[0].text).toContain('PR #499 has been open 31 days');
    expect(mails[1].text).toContain('PR #499 has been open 31 days');
  });

  it('a forge error on one repo keeps the other items', async () => {
    state.repoOf = { m1: 'dan/broken', m2: 'dan/ok' };
    state.prs['dan/broken'] = new Error('401 Bad credentials');
    state.prs['dan/ok'] = [pr(7, ago(10 * DAY))];
    state.asks['u1|f1'] = [ask('a', 'm1')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const items = await openItemsForUser('u1', MORNING, newDigestRunCache());
    warn.mockRestore();
    expect(items.map((i) => i.question)).toEqual(['Question a?', 'PR #7 has been open 10 days — merge, update or close it?']);
  });

  it('bot-authored PRs are left out (GitHub type Bot, [bot] login, Gitea renovate)', () => {
    const items = stalePrItems(
      [
        pr(1, ago(30 * DAY), { user: { login: 'renovate[bot]', type: 'Bot' } }),
        pr(2, ago(30 * DAY), { user: { login: 'some-app', type: 'Bot' } }),
        pr(3, ago(30 * DAY), { user: { login: 'dependabot[bot]' } }),
        pr(4, ago(30 * DAY), { user: { login: 'Renovate' } }),
        pr(5, ago(30 * DAY), { user: { login: 'dan', type: 'User' } }),
      ],
      map,
      MORNING,
      7,
    );
    expect(items.map((i) => i.title)).toEqual(['PR title 5']);
  });

  it('a repo that never answers is skipped after the deadline; the rest stays', async () => {
    vi.useFakeTimers();
    try {
      state.repoOf = { m1: 'dan/hang', m2: 'dan/ok' };
      state.hang.add('dan/hang');
      state.prs['dan/ok'] = [pr(7, ago(10 * DAY))];
      state.asks['u1|f1'] = [ask('a', 'm1')];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending = openItemsForUser('u1', MORNING, newDigestRunCache());
      await vi.advanceTimersByTimeAsync(STALE_PR_FETCH_TIMEOUT_MS);
      const items = await pending;
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      warn.mockRestore();
      expect(items.map((i) => i.question)).toEqual(['Question a?', 'PR #7 has been open 10 days — merge, update or close it?']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('editors who are not admins get no PR items', async () => {
    state.repoOf = { m1: 'dan/app' };
    state.prs['dan/app'] = [pr(1, ago(30 * DAY))];
    state.role['u1|m1'] = 'edit';
    expect(await openItemsForUser('u1', MORNING, newDigestRunCache())).toEqual([]);
    expect(forgeCalls).toEqual([]);
  });

  it('viewers are not asked to merge; archived maps are skipped', async () => {
    state.maps.u1 = [{ id: 'm1', name: 'Alpha', archivedAt: null }, { id: 'old', name: 'Old', archivedAt: '2026-01-01T00:00:00Z' }];
    state.repoOf = { m1: 'dan/app', old: 'dan/old' };
    state.prs['dan/app'] = [pr(1, ago(30 * DAY))];
    state.prs['dan/old'] = [pr(2, ago(30 * DAY))];
    state.role['u1|m1'] = 'view';
    expect(await openItemsForUser('u1', MORNING, newDigestRunCache())).toEqual([]);
    expect(forgeCalls).toEqual([]);
  });
});

describe('plan hygiene (daily self-check)', () => {
  const run = (mapId: string, digest: LintRun['digest'], ranAt = '2026-10-31T05:00:00Z'): LintRun => ({
    mapId, day: ranAt.slice(0, 10), ranAt, fixed: [], asked: [], digest, error: null,
  });

  it('one line per administered map, linking to its lint panel — a mail even with nothing else open', async () => {
    state.lintRuns.m1 = run('m1', { 'unestimated-leaf': 24, 'oversized-leaf': 3, 'ai-draft-estimate': 7 });
    state.lintRuns.m2 = run('m2', { 'unestimated-leaf': 5 });
    state.role['u1|m2'] = 'edit';
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ checked: 1, sent: 1 });
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string; text: string; html: string }])[0];
    expect(mail.subject).toBe('Plan hygiene in MindBlown');
    expect(mail.text).toContain('## Plan hygiene');
    expect(mail.text).toContain('- Alpha: 24 without estimate, 7 AI drafts to confirm, 3 oversized');
    expect(mail.text).toContain('?map=m1&lint=1');
    // Beta: only an editor there — the line goes to its admins.
    expect(mail.text).not.toContain('Beta');
  });

  it('a stale or failed run says nothing', () => {
    const maps = new Map([['m1', 'Alpha']]);
    expect(hygieneLines([run('m1', { 'unestimated-leaf': 2 }, '2026-10-20T05:00:00Z')], maps, MORNING)).toEqual([]);
    expect(hygieneLines([{ ...run('m1', { 'unestimated-leaf': 2 }), error: 'boom' }], maps, MORNING)).toEqual([]);
    expect(hygieneLines([run('m1', {})], maps, MORNING)).toEqual([]);
  });
});

describe('merged, not live (deploy probe)', () => {
  const NOW = new Date('2026-11-19T12:00:00Z');
  const drift = (hoursAgo: number, n = 2) => ({
    sha: 'a'.repeat(40),
    repo: 'danielhaas/navy',
    undeployed: Array.from({ length: n }, (_, i) => ({ sha: String(i), at: new Date(NOW.getTime() - (hoursAgo - i) * 3_600_000).toISOString(), subject: `feat: ${i}` })),
    checkedAt: NOW.toISOString(),
  });

  it('a line once the oldest is past the threshold, none before', () => {
    const item = notLiveItem({ id: 'navy', name: 'Navy' }, drift(19), NOW);
    expect(item?.question).toBe('2 merges not live on Navy for 19 h — deploy?');
    expect(item?.url).toContain('map=navy&view=fleet');
    expect(notLiveItem({ id: 'navy', name: 'Navy' }, drift(1, 1), NOW)).toBeNull();
    expect(notLiveItem({ id: 'navy', name: 'Navy' }, undefined, NOW)).toBeNull();
  });

  it("goes to the map's admins only", async () => {
    state.maps = { u1: [{ id: 'navy', name: 'Navy', archivedAt: null }], u2: [{ id: 'navy', name: 'Navy', archivedAt: null }] };
    state.role = { 'u2|navy': 'edit' };
    state.drift = { navy: drift(19) };
    expect((await openItemsForUser('u1', NOW)).map((i) => i.question)).toEqual(['2 merges not live on Navy for 19 h — deploy?']);
    expect(await openItemsForUser('u2', NOW)).toEqual([]);
    state.drift = {};
  });
});

describe('daily digest in Slack (#712)', () => {
  const link = (over: Partial<SlackLinkRow> = {}): SlackLinkRow => ({
    userId: 'u1', slackUserId: 'U012AB3CD', mutedMapIds: [], verified: true, digest: true, lastSentOn: null, ...over,
  });
  type Block = { type: string; text?: { text: string }; elements?: Array<{ text: string }> };
  const dm = (i = 0) => slack.postDm.mock.calls[i] as unknown as [string, { text: string; blocks: Block[] }];
  const body = (i = 0) => dm(i)[1].blocks.map((b) => b.text?.text ?? b.elements?.map((e) => e.text).join(' ') ?? '').join('\n');

  beforeEach(() => {
    slack.configured = true;
    slack.links = [link()];
  });

  it('mail off, Slack on: one DM with the open items linked to MindBlown; nothing twice that day, again tomorrow', async () => {
    state.recipients[0].enabled = false;
    state.asks['u1|f1'] = [ask('a', 'm1'), ask('b', 'm2')];
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ checked: 1, sent: 0, slackSent: 1, errors: [] });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(slack.postDm).toHaveBeenCalledTimes(1);
    expect(dm()[0]).toBe('U012AB3CD');
    expect(dm()[1].text).toBe('2 open items in MindBlown');
    expect(body()).toContain('*Alpha*');
    expect(body()).toContain('<http://localhost:5180/?map=m1&view=fleet|Question a?>');
    expect(body()).toContain('Question b?');
    expect(body()).toContain('?settings=account|Settings → Slack>');

    // A later tick, or a restart (the day lives on slack_links), sends nothing.
    expect(await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG)).toMatchObject({ checked: 0, slackSent: 0 });
    expect(slack.postDm).toHaveBeenCalledTimes(1);
    await runDigestMails(new Date(MORNING.getTime() + 24 * 3_600_000), CFG);
    expect(slack.postDm).toHaveBeenCalledTimes(2);
  });

  it('mail and Slack both on: one mail and one DM, same items, the person counted once', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    state.approvals.u1 = [approval('n1', 'm2')];
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ checked: 1, sent: 1, slackSent: 1 });
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string }])[0];
    expect(dm()[1].text).toBe(mail.subject);
    expect(body()).toContain('Proposed n1');
    expect(body()).toContain('/?approvals|Approve this ticket?>');
  });

  it('nobody else gets it: digest off, link unverified; before the hour nothing', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    slack.links = [link({ digest: false })];
    await runDigestMails(MORNING, CFG);
    slack.links = [link({ verified: false })];
    await runDigestMails(MORNING, CFG);
    expect(slack.postDm).not.toHaveBeenCalled();

    slack.links = [link()];
    expect(await runDigestMails(EARLY, CFG)).toMatchObject({ slackSent: 0 });
    expect(slack.postDm).not.toHaveBeenCalled();
  });

  it('without a bot token no DM and the day is not used up; Slack alone works without SMTP', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    slack.configured = false;
    await runDigestMails(MORNING, CFG);
    expect(slack.postDm).not.toHaveBeenCalled();
    expect(slack.links[0].lastSentOn).toBeNull();

    slack.configured = true;
    state.smtp = false;
    expect(await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG)).toMatchObject({ sent: 0, slackSent: 1 });
  });

  it('maps muted for Slack DMs are left out; only muted items → no DM, the day still taken', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1'), ask('b', 'm2')];
    slack.links = [link({ mutedMapIds: ['m2'] })];
    await runDigestMails(MORNING, CFG);
    expect(dm()[1].text).toBe('1 open item in MindBlown');
    expect(body()).not.toContain('Question b?');
    // The mail keeps both.
    expect((sendEmail.mock.calls[0] as unknown as [{ text: string }])[0].text).toContain('Question b?');

    slack.postDm.mockClear();
    slack.links = [link({ mutedMapIds: ['m1', 'm2'] })];
    expect(await runDigestMails(new Date(MORNING.getTime() + 24 * 3_600_000), CFG)).toMatchObject({ slackSent: 0 });
    expect(slack.postDm).not.toHaveBeenCalled();
    expect(slack.links[0].lastSentOn).toBe('2026-11-01');
  });

  it('a failed DM is an error and retried next tick; the mail is not affected', async () => {
    state.asks['u1|f1'] = [ask('a', 'm1')];
    slack.postDm.mockResolvedValueOnce({ ok: false, error: 'ratelimited' });
    const first = await runDigestMails(MORNING, CFG);
    expect(first).toMatchObject({ sent: 1, slackSent: 0 });
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain('Slack digest failed (attempt 1/3, retry next tick): ratelimited');
    expect(slack.links[0].lastSentOn).toBeNull();

    const second = await runDigestMails(new Date(MORNING.getTime() + 10 * 60_000), CFG);
    expect(second).toMatchObject({ sent: 0, slackSent: 1, errors: [] });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('hygiene lines come along', async () => {
    state.lintRuns.m1 = { mapId: 'm1', day: '2026-10-31', ranAt: '2026-10-31T05:00:00Z', fixed: [], asked: [], digest: { 'unestimated-leaf': 4 }, error: null };
    await runDigestMails(MORNING, CFG);
    expect(dm()[1].text).toBe('Plan hygiene in MindBlown');
    expect(body()).toContain('*Plan hygiene*');
    expect(body()).toContain('*Alpha:* 4 without estimate <http://localhost:5180/?map=m1&lint=1|Open>');
  });
});

describe('buildDigestSlack', () => {
  type Block = { type: string; text?: { text: string } };
  const item = (i: number, over: Partial<DigestItem> = {}): DigestItem => ({
    groupId: `g${i % 60}`, groupName: `Group ${String(i % 60).padStart(2, '0')}`, question: `Question ${i}?`, title: `Title ${i}`,
    since: '2026-10-29T07:00:00Z', url: `https://mind.example/?map=g${i}`, ...over,
  });

  it('escapes text from data; a link only for a safe URL', () => {
    const msg = buildDigestSlack(
      [item(1, { groupName: 'A&B', question: 'Use <script> & co?', title: 'x > y', url: 'javascript:alert(1)' })],
      MORNING,
    );
    const text = JSON.stringify(msg.blocks);
    expect(text).toContain('*A&amp;B*');
    expect(text).toContain('Use &lt;script&gt; &amp; co?');
    expect(text).toContain('x &gt; y');
    expect(text).not.toContain('javascript:');
  });

  it('stays inside Slack limits: at most 45 blocks, each section at most 3000 characters, the rest counted', () => {
    const many = Array.from({ length: 600 }, (_, i) => item(i, { question: `${'Long question text '.repeat(10)}${i}?` }));
    const blocks = buildDigestSlack(many, MORNING).blocks as Block[];
    expect(blocks.length).toBeLessThanOrEqual(SLACK_DIGEST_MAX_BLOCKS);
    for (const b of blocks) if (b.type === 'section') expect(b.text!.text.length).toBeLessThanOrEqual(3000);
    const overflow = blocks[blocks.length - 2].text!.text;
    expect(overflow).toMatch(/^…and \d+ more — <http:\/\/localhost:5180\/\|open MindBlown>$/);
    // Every item is either shown or counted.
    const shown = blocks.filter((b) => b.type === 'section').reduce((n, b) => n + (b.text!.text.match(/^• /gm)?.length ?? 0), 0);
    expect(shown + Number(/and (\d+) more/.exec(overflow)![1])).toBe(600);
  });

  it('a long group splits into several sections', () => {
    const one = Array.from({ length: 40 }, (_, i) => item(i, { groupId: 'g', groupName: 'Big', question: 'q'.repeat(200) }));
    const sections = (buildDigestSlack(one, MORNING).blocks as Block[]).filter((b) => b.type === 'section');
    expect(sections.length).toBeGreaterThan(1);
    expect(sections[1].text!.text.startsWith('*Big* (cont.)')).toBe(true);
  });
});

describe('setup suggestions (#723)', () => {
  const suggestion = (mapId: string): SuggestionView => ({
    key: 'mark-deployed',
    id: 'mark-deployed',
    mapId,
    mapName: 'ignored',
    audience: 'admin',
    message: '2 finished tickets wait for a deploy. Mark deployed?',
    actionLabel: 'Mark deployed',
    action: { kind: 'mark-deployed' },
    confirm: 'Mark this map deployed?',
    shownAt: null,
  });

  it('one line per open suggestion, under its map, linked to the Fleet tab — in the mail and the Slack DM', async () => {
    slack.configured = true;
    slack.links = [{ userId: 'u1', slackUserId: 'U012AB3CD', mutedMapIds: [], verified: true, digest: true, lastSentOn: null }];
    state.suggestions.u1 = [suggestion('m2')];
    const r = await runDigestMails(MORNING, CFG);
    expect(r).toMatchObject({ sent: 1, slackSent: 1 });
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string; text: string }])[0];
    expect(mail.subject).toBe('1 open item in MindBlown');
    expect(mail.text).toContain('## Beta\n- Suggestion: 2 finished tickets wait for a deploy. Mark deployed?\n  http://localhost:5180/?map=m2&view=fleet');
    const dm = slack.postDm.mock.calls[0] as unknown as [string, { blocks: Array<{ text?: { text: string } }> }];
    expect(dm[1].blocks.map((b) => b.text?.text ?? '').join('\n')).toContain('<http://localhost:5180/?map=m2&view=fleet|Suggestion: 2 finished tickets wait for a deploy. Mark deployed?>');
  });

  it('a suggestion on a map no longer visible is left out', async () => {
    state.suggestions.u1 = [suggestion('m9')];
    expect(await openItemsForUser('u1', MORNING)).toEqual([]);
  });
});

describe('low-risk merges (#740)', () => {
  const review = (over: Partial<import('@mindblown/core').MergeReview> = {}): import('@mindblown/core').MergeReview => ({
    id: 'r1', mapId: 'm1', nodeId: 'n1', repo: 'o/r', number: 12, headSha: 'abc', floor: 'low', reviewer: 'safe', tier: 'low',
    reasons: [], summary: 'Adds a\nbutton.', decision: 'merge-notify', reviewedBy: 'f', reviewedAt: '2026-10-31T06:00:00Z', ...over,
  });

  it('one line per PR cleared without a person, from its newest review only', () => {
    const items = lowRiskItems(
      [
        review(),
        review({ id: 'r2', nodeId: 'n2', number: 13, decision: 'wait-approval', tier: 'high' }),
        // n3: low first, then a newer head went high — not listed.
        review({ id: 'r3', nodeId: 'n3', number: 14, reviewedAt: '2026-10-31T05:00:00Z' }),
        review({ id: 'r4', nodeId: 'n3', number: 14, decision: 'wait-approval', tier: 'high', reviewedAt: '2026-10-31T06:30:00Z' }),
        review({ id: 'r5', mapId: 'other' }),
      ],
      new Map([['m1', 'Navy App']]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      groupId: 'm1',
      groupName: 'Navy App',
      question: 'o/r#12 was cleared to merge without a person (low risk) — take a look?',
      title: 'Adds a button.',
    });
    expect(items[0].url).toMatch(/\?map=m1&node=n1$/);
  });

  it('a migration cleared as additive says what it added', () => {
    const items = lowRiskItems([review({ reasons: ['additive database change: maps.ai_sort_wiki_pages, wiki_page_topics.set_by'] })], new Map([['m1', 'Navy App']]));
    expect(items[0].question).toBe('o/r#12 was cleared to merge without a person (low risk, additive database change: maps.ai_sort_wiki_pages, wiki_page_topics.set_by) — take a look?');
  });

  it("reaches an admin's mail for the last day, not an editor's", async () => {
    state.maps.u1 = [{ id: 'm1', name: 'Navy App', archivedAt: null }];
    mergeReviewsState.rows = [review(), review({ id: 'old', nodeId: 'n9', number: 9, reviewedAt: '2026-10-29T06:00:00Z' })];
    const items = await openItemsForUser('u1', MORNING, newDigestRunCache());
    expect(items.filter((i) => i.question.includes('low risk')).map((i) => i.question)).toEqual(['o/r#12 was cleared to merge without a person (low risk) — take a look?']);
    state.role['u1|m1'] = 'edit';
    expect((await openItemsForUser('u1', MORNING, newDigestRunCache())).some((i) => i.question.includes('low risk'))).toBe(false);
    mergeReviewsState.rows = [];
  });
});

describe('proposals (Contributions 4/5)', () => {
  function proposal(nodeId: string, mapId: string, createdAt: string, supporters = 0, canDecide = true) {
    return {
      nodeId,
      mapId,
      mapName: 'ignored',
      title: `Proposal ${nodeId}`,
      stage: 'proposed',
      canDecide,
      createdAt,
      supporters: Array.from({ length: supporters }, (_, i) => ({ userId: `s${i}`, userName: null, at: createdAt })),
    } as unknown as import('@mindblown/core').OpenProposal;
  }

  it('three proposals filed on one map: one line in the mail, linked to the Approvals page', async () => {
    proposalState.open.u1 = [
      proposal('p1', 'm1', '2026-10-30T19:10:00Z'),
      proposal('p2', 'm1', '2026-10-30T20:10:00Z', 4),
      proposal('p3', 'm1', '2026-10-31T06:10:00Z', 1),
    ];
    await runDigestMails(MORNING, CFG);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = (sendEmail.mock.calls[0] as unknown as [{ subject: string; text: string }])[0];
    expect(mail.subject).toBe('1 open item in MindBlown');
    expect(mail.text).toContain('3 new proposals on Alpha, 1 with 4 supporters — accept, merge or decline?');
    expect(mail.text).toContain('/?approvals');
    expect(mail.text).not.toContain('Proposal p1');
  });

  it('older ones still waiting are counted on; none new says how many wait', () => {
    const maps = new Map([['m1', 'Alpha'], ['m2', 'Beta']]);
    const items = proposalItems(
      [proposal('p1', 'm1', '2026-10-20T07:00:00Z'), proposal('p2', 'm1', '2026-10-31T06:00:00Z'), proposal('p3', 'm2', '2026-10-20T07:00:00Z')],
      maps,
      MORNING,
    );
    expect(items.map((i) => i.question)).toEqual([
      '1 new proposal on Alpha (1 older still waiting) — accept, merge or decline?',
      '1 proposal waits on Beta — accept, merge or decline?',
    ]);
    expect(items[0].since).toBe('2026-10-20T07:00:00Z');
  });

  it('only to deciders, only on visible live maps', () => {
    const items = proposalItems(
      [proposal('p1', 'm1', '2026-10-31T06:00:00Z', 0, false), proposal('p2', 'gone', '2026-10-31T06:00:00Z')],
      new Map([['m1', 'Alpha']]),
      MORNING,
    );
    expect(items).toEqual([]);
  });

});
