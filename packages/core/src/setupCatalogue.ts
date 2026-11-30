/**
 * Setup catalogue: every capability a map (or a person) can switch on, with
 * the rule that makes it count as on, read from the state as it is.
 *
 * The setup checklist (setup.ts, `projectSetup`) walks a new project to its
 * first run and then ends. The catalogue keeps going: it lists what a
 * running project or a person could still turn on, and where in Settings
 * that is (`settingsAnchor`, the `?settings=<anchor>` deep link). Settings
 * act on the open map, so a map entry is always about one named map.
 *
 * Pure: the server gathers the inputs (services/setupCatalogue.ts).
 */
import { projectSetup } from './setup.js';
import { buildIsDonePredicate } from './statusWorkflow.js';
import { gateVersionIds } from './dispatch.js';
import type { MindMap, Node, Version } from './types.js';
import type { WebhookEvent } from './webhooks.js';
import type { SlackSettings } from './slack.js';
import type { AnswererSetting } from './blockerKinds.js';

export type SetupScope = 'map' | 'person';

/**
 * Settings panels a deep link can open (`?settings=<anchor>`), with the
 * scope that decides which Settings: the open map's, or the workspace's.
 */
export const SETTINGS_ANCHORS = {
  repository: 'map',
  fleet: 'map',
  'trust-policy': 'map',
  'deploy-probe': 'map',
  'slack-channels': 'map',
  slack: 'person',
  'daily-mail': 'person',
} as const satisfies Record<string, SetupScope>;

export type SettingsAnchor = keyof typeof SETTINGS_ANCHORS;

export function isSettingsAnchor(v: unknown): v is SettingsAnchor {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(SETTINGS_ANCHORS, v);
}

export type MapSetupEntryId =
  | 'description'
  | 'repository'
  | 'fleet'
  | 'trusted-people'
  | 'versions'
  | 'estimates'
  | 'fleet-auto-check'
  | 'deploy-probe'
  | 'slack-channel'
  | 'slack-approvals';

export type PersonSetupEntryId = 'slack-link' | 'slack-digest' | 'daily-mail' | 'answerer-name' | 'muted-maps';

export interface SetupEntry<Id extends string = MapSetupEntryId | PersonSetupEntryId> {
  id: Id;
  scope: SetupScope;
  label: string;
  /** One line: what it is for. */
  why: string;
  on: boolean;
  /** One line: what is set, or what is missing. */
  detail: string;
  /** The Settings panel to open; null = not set in Settings (the tools / other views). */
  settingsAnchor: SettingsAnchor | null;
}

/** GET /api/maps/:id/setup — the `setup_status` tool's map half. */
export interface MapSetupView {
  mapId: string;
  mapName: string;
  entries: SetupEntry<MapSetupEntryId>[];
}

/** GET /api/me/setup — the `setup_status` tool's person half. */
export interface PersonSetupView {
  entries: SetupEntry<PersonSetupEntryId>[];
}

/** A Slack channel subscription of the map (webhooks with `slackChannel`). */
export interface SetupSlackChannel {
  channel: string;
  /** Empty = every event except the opt-in ones (`ticket.proposed`). */
  events: readonly WebhookEvent[];
  active: boolean;
}

