/**
 * setup_status — the setup catalogue (core setupCatalogue.ts): every
 * capability of a map and of the caller, on, off or not available yet by its
 * rule, read from the real state, with how a person switches it on (a click
 * path — the chat has few tools, so no tool names) and the Settings deep
 * link (`href`: `/?map=<id>&settings=<anchor>` for a map's panel). Unlike
 * project_setup_status it does not end once the project runs.
 *
 * Each half is read on its own: a fleet user reads the map half without a
 * person half, a member who is not a map admin their own half — the output
 * names the half that could not be read and why.
 *
 * A Claude refusal that keeps coming back (the server runs on its local
 * model meanwhile) leads the output, whichever half carried it.
 */
import { z } from 'zod';
import { claudeRefusalLine } from '@mindblown/core';
import type { ClaudeRefusalView, SetupEntry } from '@mindblown/core';
import { defineTool } from '../spec.js';

const MARK = { on: 'x', off: ' ', unavailable: '-' } as const;

function renderEntries(entries: SetupEntry[]): string[] {
  return entries.map((e) => {
    const lines = [`- [${MARK[e.state]}] ${e.label} — ${e.detail}`];
    if (e.state === 'unavailable') {
      lines.push(`  Not available yet: ${e.unavailableReason}`);
    } else if (e.state === 'off') {
      lines.push(`  Why: ${e.why}`);
      lines.push(`  How: ${e.how}${e.href ? ` Link: ${e.href}` : ''}`);
    }
    return lines.join('\n');
  });
}

const count = (entries: SetupEntry[]) => {
  const unavailable = entries.filter((e) => e.state === 'unavailable').length;
  return `${entries.filter((e) => e.state === 'on').length}/${entries.length} on${unavailable ? `, ${unavailable} not available yet` : ''}`;
};

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const setupStatusTool = defineTool({
  name: 'setup_status',
  description:
    "The setup catalogue: every capability MindBlown offers, each on, off or not available yet (with the reason) by its rule, read from the real state — for a map (description, repository, fleet, trusted people, versions + active-version gate, estimates, fleet auto-check, deploy probe, Slack channel, approvals in the channel; needs admin on the map) and for you (Slack link, daily digest in Slack, daily mail, answerer name, muted maps). Each open one says why it matters, how a person switches it on (the click path) and the deep link (/?map=<mapId>&settings=<anchor> for a map's Settings panel, /?settings=<anchor> for yours — prefix the app's URL). Without mapId: only your own. With a mapId, each half you may read is returned; one you may not is named with the reason. A Claude refusal that keeps coming back (credit, API key, access — the AI runs on the local model meanwhile) is listed first. Use it to find what a project or a person has not set up yet — project_setup_status is the first-run checklist, this keeps going.",
  schema: {
    mapId: z.string().optional().describe('The map ID. Omit for your personal settings only.'),
  },
  handler: async (backend, { mapId }) => {
    const out: string[] = [];
    let failures = 0;
    let refusals: ClaudeRefusalView[] | undefined;
    if (mapId) {
      try {
        const m = await backend.getMapSetup(mapId);
        refusals = m.claudeRefusals;
        out.push(`Map "${m.mapName}" (Settings act on this map): ${count(m.entries)}.`, ...renderEntries(m.entries), '');
      } catch (e) {
        failures++;
        out.push(`Map ${mapId}: not readable — ${why(e)} (the map part needs admin on the map; a map admin has to change it).`, '');
      }
    }
    try {
      const p = await backend.getPersonSetup();
      refusals ??= p.claudeRefusals;
      out.push(`You: ${count(p.entries)}.`, ...renderEntries(p.entries));
    } catch (e) {
      failures++;
      out.push(`You: not readable — ${why(e)}.`);
    }
    // Nothing readable at all is an error, not an answer.
    if (failures === (mapId ? 2 : 1)) throw new Error(out.filter(Boolean).join(' '));
    if (refusals?.length) {
      out.unshift(...refusals.map((r) => `AI: ${claudeRefusalLine(r)}. Last error: ${r.lastMessage}`), '');
    }
    return out.join('\n').trimEnd();
  },
});

export const setupTools = [setupStatusTool];
