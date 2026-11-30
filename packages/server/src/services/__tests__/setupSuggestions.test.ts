/**
 * Setup suggestions (#723), the state around the triggers: the sweep stores
 * what holds and marks the rest; Not now hides for 7 days and re-shows only
 * if the trigger still holds; Never is for good; Set it up does exactly the
 * one thing it names. setup_suggestions is an in-memory stand-in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Suggestion } from '@mindblown/core';

interface Row {
  userId: string;
  mapId: string;
  key: string;
  suggestion: Suggestion;
  holds: boolean;
  shownAt: Date | null;
  notNowUntil: Date | null;
  never: boolean;
}
const s = vi.hoisted(() => ({
  rows: [] as Row[],
  /** `user|map` → level; absent = admin. */
  role: {} as Record<string, 'view' | 'edit' | 'admin' | null>,
  hooks: [] as Array<{ id: string; mapId: string; url: string; events: string[]; active: boolean }>,
  updateWebhook: vi.fn(async (_sub: unknown, _patch: { events: string[] }, _userId: string) => ({})),
}));
const same = (r: Row, userId: string, mapId: string, key: string) => r.userId === userId && r.mapId === mapId && r.key === key;
vi.mock('../../db/setupSuggestions.js', () => ({
  listForUser: async (userId: string, mapId?: string) =>
    s.rows.filter((r) => r.userId === userId && (!mapId || r.mapId === mapId)).map((r) => ({ ...r, mapName: r.mapId === 'm1' ? 'Shop' : 'Other' })),
  listHolding: async () => s.rows.filter((r) => r.holds).map((r) => ({ userId: r.userId, mapId: r.mapId, key: r.key, id: r.suggestion.id })),
  upsertFound: async (userId: string, sug: Suggestion) => {
    const r = s.rows.find((x) => same(x, userId, sug.mapId, sug.key));
    if (r) Object.assign(r, { suggestion: sug, holds: true });
    else s.rows.push({ userId, mapId: sug.mapId, key: sug.key, suggestion: sug, holds: true, shownAt: null, notNowUntil: null, never: false });
  },
  setHolds: async (userId: string, mapId: string, key: string, holds: boolean) => {
    for (const r of s.rows) if (same(r, userId, mapId, key)) r.holds = holds;
  },
  setDismissal: async (userId: string, mapId: string, key: string, patch: Partial<Row>) => {
    const r = s.rows.find((x) => same(x, userId, mapId, key));
    if (r) Object.assign(r, patch);
    return !!r;
  },
  markShown: async (userId: string, list: Array<{ mapId: string; key: string }>, at: Date) => {
    for (const l of list) for (const r of s.rows) if (same(r, userId, l.mapId, l.key) && !r.shownAt) r.shownAt = at;
  },
  noteForecastRead: async () => {},
  forecastReadsOf: async () => new Map(),
}));
vi.mock('../../db/permissions.js', () => ({
  getPermission: async (mapId: string, userId: string) => (`${userId}|${mapId}` in s.role ? s.role[`${userId}|${mapId}`] : 'admin'),
  hasPermission: (perm: string | null, level: string) => {
    const rank: Record<string, number> = { view: 1, edit: 2, admin: 3 };
    return !!perm && rank[perm] >= rank[level];
  },
  listPermissions: async () => [],
}));
vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../db/maps.js', () => ({}));
vi.mock('../../db/slack.js', () => ({}));
vi.mock('../../db/reporterChecks.js', () => ({}));
vi.mock('../../db/answerer.js', () => ({}));
vi.mock('../../lib/slack.js', () => ({ slackConfigured: () => false }));
vi.mock('../approvals.js', () => ({}));
vi.mock('../asksInbox.js', () => ({}));
vi.mock('../fleets.js', () => ({}));
vi.mock('../deployDrift.js', () => ({}));
vi.mock('../reporterCheck.js', () => ({ markDeployed: vi.fn() }));
// The one landed check every Mark deployed goes through (#731).
const landed = vi.hoisted(() => ({ markDeployedLanded: vi.fn() }));
vi.mock('../landedCheck.js', () => ({ markDeployedLanded: landed.markDeployedLanded, landedCheckFor: vi.fn() }));
vi.mock('../deployProbe.js', () => ({}));
vi.mock('../selfDeploy.js', () => ({}));
vi.mock('../../db/versions.js', () => ({}));
vi.mock('../../sync/estimateDrafts.js', () => ({}));
vi.mock('../../ai/client.js', () => ({ aiEnabled: true }));
vi.mock('../../ai/health.js', () => ({ localChatUsable: () => true }));
vi.mock('../webhooks.js', () => ({
  getWebhookForMap: async (mapId: string, id: string) => s.hooks.find((h) => h.mapId === mapId && h.id === id) ?? null,
  updateWebhook: s.updateWebhook,
}));

