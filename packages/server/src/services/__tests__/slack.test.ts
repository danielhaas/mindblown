/**
 * services/slack (#690): linking with a code DM'd to the Slack account,
 * and the sweep — seed on link, DM new items, edit resolved ones, retry a
 * failed post. db/slack runs in memory; the Slack Web API is a spy.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SlackItem, SlackSentRow } from '@mindblown/core';

interface Link {
  userId: string;
  slackUserId: string;
  verifiedAt: Date | null;
  codeHash: string | null;
  codeExpiresAt: Date | null;
  codeAttempts: number;
  mutedMapIds: string[];
  seededAt: Date | null;
  createdAt: Date;
  digest: boolean;
}

const mem = vi.hoisted(() => ({
  links: new Map<string, Link>(),
  sent: new Map<string, Map<string, { channel: string | null; ts: string | null; summary: string; resolvedAt: Date | null }>>(),
  fleetUsers: new Set<string>(),
  starts: [] as Array<{ u: string; s: string }>,
  posts: [] as Array<{ to: string; text: string; blocks?: unknown[] }>,
  interactive: false,
  updates: [] as Array<{ channel: string; ts: string; text: string }>,
  postResult: null as null | { ok: boolean; error?: string },
  updateResult: null as null | { ok: boolean; error?: string },
  configured: true,
}));

const ledger = (u: string) => {
  if (!mem.sent.has(u)) mem.sent.set(u, new Map());
  return mem.sent.get(u)!;
};

vi.mock('../../db/slack.js', () => ({
  getLink: async (u: string) => mem.links.get(u) ?? null,
  verifiedOwner: async (s: string) => [...mem.links.values()].find((l) => l.slackUserId === s && l.verifiedAt)?.userId ?? null,
  startLink: async (userId: string, slackUserId: string, codeHash: string, codeExpiresAt: Date) => {
    const prev = mem.links.get(userId);
    mem.links.set(userId, {
      userId, slackUserId, codeHash, codeExpiresAt, codeAttempts: 0, verifiedAt: null, seededAt: null,
      mutedMapIds: prev?.mutedMapIds ?? [], createdAt: new Date(), digest: prev?.digest ?? false,
    });
    mem.sent.delete(userId);
  },
  recentStarts: async (u: string, s: string) => ({
    byUser: mem.starts.filter((x) => x.u === u).length,
    bySlackUser: mem.starts.filter((x) => x.s === s).length,
  }),
  recordStart: async (u: string, s: string) => {
    mem.starts.push({ u, s });
  },
  countAttempt: async (u: string) => ++mem.links.get(u)!.codeAttempts,
  markVerified: async (u: string) => {
    const l = mem.links.get(u)!;
    if ([...mem.links.values()].some((o) => o.userId !== u && o.verifiedAt && o.slackUserId === l.slackUserId)) {
      throw Object.assign(new Error('dup'), { code: '23505' });
    }
    Object.assign(l, { verifiedAt: new Date(), codeHash: null, codeExpiresAt: null, codeAttempts: 0, seededAt: null });
  },
  setMuted: async (u: string, ids: string[]) => {
    mem.links.get(u)!.mutedMapIds = ids;
  },
  setDigest: async (u: string, on: boolean) => {
    mem.links.get(u)!.digest = on;
  },
  deleteLink: async (u: string) => mem.links.delete(u),
  listRecipients: async () =>
    [...mem.links.values()]
      .filter((l) => l.verifiedAt && !mem.fleetUsers.has(l.userId))
      .map((l) => ({ userId: l.userId, slackUserId: l.slackUserId, mutedMapIds: l.mutedMapIds, seededAt: l.seededAt })),
  listSent: async (u: string): Promise<SlackSentRow[]> =>
    [...ledger(u).entries()].map(([key, r]) => ({ key, channel: r.channel, ts: r.ts, summary: r.summary, resolvedAt: r.resolvedAt?.toISOString() ?? null })),
  seed: async (u: string, items: Array<{ key: string; summary: string }>) => {
    for (const i of items) if (!ledger(u).has(i.key)) ledger(u).set(i.key, { channel: null, ts: null, summary: i.summary, resolvedAt: null });
    mem.links.get(u)!.seededAt = new Date();
  },
  claimItem: async (u: string, key: string, summary: string) => {
    const row = ledger(u).get(key);
    if (row && (!row.resolvedAt || Date.now() - row.resolvedAt.getTime() < 2 * 60 * 1000)) return false;
    ledger(u).set(key, { channel: null, ts: null, summary, resolvedAt: null });
    return true;
  },
  setPosted: async (u: string, key: string, channel: string, ts: string) => Object.assign(ledger(u).get(key)!, { channel, ts }),
  releaseItem: async (u: string, key: string) => {
    if (ledger(u).get(key)?.channel === null) ledger(u).delete(key);
  },
  markResolved: async (u: string, key: string) => {
    const row = ledger(u).get(key);
    if (!row || row.resolvedAt) return false;
    row.resolvedAt = new Date();
    return true;
  },
  reopenItem: async (u: string, key: string) => {
    const row = ledger(u).get(key);
    if (row) row.resolvedAt = null;
  },
}));

vi.mock('../../lib/slack.js', () => ({
  slackConfigured: () => mem.configured,
  slackInteractive: () => mem.configured && mem.interactive,
  SLACK_GONE_ERRORS: new Set(['message_not_found']),
  postDm: async (to: string, msg: { text: string; blocks?: unknown[] }) => {
    mem.posts.push({ to, text: msg.text, blocks: msg.blocks });
    return mem.postResult ?? { ok: true, channel: `D-${to}`, ts: String(mem.posts.length) };
  },
  updateMessage: async (channel: string, ts: string, msg: { text: string }) => {
    mem.updates.push({ channel, ts, text: msg.text });
    return mem.updateResult ?? { ok: true };
  },
}));
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async (u: string) => mem.fleetUsers.has(u) }));
vi.mock('../../db/answerer.js', () => ({ userAnswerer: async () => 'Dan' }));
vi.mock('../../db/maps.js', () => ({ listMapsForUser: async () => [] }));
vi.mock('../approvals.js', () => ({ listPendingApprovals: async () => ({ items: [] }) }));
vi.mock('../asksInbox.js', () => ({ fleetInbox: async () => ({ items: [] }) }));
vi.mock('../fleets.js', () => ({ listFleetsForUser: async () => [] }));

import { MAX_CODE_ATTEMPTS, MAX_STARTS_PER_WINDOW, getSlackSettings, runSlackRound, setSlackDigest, setSlackMuted, startSlackLink, unlinkSlack, verifySlackLink } from '../slack.js';

const MAP = '11111111-1111-4111-8111-111111111111';

function item(key: string, mapId: string | null = MAP): SlackItem {
  return { key, kind: 'ask', ref: { kind: 'ask', fleetId: 'f1', mapId, askId: key }, mapId, groupName: 'Navy', question: `${key}?`, title: `T ${key}`, options: [], since: null, url: 'x' };
}

/** The code from the last DM. */
const lastCode = () => /(\d{6})/.exec(mem.posts.at(-1)!.text)![1];

