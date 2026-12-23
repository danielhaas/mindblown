/**
 * wiki_setup_status — the Wiki setup card of a map (core wikiSetup.ts):
 * each step before the wiki is ready for readers, done / open / not
 * possible (why), and the tool or click that finishes it — so an agent
 * can walk the owner through rolling the wiki out, like
 * project_setup_status for a new project. file_wiki_reader_fix is the
 * card's "File a fix".
 */
import { z } from 'zod';
import type { WikiSetupAction, WikiSetupStatus, WikiSetupStep } from '@mindblown/core';
import { defineTool } from '../spec.js';

/** What an agent does to finish a step — a tool, or the owner's click where only a person may act. */
const HOW: Record<WikiSetupAction, string> = {
  'connect-repo': 'connect_forge_repo (or connect_github_repo); the person can also connect it on the map: account menu → GitHub integration.',
  'ai-policy': "update_map(aiPolicy: 'any' or 'local') — the person decides which model may read the map's content.",
  'fill-docs': 'fill_docs(start: true) — a ticket for the fleet; the pages merge on their own when the check passes.',
  'propose-structure': 'propose_wiki_structure — the AI proposes topics and "Start here" pages; a person approves them in the Wiki tab.',
  'review-structure': 'A person reviews the proposal in the Wiki tab (More > Edit topics) and clicks Approve — never approve it for them.',
  'draft-tour': 'draft_showcase — a ticket for the fleet; the draft is imported when its PR merges.',
  'import-tour': 'import_showcase_draft — the draft ticket is done but its file was never imported; this reads it from the default branch now.',
  'open-tour': 'The owner reviews the draft in the Wiki tab (Tours) and clicks Publish — never publish it for them.',
  'doc-check': 'update_map(docDriftSweep: true).',
  'weekly-mail': 'The owner switches it on in the Wiki tab\'s setup card or map Settings → Weekly "what changed" (with the weekday).',
  'file-fix': 'file_wiki_reader_fix — a ticket for the fleet to rewrite those sections from files readers may see.',
};

const MARK = { done: 'x', open: ' ', unavailable: '-' } as const;

function renderStep(s: WikiSetupStep, i: number): string {
  const lines = [`${i + 1}. [${MARK[s.state]}] ${s.label}${s.dismissed ? ' (dismissed by the owner)' : ''} — ${s.detail}`];
  if (s.state === 'unavailable' && s.reason) lines.push(`   Not possible: ${s.reason}.`);
  if (s.underWay) lines.push(`   Under way: "${s.underWay.text}" [id: ${s.underWay.id}, status ${s.underWay.status ?? 'none'}].`);
  if (s.action && !s.dismissed) lines.push(`   How: ${HOW[s.action]}`);
  return lines.join('\n');
}

export function wikiSetupText(w: WikiSetupStatus): string {
  const out = [`Wiki setup of "${w.mapName}": ${w.done}/${w.wanted} wanted steps done${w.ready ? ' — Wiki ready ✓' : ''}.`, ...w.steps.map(renderStep)];
  const r = w.readers;
  if (r) {
    if (r.byReason.length > 0) out.push('', `Hidden from readers: ${r.byReason.map((b) => `${b.reason} (${b.count})`).join(', ')}.`);
    out.push(`Scanned ${r.scanned.docs} doc(s), ${r.scanned.chapters} tour chapter(s), ${r.scanned.dives} published dive(s)${r.skippedDocs ? `; ${r.skippedDocs} doc(s) not scanned (too many or too large)` : ''}.`);
    for (const h of r.hits) {
      const what = h.kind === 'doc' ? `Doc ${h.id}` : h.kind === 'chapter' ? `Tour chapter "${h.title}" [id: ${h.id}]` : `Tour dive "${h.title}" [id: ${h.id}]`;
      out.push(`- ${what} cites ${h.paths.join(', ')}`);
    }
  }
  if (!w.ready && w.next) out.push('', `Next: ${w.steps.find((s) => s.id === w.next)!.label}.`);
  return out.join('\n');
}

export const wikiSetupStatusTool = defineTool({
  name: 'wiki_setup_status',
  description:
    "The Wiki setup card of a map (map admins): what is still open before the map's wiki is ready for readers — 1. repository connected (GitHub App or Gitea), 2. AI on for the map (and which model answers; local = slower), 3. docs filled (the gap check of the six reference pages), 4. structure (topics and \"Start here\" pages; not on an archived map), 5. tour drafted, 6. tour published (always the owner's click), 7. weekly docs check on, 8. weekly \"what changed\" mail on, 9. what readers see (files hidden from readers by reason, and every doc, tour chapter or published dive that cites a hidden file). Each step is done [x], open [ ] or not possible [-] with why, the ticket under way if any, and the tool that finishes it. Steps the owner dismissed do not count. Use it to walk an owner through rolling the wiki out, one step at a time.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => wikiSetupText(await backend.getWikiSetup(mapId)),
});

export const fileWikiReaderFixTool = defineTool({
  name: 'file_wiki_reader_fix',
  description:
    "The Wiki setup card's \"File a fix\" (map admins): scans the map's reader-visible docs, tour chapters and published dives for citations of files hidden from readers and files ONE ticket for the map's fleet to rewrite those sections from files readers may see. Nothing cites a hidden file → no ticket; an open fix ticket comes back as it is. Needs a repo and a fleet.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const r = await backend.fileWikiReaderFix(mapId);
    const lines = [r.message];
    if (r.node) lines.push(`Ticket: "${r.node.text}" [id: ${r.node.id}].`);
    for (const h of r.hits) lines.push(`- ${h.kind === 'doc' ? h.id : `${h.kind} "${h.title}"`} cites ${h.paths.join(', ')}`);
    return lines.join('\n');
  },
});

export const wikiSetupTools = [wikiSetupStatusTool, fileWikiReaderFixTool];
