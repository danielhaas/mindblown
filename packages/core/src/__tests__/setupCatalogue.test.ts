import { describe, it, expect } from 'vitest';
import { mapSetupCatalogue, personSetupCatalogue, isSettingsAnchor, SETTINGS_ANCHORS } from '../setupCatalogue.js';
import type { MapSetupInput, PersonSetupInput } from '../setupCatalogue.js';

const workflow = [
  { id: 'todo', name: 'To do', category: 'todo' },
  { id: 'done', name: 'Done', category: 'done' },
] as MapSetupInput['map']['statusWorkflow'];

const bare: MapSetupInput = {
  map: {
    description: null,
    rootNodeId: 'root',
    fleetId: null,
    maxActiveClaims: 0,
    forgeKind: null,
    forgeProblem: null,
    githubRepoOwner: null,
    githubRepoName: null,
    dispatchGate: [],
    deployProbe: null,
    statusWorkflow: workflow,
  },
  fleet: null,
  trust: { trustedUserIds: [], isDefault: false },
  versions: [],
  nodes: [{ id: 'root', parentId: null, status: null, effortEstimate: null }],
  slackChannels: [],
};

function get(input: Omit<Partial<MapSetupInput>, 'map'> & { map?: Partial<MapSetupInput['map']> }, id: string) {
  const entries = mapSetupCatalogue({ ...bare, ...input, map: { ...bare.map, ...input.map } });
  return entries.find((e) => e.id === id)!;
}