import { actOnSuggestion, dismissSuggestion, listSuggestions, sweepSuggestions, type ActDeps, type Findings } from '../setupSuggestions.js';

const NOW = new Date('2026-11-30T09:00:00Z');
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

function sug(over: Partial<Suggestion> = {}): Suggestion {
  return {
    key: 'mark-deployed',
    id: 'mark-deployed',
    mapId: 'm1',
    audience: 'admin',
    message: '2 finished tickets wait for a deploy. Mark deployed?',
    actionLabel: 'Mark deployed',
    action: { kind: 'mark-deployed' },
    confirm: 'Mark this map deployed?',
    ...over,
  };
}
const finding = (list: Array<{ userId: string; suggestion: Suggestion }>, failed: string[] = []) =>
  async (): Promise<Findings> => ({ found: list, failed: new Set(failed) as Findings['failed'], errors: [] });

function deps(over: { notLanded?: boolean; unknown?: string; draftsAvailable?: boolean } = {}): ActDeps & { calls: string[] } {
  const calls: string[] = [];
  const result = (asked: number, notLanded: number) => ({
    asked: Array.from({ length: asked }, (_, i) => ({ nodeId: `n${i}`, issue: `o/r#${i}` })),
    notLanded: Array.from({ length: notLanded }, (_, i) => ({ nodeId: `x${i}`, issue: `o/r#${10 + i}` })),
    failed: [],
  });
  return {
    calls,
    markDeployed: async (mapId) => {
      calls.push(`deployed ${mapId}`);
      if (over.unknown) return { unknown: over.unknown };
      return over.notLanded ? { result: result(1, 1), check: { kind: 'deployed-commit', source: 'probe', sha: 'd', contains: async () => false } } : { result: result(2, 0), check: { kind: 'none' } };
    },
    updateMap: async (_u, mapId, fields) => calls.push(`map ${mapId} ${JSON.stringify(fields)}`),
    updateNode: async (_u, mapId, nodeId, fields) => calls.push(`node ${nodeId} ${JSON.stringify(fields)}`),
    draftsAvailable: () => over.draftsAvailable ?? true,
  };
}

beforeEach(() => {
  s.rows = [];
  s.role = {};
  s.hooks = [];
  s.updateWebhook.mockClear();
});

describe('sweep and list', () => {
  it('stores what holds; listing shows it once found and records when it was first shown', async () => {
    expect(await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]))).toMatchObject({ found: 1, gone: 0 });
    const { items } = await listSuggestions('u1', { mapId: 'm1' }, NOW);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 'mark-deployed', mapName: 'Shop', shownAt: NOW.toISOString() });
    // A later read keeps the first time.
    const again = await listSuggestions('u1', {}, at(1));
    expect(again.items[0].shownAt).toBe(NOW.toISOString());
    expect(await listSuggestions('u2', {}, NOW)).toEqual({ items: [] });
  });

  it('a trigger that stops holding hides it; a failed source keeps its rows as they are', async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    expect(await sweepSuggestions(at(0.1), finding([], ['mark-deployed']))).toMatchObject({ gone: 0 });
    expect((await listSuggestions('u1', {}, at(0.1))).items).toHaveLength(1);
    expect(await sweepSuggestions(at(0.2), finding([]))).toMatchObject({ gone: 1 });
    expect((await listSuggestions('u1', {}, at(0.2))).items).toEqual([]);
  });

  it("one map's trigger that could not be read (held) keeps that map's row only", async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    const held = async (): Promise<Findings> => ({ found: [], failed: new Set(), held: new Set(['m1|mark-deployed']), errors: [] });
    expect(await sweepSuggestions(at(0.1), held)).toMatchObject({ gone: 0 });
    const elsewhere = async (): Promise<Findings> => ({ found: [], failed: new Set(), held: new Set(['m2|mark-deployed']), errors: [] });
    expect(await sweepSuggestions(at(0.2), elsewhere)).toMatchObject({ gone: 1 });
  });

  it("an admin's suggestion is not shown to someone who lost admin", async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    s.role['u1|m1'] = 'edit';
    expect((await listSuggestions('u1', {}, NOW)).items).toEqual([]);
  });
});

