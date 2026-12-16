/**
 * setup_status on the MCP surface: with a mapId it reads the map's catalogue
 * and the caller's, without one only the caller's — each open entry with
 * why, the tool that switches it on and the Settings deep link.
 */
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { mapSetupCatalogue, personSetupCatalogue } from '@mindblown/core';
import type { MapSetupView, PersonSetupView } from '@mindblown/core';
import { setupStatusTool } from '../setup.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';

const mapView: MapSetupView = {
  mapId: 'm1',
  mapName: 'Shop',
  entries: mapSetupCatalogue({
    map: {
      id: 'm1',
      description: '<p>A shop</p>',
      rootNodeId: 'root',
      fleetId: null,
      maxActiveClaims: 0,
      forgeKind: null,
      forgeProblem: null,
      githubRepoOwner: null,
      githubRepoName: null,
      dispatchGate: [],
      deployProbe: null,
      statusWorkflow: [],
    },
    fleet: null,
    trust: { trustedUserIds: ['u1'], isDefault: true },
    versions: [],
    nodes: [{ id: 'root', parentId: null, status: null, effortEstimate: null }],
    slackChannels: [],
    slackConfigured: true,
  }),
};
const personView: PersonSetupView = {
  entries: personSetupCatalogue({
    slack: { configured: true, link: null },
    digestMail: true,
    answerer: { answererName: 'Robin', effective: 'Robin' },
    mapNames: {},
  }),
};

function backend(fail: { map?: string; person?: string } = {}) {
  const getMapSetup = vi.fn(async (_mapId: string) => {
    if (fail.map) throw new Error(fail.map);
    return mapView;
  });
  const getPersonSetup = vi.fn(async () => {
    if (fail.person) throw new Error(fail.person);
    return personView;
  });
  return { b: { getMapSetup, getPersonSetup } as unknown as ToolBackend, getMapSetup, getPersonSetup };
}

describe('setup_status', () => {
  it('is registered and takes an optional mapId', () => {
    expect(allTools.some((t) => t.name === 'setup_status')).toBe(true);
    const schema = z.object(setupStatusTool.schema);
    expect(schema.parse({})).toEqual({});
    expect(schema.parse({ mapId: 'm1' })).toEqual({ mapId: 'm1' });
  });

  it('with a mapId: the map and the person, open entries with why, how and the deep link', async () => {
    const { b, getMapSetup, getPersonSetup } = backend();
    const out = await setupStatusTool.handler(b, { mapId: 'm1' });
    expect(getMapSetup).toHaveBeenCalledWith('m1');
    expect(getPersonSetup).toHaveBeenCalled();
    expect(out).toContain('Map "Shop" (Settings act on this map): 2/12 on, 4 not available yet.');
    expect(out).toContain('- [x] Description — Description set.');
    expect(out).toContain('- [ ] Deploy probe — Not set');
    // A click path for a person, and the map-qualified link.
    expect(out).toContain('How: Settings → Deploy probe: enter the URL that returns the deployed commit, or choose "not deployed". Link: /?map=m1&settings=deploy-probe');
    expect(out).toContain('- [-] Fleet auto-check — No fleet connected.\n  Not available yet: Needs a fleet connected');
    expect(out).not.toMatch(/update_map|create_webhook|slack_dm|answerer_name|bulk_set_estimate/);
    expect(out).toContain('Why: Shows what is merged but not live');
    expect(out).toContain('You: 2/5 on.');
    expect(out).toContain('- [x] Daily mail — On.');
    expect(out).toContain('- [ ] Slack link — Not linked.');
    expect(out).toContain('Link: /?settings=slack');
  });

  it('a fleet user: the map half, and the person half named as not readable', async () => {
    const { b } = backend({ person: 'Fleet service users have no personal settings' });
    const out = await setupStatusTool.handler(b, { mapId: 'm1' });
    expect(out).toContain('Map "Shop" (Settings act on this map)');
    expect(out).toContain('You: not readable — Fleet service users have no personal settings.');
  });

  it('a member who is not a map admin: their own half, and the map half named as not readable', async () => {
    const { b } = backend({ map: "Only map admins can see the map's setup" });
    const out = await setupStatusTool.handler(b, { mapId: 'm1' });
    expect(out).toContain("Map m1: not readable — Only map admins can see the map's setup");
    expect(out).toContain('You: 2/5 on.');
  });

  it('nothing readable: an error', async () => {
    const { b } = backend({ map: 'no', person: 'no either' });
    await expect(setupStatusTool.handler(b, { mapId: 'm1' })).rejects.toThrow(/not readable/);
  });

  it('without a mapId: only the person', async () => {
    const { b, getMapSetup } = backend();
    const out = await setupStatusTool.handler(b, {});
    expect(getMapSetup).not.toHaveBeenCalled();
    expect(out).not.toContain('Map "Shop"');
    expect(out.startsWith('You: 2/5 on.')).toBe(true);
  });

  it('a Claude refusal that keeps coming back leads the output, from either half, once', async () => {
    const refusal = {
      reason: 'Claude: access refused',
      firstAt: '2026-12-09T01:12:00.000Z',
      lastAt: '2026-12-16T08:00:00.000Z',
      count: 31,
      lastMessage: 'Request not allowed',
    };
    const line = 'AI: Claude refused 31× since 09.12 — running on local model (Claude: access refused). Last error: Request not allowed';
    const b = {
      getMapSetup: vi.fn(async () => ({ ...mapView, claudeRefusals: [refusal] })),
      getPersonSetup: vi.fn(async () => ({ ...personView, claudeRefusals: [refusal] })),
    } as unknown as ToolBackend;
    const out = await setupStatusTool.handler(b, { mapId: 'm1' });
    expect(out.startsWith(line)).toBe(true);
    expect(out.split(line)).toHaveLength(2);
    // A fleet user (no person half) still sees it through the map half.
    const fleetUser = {
      getMapSetup: vi.fn(async () => ({ ...mapView, claudeRefusals: [refusal] })),
      getPersonSetup: vi.fn(async () => {
        throw new Error('Fleet service users have no personal settings');
      }),
    } as unknown as ToolBackend;
    expect(await setupStatusTool.handler(fleetUser, { mapId: 'm1' })).toContain(line);
    // None: nothing extra.
    const { b: plain } = backend();
    expect(await setupStatusTool.handler(plain, {})).not.toContain('Claude refused');
  });
});
