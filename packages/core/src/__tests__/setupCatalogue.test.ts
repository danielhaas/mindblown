import { describe, it, expect } from 'vitest';
import { mapSetupCatalogue, personSetupCatalogue, isSettingsAnchor, settingsHref, SETTINGS_ANCHORS } from '../setupCatalogue.js';
import type { MapSetupInput, PersonSetupInput } from '../setupCatalogue.js';

const workflow = [
  { id: 'todo', name: 'To do', category: 'todo' },
  { id: 'done', name: 'Done', category: 'done' },
] as MapSetupInput['map']['statusWorkflow'];

const bare: MapSetupInput = {
  map: {
    id: 'm1',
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
  slackConfigured: true,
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
      'fleet-auto-check', 'deploy-probe', 'slack-channel', 'slack-approvals', 'doc-drift-sweep', 'docs-fill',
    ]);
    for (const e of entries) {
      expect(e.scope).toBe('map');
      expect(e.why).not.toBe('');
      if (e.settingsAnchor) expect(SETTINGS_ANCHORS[e.settingsAnchor]).toBe('map');
      expect(e.how).not.toBe('');
      // Worded for a person: a click path, not an MCP tool name.
      expect(e.how).not.toMatch(/\b[a-z]+_[a-z_]+\(/);
    }
  });

  it("links each Settings entry to the map's own Settings: ?map=<id>&settings=<anchor>", () => {
    const entries = mapSetupCatalogue(bare);
    const e = Object.fromEntries(entries.map((x) => [x.id, x]));
    expect(e['deploy-probe'].href).toBe('/?map=m1&settings=deploy-probe');
    expect(e.repository.href).toBe('/?map=m1&settings=repository');
    expect(e['slack-approvals'].href).toBe('/?map=m1&settings=slack-channels');
    expect(e.description.href).toBeNull();
    expect(settingsHref('slack', 'm1')).toBe('/?settings=slack');
  });

  it('unavailable: Slack without a bot token, auto-check without a fleet, estimates without open leaves', () => {
    expect(get({ slackConfigured: false }, 'slack-channel')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('no bot token') });
    expect(get({ slackConfigured: false }, 'slack-approvals').state).toBe('unavailable');
    expect(get({}, 'fleet-auto-check')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('fleet') });
    expect(get({}, 'estimates')).toMatchObject({ state: 'unavailable', detail: 'No open leaves.' });
    // Off and on carry no reason.
    expect(get({}, 'slack-channel')).toMatchObject({ state: 'off', unavailableReason: null });
  });

  it('description: on with text, off for empty markup', () => {
    expect(get({}, 'description')).toMatchObject({ state: 'off', detail: expect.stringContaining('No description') });
    expect(get({ map: { description: '<p> </p>' } }, 'description').state).toBe('off');
    expect(get({ map: { description: '<p>A CRM</p>' } }, 'description')).toMatchObject({ state: 'on', detail: 'Description set.' });
  });

  it('repository: on when connected and reachable', () => {
    expect(get({}, 'repository')).toMatchObject({ state: 'off', settingsAnchor: 'repository' });
    const bound = { forgeKind: 'github' as const, githubRepoOwner: 'o', githubRepoName: 'r' };
    expect(get({ map: bound }, 'repository')).toMatchObject({ state: 'on', detail: 'Connected to o/r.' });
    const broken = get({ map: { ...bound, forgeProblem: { kind: 'refused', repo: 'o/r', message: 'App not installed' } } }, 'repository');
    expect(broken).toMatchObject({ state: 'off', detail: expect.stringContaining('App not installed') });
  });

  it('fleet: on when connected with a claim cap above 0', () => {
    expect(get({}, 'fleet')).toMatchObject({ state: 'off', detail: expect.stringContaining('No fleet') });
    const fleet = { name: 'claudia', autoCheckBlockers: true };
    expect(get({ fleet, map: { fleetId: 'f' } }, 'fleet')).toMatchObject({ state: 'off', detail: 'Fleet "claudia" is connected but on hold (claim cap 0).' });
    expect(get({ fleet, map: { fleetId: 'f', maxActiveClaims: 2 } }, 'fleet')).toMatchObject({ state: 'on', detail: 'Fleet "claudia" takes up to 2 tickets at a time.' });
  });

  it("fleet: not running when the fleet's own cap is 0 or the map is archived", () => {
    const map = { fleetId: 'f', maxActiveClaims: 2 };
    expect(get({ fleet: { name: 'claudia', autoCheckBlockers: true, maxActiveClaims: 0 }, map }, 'fleet'))
      .toMatchObject({ state: 'off', detail: expect.stringContaining('the fleet itself is on hold') });
    expect(get({ fleet: { name: 'claudia', autoCheckBlockers: true, maxActiveClaims: 3 }, map: { ...map, archivedAt: '2026-11-01T00:00:00Z' } }, 'fleet'))
      .toMatchObject({ state: 'off', detail: expect.stringContaining('archived') });
    expect(get({ fleet: { name: 'claudia', autoCheckBlockers: true, maxActiveClaims: 3 }, map }, 'fleet').state).toBe('on');
  });

  it('trusted people: on with at least one on the list', () => {
    expect(get({}, 'trusted-people')).toMatchObject({ state: 'off', detail: expect.stringContaining('Nobody') });
    expect(get({ trust: { trustedUserIds: ['u1'], isDefault: true } }, 'trusted-people'))
      .toMatchObject({ state: 'on', detail: "1 person or login trusted (the default: the map's creator and the repository's login)." });
    expect(get({ trust: { trustedUserIds: ['u1', 'u2'], isDefault: false } }, 'trusted-people').detail).toBe('2 people or logins trusted.');
  });

  it('trusted people: forge logins count; no "everyone else waits" when the policy asks no approval', () => {
    expect(get({ trust: { trustedUserIds: [], trustedForgeLogins: ['octocat'], isDefault: false } }, 'trusted-people'))
      .toMatchObject({ state: 'on', detail: '1 person or login trusted.' });
    const ask = { known: { dispatch: 'approval' as const }, external: { dispatch: 'approval' as const } };
    expect(get({ trust: { trustedUserIds: [], levels: ask, isDefault: false } }, 'trusted-people').why).toContain('everyone else waits');
    const auto = { known: { dispatch: 'auto' as const }, external: { dispatch: 'auto' as const } };
    const e = get({ trust: { trustedUserIds: [], levels: auto, isDefault: false } }, 'trusted-people');
    expect(e.why).not.toContain('waits');
    expect(e.detail).not.toContain('waits for an approval');
  });

  it('versions: on when an active version is named in the dispatch gate', () => {
    expect(get({}, 'versions')).toMatchObject({ state: 'off', detail: 'No versions yet.' });
    const v1 = { id: 'v1', name: 'V1', status: 'active' as const };
    const v2 = { id: 'v2', name: 'V2', status: 'planning' as const };
    expect(get({ versions: [{ ...v1, status: 'planning' }, v2] }, 'versions')).toMatchObject({ state: 'off', detail: '2 versions, none active.' });
    expect(get({ versions: [v1, v2] }, 'versions')).toMatchObject({ state: 'off', detail: expect.stringContaining('does not name it') });
    expect(get({ versions: [v1, v2], map: { dispatchGate: ['version:v2'] } }, 'versions').state).toBe('off');
    expect(get({ versions: [v1, v2], map: { dispatchGate: ['version:v1'] } }, 'versions')).toMatchObject({ state: 'on', detail: expect.stringContaining('"V1"') });
  });

  it('estimates: on when most open leaves are estimated; done leaves and parents do not count', () => {
    const nodes = [
      { id: 'root', parentId: null, status: null, effortEstimate: null },
      { id: 'p', parentId: 'root', status: null, effortEstimate: null },
      { id: 'a', parentId: 'p', status: 'todo', effortEstimate: 2 },
      { id: 'b', parentId: 'p', status: 'todo', effortEstimate: null },
      { id: 'c', parentId: 'p', status: 'done', effortEstimate: null },
    ];
    expect(get({}, 'estimates')).toMatchObject({ state: 'unavailable', detail: 'No open leaves.' });
    expect(get({ nodes }, 'estimates')).toMatchObject({ state: 'off', detail: '1 of 2 open leaves estimated.' });
    expect(get({ nodes: [...nodes, { id: 'd', parentId: 'p', status: null, effortEstimate: 1 }] }, 'estimates'))
      .toMatchObject({ state: 'on', detail: '2 of 3 open leaves estimated.' });
  });

  it('fleet auto-check: on when the map\'s fleet checks blockers', () => {
    expect(get({}, 'fleet-auto-check')).toMatchObject({ state: 'unavailable', detail: 'No fleet connected.' });
    expect(get({ map: { fleetId: 'f' }, fleet: { name: 'claudia', autoCheckBlockers: true } }, 'fleet-auto-check'))
      .toMatchObject({ state: 'on', detail: 'On for fleet "claudia".' });
    expect(get({ map: { fleetId: 'f' }, fleet: { name: 'claudia', autoCheckBlockers: false } }, 'fleet-auto-check').state).toBe('off');
  });

  it('deploy probe: on with a URL or "not deployed"', () => {
    expect(get({}, 'deploy-probe')).toMatchObject({ state: 'off', settingsAnchor: 'deploy-probe', detail: expect.stringContaining('Not set') });
    expect(get({ map: { deployProbe: 'none' } }, 'deploy-probe')).toMatchObject({ state: 'on', detail: 'Not deployed anywhere.' });
    expect(get({ map: { deployProbe: 'https://x.example/v' } }, 'deploy-probe')).toMatchObject({ state: 'on', detail: 'Reads https://x.example/v.' });
  });

  it('doc-drift sweep: opt-in, needs a repo and an AI the policy allows; says what the last run found', () => {
    const repo = { githubRepoOwner: 'o', githubRepoName: 'navy' };
    expect(get({}, 'doc-drift-sweep')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('repository') });
    expect(get({ map: { ...repo, docDriftSweep: true, aiPolicy: 'none' } }, 'doc-drift-sweep')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('No AI') });
    expect(get({ map: repo }, 'doc-drift-sweep')).toMatchObject({ state: 'off', href: '/?map=m1&settings=ai-policy' });
    expect(get({ map: { ...repo, docDriftSweep: true } }, 'doc-drift-sweep')).toMatchObject({ state: 'on', detail: expect.stringContaining('no run yet') });
    const lastDocDrift = {
      ranAt: '2026-12-01T06:00:00Z',
      error: null,
      docs: [
        { path: 'README.md', sha: 'a', outcome: 'stale' as const, contradictions: [], nodeId: 'n1', note: null },
        { path: 'docs/a.md', sha: 'b', outcome: 'clean' as const, contradictions: [], nodeId: null, note: null },
        { path: 'docs/b.md', sha: null, outcome: 'skipped' as const, contradictions: [], nodeId: null, note: null },
      ],
    };
    expect(get({ map: { ...repo, docDriftSweep: true }, lastDocDrift }, 'doc-drift-sweep').detail).toBe('On; the last run (2026-12-01) checked 2 docs, 1 stale one.');
  });

  it('docs fill: needs a repo and a fleet; on with the setting or once a fill ran', () => {
    const repo = { githubRepoOwner: 'o', githubRepoName: 'navy' };
    expect(get({}, 'docs-fill')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('repository') });
    expect(get({ map: repo }, 'docs-fill')).toMatchObject({ state: 'unavailable', unavailableReason: expect.stringContaining('fleet') });
    const ready = { ...repo, fleetId: 'f' };
    expect(get({ map: ready }, 'docs-fill')).toMatchObject({ state: 'off', href: '/?map=m1&settings=ai-policy', detail: expect.stringContaining('Fill the docs') });
    expect(get({ map: { ...ready, docsFill: true } }, 'docs-fill')).toMatchObject({ state: 'on', detail: 'On: the first showcase draft fills the docs too.' });
    expect(get({ map: ready, docsFillStarted: true }, 'docs-fill')).toMatchObject({ state: 'on', detail: expect.stringContaining('A docs fill ran') });
  });

  it('slack channel: on with an active channel; approvals need ticket.proposed named', () => {
    expect(get({}, 'slack-channel')).toMatchObject({ state: 'off', detail: 'No Slack channel connected.' });
    expect(get({}, 'slack-approvals')).toMatchObject({ state: 'off', detail: 'Needs a Slack channel first.' });
    const all = { channel: 'C0123ABCD', events: [], active: true };
    const paused = { channel: 'C9999ZZZZ', events: ['ticket.proposed' as const], active: false };
    expect(get({ slackChannels: [paused] }, 'slack-channel').state).toBe('off');
    expect(get({ slackChannels: [all, paused] }, 'slack-channel')).toMatchObject({ state: 'on', detail: 'Posts to C0123ABCD.' });
    expect(get({ slackChannels: [all] }, 'slack-approvals')).toMatchObject({ state: 'off', detail: expect.stringContaining('opt-in') });
    const approvals = { channel: 'C0123ABCD', events: ['ticket.proposed' as const], active: true };
    expect(get({ slackChannels: [approvals] }, 'slack-approvals')).toMatchObject({ state: 'on', detail: 'C0123ABCD hears ticket.proposed.' });
  });
});

