/**
 * list_suggestions / dismiss_suggestion — setup suggestions (#723): a
 * setting nudged only when real data showed it would have helped ("3
 * questions waited over a day. Get them in Slack?"). Always the caller's
 * own. Each open one names the tool that sets it up; nothing here changes
 * a setting — the agent (or the person on the Fleet tab) decides.
 */
import { z } from 'zod';
import { SUGGESTION_DISMISSALS } from '@mindblown/core';
import type { SuggestionAction, SuggestionView } from '@mindblown/core';
import { defineTool } from '../spec.js';

/** The tool call that does what "Set it up" does. */
function how(a: SuggestionAction, mapId: string): string {
  switch (a.kind) {
    case 'open-settings':
      return a.anchor === 'slack'
        ? 'slack_dm(slackUserId), then slack_dm(code) — the person\'s own Slack member ID.'
        : a.anchor === 'deploy-probe'
          ? `update_map(${mapId}, deployProbe: "<URL that returns the deployed commit>" or "none").`
          : `Settings: ${a.href}`;
    case 'mark-deployed':
      return `mark_deployed(${mapId}) — asks every waiting reporter on their issue: only once the work is really live.`;
    case 'none':
      return 'Nothing to set up: a notice.';
    case 'slack-approvals':
      return `update_webhook(${mapId}, ${a.webhookId}, events: … + "ticket.proposed") — channel ${a.channel}.`;
    case 'unpark':
      return a.holderIds.map((id) => `update_node(${mapId}, ${id}, parked: false)`).join('; ') + ' — releases the whole branch to the fleet: ask first.';
    case 'estimate-drafts':
      return `update_map(${mapId}, aiEstimateDrafts: true).`;
  }
}

function render(s: SuggestionView): string {
  return [
    `- [${s.mapName}] ${s.message}`,
    `  key: ${s.key} · for: ${s.audience === 'admin' ? 'map admins' : 'you'}`,
    `  Set it up: ${how(s.action, s.mapId)}`,
  ].join('\n');
}

export const listSuggestionsTool = defineTool({
  name: 'list_suggestions',
  description:
    'Setup suggestions for you: a setting MindBlown nudges only when real data showed it would have helped — questions that waited a day without a Slack link, merged work undeployed without a deploy probe, finished outside tickets waiting for Mark deployed, approvals waiting while the team channel does not hear ticket.proposed, a blocker question stuck on a parked branch, forecasts read while most open tickets have no estimate. Each says what the data showed and the tool that sets it up. Nothing changes by itself. Without mapId: every map. Dismiss with dismiss_suggestion (not-now = 7 days, never = for good).',
  schema: {
    mapId: z.string().optional().describe('The map ID. Omit for every map.'),
  },
  handler: async (backend, { mapId }) => {
    const { items } = await backend.listSuggestions(mapId);
    if (items.length === 0) return mapId ? 'No open setup suggestions on this map.' : 'No open setup suggestions.';
    return [`${items.length} open setup ${items.length === 1 ? 'suggestion' : 'suggestions'}:`, ...items.map(render)].join('\n');
  },
});

export const dismissSuggestionTool = defineTool({
  name: 'dismiss_suggestion',
  description:
    "Dismiss one of your setup suggestions (list_suggestions): not-now hides it for 7 days — it comes back only if the data still shows the setting would help; never hides it for good. Only the caller's own.",
  schema: {
    mapId: z.string().describe('The map ID'),
    key: z.string().describe('The suggestion key from list_suggestions (e.g. "slack-link", "parked-question:<nodeId>")'),
    choice: z.enum(SUGGESTION_DISMISSALS as unknown as ['not-now', 'never']).describe('not-now (7 days) or never'),
  },
  handler: async (backend, { mapId, key, choice }) => {
    const r = await backend.dismissSuggestion(mapId, key, choice);
    return r.choice === 'never' ? `Suggestion ${key} dismissed for good.` : `Suggestion ${key} hidden until ${r.until}.`;
  },
});

export const suggestionTools = [listSuggestionsTool, dismissSuggestionTool];