describe('mapSetupCatalogue', () => {
  it('lists every v1 map entry, scoped to the map, each with a why', () => {
    const entries = mapSetupCatalogue(bare);
    expect(entries.map((e) => e.id)).toEqual([
      'description', 'repository', 'fleet', 'trusted-people', 'versions', 'estimates',
      'fleet-auto-check', 'deploy-probe', 'slack-channel', 'slack-approvals',
    ]);
    for (const e of entries) {
      expect(e.scope).toBe('map');
      expect(e.why).not.toBe('');
      if (e.settingsAnchor) expect(SETTINGS_ANCHORS[e.settingsAnchor]).toBe('map');
    }
  });

  it('description: on with text, off for empty markup', () => {
    expect(get({}, 'description')).toMatchObject({ on: false, detail: expect.stringContaining('No description') });
    expect(get({ map: { description: '<p> </p>' } }, 'description').on).toBe(false);
    expect(get({ map: { description: '<p>A CRM</p>' } }, 'description')).toMatchObject({ on: true, detail: 'Description set.' });
  });

  it('repository: on when connected and reachable', () => {
    expect(get({}, 'repository')).toMatchObject({ on: false, settingsAnchor: 'repository' });
    const bound = { forgeKind: 'github' as const, githubRepoOwner: 'o', githubRepoName: 'r' };
    expect(get({ map: bound }, 'repository')).toMatchObject({ on: true, detail: 'Connected to o/r.' });
    const broken = get({ map: { ...bound, forgeProblem: { kind: 'refused', repo: 'o/r', message: 'App not installed' } } }, 'repository');
    expect(broken).toMatchObject({ on: false, detail: expect.stringContaining('App not installed') });
  });

  it('fleet: on when connected with a claim cap above 0', () => {
    expect(get({}, 'fleet')).toMatchObject({ on: false, detail: expect.stringContaining('No fleet') });
    const fleet = { name: 'claudia', autoCheckBlockers: true };
    expect(get({ fleet, map: { fleetId: 'f' } }, 'fleet')).toMatchObject({ on: false, detail: 'Fleet "claudia" is connected but on hold (claim cap 0).' });
    expect(get({ fleet, map: { fleetId: 'f', maxActiveClaims: 2 } }, 'fleet')).toMatchObject({ on: true, detail: 'Fleet "claudia" takes up to 2 tickets at a time.' });
  });

  it('trusted people: on with at least one on the list', () => {
    expect(get({}, 'trusted-people')).toMatchObject({ on: false, detail: expect.stringContaining('Nobody') });
    expect(get({ trust: { trustedUserIds: ['u1'], isDefault: true } }, 'trusted-people')).toMatchObject({ on: true, detail: "1 person trusted (the default: the map's creator)." });
    expect(get({ trust: { trustedUserIds: ['u1', 'u2'], isDefault: false } }, 'trusted-people').detail).toBe('2 people trusted.');
  });

  it('versions: on when an active version is named in the dispatch gate', () => {
    expect(get({}, 'versions')).toMatchObject({ on: false, detail: 'No versions yet.' });
    const v1 = { id: 'v1', name: 'V1', status: 'active' as const };
    const v2 = { id: 'v2', name: 'V2', status: 'planning' as const };
    expect(get({ versions: [{ ...v1, status: 'planning' }, v2] }, 'versions')).toMatchObject({ on: false, detail: '2 versions, none active.' });
    expect(get({ versions: [v1, v2] }, 'versions')).toMatchObject({ on: false, detail: expect.stringContaining('does not name it') });
    expect(get({ versions: [v1, v2], map: { dispatchGate: ['version:v2'] } }, 'versions').on).toBe(false);
    expect(get({ versions: [v1, v2], map: { dispatchGate: ['version:v1'] } }, 'versions')).toMatchObject({ on: true, detail: expect.stringContaining('"V1"') });
  });

  it('estimates: on when most open leaves are estimated; done leaves and parents do not count', () => {
    const nodes = [
      { id: 'root', parentId: null, status: null, effortEstimate: null },
      { id: 'p', parentId: 'root', status: null, effortEstimate: null },
      { id: 'a', parentId: 'p', status: 'todo', effortEstimate: 2 },
      { id: 'b', parentId: 'p', status: 'todo', effortEstimate: null },
      { id: 'c', parentId: 'p', status: 'done', effortEstimate: null },
    ];
    expect(get({}, 'estimates')).toMatchObject({ on: true, detail: 'No open leaves.' });
    expect(get({ nodes }, 'estimates')).toMatchObject({ on: false, detail: '1 of 2 open leaves estimated.' });
    expect(get({ nodes: [...nodes, { id: 'd', parentId: 'p', status: null, effortEstimate: 1 }] }, 'estimates'))
      .toMatchObject({ on: true, detail: '2 of 3 open leaves estimated.' });
  });

  it('fleet auto-check: on when the map\'s fleet checks blockers', () => {
    expect(get({}, 'fleet-auto-check')).toMatchObject({ on: false, detail: 'No fleet connected.' });
    expect(get({ map: { fleetId: 'f' }, fleet: { name: 'claudia', autoCheckBlockers: true } }, 'fleet-auto-check'))
      .toMatchObject({ on: true, detail: 'On for fleet "claudia".' });
    expect(get({ map: { fleetId: 'f' }, fleet: { name: 'claudia', autoCheckBlockers: false } }, 'fleet-auto-check').on).toBe(false);
  });

  it('deploy probe: on with a URL or "not deployed"', () => {
    expect(get({}, 'deploy-probe')).toMatchObject({ on: false, settingsAnchor: 'deploy-probe', detail: expect.stringContaining('Not set') });
    expect(get({ map: { deployProbe: 'none' } }, 'deploy-probe')).toMatchObject({ on: true, detail: 'Not deployed anywhere.' });
    expect(get({ map: { deployProbe: 'https://x.example/v' } }, 'deploy-probe')).toMatchObject({ on: true, detail: 'Reads https://x.example/v.' });
  });

  it('slack channel: on with an active channel; approvals need ticket.proposed named', () => {
    expect(get({}, 'slack-channel')).toMatchObject({ on: false, detail: 'No Slack channel connected.' });
    expect(get({}, 'slack-approvals')).toMatchObject({ on: false, detail: 'Needs a Slack channel first.' });
    const all = { channel: 'C0123ABCD', events: [], active: true };
    const paused = { channel: 'C9999ZZZZ', events: ['ticket.proposed' as const], active: false };
    expect(get({ slackChannels: [paused] }, 'slack-channel').on).toBe(false);
    expect(get({ slackChannels: [all, paused] }, 'slack-channel')).toMatchObject({ on: true, detail: 'Posts to C0123ABCD.' });
    expect(get({ slackChannels: [all] }, 'slack-approvals')).toMatchObject({ on: false, detail: expect.stringContaining('opt-in') });
    const approvals = { channel: 'C0123ABCD', events: ['ticket.proposed' as const], active: true };
    expect(get({ slackChannels: [approvals] }, 'slack-approvals')).toMatchObject({ on: true, detail: 'C0123ABCD hears ticket.proposed.' });
  });
});

