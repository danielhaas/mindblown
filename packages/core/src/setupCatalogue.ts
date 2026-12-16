/**
 * Setup catalogue: every capability a map (or a person) can switch on, with
 * the rule that makes it count as on, read from the state as it is.
 *
 * The setup checklist (setup.ts, `projectSetup`) walks a new project to its
 * first run and then ends. The catalogue keeps going: it lists what a
 * running project or a person could still turn on, and where in Settings
 * that is (`settingsAnchor`; `href` = the deep link, `?map=<id>&settings=
 * <anchor>` for a map entry). Settings act on the open map, so a map entry
 * is always about one named map. Each entry is on, off, or unavailable
 * (something else has to come first — `unavailableReason`), and says how a
 * person switches it on (`how`, a click path).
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
import type { TrustDispatch } from './trust.js';
import type { DocDriftRun } from './docDrift.js';
import type { ClaudeRefusalView } from './claudeRefusal.js';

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
  'ai-policy': 'map',
  'weekly-mail': 'map',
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
  | 'slack-approvals'
  | 'doc-drift-sweep'
  | 'docs-fill';

export type PersonSetupEntryId = 'slack-link' | 'slack-digest' | 'daily-mail' | 'answerer-name' | 'muted-maps';

/**
 * `unavailable` = it cannot be switched on here yet, whatever anyone
 * clicks on this entry: Slack without a bot token on the server, fleet
 * auto-check without a fleet, estimates without an open leaf. The reason
 * says what has to come first.
 */
export type SetupState = 'on' | 'off' | 'unavailable';

export interface SetupEntry<Id extends string = MapSetupEntryId | PersonSetupEntryId> {
  id: Id;
  scope: SetupScope;
  label: string;
  /** One line: what it is for. */
  why: string;
  state: SetupState;
  /** Set exactly when `state` is `unavailable`: what has to come first. */
  unavailableReason: string | null;
  /** One line: what is set, or what is missing. */
  detail: string;
  /** For a person: the click path that switches it on. */
  how: string;
  /** The Settings panel to open; null = not set in Settings (the tools / other views). */
  settingsAnchor: SettingsAnchor | null;
  /**
   * The deep link, relative to the app: `/?map=<mapId>&settings=<anchor>`
   * for a map entry (Settings act on that map), `/?settings=<anchor>` for a
   * person's. Null without a Settings panel.
   */
  href: string | null;
}

/**
 * The deep link into a Settings panel: `/?map=<id>&settings=<anchor>` for a
 * map's panel, `/?settings=<anchor>` for a person's (the map is ignored).
 */
export function settingsHref(anchor: SettingsAnchor, mapId: string | null): string {
  const params = new URLSearchParams();
  if (mapId && SETTINGS_ANCHORS[anchor] === 'map') params.set('map', mapId);
  params.set('settings', anchor);
  return `/?${params.toString()}`;
}

/** GET /api/maps/:id/setup — the `setup_status` tool's map half. */
export interface MapSetupView {
  mapId: string;
  mapName: string;
  entries: SetupEntry<MapSetupEntryId>[];
  /** Claude refusals that keep coming back while the local model stands in (server ai/providers/fallback.ts). */
  claudeRefusals?: ClaudeRefusalView[];
}

