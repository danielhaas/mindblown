/**
 * Slack's "Mark deployed" DM (#713, #731): a map whose landed check is
 * unknown gets no button that would be refused — no new DM, and one sent
 * before is held as it is, not closed as if nothing waited.
 */
import { describe, it, expect, vi } from 'vitest';

const MAP = '11111111-1111-1111-1111-111111111111';

vi.mock('../../db/connection.js', () => ({ db: {} }));
vi.mock('../../db/slack.js', () => ({}));
vi.mock('../../db/maps.js', () => ({}));
vi.mock('../../db/answerer.js', () => ({ userAnswerer: async () => 'Dan' }));
vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => false }));
vi.mock('../../lib/slack.js', () => ({ SLACK_GONE_ERRORS: new Set() }));
vi.mock('../approvals.js', () => ({}));
vi.mock('../asksInbox.js', () => ({}));
vi.mock('../fleets.js', () => ({}));
vi.mock('../prMerge.js', () => ({}));
vi.mock('../landedCheck.js', () => ({ landedCheckFor: vi.fn() }));
vi.mock('../deployProbe.js', () => ({
  deployDriftView: async () => ({ drift: null, probeError: null }),
  latestProbeResult: () => ({ drift: { sha: 'd', repo: 'o/r', undeployed: [], checkedAt: '2026-11-30T10:00:00Z' } }),
  overThreshold: () => false,
}));
vi.mock('../deployDrift.js', () => ({ latestDeployDrift: () => null }));
vi.mock('../../db/permissions.js', () => ({ getPermission: async () => 'admin', hasPermission: () => true }));
vi.mock('../../db/reporterChecks.js', () => ({
  listOpenChecks: async () => [{ mapId: MAP, state: 'waiting-deploy' }, { mapId: MAP, state: 'waiting-deploy' }],
}));

import { deployItemsFor, roundLandedCheck } from '../slack.js';
import { landedCheckFor } from '../landedCheck.js';

const live = new Map([[MAP, 'Shop']]);
const NOW = new Date('2026-11-30T12:00:00Z');

describe('deployItemsFor: Mark deployed', () => {
  it('a known landed check: the markable item', async () => {
    const items = await deployItemsFor('u1', live, NOW, async () => ({ kind: 'none' }));
    expect(items).toEqual([expect.objectContaining({ key: `deploy:mark:${MAP}`, markable: true })]);
  });

  it('unknown (or a check that throws): no button item, the sent DM is held', async () => {
    for (const check of [
      async () => ({ kind: 'unknown' as const, error: 'the deploy probe failed: HTTP 502' }),
      async () => {
        throw new Error('db down');
      },
    ]) {
      const items = await deployItemsFor('u1', live, NOW, check);
      expect(items.some((i) => i.markable)).toBe(false);
      expect(items).toEqual([expect.objectContaining({ key: `hold:deploy-mark:${MAP}`, holdPrefix: `deploy:mark:${MAP}` })]);
    }
  });

  it('no waiting row: the landed check is not run', async () => {
    const check = vi.fn();
    const reporterChecks = await import('../../db/reporterChecks.js');
    vi.spyOn(reporterChecks, 'listOpenChecks').mockResolvedValueOnce([]);
    expect(await deployItemsFor('u1', live, NOW, check)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it("the DM reads what is live as the click does: the probe read fresh, not the last tick", async () => {
    vi.mocked(landedCheckFor).mockResolvedValue({ kind: 'none' });
    await deployItemsFor('u1', live, NOW);
    expect(landedCheckFor).toHaveBeenCalledWith(MAP, undefined, undefined, { fresh: true });
  });

  it('roundLandedCheck: one check per map per round, whoever asks', async () => {
    const check = vi.fn(async () => ({ kind: 'none' as const }));
    const round = roundLandedCheck(check);
    await deployItemsFor('u1', live, NOW, round);
    await deployItemsFor('u2', live, NOW, round);
    await round('other-map');
    expect(check.mock.calls).toEqual([[MAP], ['other-map']]);
  });
});