const person: PersonSetupInput = {
  slack: { configured: true, link: null },
  digestMail: false,
  answerer: { answererName: null, effective: 'Robin' },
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
      expect(e.href).toBe(e.settingsAnchor ? `/?settings=${e.settingsAnchor}` : null);
    }
  });

  it('slack link: on once verified', () => {
    expect(pget({ slack: { configured: false, link: null } }, 'slack-link')).toMatchObject({ state: 'unavailable', detail: 'Slack is not set up on this server.' });
    for (const id of ['slack-digest', 'muted-maps']) expect(pget({ slack: { configured: false, link: null } }, id).state).toBe('unavailable');
    expect(pget({}, 'slack-link')).toMatchObject({ state: 'off', detail: 'Not linked.' });
    expect(pget({ slack: { configured: true, link: { ...verified, verifiedAt: null } } }, 'slack-link'))
      .toMatchObject({ state: 'off', detail: 'Code sent to U012AB3CD, not entered yet.' });
    expect(pget({ slack: { configured: true, link: verified } }, 'slack-link')).toMatchObject({ state: 'on', detail: 'Linked to U012AB3CD.', settingsAnchor: 'slack' });
  });

  it('daily digest in Slack: on with a verified link and the switch on', () => {
    expect(pget({}, 'slack-digest')).toMatchObject({ state: 'off', detail: 'Needs a verified Slack link first.' });
    expect(pget({ slack: { configured: true, link: verified } }, 'slack-digest')).toMatchObject({ state: 'off', detail: 'Off.' });
    expect(pget({ slack: { configured: true, link: { ...verified, digest: true } } }, 'slack-digest')).toMatchObject({ state: 'on', detail: 'On.' });
  });

  it('daily mail: on with the switch', () => {
    expect(pget({}, 'daily-mail')).toMatchObject({ state: 'off', detail: 'Off.', settingsAnchor: 'daily-mail' });
    expect(pget({ digestMail: true }, 'daily-mail')).toMatchObject({ state: 'on', detail: 'On.' });
  });

  it('answerer name: on when set', () => {
    // No one's name stands in as "the default": it is the person's own first name.
    expect(pget({}, 'answerer-name')).toMatchObject({ state: 'off', detail: 'Not set: your questions are filed under your first name.' });
    expect(pget({ answerer: { answererName: 'Rob', effective: 'Rob' } }, 'answerer-name')).toMatchObject({ state: 'on', detail: 'Set: "Rob".' });
  });

  it('muted maps: on with a muted map, named', () => {
    expect(pget({ slack: { configured: true, link: verified } }, 'muted-maps')).toMatchObject({ state: 'off', detail: expect.stringContaining('None muted') });
    expect(pget({ slack: { configured: true, link: { ...verified, mutedMapIds: ['m1', 'gone'] } } }, 'muted-maps'))
      .toMatchObject({ state: 'on', detail: 'Muted: Shop, gone.' });
  });
});

describe('isSettingsAnchor', () => {
  it('knows the anchors, nothing else', () => {
    expect(isSettingsAnchor('deploy-probe')).toBe(true);
    expect(isSettingsAnchor('account')).toBe(false);
    expect(isSettingsAnchor('toString')).toBe(false);
  });
});