async function linked(userId = 'u1', slackUserId = 'U012AB3CD') {
  await startSlackLink(userId, slackUserId);
  await verifySlackLink(userId, lastCode());
}

let open: SlackItem[] = [];
const deps = { openItems: async () => open, pause: async () => {} };

beforeEach(() => {
  mem.links.clear();
  mem.sent.clear();
  mem.fleetUsers.clear();
  mem.starts = [];
  mem.posts = [];
  mem.updates = [];
  mem.postResult = null;
  mem.updateResult = null;
  mem.configured = true;
  mem.interactive = false;
  open = [];
});

afterEach(() => vi.useRealTimers());

describe('linking', () => {
  it('DMs a code to the named account; the right code verifies the link', async () => {
    const started = await startSlackLink('u1', 'U012AB3CD');
    expect(started).toMatchObject({ link: { slackUserId: 'U012AB3CD', verifiedAt: null } });
    expect(mem.posts[0].to).toBe('U012AB3CD');
    const done = await verifySlackLink('u1', lastCode());
    expect('link' in done && done.link?.verifiedAt).toBeTruthy();
  });

  it('a wrong code is refused, and after MAX attempts even the right one', async () => {
    await startSlackLink('u1', 'U012AB3CD');
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    expect(await verifySlackLink('u1', wrong)).toMatchObject({ status: 400, code: 'WRONG_CODE' });
    for (let i = 1; i < MAX_CODE_ATTEMPTS; i++) await verifySlackLink('u1', wrong);
    expect(await verifySlackLink('u1', code)).toMatchObject({ status: 429 });
  });

  it('codes are capped per hour per person and per Slack account — unlinking does not reset it', async () => {
    for (let i = 0; i < MAX_STARTS_PER_WINDOW; i++) {
      expect(await startSlackLink('u1', 'U012AB3CD')).toMatchObject({ link: { verifiedAt: null } });
      await unlinkSlack('u1');
    }
    mem.posts = [];
    expect(await startSlackLink('u1', 'U099ZZ9ZZ')).toMatchObject({ status: 429, code: 'TOO_MANY_CODES' });
    expect(await startSlackLink('u2', 'U012AB3CD')).toMatchObject({ status: 429, code: 'TOO_MANY_CODES' });
    expect(mem.posts).toHaveLength(0);
    expect(await startSlackLink('u2', 'U099ZZ9ZZ')).toMatchObject({ link: { slackUserId: 'U099ZZ9ZZ' } });
  });

  it('the per-account cap holds across MindBlown accounts (brute force with many accounts)', async () => {
    for (const u of ['eve1', 'eve2', 'eve3']) await startSlackLink(u, 'U012AB3CD');
    expect(await startSlackLink('eve4', 'U012AB3CD')).toMatchObject({ status: 429, code: 'TOO_MANY_CODES' });
  });

  it('an expired code is refused', async () => {
    await startSlackLink('u1', 'U012AB3CD');
    mem.links.get('u1')!.codeExpiresAt = new Date(Date.now() - 1000);
    expect(await verifySlackLink('u1', lastCode())).toMatchObject({ status: 410 });
  });

  it('a Slack account verified for someone else cannot be linked again', async () => {
    await linked('u1');
    expect(await startSlackLink('u2', 'U012AB3CD')).toMatchObject({ status: 409, code: 'SLACK_ACCOUNT_TAKEN' });
  });

  it('Slack refusing the DM (bad member id) leaves nothing linked', async () => {
    mem.postResult = { ok: false, error: 'channel_not_found' };
    expect(await startSlackLink('u1', 'U012AB3CD')).toMatchObject({ status: 400, code: 'SLACK_SEND_FAILED' });
    expect(mem.links.has('u1')).toBe(false);
  });

  it('refuses fleet users, bad ids, and linking without a bot token', async () => {
    mem.fleetUsers.add('f1');
    expect(await startSlackLink('f1', 'U012AB3CD')).toMatchObject({ status: 403 });
    expect(await startSlackLink('u1', '@dan')).toMatchObject({ status: 400 });
    mem.configured = false;
    expect(await startSlackLink('u1', 'U012AB3CD')).toMatchObject({ status: 409, code: 'SLACK_NOT_CONFIGURED' });
  });

  it('daily digest in Slack (#712): off by default, a boolean only, needs a link', async () => {
    expect(await setSlackDigest('u1', true)).toMatchObject({ status: 404, code: 'NOT_LINKED' });
    await linked();
    expect(await getSlackSettings('u1')).toMatchObject({ link: { digest: false } });
    expect(await setSlackDigest('u1', 'yes')).toMatchObject({ status: 400 });
    expect(await setSlackDigest('u1', true)).toMatchObject({ link: { digest: true } });
    expect(await getSlackSettings('u1')).toMatchObject({ link: { digest: true } });
    mem.fleetUsers.add('u1');
    expect(await setSlackDigest('u1', false)).toMatchObject({ status: 403 });
  });

  it('mute list is validated and deduped; unlink removes the link', async () => {
    await linked();
    expect(await setSlackMuted('u1', ['navy'])).toMatchObject({ status: 400 });
    expect(await setSlackMuted('u1', [MAP, MAP])).toMatchObject({ link: { mutedMapIds: [MAP] } });
    expect(await unlinkSlack('u1')).toEqual({ configured: true, link: null });
    expect(mem.links.has('u1')).toBe(false);
  });
});