describe('person-wide: the Slack link', () => {
  it("is shown on every map's list, once, and dismissed once", async () => {
    const slackLink = sug({ key: 'slack-link', id: 'slack-link', audience: 'person', action: { kind: 'open-settings', anchor: 'slack', href: '/?settings=slack' }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: slackLink }]));
    s.role['u1|m1'] = 'view';
    // Stored under m1, listed on m2 as well — with its own map id, so its buttons act on the one row.
    const onOther = (await listSuggestions('u1', { mapId: 'm2' }, NOW)).items;
    expect(onOther.map((i) => [i.key, i.mapId])).toEqual([['slack-link', 'm1']]);
    expect((await listSuggestions('u1', {}, NOW)).items).toHaveLength(1);
    await dismissSuggestion('u1', 'm1', 'slack-link', 'never', NOW);
    expect((await listSuggestions('u1', { mapId: 'm2' }, NOW)).items).toEqual([]);
  });

  it("a map's own suggestion stays on its map", async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    expect((await listSuggestions('u1', { mapId: 'm2' }, NOW)).items).toEqual([]);
  });
});

describe('Not now / Never', () => {
  beforeEach(async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
  });

  it('Not now hides it for 7 days; after them it is back while the trigger holds', async () => {
    expect(await dismissSuggestion('u1', 'm1', 'mark-deployed', 'not-now', NOW)).toEqual({ ok: true, choice: 'not-now', until: at(7).toISOString() });
    expect((await listSuggestions('u1', {}, at(3))).items).toEqual([]);
    await sweepSuggestions(at(7.5), finding([{ userId: 'u1', suggestion: sug() }]));
    expect((await listSuggestions('u1', {}, at(7.5))).items).toHaveLength(1);
  });

  it('after Not now, it is not re-shown when the trigger no longer holds', async () => {
    await dismissSuggestion('u1', 'm1', 'mark-deployed', 'not-now', NOW);
    await sweepSuggestions(at(7.5), finding([]));
    expect((await listSuggestions('u1', {}, at(7.5))).items).toEqual([]);
  });

  it('Never is for good, even while the trigger keeps holding', async () => {
    expect(await dismissSuggestion('u1', 'm1', 'mark-deployed', 'never', NOW)).toEqual({ ok: true, choice: 'never', until: null });
    await sweepSuggestions(at(30), finding([{ userId: 'u1', suggestion: sug() }]));
    expect((await listSuggestions('u1', {}, at(30))).items).toEqual([]);
  });

  it('an unknown suggestion is a 404', async () => {
    expect(await dismissSuggestion('u1', 'm1', 'nope', 'never', NOW)).toMatchObject({ status: 404 });
  });
});

