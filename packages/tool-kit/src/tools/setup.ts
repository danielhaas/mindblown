/**
 * setup_status — the setup catalogue (core setupCatalogue.ts): every
 * capability of a map and of the caller, on or off by its "counts as on"
 * rule, read from the real state, with the tool that switches it on and the
 * Settings deep link (`?settings=<anchor>`). Unlike project_setup_status it
 * does not end once the project runs.
 */
import { z } from 'zod';
import type { MapSetupEntryId, PersonSetupEntryId, SetupEntry } from '@mindblown/core';
import { defineTool } from '../spec.js';

/** How an agent switches an entry on, when it can. */
const HOW: Record<MapSetupEntryId | PersonSetupEntryId, string> = {
  description: 'update_map(description).',
  repository: 'connect_forge_repo (or connect_github_repo); create_forge_repo for a new one.',
  fleet: 'list_fleets, then update_map(fleetId, maxActiveClaims ≥ 1).',
  'trusted-people': 'update_map(trustPolicy) — map admins.',
  versions: 'Make a version active in the Releases view, then update_map(dispatchGate: ["version:<versionId>"]).',
  estimates: 'bulk_set_estimate, or update_node(effortEstimate) on the open leaves.',
  'fleet-auto-check': 'update_fleet(autoCheckBlockers: true).',
  'deploy-probe': 'update_map(deployProbe: "<URL that returns the deployed commit>" or "none").',
  'slack-channel': 'create_webhook(slackChannel: "C…").',
  'slack-approvals': 'create_webhook / update_webhook with events that include "ticket.proposed".',
  'slack-link': 'slack_dm(slackUserId), then slack_dm(code).',
  'slack-digest': 'slack_dm(digest: true).',
  'daily-mail': 'The person turns it on in Settings.',
  'answerer-name': 'answerer_name(name).',
  'muted-maps': 'slack_dm(mute: "<mapId>").',
};

function renderEntries(entries: SetupEntry[]): string[] {
  return entries.map((e) => {
    const lines = [`- [${e.on ? 'x' : ' '}] ${e.label} — ${e.detail}`];
    if (!e.on) {
      lines.push(`  Why: ${e.why}`);
      lines.push(`  How: ${HOW[e.id]}${e.settingsAnchor ? ` Settings: ?settings=${e.settingsAnchor}` : ''}`);
    }
    return lines.join('\n');
  });
}

const count = (entries: SetupEntry[]) => `${entries.filter((e) => e.on).length}/${entries.length} on`;

export const setupStatusTool = defineTool({
  name: 'setup_status',
  description:
    "The setup catalogue: every capability MindBlown offers, each on or off by its rule, read from the real state — for a map (description, repository, fleet, trusted people, versions + active-version gate, estimates, fleet auto-check, deploy probe, Slack channel, approvals in the channel; needs admin on the map) and for you (Slack link, daily digest in Slack, daily mail, answerer name, muted maps). Each open one says why it matters, the tool that switches it on, and the Settings deep link (?settings=<anchor>, opens Settings for that map scrolled to the panel). Without mapId: only your own. Use it to find what a project or a person has not set up yet — project_setup_status is the first-run checklist, this keeps going.",
  schema: {
    mapId: z.string().optional().describe('The map ID. Omit for your personal settings only.'),
  },
  handler: async (backend, { mapId }) => {
    const out: string[] = [];
    if (mapId) {
      const m = await backend.getMapSetup(mapId);
      out.push(`Map "${m.mapName}" (Settings act on this map): ${count(m.entries)}.`, ...renderEntries(m.entries), '');
    }
    const p = await backend.getPersonSetup();
    out.push(`You: ${count(p.entries)}.`, ...renderEntries(p.entries));
    return out.join('\n');
  },
});

export const setupTools = [setupStatusTool];