const person: PersonSetupInput = {
  slack: { configured: true, link: null },
  digestMail: false,
  answerer: { answererName: null, effective: 'Dan' },
  mapNames: { m1: 'Shop' },
};
const verified = { slackUserId: 'U012AB3CD', verifiedAt: '2026-11-01T00:00:00Z', mutedMapIds: [] as string[], digest: false };

function pget(input: Partial<PersonSetupInput>, id: string) {
  return personSetupCatalogue({ ...person, ...input }).find((e) => e.id === id)!;
}

describe('personSetupCatalogue', () => {
  it('lists every v1 person entry, scoped to the person', () => {
    const entries = personSetupCatalogue(person);
    expect(entries.map((e) => e.id)).toEqual(['slack-link', 'slack-digest', 'daily-mail', 'answerer-name', 'muted-maps']);
    for (const e of entries) {
      expect(e.scope).toBe('person');
      if (e.settingsAnchor) expect(SETTINGS_ANCHORS[e.settingsAnchor]).toBe('person');
    }
  });

  it('slack link: on once verified', () => {
    expect(pget({ slack: { configured: false, link: null } }, 'slack-link')).toMatchObject({ on: false, detail: 'Slack is not set up on this server.' });
    expect(pget({}, 'slack-link')).toMatchObject({ on: false, detail: 'Not linked.' });
    expect(pget({ slack: { configured: true, link: { ...verified, verifiedAt: null } } }, 'slack-link'))
      .toMatchObject({ on: false, detail: 'Code sent to U012AB3CD, not entered yet.' });
    expect(pget({ slack: { configured: true, link: verified } }, 'slack-link')).toMatchObject({ on: true, detail: 'Linked to U012AB3CD.', settingsAnchor: 'slack' });
  });

  it('daily digest in Slack: on with a verified link and the switch on', () => {
    expect(pget({}, 'slack-digest')).toMatchObject({ on: false, detail: 'Needs a verified Slack link first.' });
    expect(pget({ slack: { configured: true, link: verified } }, 'slack-digest')).toMatchObject({ on: false, detail: 'Off.' });
    expect(pget({ slack: { configured: true, link: { ...verified, digest: true } } }, 'slack-digest')).toMatchObject({ on: true, detail: 'On.' });
  });

  it('daily mail: on with the switch', () => {
    expect(pget({}, 'daily-mail')).toMatchObject({ on: false, detail: 'Off.', settingsAnchor: 'daily-mail' });
    expect(pget({ digestMail: true }, 'daily-mail')).toMatchObject({ on: true, detail: 'On.' });
  });

  it('answerer name: on when set', () => {
    expect(pget({}, 'answerer-name')).toMatchObject({ on: false, detail: expect.stringContaining('"Dan"') });
    expect(pget({ answerer: { answererName: 'Danny', effective: 'Danny' } }, 'answerer-name')).toMatchObject({ on: true, detail: 'Set: "Danny".' });
  });

  it('muted maps: on with a muted map, named', () => {
    expect(pget({ slack: { configured: true, link: verified } }, 'muted-maps')).toMatchObject({ on: false, detail: expect.stringContaining('None muted') });
    expect(pget({ slack: { configured: true, link: { ...verified, mutedMapIds: ['m1', 'gone'] } } }, 'muted-maps'))
      .toMatchObject({ on: true, detail: 'Muted: Shop, gone.' });
  });
});

describe('isSettingsAnchor', () => {
  it('knows the anchors, nothing else', () => {
    expect(isSettingsAnchor('deploy-probe')).toBe(true);
    expect(isSettingsAnchor('account')).toBe(false);
    expect(isSettingsAnchor('toString')).toBe(false);
  });
});
