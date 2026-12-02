/**
 * Doc-drift sweep — what the weekly check of the repo's docs against the
 * code found, and a run on demand. The sweep itself is a map setting
 * (update_map docDriftSweep); each stale doc becomes one "Docs: …" ticket.
 */

import { z } from 'zod';
import type { DocDriftRun } from '@mindblown/core';
import { defineTool } from '../spec.js';

const SHOWCASE_LABEL: Record<DocDriftRun['showcase'][number]['outcome'], string> = {
  current: 'still true',
  rewrite: 'OUT OF DATE — rewrite waits in the showcase review',
  owner: 'OUT OF DATE — for the owner to check',
  flagged: 'already flagged, waits for the owner',
  skipped: 'not checked',
  error: 'error',
};

const OUTCOME_LABEL: Record<DocDriftRun['docs'][number]['outcome'], string> = {
  clean: 'clean',
  stale: 'STALE',
  open: 'ticket open',
  skipped: 'not checked',
  error: 'error',
};

export function renderDocDriftRun(run: DocDriftRun): string {
  const checked = run.docs.filter((d) => d.outcome === 'clean' || d.outcome === 'stale').length;
  const stale = run.docs.filter((d) => d.outcome === 'stale').length;
  const lines = [
    `${run.ranAt.slice(0, 16).replace('T', ' ')} UTC (${run.trigger}${run.provider ? `, ${run.provider}` : ''}): ${checked} of ${run.docsTotal} docs checked, ${stale} stale, ≈${run.tokensUsed} tokens`,
  ];
  if (run.error) lines.push(`  failed: ${run.error}`);
  for (const d of run.docs) {
    const ticket = d.nodeId ? ` → ticket ${d.nodeId}` : '';
    lines.push(`  - ${d.path}: ${OUTCOME_LABEL[d.outcome]}${ticket}${d.note ? ` (${d.note})` : ''}`);
    for (const c of d.contradictions) {
      const where = c.evidence.map((e) => `${e.path}${e.line ? `:${e.line}` : ''}`).join(', ');
      lines.push(`      · ${c.claim} — code: ${c.actual} [${where}]`);
    }
  }
  const showcase = run.showcase ?? [];
  if (showcase.length > 0) {
    const looked = showcase.filter((s) => s.outcome === 'current' || s.outcome === 'rewrite' || s.outcome === 'owner').length;
    const drifted = showcase.filter((s) => s.outcome === 'rewrite' || s.outcome === 'owner').length;
    lines.push(`  Showcase: ${looked} of ${showcase.length} sections checked, ${drifted} out of date`);
    for (const s of showcase) {
      const name = s.kind === 'chapter' ? `chapter "${s.title}"` : `dive "${s.title}" (in "${s.chapterTitle ?? ''}")`;
      lines.push(`  - ${name} [id: ${s.id}]: ${SHOWCASE_LABEL[s.outcome]}${s.suggestionId ? ` → suggestion ${s.suggestionId}` : ''}${s.note ? ` (${s.note})` : ''}`);
    }
  }
  return lines.join('\n');
}

export const docDriftRunsTool = defineTool({
  name: 'doc_drift_runs',
  description:
    "The doc-drift sweep of a map: once a week (when the map's docDriftSweep setting is on) the map's AI checks each markdown doc of the repo against the code, and every doc with concrete contradictions gets ONE ticket \"Docs: <path> …\" (tag doc-drift) with the evidence as its brief; a clean doc produces nothing. The same run checks the map's published showcase: each chapter and published dive against the code — still true → confirmed, out of date → flagged with a rewrite in the showcase review (or for the owner to check by hand); a section naming no files gets a note. Lists the recent runs — each doc and showcase section checked and what came of it. run: true starts a run now (needs edit on the map and the setting on); its result shows in this list a few minutes later.",
  schema: {
    mapId: z.string().describe('The map ID'),
    run: z.boolean().optional().describe('Start a run now instead of only listing (default false)'),
    limit: z.number().int().min(1).max(50).optional().describe('How many runs to list (default 5)'),
  },
  handler: async (backend, { mapId, run, limit }) => {
    let head = '';
    if (run) {
      await backend.runDocDriftNow(mapId);
      head = 'Started a doc-drift run on this map; it takes a few minutes. Call doc_drift_runs again to see it.\n\n';
    }
    const res = await backend.listDocDriftRuns(mapId, limit ?? 5);
    if (res.runs.length === 0) return `${head}${res.running ? 'A run is going; no run has finished yet.' : 'No doc-drift run on this map yet.'}`;
    return `${head}${res.running && !run ? 'A run is going now.\n\n' : ''}${res.runs.map(renderDocDriftRun).join('\n\n')}`;
  },
});

export const docDriftTools = [docDriftRunsTool];