describe('Set it up', () => {
  it('Mark deployed: runs once, says what changed, and the suggestion closes', async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW, d)).toEqual({ changed: 'Marked deployed: 2 reporters asked to check their fix.', open: null });
    expect(d.calls).toEqual(['deployed m1']);
    expect((await listSuggestions('u1', {}, NOW)).items).toEqual([]);
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW, d)).toMatchObject({ status: 409 });
    expect(d.calls).toHaveLength(1);
  });

  it('Mark deployed goes through the landed check: only landed work is asked', async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    const d = deps({ notLanded: true });
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW, d)).toEqual({
      changed: 'Marked deployed: 1 reporter asked to check their fix, 1 not asked (not merged or not live yet).',
      open: null,
    });
    expect(d.calls).toEqual(['deployed m1']);
  });

  it('the real Set it up calls markDeployedLanded (#731)', async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    landed.markDeployedLanded.mockReset().mockResolvedValue({ result: { asked: [{ nodeId: 'n1', issue: 'o/r#1' }], notLanded: [], failed: [] }, check: { kind: 'none' } });
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW)).toEqual({ changed: 'Marked deployed: 1 reporter asked to check their fix.', open: null });
    expect(landed.markDeployedLanded).toHaveBeenCalledWith('m1');
  });

  it('while what is live is unknown (probe error at click time): refused, nobody asked, the suggestion stays (#731)', async () => {
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sug() }]));
    const d = deps({ unknown: 'Not marked deployed: what is live on this map is not known (the deploy probe failed: HTTP 502).' });
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW, d)).toMatchObject({ status: 409, code: 'DEPLOY_UNKNOWN' });
    expect((await listSuggestions('u1', {}, NOW)).items).toHaveLength(1);
  });

  it('a notice (merged commits not live yet) has nothing to set up', async () => {
    const notice = sug({ action: { kind: 'none' }, confirm: null, message: '3 merged commits are not live yet: 2 finished tickets wait for that deploy.' });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: notice }]));
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'mark-deployed', NOW, d)).toMatchObject({ status: 409, code: 'NOTHING_TO_SET_UP' });
    expect(d.calls).toEqual([]);
  });

  it('opening Settings changes nothing and stays open', async () => {
    const slackLink = sug({ key: 'slack-link', id: 'slack-link', audience: 'person', action: { kind: 'open-settings', anchor: 'slack', href: '/?settings=slack' }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: slackLink }]));
    s.role['u1|m1'] = 'view';
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'slack-link', NOW, d)).toEqual({ changed: null, open: 'slack' });
    expect(d.calls).toEqual([]);
    expect((await listSuggestions('u1', {}, NOW)).items).toHaveLength(1);
  });

  it('ticks ticket.proposed on the channel', async () => {
    s.hooks = [{ id: 'w1', mapId: 'm1', url: 'slack:C1', events: ['node.question'], active: true }];
    const sa = sug({ key: 'slack-approvals', id: 'slack-approvals', action: { kind: 'slack-approvals', webhookId: 'w1', channel: 'C1' }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: sa }]));
    const r = await actOnSuggestion('u1', 'm1', 'slack-approvals', NOW, deps());
    expect(r).toMatchObject({ changed: expect.stringContaining('C1 now hears ticket.proposed'), open: null });
    expect(s.updateWebhook).toHaveBeenCalledWith(s.hooks[0], { events: ['node.question', 'ticket.proposed'] }, 'u1');
  });

  it('un-parks the holders of a parked question', async () => {
    const pq = sug({ key: 'parked-question:n1', id: 'parked-question', audience: 'person', action: { kind: 'unpark', nodeId: 'b1', holderIds: ['b1'], questionIds: ['n1'] }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: pq }]));
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'parked-question:n1', NOW, d)).toMatchObject({ changed: 'Un-parked 1 branch: 1 question on the Questions card now, and the branch\'s tickets are pullable by the fleet.' });
    expect(d.calls).toEqual(['node b1 {"parked":false}']);
  });

  it('switches the AI estimate drafts on', async () => {
    const ed = sug({ key: 'estimate-drafts', id: 'estimate-drafts', action: { kind: 'estimate-drafts' }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: ed }]));
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'estimate-drafts', NOW, d)).toMatchObject({ changed: expect.stringContaining('AI estimate drafts are on for this map: committed tickets') });
    expect(d.calls).toEqual(['map m1 {"aiEstimateDrafts":true}']);
  });

  it('estimate drafts switched on while no local model is reachable: says nothing is drafted yet', async () => {
    const ed = sug({ key: 'estimate-drafts', id: 'estimate-drafts', action: { kind: 'estimate-drafts' }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: ed }]));
    const r = await actOnSuggestion('u1', 'm1', 'estimate-drafts', NOW, deps({ draftsAvailable: false }));
    expect(r).toMatchObject({ changed: expect.stringContaining('nothing is drafted until it is') });
  });

  it('a viewer cannot change the map from a personal suggestion', async () => {
    const pq = sug({ key: 'parked-question:n1', id: 'parked-question', audience: 'person', action: { kind: 'unpark', nodeId: 'b1', holderIds: ['b1'], questionIds: ['n1'] }, confirm: null });
    await sweepSuggestions(NOW, finding([{ userId: 'u1', suggestion: pq }]));
    s.role['u1|m1'] = 'view';
    const d = deps();
    expect(await actOnSuggestion('u1', 'm1', 'parked-question:n1', NOW, d)).toMatchObject({ status: 403 });
    expect(d.calls).toEqual([]);
  });
});