export interface MapSetupInput {
  map: Pick<
    MindMap,
    | 'description' | 'rootNodeId' | 'fleetId' | 'maxActiveClaims' | 'forgeKind' | 'forgeProblem'
    | 'githubRepoOwner' | 'githubRepoName' | 'dispatchGate' | 'deployProbe' | 'statusWorkflow'
  > & { fleetName?: string | null };
  /** The map's fleet; null = none (or not found). */
  fleet: { name: string; autoCheckBlockers: boolean } | null;
  /** The map's trust policy (saved or default). */
  trust: { trustedUserIds: readonly string[]; isDefault: boolean };
  versions: ReadonlyArray<Pick<Version, 'id' | 'name' | 'status'>>;
  nodes: ReadonlyArray<Pick<Node, 'id' | 'parentId' | 'status' | 'effortEstimate'>>;
  slackChannels: readonly SetupSlackChannel[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Most" open leaves estimated: more than half. */
const ESTIMATED_SHARE = 0.5;

export function mapSetupCatalogue(input: MapSetupInput): SetupEntry<MapSetupEntryId>[] {
  const { map, fleet, trust, versions, nodes, slackChannels } = input;
  const steps = projectSetup({ ...map, setupCompletedAt: null }, nodes);
  const step = (id: 'describe' | 'repo') => steps.steps.find((s) => s.id === id)!;

  // Fleet: connected and allowed to take tickets.
  const running = !!map.fleetId && map.maxActiveClaims > 0;
  const fleetName = fleet?.name ?? map.fleetName ?? null;

  // Versions: an active one, and the dispatch gate fences the queue to a version.
  const active = versions.filter((v) => v.status === 'active');
  const gated = gateVersionIds(map.dispatchGate ?? []);
  const gatedActive = active.filter((v) => gated.includes(v.id));

  // Estimates: open leaves (not the root, no children, not done) with an estimate.
  const isDone = buildIsDonePredicate(map.statusWorkflow ?? []);
  const parents = new Set(nodes.map((n) => n.parentId).filter((p): p is string => p !== null));
  const openLeaves = nodes.filter(
    (n) => n.parentId !== null && !parents.has(n.id) && !isDone(n.status) && n.status !== 'cancelled',
  );
  const estimated = openLeaves.filter((n) => n.effortEstimate !== null).length;

  const probe = map.deployProbe ?? null;
  const channels = slackChannels.filter((c) => c.active);
  const approvalChannels = channels.filter((c) => c.events.includes('ticket.proposed'));

  const entry = (e: Omit<SetupEntry<MapSetupEntryId>, 'scope'>): SetupEntry<MapSetupEntryId> => ({ ...e, scope: 'map' });

  return [
    entry({
      id: 'description',
      label: 'Description',
      why: 'Agents and new people read it first: what it is, who it is for, what done looks like.',
      on: step('describe').done,
      detail: step('describe').detail,
      settingsAnchor: null,
    }),
    entry({
      id: 'repository',
      label: 'Repository',
      why: 'Agents write code there; issues and pull requests sync with the map.',
      on: step('repo').done,
      detail: step('repo').detail,
      settingsAnchor: 'repository',
    }),
    entry({
      id: 'fleet',
      label: 'Fleet',
      why: 'Worker agents take ready tickets on their own.',
      on: running,
      detail: !map.fleetId
        ? 'No fleet connected: people do the work.'
        : running
          ? `${fleetName ? `Fleet "${fleetName}"` : 'A fleet'} takes up to ${plural(map.maxActiveClaims, 'ticket')} at a time.`
          : `${fleetName ? `Fleet "${fleetName}"` : 'A fleet'} is connected but on hold (claim cap 0).`,
      settingsAnchor: 'fleet',
    }),
    entry({
      id: 'trusted-people',
      label: 'Trusted people',
      why: 'Work they report runs without an approval; everyone else waits for one.',
      on: trust.trustedUserIds.length > 0,
      detail: trust.trustedUserIds.length > 0
        ? `${plural(trust.trustedUserIds.length, 'person', 'people')} trusted${trust.isDefault ? ' (the default: the map\'s creator)' : ''}.`
        : 'Nobody is on the trust list: every ticket waits for an approval.',
      settingsAnchor: 'trust-policy',
    }),
    entry({
      id: 'versions',
      label: 'Versions and the active-version gate',
      why: 'The queue hands out only the release you are working on.',
      on: gatedActive.length > 0,
      detail: versions.length === 0
        ? 'No versions yet.'
        : active.length === 0
          ? `${plural(versions.length, 'version')}, none active.`
          : gatedActive.length > 0
            ? `Active ${gatedActive.map((v) => `"${v.name}"`).join(', ')}; the dispatch gate fences the queue to it.`
            : `Active ${active.map((v) => `"${v.name}"`).join(', ')}, but the dispatch gate does not name it: the queue hands out every version.`,
      settingsAnchor: null,
    }),
    entry({
      id: 'estimates',
      label: 'Estimates',
      why: 'Rollups, the schedule and the finish date are only as good as the estimates on open leaves.',
      on: openLeaves.length === 0 || estimated / openLeaves.length > ESTIMATED_SHARE,
      detail: openLeaves.length === 0
        ? 'No open leaves.'
        : `${estimated} of ${plural(openLeaves.length, 'open leaf', 'open leaves')} estimated.`,
      settingsAnchor: null,
    }),
    entry({
      id: 'fleet-auto-check',
      label: 'Fleet auto-check',
      why: 'Blockers that sit for a while go to the fleet once, without a click ("Fleet can fix it").',
      on: !!map.fleetId && !!fleet?.autoCheckBlockers,
      detail: !map.fleetId
        ? 'No fleet connected.'
        : fleet?.autoCheckBlockers
          ? `On for fleet "${fleet.name}".`
          : `Off for fleet "${fleet?.name ?? fleetName ?? 'unknown'}" (Fleet view).`,
      settingsAnchor: null,
    }),
    entry({
      id: 'deploy-probe',
      label: 'Deploy probe',
      why: 'Shows what is merged but not live, and asks for a deploy when it lags.',
      on: probe !== null,
      detail: probe === null
        ? 'Not set: how is this project deployed? A URL that returns the deployed commit, or "not deployed".'
        : probe === 'none'
          ? 'Not deployed anywhere.'
          : `Reads ${probe}.`,
      settingsAnchor: 'deploy-probe',
    }),
    entry({
      id: 'slack-channel',
      label: 'Slack channel',
      why: "The map's activity is posted to a team channel.",
      on: channels.length > 0,
      detail: channels.length > 0
        ? `Posts to ${channels.map((c) => c.channel).join(', ')}.`
        : 'No Slack channel connected.',
      settingsAnchor: 'slack-channels',
    }),
    entry({
      id: 'slack-approvals',
      label: 'Approvals in the channel',
      why: 'Tickets waiting for approval show in the channel with Approve / Reject.',
      on: approvalChannels.length > 0,
      detail: approvalChannels.length > 0
        ? `${approvalChannels.map((c) => c.channel).join(', ')} hears ticket.proposed.`
        : channels.length > 0
          ? 'No channel hears ticket.proposed (it is opt-in).'
          : 'Needs a Slack channel first.',
      settingsAnchor: 'slack-channels',
    }),
  ];
}

export interface PersonSetupInput {
  slack: SlackSettings;
  /** The daily mail switch. */
  digestMail: boolean;
  answerer: AnswererSetting;
  /** Names of the maps the person can see, to name the muted ones. */
  mapNames: Readonly<Record<string, string>>;
}

export function personSetupCatalogue(input: PersonSetupInput): SetupEntry<PersonSetupEntryId>[] {
  const { slack, digestMail, answerer, mapNames } = input;
  const link = slack.link;
  const verified = !!link?.verifiedAt;
  const noSlack = 'Slack is not set up on this server.';
  const needsLink = 'Needs a verified Slack link first.';
  const muted = link?.mutedMapIds ?? [];

  const entry = (e: Omit<SetupEntry<PersonSetupEntryId>, 'scope'>): SetupEntry<PersonSetupEntryId> => ({ ...e, scope: 'person' });

  return [
    entry({
      id: 'slack-link',
      label: 'Slack link',
      why: 'Questions for you and tickets you may approve arrive as Slack DMs.',
      on: verified,
      detail: !slack.configured
        ? noSlack
        : verified
          ? `Linked to ${link!.slackUserId}.`
          : link
            ? `Code sent to ${link.slackUserId}, not entered yet.`
            : 'Not linked.',
      settingsAnchor: 'slack',
    }),
    entry({
      id: 'slack-digest',
      label: 'Daily digest in Slack',
      why: 'The morning digest as one DM, besides or instead of the mail.',
      on: verified && !!link?.digest,
      detail: !slack.configured ? noSlack : !verified ? needsLink : link!.digest ? 'On.' : 'Off.',
      settingsAnchor: 'slack',
    }),
    entry({
      id: 'daily-mail',
      label: 'Daily mail',
      why: 'One mail each morning with the questions waiting on you.',
      on: digestMail,
      detail: digestMail ? 'On.' : 'Off.',
      settingsAnchor: 'daily-mail',
    }),
    entry({
      id: 'answerer-name',
      label: 'Answerer name',
      why: 'The name your questions are filed under on the Questions card.',
      on: answerer.answererName !== null,
      detail: answerer.answererName !== null
        ? `Set: "${answerer.answererName}".`
        : `Not set: your questions go under your first name, "${answerer.effective}".`,
      settingsAnchor: null,
    }),
    entry({
      id: 'muted-maps',
      label: 'Muted maps',
      why: "A map you follow elsewhere doesn't DM you.",
      on: verified && muted.length > 0,
      detail: !slack.configured
        ? noSlack
        : !verified
          ? needsLink
          : muted.length > 0
            ? `Muted: ${muted.map((id) => mapNames[id] ?? id).join(', ')}.`
            : "None muted: every map's items DM you.",
      settingsAnchor: 'slack',
    }),
  ];
}
