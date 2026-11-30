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
  }),
};
const personView: PersonSetupView = {
  entries: personSetupCatalogue({
    slack: { configured: true, link: null },
    digestMail: true,
    answerer: { answererName: 'Dan', effective: 'Dan' },
    mapNames: {},
  }),
};

function backend() {
  const getMapSetup = vi.fn(async (_mapId: string) => mapView);
  const getPersonSetup = vi.fn(async () => personView);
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
    expect(out).toContain('Map "Shop" (Settings act on this map): 3/10 on.');
    expect(out).toContain('- [x] Description — Description set.');
    expect(out).toContain('- [ ] Deploy probe — Not set');
    expect(out).toContain('How: update_map(deployProbe: "<URL that returns the deployed commit>" or "none"). Settings: ?settings=deploy-probe');
    expect(out).toContain('Why: Shows what is merged but not live');
    expect(out).toContain('You: 2/5 on.');
    expect(out).toContain('- [x] Daily mail — On.');
    expect(out).toContain('- [ ] Slack link — Not linked.');
    expect(out).toContain('Settings: ?settings=slack');
  });

  it('without a mapId: only the person', async () => {
    const { b, getMapSetup } = backend();
    const out = await setupStatusTool.handler(b, {});
    expect(getMapSetup).not.toHaveBeenCalled();
    expect(out).not.toContain('Map "Shop"');
    expect(out.startsWith('You: 2/5 on.')).toBe(true);
  });
});