/** GET /api/me/setup — the `setup_status` tool's person half. */
export interface PersonSetupView {
  entries: SetupEntry<PersonSetupEntryId>[];
  /** Claude refusals that keep coming back while the local model stands in (server ai/providers/fallback.ts). */
  claudeRefusals?: ClaudeRefusalView[];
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
    | 'id' | 'description' | 'rootNodeId' | 'fleetId' | 'maxActiveClaims' | 'forgeKind' | 'forgeProblem'
    | 'githubRepoOwner' | 'githubRepoName' | 'dispatchGate' | 'deployProbe' | 'statusWorkflow'
    | 'aiPolicy' | 'docDriftSweep' | 'docsFill'
  > & { fleetName?: string | null; archivedAt?: string | null };
  /** The map's newest doc-drift run; null/absent = none yet. */
  lastDocDrift?: Pick<DocDriftRun, 'ranAt' | 'docs' | 'error'> | null;
  /** A docs fill ticket (Showcase 16) was ever put on the map. */
  docsFillStarted?: boolean;
  /** The map's fleet; null = none (or not found). `maxActiveClaims` = the fleet's own cap. */
  fleet: { name: string; autoCheckBlockers: boolean; maxActiveClaims?: number } | null;
  /** The map's trust policy (saved or default). */
  trust: {
    trustedUserIds: readonly string[];
    trustedForgeLogins?: readonly string[];
    /** The untrusted levels' dispatch knob: does their work wait for an approval? */
    levels?: { known: { dispatch: TrustDispatch }; external: { dispatch: TrustDispatch } };
    isDefault: boolean;
  };
  versions: ReadonlyArray<Pick<Version, 'id' | 'name' | 'status'>>;
  nodes: ReadonlyArray<Pick<Node, 'id' | 'parentId' | 'status' | 'effortEstimate'>>;
  slackChannels: readonly SetupSlackChannel[];
  /** Slack is set up on this server (a bot token). */
  slackConfigured: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Most" open leaves estimated: more than half. */
const ESTIMATED_SHARE = 0.5;

const NO_SLACK = 'Slack is not set up on this server (no bot token): the server admin connects the Slack app first.';

type EntryFields<Id extends string> = Omit<SetupEntry<Id>, 'scope' | 'state' | 'unavailableReason' | 'href'> & {
  on: boolean;
  /** Non-null = unavailable, with this reason. */
  unavailable?: string | null;
};

function makeEntry<Id extends string>(scope: SetupScope, mapId: string | null, e: EntryFields<Id>): SetupEntry<Id> {
  const { on, unavailable, ...rest } = e;
  const state: SetupState = unavailable ? 'unavailable' : on ? 'on' : 'off';
  return {
    ...rest,
    scope,
    state,
    unavailableReason: state === 'unavailable' ? unavailable! : null,
    href: e.settingsAnchor ? settingsHref(e.settingsAnchor, mapId) : null,
  };
}

export function mapSetupCatalogue(input: MapSetupInput): SetupEntry<MapSetupEntryId>[] {
  const { map, fleet, trust, versions, nodes, slackChannels, slackConfigured } = input;
  const steps = projectSetup({ ...map, setupCompletedAt: null }, nodes);
  const step = (id: 'describe' | 'repo') => steps.steps.find((s) => s.id === id)!;

  // Fleet: connected, and both the map's and the fleet's own cap let it take tickets, on a live map.
  const fleetCap = fleet?.maxActiveClaims ?? null;
  const archived = !!map.archivedAt;
  const running = !!map.fleetId && map.maxActiveClaims > 0 && fleetCap !== 0 && !archived;
  const fleetName = fleet?.name ?? map.fleetName ?? null;
  const fleetLabel = fleetName ? `Fleet "${fleetName}"` : 'A fleet';

  // Trust: people and forge logins; untrusted work waits only where a level asks for an approval.
  const trustedCount = trust.trustedUserIds.length + (trust.trustedForgeLogins?.length ?? 0);
  const approvalAsked = !trust.levels || trust.levels.known.dispatch === 'approval' || trust.levels.external.dispatch === 'approval';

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

  const hasRepo = !!map.githubRepoOwner && !!map.githubRepoName;
  const lastDocDrift = input.lastDocDrift ?? null;

  const entry = (e: EntryFields<MapSetupEntryId>) => makeEntry<MapSetupEntryId>('map', map.id, e);

  return [
    entry({
      id: 'description',
      label: 'Description',
      why: 'Agents and new people read it first: what it is, who it is for, what done looks like.',
      on: step('describe').done,
      detail: step('describe').detail,
      how: 'The "Set up this project" card on the map → Continue → Project; once that card is closed, from an MCP client connected to MindBlown (Settings → Connect to Claude Code).',
      settingsAnchor: null,
    }),
    entry({
      id: 'repository',
      label: 'Repository',
      why: 'Agents write code there; issues and pull requests sync with the map.',
      on: step('repo').done,
      detail: step('repo').detail,
      how: 'Settings → GitHub (or Gitea): connect, then pick the repository for this map.',
      settingsAnchor: 'repository',
    }),
    entry({
      id: 'fleet',
      label: 'Fleet',
      why: 'Worker agents take ready tickets on their own.',
      on: running,
      detail: !map.fleetId
        ? 'No fleet connected: people do the work.'
        : archived
          ? `${fleetLabel} is connected, but the map is archived: nothing is handed out.`
          : map.maxActiveClaims <= 0
            ? `${fleetLabel} is connected but on hold (claim cap 0).`
            : fleetCap === 0
              ? `${fleetLabel} is connected, but the fleet itself is on hold (its cap is 0).`
              : `${fleetLabel} takes up to ${plural(map.maxActiveClaims, 'ticket')} at a time.`,
      how: 'Settings → Fleet: connect a fleet and let it take at least 1 ticket at a time. A fleet on hold is resumed by its owner on the Fleet tab.',
      settingsAnchor: 'fleet',
    }),
    entry({
      id: 'trusted-people',
      label: 'Trusted people',
      why: approvalAsked
        ? 'Work they report runs without an approval; everyone else waits for one.'
        : 'Work they report runs and merges automatically; for everyone else the trust policy decides.',
      on: trustedCount > 0,
      detail: trustedCount > 0
        ? `${plural(trustedCount, 'person or login', 'people or logins')} trusted${trust.isDefault ? " (the default: the map's creator and the repository's login)" : ''}.`
        : approvalAsked
          ? 'Nobody is on the trust list: every ticket waits for an approval.'
          : 'Nobody is on the trust list; the policy runs untrusted work without an approval anyway.',
      how: 'Settings → Who may run the fleet: add people or forge logins to the trust list.',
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
      how: 'Releases tab: create a version and make it active; then Fleet tab → dispatch gate: add that version.',
      settingsAnchor: null,
    }),
    entry({
      id: 'estimates',
      label: 'Estimates',
      why: 'Rollups, the schedule and the finish date are only as good as the estimates on open leaves.',
      on: openLeaves.length > 0 && estimated / openLeaves.length > ESTIMATED_SHARE,
      unavailable: openLeaves.length === 0 ? 'No open leaves to estimate yet: add the work to the map first.' : null,
      detail: openLeaves.length === 0
        ? 'No open leaves.'
        : `${estimated} of ${plural(openLeaves.length, 'open leaf', 'open leaves')} estimated.`,
      how: 'Select an open leaf and set its estimate in the side panel, or ask the AI chat to estimate the open leaves.',
      settingsAnchor: null,
    }),
    entry({
      id: 'fleet-auto-check',
      label: 'Fleet auto-check',
      why: 'Blockers that sit for a while go to the fleet once, without a click ("Fleet can fix it").',
      on: !!map.fleetId && !!fleet?.autoCheckBlockers,
      unavailable: !map.fleetId ? 'Needs a fleet connected to the map first (Settings → Fleet).' : null,
      detail: !map.fleetId
        ? 'No fleet connected.'
        : fleet?.autoCheckBlockers
          ? `On for fleet "${fleet.name}".`
          : `Off for fleet "${fleet?.name ?? fleetName ?? 'unknown'}".`,
      how: "Fleet tab → the fleet's card: tick Auto-check blockers (the fleet's owner).",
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
      how: 'Settings → Deploy probe: enter the URL that returns the deployed commit, or choose "not deployed".',
      settingsAnchor: 'deploy-probe',
    }),
    entry({
      id: 'slack-channel',
      label: 'Slack channel',
      why: "The map's activity is posted to a team channel.",
      on: channels.length > 0,
      unavailable: slackConfigured ? null : NO_SLACK,
      detail: channels.length > 0
        ? `Posts to ${channels.map((c) => c.channel).join(', ')}.`
        : 'No Slack channel connected.',
      how: 'Invite the MindBlown bot to the channel in Slack, then Settings → Slack channels: add the channel.',
      settingsAnchor: 'slack-channels',
    }),
    entry({
      id: 'slack-approvals',
      label: 'Approvals in the channel',
      why: 'Tickets waiting for approval show in the channel with Approve / Reject.',
      on: approvalChannels.length > 0,
      unavailable: slackConfigured ? null : NO_SLACK,
      detail: approvalChannels.length > 0
        ? `${approvalChannels.map((c) => c.channel).join(', ')} hears ticket.proposed.`
        : channels.length > 0
          ? 'No channel hears ticket.proposed (it is opt-in).'
          : 'Needs a Slack channel first.',
      how: 'Settings → Slack channels: on the channel, tick the ticket.proposed event.',
      settingsAnchor: 'slack-channels',
    }),
    entry({
      id: 'doc-drift-sweep',
      label: 'Doc-drift sweep',
      why: "Once a week the map's AI checks the repo's markdown docs against the code and files a ticket per stale doc.",
      on: !!map.docDriftSweep && hasRepo && map.aiPolicy !== 'none',
      unavailable: !hasRepo
        ? 'Needs a repository connected to the map first (Settings → GitHub or Gitea).'
        : map.aiPolicy === 'none'
          ? "The map's AI policy is No AI: the sweep needs a model to read the docs."
          : null,
      detail: !map.docDriftSweep
        ? 'Off: nobody checks the docs against the code.'
        : !lastDocDrift
          ? 'On; no run yet.'
          : lastDocDrift.error
            ? `On; the last run (${lastDocDrift.ranAt.slice(0, 10)}) failed: ${lastDocDrift.error}`
            : `On; the last run (${lastDocDrift.ranAt.slice(0, 10)}) checked ${plural(lastDocDrift.docs.filter((d) => d.outcome === 'clean' || d.outcome === 'stale').length, 'doc')}, ${plural(lastDocDrift.docs.filter((d) => d.outcome === 'stale').length, 'stale one')}.`,
      how: 'Settings → AI policy for this map: tick Doc-drift sweep.',
      settingsAnchor: 'ai-policy',
    }),
    entry({
      id: 'docs-fill',
      label: 'Fill the docs',
      why: "The fleet writes the reference pages the repo's docs are missing (architecture, API, data model, run and test, glossary) from the code; they merge on their own when the second check passes.",
      on: !!input.docsFillStarted || (!!map.docsFill && hasRepo && !!map.fleetId),
      unavailable: !hasRepo
        ? 'Needs a repository connected to the map first (Settings → GitHub or Gitea).'
        : !map.fleetId
          ? 'Needs a fleet working the map: the fleet writes the pages in its checkout.'
          : null,
      detail: input.docsFillStarted
        ? 'A docs fill ran: its pages are in the Showcase review.'
        : map.docsFill
          ? 'On: the first showcase draft fills the docs too.'
          : 'Off: nobody filled the docs yet — "Fill the docs" starts one.',
      how: 'Settings → AI policy for this map: "Fill the docs" (once), or tick "Fill the docs with the first showcase draft".',
      settingsAnchor: 'ai-policy',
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
  const noSlack = slack.configured ? null : NO_SLACK;
  const needsLink = 'Needs a verified Slack link first.';
  const muted = link?.mutedMapIds ?? [];

  const entry = (e: EntryFields<PersonSetupEntryId>) => makeEntry<PersonSetupEntryId>('person', null, e);

  return [
    entry({
      id: 'slack-link',
      label: 'Slack link',
      why: 'Questions for you and tickets you may approve arrive as Slack DMs.',
      on: verified,
      unavailable: noSlack,
      detail: !slack.configured
        ? 'Slack is not set up on this server.'
        : verified
          ? `Linked to ${link!.slackUserId}.`
          : link
            ? `Code sent to ${link.slackUserId}, not entered yet.`
            : 'Not linked.',
      how: 'Settings → Slack: enter your Slack member ID, then the code the bot sends you.',
      settingsAnchor: 'slack',
    }),
    entry({
      id: 'slack-digest',
      label: 'Daily digest in Slack',
      why: 'The morning digest as one DM, besides or instead of the mail.',
      on: verified && !!link?.digest,
      unavailable: noSlack,
      detail: !slack.configured ? 'Slack is not set up on this server.' : !verified ? needsLink : link!.digest ? 'On.' : 'Off.',
      how: 'Settings → Slack: tick the daily digest (after linking Slack).',
      settingsAnchor: 'slack',
    }),
    entry({
      id: 'daily-mail',
      label: 'Daily mail',
      why: 'One mail each morning with the questions waiting on you.',
      on: digestMail,
      detail: digestMail ? 'On.' : 'Off.',
      how: 'Settings → Daily mail: switch it on.',
      settingsAnchor: 'daily-mail',
    }),
    entry({
      id: 'answerer-name',
      label: 'Answerer name',
      why: 'The name your questions are filed under on the Questions card.',
      on: answerer.answererName !== null,
      detail: answerer.answererName !== null
        ? `Set: "${answerer.answererName}".`
        : 'Not set: your questions are filed under your first name.',
      how: 'Not in Settings yet: ask an MCP client connected to MindBlown (Settings → Connect to Claude Code) to set your answerer name.',
      settingsAnchor: null,
    }),
    entry({
      id: 'muted-maps',
      label: 'Muted maps',
      why: "A map you follow elsewhere doesn't DM you.",
      on: verified && muted.length > 0,
      unavailable: noSlack,
      detail: !slack.configured
        ? 'Slack is not set up on this server.'
        : !verified
          ? needsLink
          : muted.length > 0
            ? `Muted: ${muted.map((id) => mapNames[id] ?? id).join(', ')}.`
            : "None muted: every map's items DM you.",
      how: 'Settings → Slack: mute the maps you follow elsewhere (after linking Slack).',
      settingsAnchor: 'slack',
    }),
  ];
}
