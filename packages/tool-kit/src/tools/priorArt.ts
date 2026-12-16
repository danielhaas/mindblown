/**
 * Prior art — Claude searches the web for existing projects that already do
 * what a node describes and attaches a sourced markdown report to the node:
 * findings with links, then a verdict (use existing / adapt existing /
 * build). Every link in the report was returned by the run's web searches.
 *
 * A run takes one to three minutes: research_prior_art starts it,
 * prior_art_status says when it is done and which attachment to read.
 */

import { z } from 'zod';
import { defineTool } from '../spec.js';
import type { PriorArtRunView } from '../backend.js';

function renderRun(run: PriorArtRunView): string {
  const lines = [`Prior-art run ${run.runId} on node ${run.nodeId}: ${run.state} (started ${run.startedAt}${run.finishedAt ? `, finished ${run.finishedAt}` : ''})`];
  if (run.state === 'done' && run.attachmentId) {
    lines.push(`The report is attached to the node — read it with read_attachment(mapId: "${run.mapId}", nodeId: "${run.nodeId}", attachmentId: "${run.attachmentId}").`);
  }
  if (run.state === 'failed' && run.error) lines.push(`Failed: ${run.error}`);
  if (run.state === 'running') lines.push('A run takes one to three minutes; call prior_art_status again.');
  return lines.join('\n');
}

export const researchPriorArtTool = defineTool({
  name: 'research_prior_art',
  description:
    "Start a prior-art search on a node: Claude searches the web for existing projects, products or libraries that already do what the node (its text, description and place in the tree) describes, and attaches a markdown report to the node — findings with source links, then a verdict (use existing / adapt existing / build). Links not returned by the searches are stripped. Runs in the background for one to three minutes; poll prior_art_status. Needs edit on the map and Claude: refused when the server has no Anthropic key, Claude is in an outage, or the map's aiPolicy is local or none. One run per node at a time.",
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node to research'),
    hint: z.string().max(2000).optional().describe('Optional steer for the search, e.g. "open-source only" or "we already know about X"'),
  },
  handler: async (backend, { mapId, nodeId, hint }) => {
    const run = await backend.researchPriorArt(mapId, nodeId, hint);
    return `Started. When it is done the report appears as an attachment "Prior art — … .md" on node ${nodeId}.\n\n${renderRun(run)}`;
  },
});

export const priorArtStatusTool = defineTool({
  name: 'prior_art_status',
  description:
    "The latest prior-art run on a node (research_prior_art): running, done or failed. When done it names the attachment id of the report — pass it to read_attachment. \"Not running\" means no run since the server last started.",
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node'),
  },
  handler: async (backend, { mapId, nodeId }) => {
    const run = await backend.priorArtStatus(mapId, nodeId);
    if (!run) return `No prior-art run on node ${nodeId} is running or recorded since the server last started. Start one with research_prior_art.`;
    return renderRun(run);
  },
});

export const priorArtTools = [researchPriorArtTool, priorArtStatusTool];