describe('runSlackRound', () => {
  it('one landed check per round, shared by every person it DMs; a new round gets a new one', async () => {
    await linked('u1', 'U0000000A');
    await linked('u2', 'U0000000B');
    const got: unknown[] = [];
    const recording = { ...deps, openItems: async (_u: string, landedCheck: unknown) => (got.push(landedCheck), open) };
    await runSlackRound(recording);
    expect(got).toHaveLength(2);
    expect(got[0]).toBe(got[1]);
    await runSlackRound(recording);
    expect(got[2]).not.toBe(got[0]);
  });

  it('first sweep after linking records what is open and sends one hello, no item DMs', async () => {
    await linked();
    mem.posts = [];
    open = [item('a'), item('b')];
    const r = await runSlackRound(deps);
    expect(r.posted).toBe(0);
    expect(mem.posts).toHaveLength(1);
    expect(mem.posts[0].text).toContain('2 items already wait');
    // Next sweep: nothing new.
    expect((await runSlackRound(deps)).posted).toBe(0);
  });

  it('DMs a new item once; edits it when it stops waiting', async () => {
    await linked();
    await runSlackRound(deps); // seed (nothing open)
    mem.posts = [];
    open = [item('a')];
    expect((await runSlackRound(deps)).posted).toBe(1);
    expect(mem.posts[0]).toMatchObject({ to: 'U012AB3CD' });
    expect((await runSlackRound(deps)).posted).toBe(0); // not twice
    open = [];
    const r = await runSlackRound(deps);
    expect(r.resolved).toBe(1);
    expect(mem.updates[0]).toMatchObject({ channel: 'D-U012AB3CD', ts: '1' });
    expect(mem.updates[0].text).toContain('No longer waiting on you');
  });

  it('a source that cannot be read holds its DMs: not closed as if the work were live, not re-posted (#713)', async () => {
    await linked();
    await runSlackRound(deps);
    const drift = { ...item(`deploy:drift:${MAP}:abc`), kind: 'deploy' as const, ref: { kind: 'deploy' as const, mapId: MAP } };
    open = [drift];
    expect((await runSlackRound(deps)).posted).toBe(1);
    // A restart / failed probe: the drift is unknown — a hold marker instead of the item.
    open = [{ ...drift, key: `hold:deploy:${MAP}`, holdPrefix: `deploy:drift:${MAP}:` }];
    const held = await runSlackRound(deps);
    expect(held).toMatchObject({ posted: 0, resolved: 0 });
    // Read again: still waiting → nothing new; then live → closed.
    open = [drift];
    expect((await runSlackRound(deps)).posted).toBe(0);
    open = [];
    expect((await runSlackRound(deps)).resolved).toBe(1);
  });

  it('buttons only when the server can verify clicks (signing secret set)', async () => {
    await linked();
    await runSlackRound(deps);
    const actions = () => (mem.posts.at(-1)!.blocks ?? []).filter((b) => (b as { type: string }).type === 'actions');
    open = [item('a')];
    await runSlackRound(deps);
    expect(actions()).toHaveLength(0);
    mem.interactive = true;
    open = [item('a'), item('b')];
    await runSlackRound(deps);
    expect(actions()).toHaveLength(1);
  });

  it('a DM a click in Slack already closed is left alone by the sweep (no "no longer waiting" over "Dan answered")', async () => {
    await linked();
    await runSlackRound(deps);
    open = [item('a')];
    await runSlackRound(deps);
    ledger('u1').get('a')!.resolvedAt = new Date(); // the click's markResolved
    open = [];
    expect((await runSlackRound(deps)).resolved).toBe(0);
    expect(mem.updates).toHaveLength(0);
  });

  it('a seeded item that resolves is closed without an edit (there is no DM)', async () => {
    await linked();
    open = [item('old')];
    await runSlackRound(deps);
    open = [];
    expect((await runSlackRound(deps)).resolved).toBe(1);
    expect(mem.updates).toHaveLength(0);
  });

  it('a failed post is retried next sweep', async () => {
    await linked();
    await runSlackRound(deps);
    open = [item('a')];
    mem.postResult = { ok: false, error: 'internal_error' };
    const r = await runSlackRound(deps);
    expect(r.posted).toBe(0);
    expect(r.errors[0]).toContain('internal_error');
    mem.postResult = null;
    expect((await runSlackRound(deps)).posted).toBe(1);
  });

  it('an edit that fails transiently is retried; a gone message is closed', async () => {
    await linked();
    await runSlackRound(deps);
    open = [item('a'), item('b')];
    await runSlackRound(deps);
    open = [];
    mem.updateResult = { ok: false, error: 'internal_error' };
    expect((await runSlackRound(deps)).resolved).toBe(0);
    mem.updateResult = { ok: false, error: 'message_not_found' };
    expect((await runSlackRound(deps)).resolved).toBe(2);
  });

  it('muted maps are not DMd', async () => {
    await linked();
    await runSlackRound(deps);
    await setSlackMuted('u1', [MAP]);
    open = [item('a'), item('b', null)];
    expect((await runSlackRound(deps)).posted).toBe(1);
    expect(mem.posts.at(-1)!.text).toContain('T b');
  });

  it('unverified links get nothing; no bot token, no sweep', async () => {
    await startSlackLink('u1', 'U012AB3CD');
    mem.posts = [];
    open = [item('a')];
    expect((await runSlackRound(deps)).people).toBe(0);
    mem.configured = false;
    expect((await runSlackRound(deps)).people).toBe(0);
    expect(mem.posts).toHaveLength(0);
  });
});
