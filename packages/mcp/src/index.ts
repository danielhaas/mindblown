#!/usr/bin/env node
/**
 * MindBlown MCP Server
 *
 * Exposes MindBlown's project management capabilities to AI agents
 * via the Model Context Protocol.
 *
 * This module exports `createMindblownMcpServer()` — a factory that
 * builds a fully-configured `McpServer` with every tool, prompt, and
 * resource registered. Two transports use it:
 *
 *  - Stdio (this file's `main()` — kept for back-compat / legacy clients
 *    that haven't yet switched to the HTTP endpoint).
 *  - HTTP, mounted at `/mcp` by `packages/server/src/routes/mcp.ts`.
 *
 * Authentication for the stdio transport comes from the `MINDBLOWN_TOKEN`
 * env var (a session JWT or an `mb_…` API key). The HTTP transport reads
 * an API key from the Authorization header and rebinds the per-request
 * api context via `runWithApiContext`.
 */

import { McpServer, ResourceTemplate, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { allTools as sharedTools, type ToolSpec } from '@mindblown/tool-kit';
import { clampFocusFactor, scopedCapacityDays, assessCalibration, assessForecastConfidence, calibrationSamplesFromNodes, requirementStage, stageCounts, BUILT_THRESHOLD, STAGE_ORDER, CLAIM_EVENT_TYPES, describeClaimEvent, effectiveVersionId, ownCompletionStats, assessForecastEvidence, chooseTicketRate, forecastHeadline, groupBlockers, summarisePace, makeDayMapper, dependencyTargetText } from '@mindblown/core';
import type { RequirementStage } from '@mindblown/core';
import { DONE_MEANS_MAX, isForgeLink, forgeLabel, LINT_RULE_IDS, LINT_ACTION_IDS, lintDigestLine } from '@mindblown/core';
import type { LintRun } from '@mindblown/core';
import * as api from './api.js';
import { scopedLeaves } from './scope.js';
import { behindElsewhere, type BehindElsewhere } from './foreignRisk.js';
import { stalledSectionLines, wipClaimMarker, wipPhaseTexts } from './stalled.js';
import { blockedBelowCounts } from './blockedSubtrees.js';
import { formatAttachmentList } from './attachments.js';
import { descendantVersionIds } from './requirementScope.js';
import { httpBackend } from './backend.js';
import { formatMapTree, filterMapData, formatHealthReport, formatScheduleReport, formatSprintOverview, formatNodeDetail, formatVersionWarnings, slippageLines, triagePipelineLine } from './formatters.js';

export { runWithApiContext } from './api.js';

/**
 * Forge-neutral tool name → the github_* name it had before Gitea support
 * (#368). The old name stays registered as a deprecated alias — same
 * schema, same handler — so agent prompts that still call it keep working.
 */
export const DEPRECATED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  connect_forge_repo: 'connect_github_repo',
  import_issues: 'import_github_issues',
  link_issue: 'link_github_issue',
  unlink_issue: 'unlink_github_issue',
  forge_sync_overview: 'github_sync_overview',
  create_issue_from_node: 'create_github_issue_from_node',
  bulk_link_issues: 'bulk_link_github_issue',
};

export type { Injector, InjectOptions, InjectResponse } from './api.js';

/**
 * Build a fully-configured MCP server instance ready to be connected to
 * any transport. Pure factory — every call returns a brand-new server
 * with its own tool registrations (the MCP SDK doesn't share state
 * across instances). Cheap enough to call per HTTP request.
 */
export function createMindblownMcpServer(): McpServer {

// ── Helpers ─────────────────────────────────────────────────────

/**
 * Check if a node is a leaf (has no children). Returns an error message string
 * if the node is a parent or not found, or null if validation passes.
 */
async function assertLeafNode(
  mapId: string,
  nodeId: string,
  operation: string,
): Promise<string | null> {
  const mapData = await api.getMap(mapId);
  const node = mapData.nodes.find((n) => n.id === nodeId);
  if (!node) {
    return `Error: Node ${nodeId} not found in map ${mapId}.`;
  }
  if (node.childrenIds.length > 0) {
    return `Cannot ${operation} on a parent node. ${operation === 'set estimate' ? 'Estimates are' : 'Progress is'} auto-computed from child nodes. Set ${operation === 'set estimate' ? 'estimates' : 'progress'} on leaf nodes instead.`;
  }
  return null;
}

// ── Server setup ────────────────────────────────────────────────

const server = new McpServer(
  {
    name: 'mindblown',
    version: '0.0.1',
  },
  {
    instructions: `MindBlown is a mindmap-based project management tool. The core idea: you brainstorm in a mindmap, and the mindmap IS your project plan. There is no separate "task list" — every node in the mindmap is a task.

## Key concepts

- **Maps** are projects. Each map has a root node and a tree of child nodes.
- **Nodes** are everything: ideas, tasks, epics, deliverables. A node starts as a simple text label and can be gradually enriched with estimates, status, priority, dates, assignees, etc.
- **Leaf nodes** are where you set effort estimates and percent complete. Parent nodes auto-compute these values from their children using weighted rollup.
- **Health signals** propagate upward: if any leaf is "behind", its entire ancestor chain is marked "behind" (worst-child-wins).
- **Dependencies** link nodes with 4 types: Finish-to-Start (FS), Start-to-Start (SS), Finish-to-Finish (FF), Start-to-Finish (SF). These feed the critical path scheduler.
- **Versions** are release containers (e.g. "V1", "V2"). They are NOT tree nodes — they are separate entities created with create_version. Nodes are linked to a version via update_node (set versionId), independent of their position in the tree. Sprints belong to a version.
- **Sprints/Cycles** are time-boxed iterations within a version. Nodes can be assigned to a sprint.

## The planning loop

1. Map out work as a mindmap (create nodes under parents)
2. Set effort estimates on leaf nodes (set_estimate)
3. Set percent complete on leaves as work progresses (set_progress)
4. Parent nodes auto-compute progress (weighted: sum(child.estimate × child.progress) / sum(child.estimate))
5. Health signals propagate upward automatically
6. Schedule projections update via critical path analysis (get_schedule)

## Typical workflows

**Starting a new project:** create_map → create nodes for major areas → add child nodes for tasks → set estimates on leaves.

**Checking status:** list_maps → get_map (shows full tree with computed progress/health) → use get_schedule for timeline.

**Updating progress:** set_progress on leaf nodes you've worked on. Parents update automatically.

**Working on a task — always update progress as you go:**
When you start working on a leaf node (writing code, drafting content, investigating a bug — anything the node represents), call set_progress with a non-zero value (10–25% is a reasonable "just started") and etaMinutes — your honest guess of when you will be done. When you finish the work, call set_progress(100). The node's status is auto-derived from progress: 0 → todo, 1–99 → in_progress, 100 → done. This keeps the Kanban and sprint board accurate without you having to call set_status separately. If a node is blocked or in a special state, call set_status explicitly — that override is preserved.

**Handing a ticket to a person:** a tag needs-human or needs-<name> on a leaf puts it on that person's to-do list. A title alone ("Test live: …") does not tell them what to do, so create_node, update_node, bulk_create_nodes and bulk_update_nodes refuse to add the tag unless the ticket says both: pass nextStep (the one action) and doneMeans (when it is done). flag_blocker kind "person-step" needs doneMeans too.

**Release planning (versions):**
1. create_version to define a release (e.g. "V1", "V2")
2. Tag nodes with a version using assign_to_version, or set versionId via update_node
3. list_versions to review what's planned for each release

Example: A node "Data Retention Policy" lives under Compliance in the tree (functional) and is tagged with version "V1" (release planning). These are independent dimensions.

**Multi-release project:**
1. create_version for each release (e.g. "V1", "V2")
2. Build the tree by functional area (Auth, Billing, etc.) — the tree structure stays the same across releases
3. Tag leaf nodes with the version they ship in: update_node with versionId
4. Some nodes under "Auth" might be V1, others V2 — that's expected. The tree groups by WHAT, versions group by WHEN.
5. Use list_versions to see progress per release, get_map to see progress per functional area

**Sprint planning:**
1. create_cycle to define a time-boxed sprint, optionally within a version (set versionId)
2. assign_to_sprint to add tasks to the sprint
3. list_cycles to review sprints and their progress

**Finding problems:** Use the identify_risks or project_status prompts, or read the health resource to see at-risk/behind nodes.

**Issue tracker integration (GitHub or Gitea):** import_issues to pull issues from the connected repo (creates a FUNCTIONAL mindmap grouped by feature area, not by version; milestones become MindBlown versions — the version prefix is extracted from the milestone title; re-runs are safe — existing links are skipped, text matches are linked in place). link_issue attaches an existing node to a specific issue. create_issue_from_node does the reverse: promotes an existing MindBlown node to a new issue and links it back. NEVER use create_node when the task already exists as an issue — use import/link instead so it syncs. The older github_* tool names still work as deprecated aliases.

## Important: Mindmap = functional structure, Versions = release planning

The mindmap tree is organized by **functional area** (e.g. "Compliance", "Billing", "Workflows") — this is the WHAT.
Versions and sprints are orthogonal metadata on nodes — this is the WHEN and WHY.

- **versionId** on a node = "this ships in V1"
- **cycleId** on a node = "this is being worked on in Sprint 3"

A node can have both set independently. Never reorganize the tree by version — use these fields instead.

**Do NOT create tree nodes for versions.** "V1" and "V2" are created with create_version, not create_node. If you create a "V1" node in the tree, it won't function as a version — it's just a regular node with no release-tracking capabilities.

## Important notes

- Always call list_maps first to discover available maps and their IDs.
- When creating nodes, you need a mapId and parentId. Get these from get_map.
- Progress and effort only make sense on leaf nodes (nodes with no children). Parents compute automatically.
- The get_map tool returns the full tree with all computed fields — it's the most informative single call.
- Node IDs are UUIDs. You'll get them from list_maps, get_map, or create responses.
- For tracker issues (GitHub or Gitea), always use import_issues or link_issue instead of create_node.
- When organizing a project, group nodes by functional area (what it does), not by version (when it ships).`,
  },
);

// ── Forge-neutral tool names ────────────────────────────────────

/** `server.tool` plus the deprecated alias from DEPRECATED_TOOL_ALIASES, if the tool has one. */
function toolWithAlias<Args extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: Args,
  cb: ToolCallback<Args>,
): void {
  server.tool(name, description, schema, cb);
  const alias = DEPRECATED_TOOL_ALIASES[name];
  if (alias) server.tool(alias, `Deprecated alias of ${name} — use ${name}. ${description}`, schema, cb);
}

/** The forge as tool output names it: "GitHub" / "Gitea", "forge" while unknown. */
function forgeName(kind: string | null | undefined): string {
  return kind ? forgeLabel(kind) : 'forge';
}

// ── Helper: wrap tool handlers with error handling ──────────────

function toolResult(content: string) {
  return { content: [{ type: 'text' as const, text: content }] };
}

function toolError(err: unknown) {
  const message = err instanceof api.ApiError
    ? `API Error (${err.status}): ${err.message}`
    : err instanceof Error
      ? err.message
      : String(err);
  return {
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
    isError: true,
  };
}

// ════════════════════════════════════════════════════════════════
//  TOOLS
// ════════════════════════════════════════════════════════════════

// Shared tool layer — definitions live in @mindblown/tool-kit so the in-app
// chat can consume the same specs. Each spec is wrapped into a server.tool()
// registration with the HTTP backend injected.
for (const spec of sharedTools) {
  const wrapped = async (args: unknown) => {
    try {
      const text = await (spec.handler as (b: typeof httpBackend, a: unknown) => Promise<string>)(
        httpBackend,
        args,
      );
      return toolResult(text);
    } catch (err) {
      return toolError(err);
    }
  };
  // The MCP SDK has multiple overloads; cast to any for the wrapper loop since
  // each spec's schema shape varies at compile time.
  (server.tool as any)(spec.name, spec.description, spec.schema, wrapped);
}

// ── Task property tools ─────────────────────────────────────────

server.tool(
  'set_estimate',
  'Set effort estimate on a leaf node',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID'),
    estimate: z.number().describe('Effort estimate value'),
  },
  async ({ mapId, nodeId, estimate }) => {
    try {
      const err = await assertLeafNode(mapId, nodeId, 'set estimate');
      if (err) return toolResult(err);
      await api.updateNode(mapId, nodeId, { effortEstimate: estimate });
      return toolResult(`Set estimate on ${nodeId} to ${estimate}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'set_actual_effort',
  'Record the actual effort spent on a leaf node, in the same unit as the estimate. Enables the estimation feedback loop — compare planned vs actual with get_estimation_accuracy. Usually set when marking a task complete.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID'),
    actualEffort: z.number().min(0).describe('Actual effort (must be >= 0), in the map\'s effort unit'),
  },
  async ({ mapId, nodeId, actualEffort }) => {
    try {
      const err = await assertLeafNode(mapId, nodeId, 'set actual effort');
      if (err) return toolResult(err);
      await api.updateNode(mapId, nodeId, { actualEffort });
      return toolResult(`Set actual effort on ${nodeId} to ${actualEffort}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'bulk_set_actual_effort',
  'Record actual effort on multiple leaf nodes at once',
  {
    mapId: z.string().describe('The map ID'),
    updates: z.array(z.object({
      nodeId: z.string().describe('Node ID'),
      actualEffort: z.number().min(0).describe('Actual effort (must be >= 0)'),
    })).describe('Array of {nodeId, actualEffort} pairs'),
  },
  async ({ mapId, updates }) => {
    try {
      const mapData = await api.getMap(mapId);
      const nodeMap = new Map(mapData.nodes.map((n) => [n.id, n]));
      const results: string[] = [];
      for (const { nodeId, actualEffort } of updates) {
        try {
          const node = nodeMap.get(nodeId);
          if (!node) {
            results.push(`  ${nodeId}: FAILED — Node not found in map ${mapId}`);
            continue;
          }
          if (node.childrenIds.length > 0) {
            results.push(`  ${nodeId}: SKIPPED — Cannot set actual effort on a parent node.`);
            continue;
          }
          await api.updateNode(mapId, nodeId, { actualEffort });
          results.push(`  ${nodeId}: actual = ${actualEffort}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push(`  ${nodeId}: FAILED — ${msg}`);
        }
      }
      return toolResult(`Bulk set_actual_effort results (${updates.length} nodes):\n${results.join('\n')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'get_estimation_accuracy',
  'Report estimation accuracy (actual vs estimated effort) across completed leaf nodes. Returns overall fudge factor (sum(actual)/sum(estimate)), distribution buckets, and per-node detail. Optionally scope by sprint, version, or assignee.',
  {
    mapId: z.string().describe('The map ID'),
    cycleId: z.string().optional().describe('Scope to a specific sprint/cycle'),
    versionId: z.string().optional().describe('Scope to a specific version'),
    assigneeId: z.string().optional().describe('Scope to a specific assignee'),
  },
  async ({ mapId, cycleId, versionId, assigneeId }) => {
    try {
      const data = await api.getMap(mapId);
      const candidates = data.nodes.filter((n) => {
        if ((n.childrenIds?.length ?? 0) > 0) return false;
        if (n.effortEstimate == null || n.actualEffort == null) return false;
        if (cycleId && n.cycleId !== cycleId) return false;
        if (versionId && n.versionId !== versionId) return false;
        if (assigneeId && !(n.assigneeIds ?? []).includes(assigneeId)) return false;
        return true;
      });

      if (candidates.length === 0) {
        return toolResult(
          'No nodes with both effortEstimate and actualEffort recorded. Set actualEffort on completed leaf nodes to build up estimation history.',
        );
      }

      const totalEstimate = candidates.reduce((s, n) => s + (n.effortEstimate ?? 0), 0);
      const totalActual = candidates.reduce((s, n) => s + (n.actualEffort ?? 0), 0);
      const fudgeFactor = totalEstimate > 0 ? totalActual / totalEstimate : 0;
      // Evidence assessment: does this sample clear the bar forecasts require?
      const calibration = assessCalibration(
        candidates.map((n) => ({
          effortEstimate: n.effortEstimate as number,
          actualEffort: n.actualEffort as number,
          completedAt: n.completedAt ?? null,
        })),
      );

      // Distribution buckets by ratio per node
      const buckets = { under: 0, onTarget: 0, over: 0, wayOver: 0 };
      for (const n of candidates) {
        const est = n.effortEstimate ?? 0;
        const act = n.actualEffort ?? 0;
        if (est === 0) continue;
        const ratio = act / est;
        if (ratio < 0.8) buckets.under++;
        else if (ratio <= 1.2) buckets.onTarget++;
        else if (ratio <= 2.0) buckets.over++;
        else buckets.wayOver++;
      }

      const unit = data.map.effortUnit ?? 'units';
      const scope: string[] = [];
      if (cycleId) scope.push(`cycle=${cycleId}`);
      if (versionId) scope.push(`version=${versionId}`);
      if (assigneeId) scope.push(`assignee=${assigneeId}`);

      const lines: string[] = [];
      lines.push(`Estimation accuracy${scope.length ? ` [${scope.join(', ')}]` : ''}`);
      lines.push(`Nodes with both estimate + actual: ${candidates.length}`);
      lines.push(`Total estimated: ${totalEstimate.toFixed(2)} ${unit}`);
      lines.push(`Total actual:    ${totalActual.toFixed(2)} ${unit}`);
      if (calibration.fudgeFactor != null) {
        lines.push(`Fudge factor:    ${fudgeFactor.toFixed(2)}x — applied by forecasts (${calibration.organicCount} organic samples)`);
        if (fudgeFactor > 0 && (fudgeFactor < 0.5 || fudgeFactor > 2)) {
          lines.push(
            `⚠ UNCALIBRATED: the estimate unit is off by ${fudgeFactor < 1 ? (1 / fudgeFactor).toFixed(0) : fudgeFactor.toFixed(0)}x — re-baseline estimates (target defaults 0.1-0.25d per ticket) instead of trusting fudge-corrected forecasts.`,
          );
        }
      } else {
        lines.push(`Fudge factor:    ${fudgeFactor.toFixed(2)}x (raw ratio — NOT applied by forecasts)`);
        if (calibration.note) lines.push(`⚠ ${calibration.note}`);
      }
      lines.push('');
      lines.push('Distribution (per node ratio = actual / estimate):');
      lines.push(`  Underestimated by user (<0.8x):   ${buckets.under}`);
      lines.push(`  On target (0.8x – 1.2x):          ${buckets.onTarget}`);
      lines.push(`  Over (1.2x – 2.0x):               ${buckets.over}`);
      lines.push(`  Way over (>2.0x):                 ${buckets.wayOver}`);
      lines.push('');
      lines.push('Worst 5 offenders (largest overrun):');
      const sorted = [...candidates]
        .filter((n) => (n.effortEstimate ?? 0) > 0)
        .sort((a, b) => {
          const ra = (a.actualEffort ?? 0) / (a.effortEstimate ?? 1);
          const rb = (b.actualEffort ?? 0) / (b.effortEstimate ?? 1);
          return rb - ra;
        })
        .slice(0, 5);
      for (const n of sorted) {
        const est = n.effortEstimate ?? 0;
        const act = n.actualEffort ?? 0;
        const ratio = est > 0 ? (act / est).toFixed(2) : '∞';
        lines.push(`  - ${n.id} ${n.text}: ${est} → ${act} (${ratio}x)`);
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'list_attachments',
  'Every file and link hung on nodes in a map, as one flat list, newest first — the same rows the Files tab shows. Answers "where is the spec / the screenshot / the export?" without paging through get_map. Each row names the node it hangs on ("Map" for a map-level file on the root node), the URL, type, size and the attachment id read_attachment and remove_attachment take. Scope with nodeId (subtree) and/or kind.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Only this node and its descendants'),
    kind: z.enum(['file', 'link']).optional().describe('Only files (uploaded, served by MindBlown) or only links (external URLs)'),
  },
  async ({ mapId, nodeId, kind }) => {
    try {
      const data = await api.getMap(mapId);
      return toolResult(formatAttachmentList(data, { nodeId, kind }));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'remaining_work',
  'Report how much work is left for a node/subtree/version/phase. Returns remaining effort, incomplete leaf count, weighted % done, and count of leaves with no estimate. Answers "how much is left?" — the basic MI question. Scope with nodeId (subtree), versionId, or phaseId; omit all to report on the whole map.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Scope to this node and its descendants'),
    versionId: z.string().optional().describe('Scope to leaves tagged with this version (directly or via an ancestor)'),
    phaseId: z.string().optional().describe('Scope to leaves in this phase (nearest phaseId on the leaf→root path decides, like the UI phase filter)'),
  },
  async ({ mapId, nodeId, versionId, phaseId }) => {
    try {
      const data = await api.getMap(mapId);
      // The server cannot see this read (computed here): tell it (#723, setup suggestions).
      api.noteForecastRead(mapId).catch(() => {});
      const scope = scopedLeaves(data, { nodeId, versionId, phaseId });
      if (!scope.ok) return toolError(scope.error);
      const { leaves, scopeLabel } = scope;

      if (leaves.length === 0) {
        return toolResult(`No leaf nodes in scope (${scopeLabel}).`);
      }

      let totalEffort = 0;
      let doneEffort = 0;
      let remainingEffort = 0;
      let completeLeaves = 0;
      let incompleteLeaves = 0;
      let noEstimateLeaves = 0;
      // Only the OPEN unestimated ones distort the remaining total. Closed
      // work with no estimate (imported tickets, requirement statements that
      // were never decomposed) is harmless but used to dominate the warning.
      let unestimatedOpen = 0;
      const remainingDetails: Array<{ id: string; text: string; remaining: number; progress: number }> = [];

      for (const leaf of leaves) {
        const estimate = leaf.effortEstimate ?? 0;
        const progress = leaf.percentComplete ?? 0;
        if (leaf.effortEstimate == null) {
          noEstimateLeaves++;
          if (progress < 100) unestimatedOpen++;
        }
        totalEffort += estimate;
        doneEffort += estimate * (progress / 100);
        const leafRemaining = estimate * (1 - progress / 100);
        remainingEffort += leafRemaining;
        if (progress >= 100) {
          completeLeaves++;
        } else {
          incompleteLeaves++;
          if (estimate > 0) {
            remainingDetails.push({
              id: leaf.id,
              text: leaf.text,
              remaining: leafRemaining,
              progress,
            });
          }
        }
      }

      const weightedPercent = totalEffort > 0 ? (doneEffort / totalEffort) * 100 : 0;
      const unit = data.map.effortUnit ?? 'units';

      const lines: string[] = [];
      lines.push(`Remaining work — ${scopeLabel}`);
      lines.push('');
      lines.push(`Tasks in scope:      ${leaves.length}`);
      lines.push(`  Complete:          ${completeLeaves}`);
      lines.push(`  Incomplete:        ${incompleteLeaves}`);
      lines.push(
        `  Without estimate:  ${noEstimateLeaves}` +
          (noEstimateLeaves > 0
            ? unestimatedOpen > 0
              ? ` (${unestimatedOpen} still open ⚠)`
              : ' (all complete — no effect on the remaining total)'
            : ''),
      );
      lines.push('');
      lines.push(`Total estimated:     ${totalEffort.toFixed(2)} ${unit}`);
      lines.push(`Done:                ${doneEffort.toFixed(2)} ${unit}`);
      lines.push(`Remaining:           ${remainingEffort.toFixed(2)} ${unit}`);
      lines.push(`Weighted % done:     ${weightedPercent.toFixed(1)}%`);

      if (remainingDetails.length > 0) {
        lines.push('');
        lines.push('Top 10 largest remaining items:');
        const sorted = [...remainingDetails].sort((a, b) => b.remaining - a.remaining).slice(0, 10);
        for (const item of sorted) {
          lines.push(`  - ${item.remaining.toFixed(2)} ${unit} (${item.progress}% done) ${item.id} ${item.text}`);
        }
      }

      if (unestimatedOpen > 0) {
        lines.push('');
        lines.push(`⚠ ${unestimatedOpen} OPEN task(s) have no estimate — the remaining total is a floor, not a point estimate.`);
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'accept_requirement',
  "Record the calling user's sign-off on a requirement — the only thing that moves it past \"built\" in the register. Two independent gates: gate='it' (does it actually work?) and gate='business' (is it what we asked for?). Snapshots current progress + node revision so later changes flag the verdict as stale. One active verdict per user PER GATE — revoke_acceptance first to change one. Identify the requirement by requirementId (e.g. MAN-01) or nodeId.",
  {
    mapId: z.string().describe('The map ID'),
    requirementId: z.string().optional().describe('Requirement ID, e.g. "MAN-01"'),
    nodeId: z.string().optional().describe('Node ID (alternative to requirementId)'),
    gate: z
      .enum(['it', 'business'])
      .optional()
      .describe(
        "Which gate to sign: 'it' = verified it works (dev/QA side), 'business' = accepted as delivered (the business sign-off). Defaults to 'business'.",
      ),
  },
  async ({ mapId, requirementId, nodeId, gate }) => {
    try {
      let id = nodeId;
      if (!id) {
        if (!requirementId) return toolError('Provide requirementId or nodeId.');
        const data = await api.getMap(mapId);
        const hit = data.nodes.find((n) => n.requirementId === requirementId);
        if (!hit) return toolError(`No node with requirementId ${requirementId} in map ${mapId}.`);
        id = hit.id;
      }
      const a = await api.acceptRequirement(mapId, id, { gate });
      return toolResult(
        `Accepted ${requirementId ?? id} at the ${a.gate} gate as ${a.userName} at ${a.acceptedAt} (progress ${Math.round(a.progressAtAcceptance)}%, revision ${a.nodeRevisionAtAcceptance}).`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'reject_requirement',
  "Record the calling user's REJECTION of a requirement with a mandatory comment explaining why — the counterpart to accept_requirement. A rejection outranks every other stage in the register: the row reads \"rejected\" no matter how complete the rollup says it is. Same two gates as accept_requirement. One active verdict per user per gate: revoke_acceptance first to change an existing one. Identify the requirement by requirementId (e.g. MAN-01) or nodeId.",
  {
    mapId: z.string().describe('The map ID'),
    requirementId: z.string().optional().describe('Requirement ID, e.g. "MAN-01"'),
    nodeId: z.string().optional().describe('Node ID (alternative to requirementId)'),
    comment: z
      .string()
      .min(1)
      .describe('Why the requirement is rejected — what is wrong or missing (mandatory)'),
    gate: z
      .enum(['it', 'business'])
      .optional()
      .describe(
        "Which gate is rejecting: 'it' = does not work as built, 'business' = not what was asked for. Defaults to 'business'.",
      ),
  },
  async ({ mapId, requirementId, nodeId, comment, gate }) => {
    try {
      let id = nodeId;
      if (!id) {
        if (!requirementId) return toolError('Provide requirementId or nodeId.');
        const data = await api.getMap(mapId);
        const hit = data.nodes.find((n) => n.requirementId === requirementId);
        if (!hit) return toolError(`No node with requirementId ${requirementId} in map ${mapId}.`);
        id = hit.id;
      }
      const a = await api.acceptRequirement(mapId, id, {
        decision: 'rejected',
        comment,
        gate,
      });
      return toolResult(
        `Rejected ${requirementId ?? id} at the ${a.gate} gate as ${a.userName} at ${a.acceptedAt} (progress ${Math.round(a.progressAtAcceptance)}%, revision ${a.nodeRevisionAtAcceptance}): «${comment}»`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'revoke_acceptance',
  "Revoke the calling user's active verdict (acceptance OR rejection) on ONE gate of a requirement. Gate-scoped: withdrawing the IT verdict leaves the business sign-off standing. History is preserved (append-only); a later re-acceptance/re-rejection is a new sign-off row.",
  {
    mapId: z.string().describe('The map ID'),
    requirementId: z.string().optional().describe('Requirement ID, e.g. "MAN-01"'),
    nodeId: z.string().optional().describe('Node ID (alternative to requirementId)'),
    gate: z
      .enum(['it', 'business'])
      .optional()
      .describe("Which gate's verdict to withdraw. Defaults to 'business'."),
  },
  async ({ mapId, requirementId, nodeId, gate }) => {
    try {
      let id = nodeId;
      if (!id) {
        if (!requirementId) return toolError('Provide requirementId or nodeId.');
        const data = await api.getMap(mapId);
        const hit = data.nodes.find((n) => n.requirementId === requirementId);
        if (!hit) return toolError(`No node with requirementId ${requirementId} in map ${mapId}.`);
        id = hit.id;
      }
      await api.revokeAcceptance(mapId, id, gate);
      return toolResult(`Revoked ${gate ?? 'business'} verdict on ${requirementId ?? id}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'requirements_export',
  'Export the requirements register as a Markdown requirements document: chapter per area, one table row per requirement (ID, business text, Must/Should/Could priority, derived status, effort/remaining in S/M/L/XL buckets). Optional filters scope the document (a filtered export is labeled "Filtered extract" in the header). Returns the full Markdown document — save it to a file or convert with pandoc for docx/pdf.',
  {
    mapId: z.string().describe('The map ID'),
    status: z
      .enum(['open', 'partial', 'done'])
      .optional()
      .describe('Only requirements in this derived status'),
    requirementPriority: z
      .enum(['must', 'should', 'could'])
      .optional()
      .describe('Only requirements with this MoSCoW priority'),
    versionId: z
      .string()
      .optional()
      .describe(
        'Only requirements scheduled for a release: a version id (use list_versions), or the literal "none" for requirements with no release assigned anywhere in their subtree. Matches a requirement whose own versionId is this OR any descendant carries it — same semantics as requirements_overview and the Requirements view.',
      ),
    versionMode: z
      .enum(['cumulative', 'exact'])
      .optional()
      .describe(
        'With versionId: "cumulative" (default) includes everything due by that release or earlier; "exact" only that release. Ignored for versionId "none".',
      ),
  },
  async ({ mapId, status, requirementPriority, versionId, versionMode }) => {
    try {
      return toolResult(
        await api.exportRequirements(mapId, {
          status,
          priority: requirementPriority,
          release: versionId,
          releaseMode: versionMode,
        }),
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'requirements_overview',
  'Business-facing requirements register: every node carrying a requirementId, grouped by parent (chapter). Per requirement: MoSCoW priority, derived lifecycle stage, progress %, remaining effort, linked issues and the sign-off verdicts. IMPORTANT — "built" is NOT "done": 100% progress only means the code merged. The stage folds the progress rollup together with the per-gate verdicts: open → in_progress → built → it_verified → accepted, and rejected (any active ✗) outranks all of them. Only accept_requirement/reject_requirement can move a requirement past "built"; nothing about the stage is stored.',
  {
    mapId: z.string().describe('The map ID'),
    status: z
      .enum([
        'open',
        'in_progress',
        'built',
        'it_verified',
        'accepted',
        'rejected',
        'partial',
        'done',
      ])
      .optional()
      .describe(
        'Only requirements in this derived stage. "partial"/"done" are the pre-gate progress buckets, still accepted: they filter on progress alone (done = built or beyond).',
      ),
    requirementPriority: z
      .enum(['must', 'should', 'could'])
      .optional()
      .describe('Only requirements with this MoSCoW priority'),
    versionId: z
      .string()
      .optional()
      .describe(
        'Only requirements scheduled for this release — matches a requirement whose own versionId is this, OR any descendant node below it carries this versionId (a split requirement touches every release its parts are scheduled for). Same semantics as the Requirements view\'s release filter/slider. Use list_versions to find the id.',
      ),
  },
  async ({ mapId, status, requirementPriority, versionId }) => {
    try {
      const data = await api.getMap(mapId);
      const { acceptances } = await api.getAcceptances(mapId).catch(() => ({ acceptances: [] }));
      const accByNode = new Map<string, typeof acceptances>();
      for (const a of acceptances) {
        (accByNode.get(a.nodeId) ?? accByNode.set(a.nodeId, []).get(a.nodeId)!).push(a);
      }
      const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      const rootId = data.map.rootNodeId;
      const unit = data.map.effortUnit ?? 'units';

      const requirements = data.nodes.filter((n) => n.requirementId != null);
      if (requirements.length === 0) {
        return toolResult(
          `No requirements in map ${mapId}. Mark nodes as requirements by setting requirementId via update_node (e.g. "MAN-01").`,
        );
      }

      // Chapter = the requirement's parent node (the area in a
      // doc-shaped map). Chapters are ordered by depth-first tree order.
      const chapterOf = (id: string): string => {
        const parentId = nodeById.get(id)?.parentId;
        return (parentId && nodeById.get(parentId)?.text) || '(root)';
      };
      const dfsOrder = new Map<string, number>();
      {
        let i = 0;
        const walk = (id: string) => {
          dfsOrder.set(id, i++);
          for (const cid of nodeById.get(id)?.childrenIds ?? []) {
            if (nodeById.has(cid)) walk(cid);
          }
        };
        walk(rootId);
      }
      const chapterOrderOf = (id: string): number => {
        const parentId = nodeById.get(id)?.parentId;
        if (!parentId) return Infinity;
        return dfsOrder.get(parentId) ?? Infinity;
      };

      // Progress: rollup for parents, own percentComplete for leaves.
      const progressOf = (n: (typeof requirements)[number]): number =>
        (n.childrenIds?.length ?? 0) > 0 ? n.computedProgress : (n.percentComplete ?? 0);

      // Stage, not just progress — see requirementStage in @mindblown/core.
      const stageOf = (nodeId: string, progress: number): RequirementStage =>
        requirementStage(progress, accByNode.get(nodeId) ?? []);

      // Unestimated leaves in a requirement's subtree — flags where the
      // effort/remaining numbers under-count (null leaves carry 0 effort
      // in computedEffort).
      const unestimatedLeaves = (id: string): number => {
        let count = 0;
        const stack = [id];
        while (stack.length) {
          const n = nodeById.get(stack.pop()!);
          if (!n) continue;
          if ((n.childrenIds?.length ?? 0) === 0) {
            if (n.effortEstimate == null) count++;
          } else {
            stack.push(...n.childrenIds);
          }
        }
        return count;
      };

      let rows = requirements.map((n) => {
        const progress = progressOf(n);
        return {
          node: n,
          chapter: chapterOf(n.id),
          chapterOrder: chapterOrderOf(n.id),
          progress,
          stage: stageOf(n.id, progress),
          built: progress >= BUILT_THRESHOLD,
          remaining: n.computedEffort * (1 - progress / 100),
          unestimated: unestimatedLeaves(n.id),
          // Own links first, then any on the work below — progress and effort
          // already roll up from the descendants, so provenance must too.
          ghLinks: (() => {
            const ids = new Set<string>();
            for (const l of n.externalLinks ?? []) {
              if (isForgeLink(l)) ids.add(l.externalId);
            }
            const stack = [...(n.childrenIds ?? [])];
            while (stack.length) {
              const c = nodeById.get(stack.pop()!);
              if (!c) continue;
              for (const l of c.externalLinks ?? []) {
                if (isForgeLink(l)) ids.add(l.externalId);
              }
              stack.push(...(c.childrenIds ?? []));
            }
            return [...ids];
          })(),
        };
      });

      const totals = stageCounts(rows.map((r) => r.stage));

      if (status === 'done') rows = rows.filter((r) => r.built);
      else if (status === 'partial') rows = rows.filter((r) => r.progress > 0 && !r.built);
      else if (status) rows = rows.filter((r) => r.stage === status);
      if (requirementPriority) {
        rows = rows.filter((r) => r.node.requirementPriority === requirementPriority);
      }
      if (versionId) {
        rows = rows.filter(
          (r) =>
            r.node.versionId === versionId ||
            descendantVersionIds(nodeById, r.node.id).includes(versionId),
        );
      }

      const byId = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
        (a.node.requirementId ?? '').localeCompare(b.node.requirementId ?? '', undefined, {
          numeric: true,
        });

      const chapters = new Map<string, typeof rows>();
      const sorted = [...rows].sort(
        (a, b) => a.chapterOrder - b.chapterOrder || byId(a, b),
      );
      for (const r of sorted) {
        const list = chapters.get(r.chapter) ?? [];
        list.push(r);
        chapters.set(r.chapter, list);
      }

      const lines: string[] = [];
      lines.push(`Requirements register — ${data.map.name}`);
      // The funnel, not a single "done" count: the gap between built and
      // accepted is the number this tool exists to make impossible to miss.
      lines.push(
        `${requirements.length} requirement(s): ${STAGE_ORDER.filter(
          (s) => totals[s] > 0 || s === 'accepted',
        )
          .map((s) => `${totals[s]} ${s}`)
          .join(' / ')}`,
      );
      lines.push(
        '("built" = code merged, nobody signed off yet — only "accepted" means the business side confirmed it)',
      );
      if (status || requirementPriority || versionId) {
        let versionLabel = versionId;
        if (versionId) {
          const versions = await api.listVersions(mapId).catch(() => []);
          versionLabel = versions.find((v) => v.id === versionId)?.name ?? versionId;
        }
        const filters = [
          status ? `status=${status}` : null,
          requirementPriority ? `requirementPriority=${requirementPriority}` : null,
          versionId ? `versionId=${versionLabel}` : null,
        ].filter(Boolean);
        lines.push(`Showing ${rows.length} after filter (${filters.join(', ')})`);
      }

      const stageMark: Record<RequirementStage, string> = {
        accepted: '✓✓ accepted',
        it_verified: '✓ it_verified',
        built: '▣ built',
        in_progress: '◐ in_progress',
        open: '○ open',
        rejected: '✗ REJECTED',
      };
      for (const [chapter, list] of chapters) {
        const builtCount = list.filter((r) => r.built).length;
        const acceptedCount = list.filter((r) => r.stage === 'accepted').length;
        lines.push('');
        lines.push(
          `## ${chapter} (${list.length} req, ${builtCount} built, ${acceptedCount} accepted)`,
        );
        for (const r of list) {
          const prio = r.node.requirementPriority ? ` [${r.node.requirementPriority}]` : '';
          const parts = [
            `${r.node.requirementId}${prio} ${stageMark[r.stage]} ${r.progress.toFixed(0)}%`,
            `— ${r.node.text} (id: ${r.node.id})`,
          ];
          if (!r.built && r.remaining > 0) {
            parts.push(`· ${r.remaining.toFixed(1)} ${unit} remaining`);
          }
          if (!r.built && r.unestimated > 0) {
            parts.push(`· ⚠ ${r.unestimated} unestimated leaf(s) — effort under-counts`);
          }
          if (r.ghLinks.length > 0) {
            parts.push(`· gh: ${r.ghLinks.join(', ')}`);
          }
          const accs = accByNode.get(r.node.id) ?? [];
          if (accs.length > 0) {
            const fmt = accs.map((a) => {
              const stale =
                Math.abs(r.progress - a.progressAtAcceptance) > 1 ||
                r.node.revision !== a.nodeRevisionAtAcceptance;
              const mark = a.decision === 'rejected' ? ' ✗' : '';
              const why = a.decision === 'rejected' && a.comment ? ` («${a.comment}»)` : '';
              return `${a.gate ?? 'business'}/${a.userName}${mark}${why}${stale ? ' ⚠stale' : ''}`;
            });
            parts.push(`· acceptance: ${fmt.join(', ')}`);
          }
          lines.push(`  ${parts.join(' ')}`);
        }
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'completion_forecast',
  'Forecast "when will it be done?" for a node/subtree/version/phase. Reports THREE dates: planned finish (scheduler-based, respects dependencies), velocity-adjusted finish (remaining effort ÷ measured NET rate), and the independent ticket model (open leaves ÷ net ticket completion rate — counts tickets instead of summing estimates, so unestimated work still weighs in). Plus target date (from version/phase or node dueDates) and slip vs target per model. Starts with ONE headline date, a confidence word and the spread of the models. A scoped forecast also reports its evidence: a scope with no completions of its own in the measuring window is "not yet measurable" — no headline date, no slip verdict — because every number would be the map\'s past applied to it; the ticket model uses the scope\'s own pace once it has 3+ completions and says which population it measured. The day and ticket models disagreeing hard means the estimate scale has drifted from ticket granularity. Scope with nodeId (subtree), versionId, or phaseId; omit all to forecast the whole map.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Scope to this node and its descendants'),
    versionId: z.string().optional().describe('Scope to leaves tagged with this version (directly or via an ancestor)'),
    phaseId: z.string().optional().describe('Scope to leaves in this phase (nearest phaseId on the leaf→root path decides, like the UI phase filter)'),
  },
  async ({ mapId, nodeId, versionId, phaseId }) => {
    try {
      const data = await api.getMap(mapId);
      // The server cannot see this read (computed here): tell it (#723, setup suggestions).
      api.noteForecastRead(mapId).catch(() => {});
      const scope = scopedLeaves(data, { nodeId, versionId, phaseId });
      if (!scope.ok) return toolError(scope.error);
      const { leaves, scopeLabel } = scope;

      if (leaves.length === 0) {
        return toolResult(`No leaf nodes in scope (${scopeLabel}).`);
      }

      // ── Remaining effort (same math as remaining_work) ──
      let remainingEffort = 0;
      let totalEffort = 0;
      let noEstimateLeaves = 0;
      let remainingTickets = 0; // open leaves — the ticket model's numerator
      let remainingTicketsUnestimated = 0; // open AND unestimated: invisible to the day model
      const targetDates: string[] = [];
      for (const leaf of leaves) {
        if (leaf.effortEstimate == null) noEstimateLeaves++;
        const estimate = leaf.effortEstimate ?? 0;
        const progress = leaf.percentComplete ?? 0;
        totalEffort += estimate;
        remainingEffort += estimate * (1 - progress / 100);
        if (progress < 99.5) {
          remainingTickets++;
          if (leaf.effortEstimate == null) remainingTicketsUnestimated++;
        }
        if (leaf.dueDate) targetDates.push(leaf.dueDate);
      }

      // ── Fudge factor from estimation accuracy (evidence-gated) ──
      const calibration = assessCalibration(calibrationSamplesFromNodes(data.nodes));
      const fudgeFactor = calibration.fudgeFactor;
      const effectiveFudge = fudgeFactor ?? 1.0;

      // ── Scheduler meta (project start, units, capacity, focus) ──
      const sched = await api.getSchedule(mapId);

      // ── Focus factor (capacity leakage) — velocity line only ──
      // Fraction of calendar time reaching planned work; stretches the
      // velocity-adjusted finish so it reflects real throughput, not just
      // estimation bias. Default 1.0 = no effect.
      const focusFactor = clampFocusFactor(sched.focusFactor);

      const MS_PER_DAY = 86_400_000;
      const projectStart = new Date(sched.projectStartDate);
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const anchor = today > projectStart ? today : projectStart;
      // Finish dates are the day the work ends — its last (working) day —
      // so finishing on the target date is on time, not a day late (#110).
      const addCalendarDays = (base: Date, days: number): Date => {
        const d = new Date(base.getTime());
        d.setUTCDate(d.getUTCDate() + Math.ceil(days) - 1);
        return d;
      };
      // Model days (planned, fudge-scaled) land on the map's calendar (#110):
      // working days once a holiday calendar is set. Measured rates stay on
      // the calendar — they were measured per calendar day.
      const holidaySet = sched.workingCalendar ? new Set(sched.workingCalendar.holidays) : null;
      const startMapper = makeDayMapper(projectStart, holidaySet);
      const anchorMapper = makeDayMapper(anchor, holidaySet);
      const addModelDays = (base: Date, days: number): Date =>
        (base === anchor ? anchorMapper : startMapper).lastDay(days);
      const iso = (d: Date) => d.toISOString().slice(0, 10);
      const daysBetween = (a: Date, b: Date) =>
        Math.round((a.getTime() - b.getTime()) / MS_PER_DAY);

      // A scoped forecast (a version/milestone or subtree) must NOT read its
      // finish off the whole-map scheduler — its leaves land behind the entire
      // backlog there, so the date reflects the backlog, not the milestone.
      // Project the scope's own remaining effort against team capacity instead.
      const scoped = Boolean(versionId || nodeId || phaseId);
      const workers = Math.max(1, Math.floor(sched.workerCount ?? 1));
      let plannedFinishCalendarDays: number;
      let velocityFinishCalendarDays: number;
      let plannedFinishDate: Date;
      let velocityFinishDate: Date;
      let hasSchedulableEffort: boolean;

      if (scoped) {
        const cap = scopedCapacityDays(remainingEffort, {
          workers,
          unitsPerDay: sched.unitsPerDay,
          fudge: effectiveFudge,
          focusFactor,
        });
        plannedFinishCalendarDays = cap.plannedCalendarDays;
        velocityFinishCalendarDays = cap.velocityCalendarDays;
        plannedFinishDate = addModelDays(anchor, plannedFinishCalendarDays);
        velocityFinishDate = addModelDays(anchor, velocityFinishCalendarDays);
        hasSchedulableEffort = remainingEffort > 0;
      } else {
        // Whole map: the critical-path scheduler IS the right answer.
        const scopedIds = new Set(leaves.map((l) => l.id));
        const maxComputedEnd = sched.schedule
          .filter((s) => scopedIds.has(s.nodeId))
          .reduce((m, s) => Math.max(m, s.computedEnd), 0);
        plannedFinishCalendarDays = maxComputedEnd / sched.unitsPerDay;
        plannedFinishDate = addModelDays(projectStart, plannedFinishCalendarDays);
        const elapsedFromStart = Math.max(0, startMapper.toOffset(anchor));
        const remainingSchedulerDays = Math.max(0, plannedFinishCalendarDays - elapsedFromStart);
        velocityFinishCalendarDays = (remainingSchedulerDays * effectiveFudge) / focusFactor;
        velocityFinishDate = addModelDays(anchor, velocityFinishCalendarDays);
        hasSchedulableEffort = maxComputedEnd > 0;
      }

      // ── Fold in the measured NET delivery rate (net of rework) ──
      // The focus-factor line above is a manual knob. When the map has a
      // connected repo, velocity_report measures the real throughput net of
      // rework — use it directly: calendar days = remaining ÷ net rate.
      // Falls back to the focus-based line when unavailable.
      let velocityBasis = `fudge ${effectiveFudge.toFixed(2)}x${focusFactor < 1 ? `, focus ${focusFactor.toFixed(2)}` : ''}`;
      // ── Independent ticket model: open leaves ÷ net ticket rate ──
      // Counts tickets instead of summing estimates, so unestimated open
      // work (invisible to the day model) still weighs in. The two models
      // disagreeing hard is itself a signal: the estimate scale has
      // drifted from the ticket granularity.
      let ticketFinishDate: Date | null = null;
      let netTicketsPerDay: number | null = null;
      let ticketBasis = '';
      // How much of THIS scope's own history stands behind the forecast
      // (#342/#343): its completions in the measuring window decide both
      // the evidence state and whether the ticket model may use its own pace.
      let windowDays = 56;
      let ownStats = ownCompletionStats(leaves, windowDays);
      if (remainingEffort > 0 || remainingTickets > 0) {
        try {
          const vel = await api.getVelocity(mapId);
          const rt = vel.repoThroughput;
          if (remainingEffort > 0 && rt && rt.netRatePerDay > 0) {
            velocityFinishCalendarDays = remainingEffort / rt.netRatePerDay;
            velocityFinishDate = addCalendarDays(anchor, velocityFinishCalendarDays);
            velocityBasis = `net rate ${rt.netRatePerDay.toFixed(2)} ${data.map.effortUnit ?? 'units'}/day, ${Math.round(rt.reworkFraction * 100)}% rework — measured ${vel.windowDays}d`;
          }
          const mapTicketsRate =
            vel.rates?.netTicketsPerDay ??
            (vel.completionEvents >= 3
              ? (vel.completionEvents / vel.windowDays) * (1 - (rt?.reworkFraction ?? 0))
              : null);
          windowDays = vel.rates?.windowDays ?? vel.windowDays;
          ownStats = ownCompletionStats(leaves, windowDays);
          const choice = chooseTicketRate({
            scoped,
            ownCompletions: ownStats.inWindow,
            firstOwnCompletion: ownStats.firstInWindow,
            windowDays,
            mapRatePerDay: mapTicketsRate,
            mapCompletions: vel.completionEvents,
            reworkFraction: rt?.reworkFraction ?? 0,
          });
          if (choice.ratePerDay != null && choice.ratePerDay > 0 && remainingTickets > 0) {
            netTicketsPerDay = choice.ratePerDay;
            ticketBasis = choice.basis;
            ticketFinishDate = addCalendarDays(anchor, remainingTickets / choice.ratePerDay);
          }
        } catch {
          /* velocity/repo unavailable — keep the focus-based line */
        }
      }

      // ── Target date resolution ──
      let targetDate: string | null = null;
      let targetSource = '';
      if (versionId) {
        try {
          const versions = await api.listVersions(data.map.id);
          const v = versions.find((v) => v.id === versionId);
          if (v?.targetDate) {
            targetDate = v.targetDate.slice(0, 10);
            targetSource = `version "${v.name}"`;
          }
        } catch {
          /* fall through to node dueDates */
        }
      }
      if (!targetDate && phaseId) {
        const phase = (data.map.phases ?? []).find((p) => p.id === phaseId);
        if (phase?.targetDate) {
          targetDate = phase.targetDate.slice(0, 10);
          targetSource = `phase "${phase.name}"`;
        }
      }
      if (!targetDate && targetDates.length > 0) {
        targetDate = targetDates.sort().slice(-1)[0].slice(0, 10);
        targetSource = 'max leaf dueDate';
      }

      const evidence = assessForecastEvidence({
        scoped,
        stats: ownStats,
        windowDays,
        targetDate,
        openLeaves: remainingTickets,
      });
      const notMeasurable = evidence.state === 'not_measurable';

      // Verdict on the PRIMARY (velocity) line. Same helper the Releases
      // table renders as its Confidence badge, so agents and humans read
      // one judgement instead of arbitrating two dates themselves.
      const confidence = assessForecastConfidence({
        velocityHorizonDays: remainingEffort > 0 ? velocityFinishCalendarDays : null,
        ticketHorizonDays:
          netTicketsPerDay != null && netTicketsPerDay > 0 && remainingTickets > 0
            ? remainingTickets / netTicketsPerDay
            : null,
        unestimatedOpenLeaves: remainingTicketsUnestimated,
        openLeaves: remainingTickets,
      });
      const headline = forecastHeadline({
        evidence,
        plannedDate: hasSchedulableEffort ? iso(plannedFinishDate) : null,
        velocityDate: remainingEffort > 0 ? iso(velocityFinishDate) : null,
        ticketDate: ticketFinishDate ? iso(ticketFinishDate) : null,
        crossCheck: confidence.level,
        fudgeFactor,
        openLeaves: remainingTickets,
        unestimatedOpenLeaves: remainingTicketsUnestimated,
      });

      // ── Format output ──
      const unit = data.map.effortUnit ?? 'units';
      const lines: string[] = [];
      lines.push(`Completion forecast — ${scopeLabel}`);
      lines.push('');
      // One answer first (#319): the reader who opens this for a single
      // number gets one date, how far to trust it, and the spread.
      if (headline.date) {
        const spread = headline.range && headline.range.from !== headline.range.to
          ? `; models span ${headline.range.from} – ${headline.range.to}`
          : '';
        lines.push(`Headline:            ~${headline.date} (${headline.confidence} confidence — ${headline.reason}${spread})`);
      } else {
        lines.push(`Headline:            no date — ${headline.reason}`);
      }
      if (scoped) lines.push(`Evidence:            ${evidence.note}`);
      lines.push('');
      lines.push(`Tasks in scope:      ${leaves.length}`);
      lines.push(
        `  Without estimate:  ${noEstimateLeaves}` +
          (noEstimateLeaves > 0
            ? remainingTicketsUnestimated > 0
              ? ` (${remainingTicketsUnestimated} still open ⚠)`
              : ' (all complete — no effect on the forecast)'
            : ''),
      );
      lines.push(`Total estimated:     ${totalEffort.toFixed(2)} ${unit}`);
      lines.push(`Remaining:           ${remainingEffort.toFixed(2)} ${unit}`);
      lines.push('');
      if (fudgeFactor != null) {
        const ownSamples = scoped ? calibrationSamplesFromNodes(leaves).length : null;
        lines.push(
          `Velocity calibration: fudge = ${fudgeFactor.toFixed(2)}x (${calibration.organicCount} organic samples, ${calibration.organicDays.toFixed(1)} estimate-days` +
            (ownSamples != null ? ` — map-wide; ${ownSamples} of them in this scope` : '') +
            ')',
        );
        // A fudge far from 1 means the estimate UNIT is broken, not the
        // team's pace — at 0.10x a "1d" node is really ~1h of work, and
        // every downstream number is unit-fiction until the estimates
        // are recalibrated (defaults 0.1-0.25d, not 1-2d).
        if (fudgeFactor < 0.5 || fudgeFactor > 2) {
          lines.push(
            `⚠ UNCALIBRATED: fudge ${fudgeFactor.toFixed(2)}x means the estimate unit itself is off by ${fudgeFactor < 1 ? (1 / fudgeFactor).toFixed(0) : fudgeFactor.toFixed(0)}x — treat the planned and velocity dates below as unit-fiction until estimates are re-baselined (target defaults 0.1-0.25d per ticket). The ticket model counts tickets and does not use estimates.`,
          );
        }
      } else if (calibration.note != null) {
        lines.push(`Velocity calibration: ${calibration.note}`);
      } else {
        lines.push(`Velocity calibration: no data (need leaves with both estimate + actual); using 1.00x`);
      }
      if (focusFactor < 1) {
        lines.push(`Focus factor:         ${focusFactor.toFixed(2)} (${Math.round(focusFactor * 100)}% of calendar time reaches planned work — set via update_map)`);
      } else {
        lines.push(`Focus factor:         1.00 (full capacity assumed — run velocity_report to measure it from history, then set via update_map)`);
      }
      lines.push('');

      if (hasSchedulableEffort) {
        const basis = scoped
          ? `capacity: ${remainingEffort.toFixed(1)} ${unit} ÷ ${workers} worker(s) from ${iso(anchor)}`
          : `scheduler, project start ${sched.projectStartDate}`;
        lines.push(`Planned finish:      ${iso(plannedFinishDate)} (${basis})`);
      } else {
        lines.push(`Planned finish:      (no remaining effort in scope)`);
      }
      if (remainingEffort > 0) {
        lines.push(`Velocity-adjusted:   ${iso(velocityFinishDate)} (${velocityFinishCalendarDays.toFixed(1)} calendar days from ${iso(anchor)}, ${velocityBasis})`);
      } else {
        lines.push(`Velocity-adjusted:   already complete`);
      }
      if (ticketFinishDate != null && netTicketsPerDay != null) {
        const unestNote =
          remainingTicketsUnestimated > 0
            ? `; counts ${remainingTicketsUnestimated} unestimated leaf(s) the day model can't see`
            : '';
        lines.push(`Ticket model:        ${iso(ticketFinishDate)} (${remainingTickets} open tickets ÷ ${netTicketsPerDay.toFixed(2)}/day — ${ticketBasis}${unestNote})`);
      } else if (remainingTickets > 0) {
        lines.push(`Ticket model:        unavailable (${remainingTickets} open tickets; need ≥3 organic completions in the window)`);
      }

      if (notMeasurable) {
        // No verdict without own history (#343): the cross-check compares two
        // projections of the MAP's pace, not this scope's.
        lines.push(`Confidence:          · not yet measurable — no verdict until this scope has completions of its own`);
      } else {
        const confidenceIcon =
          confidence.level === 'agree' ? '✓' : confidence.level === 'caution' ? '⚠' : '·';
        lines.push(`Confidence:          ${confidenceIcon} ${confidence.level} — ${confidence.note}`);
      }

      if (targetDate) {
        lines.push('');
        lines.push(`Target:              ${targetDate} (${targetSource})`);
        const targetDateObj = new Date(targetDate);
        // A negative slip is BUFFER — unspent room between the projection and
        // the committed date — not evidence the release is running early.
        // Name it so, or readers spend it.
        const slipLine = (label: string, days: number) =>
          days > 0
            ? `${label.padEnd(20)} ${days} days late`
            : days < 0
              ? `${label.padEnd(20)} ${Math.abs(days)} days buffer`
              : `${label.padEnd(20)} exactly on target (no buffer)`;
        if (notMeasurable) {
          lines.push(`Vs target:           no slip verdict yet — the dates above are the map's pace applied to this scope`);
        } else if (hasSchedulableEffort) {
          lines.push(slipLine('Planned vs target:', daysBetween(plannedFinishDate, targetDateObj)));
        }
        if (!notMeasurable && remainingEffort > 0) {
          lines.push(slipLine('Velocity vs target:', daysBetween(velocityFinishDate, targetDateObj)));
        }
        if (!notMeasurable && ticketFinishDate != null) {
          lines.push(slipLine('Ticket vs target:', daysBetween(ticketFinishDate, targetDateObj)));
        }
      } else {
        lines.push('');
        lines.push(`Target:              (no target date set)`);
      }

      if (remainingTicketsUnestimated > 0) {
        lines.push('');
        lines.push(`⚠ ${remainingTicketsUnestimated} OPEN task(s) have no estimate — excluded from the day model, but the ticket model counts them.`);
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'risk_scan',
  'Surface project risks across a map/subtree/version/phase: stalled in-progress work, leaves without estimates, in-flight overruns (actual > estimate), fragile critical-path nodes (on CP with problems), unassigned P0/P1 leaves, waits on outside parties to ask for now (a leadTime leaf with no requestedAt whose last day to ask without delaying the plan is within askWithinDays), and work waiting on a predecessor in another map of the product that is behind there (behind_elsewhere, naming that map). Use this before planning sessions to catch problems early. Pass `category` to drill into one bucket; pass `limit` (default 20, max 1000) to see more than the top of each list.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Scope to this node and its descendants'),
    versionId: z.string().optional().describe('Scope to leaves tagged with this version'),
    phaseId: z.string().optional().describe('Scope to leaves in this phase (nearest phaseId on the leaf→root path decides, like the UI phase filter)'),
    stalledDays: z.number().int().min(1).default(7).describe('Days since last update before in-progress work is flagged as stalled (default 7)'),
    category: z
      .enum(['stalled', 'no_estimate', 'overruns', 'unassigned_high_prio', 'fragile_cp', 'ask_now', 'behind_elsewhere'])
      .optional()
      .describe('Show only one risk category instead of all seven — useful for paging through a long list.'),
    askWithinDays: z
      .number()
      .int()
      .min(0)
      .default(7)
      .describe('ask_now: flag a wait not yet requested when its last day to ask is at most this many days away (default 7). Overdue asks always show.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(20)
      .describe('Max items shown per category before the "… and N more" truncation footer (default 20, max 1000).'),
  },
  async ({ mapId, nodeId, versionId, phaseId, stalledDays, category, askWithinDays, limit }) => {
    try {
      const data = await api.getMap(mapId);
      const scope = scopedLeaves(data, { nodeId, versionId, phaseId });
      if (!scope.ok) return toolError(scope.error);
      const { leaves, scopeLabel } = scope;

      if (leaves.length === 0) {
        return toolResult(`No leaf nodes in scope (${scopeLabel}).`);
      }

      // Which status ids mean "in progress"?
      const inProgressStatusIds = new Set(
        (data.map.statusWorkflow ?? [])
          .filter((s) => s.category === 'in_progress')
          .map((s) => s.id),
      );
      const isInProgress = (n: typeof leaves[number]) =>
        n.status != null && inProgressStatusIds.has(n.status);

      const staleCutoff = Date.now() - stalledDays * 86_400_000;

      // ── Risk buckets ──
      const stalled: typeof leaves = [];
      const noEstimate: typeof leaves = [];
      const overruns: Array<{ node: typeof leaves[number]; ratio: number }> = [];
      const unassignedHighPrio: typeof leaves = [];

      for (const leaf of leaves) {
        if ((leaf.percentComplete ?? 0) >= 100) continue; // only risks on incomplete work

        if (isInProgress(leaf) && new Date(leaf.updatedAt).getTime() < staleCutoff) {
          stalled.push(leaf);
        }
        // A wait on someone outside the team has a lead time, not an estimate (#654).
        if (leaf.effortEstimate == null && !((leaf.leadTime ?? 0) > 0)) {
          noEstimate.push(leaf);
        }
        if (
          leaf.effortEstimate != null &&
          leaf.effortEstimate > 0 &&
          leaf.actualEffort != null &&
          leaf.actualEffort > leaf.effortEstimate * 1.2
        ) {
          overruns.push({ node: leaf, ratio: leaf.actualEffort / leaf.effortEstimate });
        }
        if (
          (leaf.priority === 'P0' || leaf.priority === 'P1') &&
          (leaf.assigneeIds?.length ?? 0) === 0
        ) {
          unassignedHighPrio.push(leaf);
        }
      }

      // ── Fragile critical path: CP leaves that also appear in any risk bucket ──
      let cpIds = new Set<string>();
      // Waits to ask for now (#654): not requested, last day to ask is close.
      const askNow: Array<{ node: typeof leaves[number]; latestAskDate: string; days: number; waitingOn: string | null }> = [];
      // Waiting on a predecessor in another map that is behind there (Products 6/7).
      const behindElsewhereList: BehindElsewhere<typeof leaves[number]>[] = [];
      try {
        const sched = await api.getSchedule(mapId);
        cpIds = new Set(sched.criticalPath?.path ?? []);
        behindElsewhereList.push(...behindElsewhere(leaves, data.nodes, sched.foreignPredecessors ?? []));
        const today = Date.parse(new Date().toISOString().slice(0, 10));
        const inScope = new Map(leaves.map((l) => [l.id, l]));
        for (const a of sched.askBy ?? []) {
          const node = inScope.get(a.nodeId);
          if (!node) continue;
          const days = Math.round((Date.parse(a.latestAskDate) - today) / 86_400_000);
          if (days <= askWithinDays) askNow.push({ node, latestAskDate: a.latestAskDate, days, waitingOn: a.waitingOn });
        }
        askNow.sort((a, b) => a.days - b.days);
      } catch {
        /* best-effort — no CP if scheduler fails */
      }
      const cpScopedLeaves = leaves.filter((l) => cpIds.has(l.id));
      const riskIds = new Set<string>([
        ...stalled.map((n) => n.id),
        ...noEstimate.map((n) => n.id),
        ...overruns.map((o) => o.node.id),
        ...unassignedHighPrio.map((n) => n.id),
        ...behindElsewhereList.map((b) => b.node.id),
      ]);
      const fragileCP = cpScopedLeaves.filter(
        (l) => riskIds.has(l.id) || l.healthSignal === 'behind' || l.healthSignal === 'at_risk',
      );

      // ── Format ──
      const unit = data.map.effortUnit ?? 'units';
      const fmtNode = (n: typeof leaves[number]) => {
        const bits: string[] = [`${n.id} ${n.text}`];
        if (n.priority) bits.push(`[${n.priority}]`);
        if (n.status) {
          const s = data.map.statusWorkflow?.find((s) => s.id === n.status);
          bits.push(`(${s?.name ?? n.status})`);
        }
        return bits.join(' ');
      };

      const totalRisks =
        stalled.length + noEstimate.length + overruns.length + unassignedHighPrio.length + fragileCP.length + askNow.length + behindElsewhereList.length;

      const lines: string[] = [];
      lines.push(`Risk scan — ${scopeLabel}`);
      lines.push(`Incomplete leaves: ${leaves.filter((l) => (l.percentComplete ?? 0) < 100).length} / ${leaves.length}`);
      lines.push(`Total risk flags:  ${totalRisks}`);
      if (category) lines.push(`Filtered to category: ${category}`);
      lines.push('');

      const shows = (c: typeof category | string) => !category || category === c;

      if (shows('stalled')) {
        lines.push(`## Stalled WIP (in-progress, no update in ${stalledDays}+ days): ${stalled.length}`);
        if (stalled.length === 0) {
          lines.push('  ✓ None');
        } else {
          for (const n of stalled.slice(0, limit)) {
            const daysSince = Math.floor((Date.now() - new Date(n.updatedAt).getTime()) / 86_400_000);
            lines.push(`  - ${fmtNode(n)} — ${daysSince}d since update`);
          }
          if (stalled.length > limit) lines.push(`  … and ${stalled.length - limit} more (raise \`limit\` or pass \`category: "stalled"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('no_estimate')) {
        lines.push(`## No-estimate leaves: ${noEstimate.length}`);
        if (noEstimate.length === 0) {
          lines.push('  ✓ None');
        } else {
          for (const n of noEstimate.slice(0, limit)) {
            lines.push(`  - ${fmtNode(n)}`);
          }
          if (noEstimate.length > limit) lines.push(`  … and ${noEstimate.length - limit} more (raise \`limit\` or pass \`category: "no_estimate"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('overruns')) {
        lines.push(`## Overruns (actual > 1.2× estimate, still incomplete): ${overruns.length}`);
        if (overruns.length === 0) {
          lines.push('  ✓ None');
        } else {
          const sorted = [...overruns].sort((a, b) => b.ratio - a.ratio);
          for (const { node, ratio } of sorted.slice(0, limit)) {
            lines.push(
              `  - ${fmtNode(node)} — est ${node.effortEstimate} ${unit}, actual ${node.actualEffort} ${unit} (${ratio.toFixed(2)}x)`,
            );
          }
          if (sorted.length > limit) lines.push(`  … and ${sorted.length - limit} more (raise \`limit\` or pass \`category: "overruns"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('unassigned_high_prio')) {
        lines.push(`## Unassigned P0/P1 leaves: ${unassignedHighPrio.length}`);
        if (unassignedHighPrio.length === 0) {
          lines.push('  ✓ None');
        } else {
          for (const n of unassignedHighPrio.slice(0, limit)) {
            lines.push(`  - ${fmtNode(n)}`);
          }
          if (unassignedHighPrio.length > limit) lines.push(`  … and ${unassignedHighPrio.length - limit} more (raise \`limit\` or pass \`category: "unassigned_high_prio"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('fragile_cp')) {
        lines.push(`## Fragile critical path (CP leaves with risks or poor health): ${fragileCP.length}`);
        if (fragileCP.length === 0) {
          lines.push(
            cpIds.size === 0
              ? '  (scheduler returned no critical path)'
              : '  ✓ None',
          );
        } else {
          for (const n of fragileCP.slice(0, limit)) {
            lines.push(`  - ${fmtNode(n)} — health ${n.healthSignal}`);
          }
          if (fragileCP.length > limit) lines.push(`  … and ${fragileCP.length - limit} more (raise \`limit\` or pass \`category: "fragile_cp"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('ask_now')) {
        lines.push(`## Ask now (waits not requested, last day to ask within ${askWithinDays} days): ${askNow.length}`);
        if (askNow.length === 0) {
          lines.push('  ✓ None');
        } else {
          for (const a of askNow.slice(0, limit)) {
            const who = a.waitingOn ? ` from ${a.waitingOn}` : '';
            const when = a.days < 0 ? `${-a.days}d overdue — the plan already slips` : a.days === 0 ? 'today' : `in ${a.days}d`;
            lines.push(`  - ${fmtNode(a.node)} — ask${who} by ${a.latestAskDate} (${when}), lead time ${a.node.leadTime}. Set requestedAt once asked.`);
          }
          if (askNow.length > limit) lines.push(`  … and ${askNow.length - limit} more (raise \`limit\` or pass \`category: "ask_now"\` to see them)`);
        }
        lines.push('');
      }

      if (shows('behind_elsewhere')) {
        lines.push(`## Waiting on work that is behind in another map: ${behindElsewhereList.length}`);
        if (behindElsewhereList.length === 0) {
          lines.push('  ✓ None');
        } else {
          for (const b of behindElsewhereList.slice(0, limit)) {
            lines.push(`  - ${fmtNode(b.node)} — waits on ${b.on}, behind there (projected ${b.end})`);
          }
          if (behindElsewhereList.length > limit) lines.push(`  … and ${behindElsewhereList.length - limit} more (raise \`limit\` or pass \`category: "behind_elsewhere"\` to see them)`);
        }
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

// Shared with the engine via core, so an id plan_lint prints is one plan_fix accepts.
const LINT_RULES = LINT_RULE_IDS;

server.tool(
  'plan_lint',
  'Check plan QUALITY (hygiene) and SYNC, not execution risk — the coaching counterpart to risk_scan. Runs 22 deterministic checks ordered basics-first: unestimated leaves, oversized leaves, stale progress, overdue-but-never-replanned, calibration drift, missing done-criteria, stale plan, dates without dependencies, sprint state vs dates (ended or started while still planned, overlapping sprints — the Sprint panel\'s signals); a requirements pack (must-requirements with no estimated work, acceptances gone stale since sign-off, must-requirements with no target version); and a sync pack that cross-checks the map against itself, its linked issues and its repository (status vs % complete, done parents with open children, node vs issue open/closed state, done tickets with no pull request on the forge, blocker text on finished nodes, tickets bouncing through the claim queue, in-progress tickets nobody works on, two nodes tracking one issue, and a repo the map names but can no longer reach — no connection binds it, or the forge refuses its token, which silently stops sync, triage and the fleet). Every finding explains why it matters (one teaching sentence) and names the fix. Scope with nodeId (subtree), versionId, or cycleId (sprint). UNSCOPED calls default to the map\'s ACTIVE release lane (the work being dispatched right now) — pass scope:"all" to lint the whole map; map-level checks (calibration-drift, stale-plan, dates-without-dependencies, sprint-state, broken-repo-connection, the requirements pack) always evaluate the whole map. Use this as the clean-up starting point when issues, code and map have drifted apart. See docs/plan-linter.md for the rule rationale.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Scope to this node and its descendants'),
    versionId: z.string().optional().describe('Scope to leaves tagged with this version (directly or via an ancestor)'),
    cycleId: z.string().optional().describe('Scope to leaves assigned to this sprint/cycle (directly or via an ancestor) — lint a sprint before committing to it'),
    stalledDays: z.number().int().min(1).default(7).describe('Days without a progress update before in-progress work counts as stale (default 7)'),
    rule: z.enum(LINT_RULES).optional().describe('Run only this one rule instead of all of them'),
    limit: z.number().int().min(1).max(1000).default(20).describe('Max findings listed per rule (default 20)'),
    scope: z.enum(['all']).optional().describe('Pass "all" to lint the whole map instead of the active-lane default (only relevant when no other scope is given)'),
  },
  async ({ mapId, nodeId, versionId, cycleId, stalledDays, rule, limit, scope }) => {
    try {
      // The rules run server-side (packages/server/src/lint/engine.ts) so
      // the MCP tool and the plan-health panel share one engine; this
      // handler only formats. Dismissed findings (panel) are excluded
      // from counts and listings but summarized per rule.
      const report = await api.getLint(mapId, { nodeId, versionId, cycleId, stalledDays, rule, scope });

      const lines: string[] = [];
      lines.push(`Plan lint — ${report.scopeLabel}`);
      if (report.scope?.defaultedToLane) {
        lines.push('(scoped to the active lane by default — pass scope:"all" to lint the whole map)');
      }
      lines.push(`Plan health: ${report.warnCount} warning(s), ${report.infoCount} suggestion(s)`);
      if (rule) lines.push(`Filtered to rule: ${rule}`);
      lines.push('');

      const clean: string[] = [];
      const muted: string[] = [];
      const skippedRules: string[] = [];
      for (const r of report.rules) {
        if (r.skipped) {
          skippedRules.push(`${r.ruleId} (${r.skipped})`);
          continue;
        }
        if (r.ruleMuted) {
          muted.push(r.ruleId);
          continue;
        }
        const active = r.findings.filter((f) => !f.dismissed);
        if (active.length === 0) {
          clean.push(r.dismissedCount > 0 ? `${r.ruleId} (${r.dismissedCount} dismissed)` : r.ruleId);
          continue;
        }
        lines.push(
          `## [${r.severity}] ${r.ruleId}: ${active.length}${r.dismissedCount > 0 ? ` (+${r.dismissedCount} dismissed)` : ''} — ${r.title}`,
        );
        lines.push(`Why: ${r.why}`);
        lines.push(`Fix: ${r.fix}`);
        for (const f of active.slice(0, limit)) {
          const bits: string[] = [f.nodeId ? `${f.nodeId} ${f.nodeText}` : '(map-level)'];
          if (f.priority) bits.push(`[${f.priority}]`);
          bits.push(`— ${f.detail}`);
          if (f.actions && f.actions.length > 0) {
            bits.push(`[fix: ${f.actions.map((a) => a.id).join(' | ')}]`);
          }
          lines.push(`  - ${bits.join(' ')}`);
        }
        if (active.length > limit) {
          lines.push(`  … and ${active.length - limit} more (raise \`limit\` or pass \`rule: "${r.ruleId}"\`)`);
        }
        lines.push('');
      }

      if (clean.length > 0) lines.push(`✓ Clean: ${clean.join(', ')}`);
      if (muted.length > 0) lines.push(`🔕 Muted on this map: ${muted.join(', ')}`);
      if (skippedRules.length > 0) lines.push(`⚠ Skipped: ${skippedRules.join(', ')}`);
      if (report.warnCount + report.infoCount === 0 && skippedRules.length === 0) {
        lines.push('');
        lines.push('The plan is in good shape — every check passed.');
      } else if (report.rules.some((r) => r.findings.some((f) => !f.dismissed && f.actions?.length))) {
        lines.push('');
        lines.push('Findings marked [fix: …] can be applied with plan_fix(mapId, ruleId, nodeId, action).');
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'plan_fix',
  'Apply one of the fixes a plan_lint finding offers (the [fix: …] ids in its output). The write goes through the normal node path — change history, live update, outbound issue sync — exactly like an edit by hand; issue-side fixes write to the forge and stamp the link state. Actions: mark-done (status to the done state + 100 %), reopen (status to todo, 0 %, the linked issue reopens via sync), close-issue / reopen-issue (on the forge directly), clear-blocker (blockedReason + blocked tag, status back to todo if it was blocked), park (status blocked + tag, claim released — for a ticket a broken worker keeps bouncing), requeue (back to the pull queue: todo, progress kept, claim released), needs-human (the next step is for a person: needs-human tag, the blocker text — and the note — go to the top of the description as "Next step (a person)", blocker cleared; pass `note` = the one action, unless the blocker text already says it, and `doneMeans` = when it is done), move-to-map (misfiled-repo: the ticket moves to the map that plans the repo it names — as move_node_to_map). The server refuses an action the rule does not offer. Nothing is applied without this explicit call; run plan_lint first and pick per finding.',
  {
    mapId: z.string().describe('The map ID'),
    ruleId: z.enum(LINT_RULES).describe('The rule the finding belongs to (validates that the action fits)'),
    nodeId: z.string().describe('The node the finding points at'),
    action: z.enum(LINT_ACTION_IDS).describe("One of the ids listed in the finding's [fix: …]"),
    note: z.string().optional().describe('For park: appended to the blocker reason when the node has none yet. For needs-human: the person\'s next step, written at the top of the description'),
    doneMeans: z.string().max(DONE_MEANS_MAX).optional().describe('For needs-human: when that step is done, one short line (e.g. "The store lists the build"), so the person knows when to press Done. Written with the step (the note or the blocker text)'),
  },
  async ({ mapId, ruleId, nodeId, action, note, doneMeans }) => {
    try {
      const r = await api.applyLintFix(mapId, { ruleId, nodeId, action, note, doneMeans });
      const lines = [`Applied ${r.action} to "${r.node.text}" (${r.node.id})`];
      if (r.changedFields.length > 0) {
        lines.push(`Changed: ${r.changedFields.join(', ')} → status ${r.node.status ?? 'unset'}, ${r.node.percentComplete ?? 0}%`);
      }
      if (r.issue) lines.push(`Issue ${r.issue.externalId} is now ${r.issue.state}`);
      if (r.moved) {
        lines.push(`Moved to map ${r.moved.toMapName} (${r.moved.toMapId})${r.moved.movedIds.length > 1 ? ` with ${r.moved.movedIds.length - 1} node(s) below it` : ''}`);
        for (const n of r.moved.notes) lines.push(`- ${n}`);
      }
      lines.push('Re-run plan_lint to confirm the finding cleared.');
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'lint_runs',
  "The daily self-check: once a day plan_lint (scope all) runs on every active map that opted in (update_map lintAutoFix: rule → true). Safe fixes are applied through plan_fix's write path (a done leaf below 100 % → mark-done; a fleet worker's own blocker note on a done node → clear-blocker; a stalled ticket with a merged PR → mark-done, a worker's orphan idle 24 h → requeue — each opt-in per map with update_map lintAutoFix); findings that need a person become asks on the Questions card (list_asks: lint-<rule>-<node>, options are the finding's fixes or \"Leave it\"); hygiene counts go into one line per map in the daily mail. This lists what each run did per map: fixed / asked / counted. Pass run:true with a mapId to run it on that map now (needs edit; replaces today's run).",
  {
    mapId: z.string().optional().describe('One map; omit for every map you can view'),
    days: z.number().int().min(1).max(90).default(1).describe('Runs from this many days back (default 1 = today)'),
    run: z.boolean().optional().describe('Run the check on mapId now instead of listing'),
  },
  async ({ mapId, days, run }) => {
    try {
      let runs: LintRun[];
      if (run) {
        if (!mapId) return toolResult('run:true needs a mapId.');
        runs = [await api.runLintNow(mapId)];
      } else {
        runs = (await api.listLintRuns({ mapId, days })).runs;
      }
      if (runs.length === 0) return toolResult('No daily-check runs in that window.');
      const lines: string[] = [];
      for (const r of runs) {
        const fixed = r.fixed.filter((f) => f.ok);
        const digest = lintDigestLine(r.digest);
        lines.push(`## ${r.mapName ?? r.mapId} — ${r.day} (ran ${r.ranAt.slice(11, 16)} UTC): fixed ${fixed.length}, asked ${r.asked.length}${digest ? `, hygiene: ${digest}` : ''}`);
        if (r.error) lines.push(`  ⚠ run failed: ${r.error}`);
        for (const f of r.fixed) lines.push(`  - ${f.ok ? 'fixed' : 'FAILED'} ${f.action} (${f.ruleId}) ${f.nodeId} ${f.nodeText}${f.error ? ` — ${f.error}` : ''}`);
        for (const a of r.asked) lines.push(`  - asked (${a.ruleId}) ${a.nodeId} ${a.nodeText} — ${a.detail}`);
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'alert_digest',
  'Generate a markdown alert digest for push delivery (email/slack/webhook). Reports threshold-triggered alerts only: versions past target, P0 nodes that are behind, overdue leaves, unassigned P0/P1 leaves, and a broken triage pipeline (many pending decisions failing with one error). Returns nothing if no alerts. Pipe the output to your delivery channel of choice — MindBlown does not send the message itself.',
  {
    mapId: z.string().describe('The map ID'),
  },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);
      const leaves = data.nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);
      const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      const today = new Date().toISOString().slice(0, 10);

      // Slipped versions: targetDate < today AND any contributing leaf incomplete
      const versions = await api.listVersions(data.map.id).catch(() => []);
      const slippedVersions: Array<{ name: string; targetDate: string; incomplete: number }> = [];
      for (const v of versions) {
        if (!v.targetDate) continue;
        if (v.targetDate.slice(0, 10) >= today) continue;
        // Effective version, inherited from the nearest tagged ancestor (#357).
        const contributing = leaves.filter((l) => effectiveVersionId(l.id, nodeById) === v.id && (l.percentComplete ?? 0) < 100);
        if (contributing.length > 0) {
          slippedVersions.push({
            name: v.name,
            targetDate: v.targetDate.slice(0, 10),
            incomplete: contributing.length,
          });
        }
      }

      // P0 nodes that are behind
      const p0Behind = leaves.filter(
        (n) => n.priority === 'P0' && n.healthSignal === 'behind' && (n.percentComplete ?? 0) < 100,
      );

      // Unassigned P0/P1
      const unassignedHigh = leaves.filter(
        (n) =>
          (n.priority === 'P0' || n.priority === 'P1') &&
          (n.assigneeIds?.length ?? 0) === 0 &&
          (n.percentComplete ?? 0) < 100,
      );

      // Overdue leaves (dueDate passed, not complete)
      const overdue = leaves.filter(
        (n) => n.dueDate != null && n.dueDate < today && (n.percentComplete ?? 0) < 100,
      );

      // Triage failing right now (#320) is an alert of its own; a recovered
      // pipeline with leftover rows is not — push delivery would repeat it
      // until every row is re-classified.
      const triageState = await api.getTriagePipeline(mapId).catch(() => null);
      const triageLine = triageState?.broken ? triagePipelineLine(triageState) : null;

      const totalAlerts =
        slippedVersions.length +
        p0Behind.length +
        unassignedHigh.length +
        overdue.length +
        (triageLine ? 1 : 0);

      if (totalAlerts === 0) {
        return toolResult(`No alerts for "${data.map.name}" — all clear.`);
      }

      const lines: string[] = [];
      lines.push(`# 🚨 ${data.map.name} — ${totalAlerts} alert(s)`);
      lines.push('');

      if (triageLine) {
        lines.push('## Triage');
        lines.push(`- ${triageLine}`);
        lines.push('');
      }

      if (slippedVersions.length > 0) {
        lines.push(`## Versions past target (${slippedVersions.length})`);
        for (const v of slippedVersions) {
          lines.push(`- **${v.name}** — was due ${v.targetDate}, ${v.incomplete} incomplete leaf(s)`);
        }
        lines.push('');
      }
      if (p0Behind.length > 0) {
        lines.push(`## P0 behind (${p0Behind.length})`);
        for (const n of p0Behind.slice(0, 20)) {
          lines.push(`- 🔴 **${n.text}**${n.dueDate ? ` (due ${n.dueDate})` : ''}`);
        }
        lines.push('');
      }
      if (overdue.length > 0) {
        lines.push(`## Overdue (${overdue.length})`);
        for (const n of overdue.slice(0, 20)) {
          lines.push(`- **${n.text}** — due ${n.dueDate}, ${n.percentComplete ?? 0}% done`);
        }
        if (overdue.length > 20) lines.push(`- _… and ${overdue.length - 20} more_`);
        lines.push('');
      }
      if (unassignedHigh.length > 0) {
        lines.push(`## Unassigned high-priority (${unassignedHigh.length})`);
        for (const n of unassignedHigh.slice(0, 20)) {
          lines.push(`- [${n.priority}] **${n.text}**`);
        }
        if (unassignedHigh.length > 20) lines.push(`- _… and ${unassignedHigh.length - 20} more_`);
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'scope_simulate',
  'What-if simulation: apply a list of patches (remove/add/update nodes) to the map in-memory and return before/after totals + planned finish dates. Use to evaluate "what if we cut this feature?" or "what if we add 5 more days?". No persistence.',
  {
    mapId: z.string().describe('The map ID'),
    patches: z
      .array(
        z.union([
          z.object({
            action: z.literal('remove'),
            nodeId: z.string(),
          }),
          z.object({
            action: z.literal('add'),
            parentId: z.string(),
            text: z.string(),
            effortEstimate: z.number(),
            dueDate: z.string().nullable().optional(),
          }),
          z.object({
            action: z.literal('update'),
            nodeId: z.string(),
            effortEstimate: z.number().nullable().optional(),
            startDate: z.string().nullable().optional(),
            dueDate: z.string().nullable().optional(),
            percentComplete: z.number().nullable().optional(),
          }),
        ]),
      )
      .min(1)
      .describe('List of patches to apply in-memory'),
  },
  async ({ mapId, patches }) => {
    try {
      const { before, after } = await api.simulateMap(mapId, patches);
      const data = await api.getMap(mapId);
      const unit = data.map.effortUnit ?? 'units';

      const fmtDelta = (b: number, a: number) => {
        const d = a - b;
        const sign = d > 0 ? '+' : d < 0 ? '' : '±';
        return `${sign}${d.toFixed(2)}`;
      };
      const fmtDateDelta = (b: string | null, a: string | null) => {
        if (!b || !a) return 'n/a';
        const ms = new Date(a).getTime() - new Date(b).getTime();
        const days = Math.round(ms / 86_400_000);
        if (days === 0) return 'no change';
        return `${days > 0 ? '+' : ''}${days} days`;
      };

      const lines: string[] = [];
      lines.push(`Scope simulation — ${patches.length} patch(es)`);
      lines.push('');
      for (const p of patches) {
        if (p.action === 'remove') lines.push(`  - remove ${p.nodeId}`);
        else if (p.action === 'add') lines.push(`  + add "${p.text}" (${p.effortEstimate} ${unit}) under ${p.parentId}`);
        else lines.push(`  ~ update ${p.nodeId}: ${JSON.stringify({ effortEstimate: p.effortEstimate, percentComplete: p.percentComplete, startDate: p.startDate, dueDate: p.dueDate })}`);
      }
      lines.push('');
      lines.push('                    | before     after      Δ');
      lines.push('--------------------|-----------|----------|--------');
      lines.push(`Leaves              | ${String(before.leafCount).padStart(9)} ${String(after.leafCount).padStart(9)}  ${fmtDelta(before.leafCount, after.leafCount)}`);
      lines.push(`Total scope (${unit})    | ${before.totalScope.toFixed(2).padStart(9)} ${after.totalScope.toFixed(2).padStart(9)}  ${fmtDelta(before.totalScope, after.totalScope)} ${unit}`);
      lines.push(`Remaining (${unit})       | ${before.totalRemaining.toFixed(2).padStart(9)} ${after.totalRemaining.toFixed(2).padStart(9)}  ${fmtDelta(before.totalRemaining, after.totalRemaining)} ${unit}`);
      lines.push(`Done (${unit})            | ${before.totalDone.toFixed(2).padStart(9)} ${after.totalDone.toFixed(2).padStart(9)}  ${fmtDelta(before.totalDone, after.totalDone)} ${unit}`);
      lines.push(`Progress (%)        | ${before.weightedProgress.toFixed(1).padStart(9)} ${after.weightedProgress.toFixed(1).padStart(9)}  ${fmtDelta(before.weightedProgress, after.weightedProgress)} pts`);
      lines.push(`No-estimate leaves  | ${String(before.noEstimateCount).padStart(9)} ${String(after.noEstimateCount).padStart(9)}  ${fmtDelta(before.noEstimateCount, after.noEstimateCount)}`);
      lines.push('');
      lines.push(`Planned finish:`);
      lines.push(`  before:  ${before.plannedFinishDate ?? '(none)'}`);
      lines.push(`  after:   ${after.plannedFinishDate ?? '(none)'}`);
      lines.push(`  shift:   ${fmtDateDelta(before.plannedFinishDate, after.plannedFinishDate)}`);

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

/**
 * Products 3/7: a single-map digest for `mapId`, or — with `productId`, which
 * wins (the in-app chat always passes its map) — the digest of each map of the
 * product the caller can view, one section per map under a product header.
 */
async function perMapOrProduct(mapId: string | undefined, productId: string | undefined, run: (mapId: string) => Promise<string>): Promise<string> {
  if (!productId) {
    if (!mapId) throw new Error('Pass mapId or productId');
    return run(mapId);
  }
  const product = (await api.listProducts()).find((p) => p.id === productId);
  if (!product) throw new Error(`Product ${productId} not found (list_products shows the ones you can see)`);
  const maps = product.maps.filter((m) => !m.archivedAt);
  if (maps.length === 0) return `# ${product.name}\n_No map of this product you can view._`;
  const sections: string[] = [];
  for (const m of maps) sections.push(await run(m.id));
  return [`# ${product.name} — ${maps.length} map(s): ${maps.map((m) => m.name).join(', ')}`, ...sections].join('\n\n---\n\n');
}

/** status_digest for one map. */
async function statusDigest(mapId: string, sinceDays: number): Promise<string> {
  const data = await api.getMap(mapId);
  const leaves = data.nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);
  const inProgressIds = new Set(
    (data.map.statusWorkflow ?? [])
      .filter((s) => s.category === 'in_progress')
      .map((s) => s.id),
  );

  // Current state buckets
  const inProgress = leaves.filter(
    (n) => n.status != null && inProgressIds.has(n.status) && (n.percentComplete ?? 0) < 100,
  );
  const behind = leaves.filter(
    (n) => n.healthSignal === 'behind' && (n.percentComplete ?? 0) < 100,
  );
  const atRisk = leaves.filter(
    (n) => n.healthSignal === 'at_risk' && (n.percentComplete ?? 0) < 100,
  );

  // Change-log driven sections
  const { events } = await api.getChangeHistory(mapId, { sinceDays, limit: 1000 });

  // Just-completed: percentComplete crossed to 100 in window
  const completedNodeIds = new Set<string>();
  for (const e of events) {
    if (
      e.eventType === 'node.field_changed' &&
      e.fieldName === 'percentComplete' &&
      Number(e.newValue ?? 0) >= 100 &&
      e.nodeId
    ) {
      completedNodeIds.add(e.nodeId);
    }
  }
  const justCompleted = leaves.filter((n) => completedNodeIds.has(n.id));

  // Recently changed nodes (any field_changed in window, excluding completion which we show separately)
  const changedNodeIds = new Set<string>();
  for (const e of events) {
    if (e.eventType === 'node.field_changed' && e.nodeId && !completedNodeIds.has(e.nodeId)) {
      changedNodeIds.add(e.nodeId);
    }
  }
  const recentlyChanged = data.nodes.filter((n) => changedNodeIds.has(n.id)).slice(0, 15);

  // Scope flow (lightweight, like burnup totals only)
  let scopeAdded = 0;
  let scopeRemoved = 0;
  let completedEffort = 0;
  const estimateById = new Map<string, number>();
  for (const l of leaves) estimateById.set(l.id, l.effortEstimate ?? 0);
  for (const e of events) {
    if (e.eventType === 'node.created') {
      const nv = e.newValue as { effortEstimate?: number | null } | null;
      scopeAdded += nv?.effortEstimate ?? 0;
    } else if (e.eventType === 'node.deleted') {
      const ov = e.oldValue as { effortEstimate?: number | null; isLeaf?: boolean } | null;
      if (ov?.isLeaf) scopeRemoved += ov.effortEstimate ?? 0;
    } else if (e.eventType === 'node.field_changed' && e.fieldName === 'effortEstimate') {
      const delta = Number(e.newValue ?? 0) - Number(e.oldValue ?? 0);
      if (delta > 0) scopeAdded += delta;
      else scopeRemoved += -delta;
    } else if (e.eventType === 'node.field_changed' && e.fieldName === 'percentComplete') {
      const delta = Number(e.newValue ?? 0) - Number(e.oldValue ?? 0);
      const est = e.nodeId ? (estimateById.get(e.nodeId) ?? 0) : 0;
      if (est > 0) completedEffort += est * (delta / 100);
    }
  }

  // ── Slippage, honest without due dates (#321) — see slippageLines ──
  let releaseRows: api.ReleaseTrendRow[] = [];
  try {
    releaseRows = (await api.getReleaseForecast(mapId, { trendDays: sinceDays })).releases;
  } catch {
    /* forecast unavailable — the event-based signals still stand */
  }

  const unit = data.map.effortUnit ?? 'units';
  const fmtNode = (n: typeof leaves[number]) => {
    const bits: string[] = [`**${n.text}**`];
    if (n.priority) bits.push(`[${n.priority}]`);
    if (n.dueDate) bits.push(`(due ${n.dueDate})`);
    return bits.join(' ');
  };

  const lines: string[] = [];
  lines.push(`# Status digest — ${data.map.name}`);
  lines.push(`*Window: last ${sinceDays} days*`);
  lines.push('');
  // Pace: estimated days finished per calendar day vs the plan — the
  // Cockpit's Pace card, one line.
  // 56 days = the forecast's own measurement (a repo-throughput cache
  // hit); the line reads its last 14 days, like the Cockpit card.
  const velocity = await api.getVelocity(mapId, { windowDays: 56 }).catch(() => null);
  if (velocity?.daily && velocity.daily.length > 0) {
    const pace = summarisePace(velocity.daily.slice(-14), velocity.nominalCapacity, velocity.effortUnit ?? 'days');
    lines.push(`**Pace:** ${pace.note} (today ${pace.today.toFixed(1)}, last 7 days ${pace.last7.toFixed(1)}, ${pace.windowDays} days ${pace.window.toFixed(1)})`);
    lines.push('');
  }
  // Triage itself failing (#320) leads — it explains a quiet Inbox.
  const triageLine = triagePipelineLine(await api.getTriagePipeline(mapId).catch(() => null));
  if (triageLine) {
    lines.push(triageLine);
    lines.push('');
  }

  lines.push(`## Done in window (${justCompleted.length})`);
  if (justCompleted.length === 0) {
    lines.push('_Nothing completed in the window._');
  } else {
    for (const n of justCompleted) lines.push(`- ${fmtNode(n)}`);
  }
  lines.push('');

  lines.push(`## In progress now (${inProgress.length})`);
  if (inProgress.length === 0) {
    lines.push('_Nothing in progress._');
  } else {
    for (const n of inProgress.slice(0, 15)) {
      lines.push(`- ${fmtNode(n)} — ${n.percentComplete ?? 0}%`);
    }
    if (inProgress.length > 15) lines.push(`- _… and ${inProgress.length - 15} more_`);
  }
  lines.push('');

  lines.push(
    ...slippageLines({
      releaseRows,
      events,
      nodes: data.nodes,
      sinceDays,
      unit,
      completedEffort,
      completedCount: justCompleted.length,
      completedWithEstimate: justCompleted.filter((n) => (n.effortEstimate ?? 0) > 0).length,
      openLeaves: leaves.filter((n) => (n.percentComplete ?? 0) < 100).length,
      eventsTruncated: events.length >= 1000,
      fmtNode,
    }),
  );
  lines.push('');

  lines.push(`## Behind (${behind.length}) / At risk (${atRisk.length})`);
  if (behind.length === 0 && atRisk.length === 0) {
    // Date health only sees dated work: say how much of it there is.
    const open = leaves.filter((n) => (n.percentComplete ?? 0) < 100);
    const dated = open.filter((n) => n.dueDate != null).length;
    lines.push(
      open.length > 0 && dated < open.length / 2
        ? `_No dated item is behind or at risk — but only ${dated} of ${open.length} open items have a due date, so this says little; see Slippage above._`
        : '_All work on track._',
    );
  } else {
    for (const n of behind.slice(0, 10)) lines.push(`- 🔴 ${fmtNode(n)}`);
    for (const n of atRisk.slice(0, 10)) lines.push(`- 🟡 ${fmtNode(n)}`);
  }
  lines.push('');

  lines.push(`## Recently changed (${recentlyChanged.length})`);
  if (recentlyChanged.length === 0) {
    lines.push('_No field changes in the window._');
  } else {
    for (const n of recentlyChanged) lines.push(`- ${fmtNode(n)}`);
  }
  lines.push('');

  lines.push(`## Scope flow`);
  const netScope = scopeAdded - scopeRemoved;
  lines.push(`- Scope added: +${scopeAdded.toFixed(2)} ${unit}`);
  lines.push(`- Scope removed: -${scopeRemoved.toFixed(2)} ${unit}`);
  lines.push(`- Net change: ${netScope >= 0 ? '+' : ''}${netScope.toFixed(2)} ${unit}`);
  lines.push(`- Effort completed: ${completedEffort.toFixed(2)} ${unit}`);

  return lines.join('\n');
}

server.tool(
  'status_digest',
  'Generate a markdown status digest for a map: what was done, what is in progress, what slipped, what is behind/at-risk, what changed recently, and scope flow over the window. "Slippage" works without due dates: how far each open release\'s forecast moved since the window start, items pulled into an active release, estimates that grew, reopened work, and a red flag when no estimated effort was completed. Combines current map state with the change_events log and the release-forecast snapshots. Useful for standups, weekly reviews, or feeding into a narrative AI summary.',
  {
    mapId: z.string().optional().describe('The map ID — or productId'),
    productId: z.string().min(1).optional().describe('A product ID (list_products): the digest of each of its maps you can view, one section per map (instead of mapId)'),
    sinceDays: z.number().int().min(1).max(90).default(7).describe('Look-back window in days'),
  },
  async ({ mapId, productId, sinceDays }) => {
    try {
      return toolResult(await perMapOrProduct(mapId, productId, (id) => statusDigest(id, sinceDays)));
    } catch (err) {
      return toolError(err);
    }
  },
);

/** blocked_digest for one map (Products 3/7: run per map of a product). */
async function blockedDigest(mapId: string, versionId: string | undefined, scopeNodeId: string | undefined): Promise<string> {
  const data = await api.getMap(mapId);

  // Build subtree filter once if scopeNodeId provided
  const allowedIds = new Set<string>();
  if (scopeNodeId) {
    const childrenOf = new Map<string, string[]>();
    for (const n of data.nodes) childrenOf.set(n.id, n.childrenIds ?? []);
    const stack = [scopeNodeId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (allowedIds.has(id)) continue;
      allowedIds.add(id);
      for (const c of childrenOf.get(id) ?? []) stack.push(c);
    }
  }

  const leaves = data.nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);
  const inScope = leaves.filter((n) => {
    if (scopeNodeId && !allowedIds.has(n.id)) return false;
    if (versionId && n.versionId !== versionId) return false;
    return true;
  });

  // Done work is not blocked — the Cockpit's rule (status category done
  // OR 100 %), applied to every list below so the counts add up.
  const doneStatusIds = new Set(
    (data.map.statusWorkflow ?? []).filter((s) => s.category === 'done').map((s) => s.id),
  );
  const isDone = (n: (typeof inScope)[number]) =>
    (n.percentComplete ?? 0) >= 100 || (n.status != null && (doneStatusIds.has(n.status) || n.status.toLowerCase() === 'done'));
  const blocked = inScope.filter((n) => n.isBlocked && !isDone(n));
  const manual = blocked.filter((n) => n.blockedBy?.manual);
  const depWaiting = blocked.filter((n) => !n.blockedBy?.manual && (n.blockedBy?.predecessorIds.length ?? 0) > 0);

  // Map ids → titles for predecessor lookups
  const titleById = new Map<string, string>();
  for (const n of data.nodes) titleById.set(n.id, n.text);
  // Predecessors in another map of the product: "<map>: <ticket>" (map id), or "a ticket in another map".
  for (const f of data.foreignPredecessors ?? []) titleById.set(f.id, dependencyTargetText(f.id, undefined, data.foreignPredecessors));

  const fmtNode = (n: typeof inScope[number]) => {
    const bits: string[] = [`**${n.text}**`];
    if (n.priority) bits.push(`[${n.priority}]`);
    if (n.dueDate) bits.push(`(due ${n.dueDate})`);
    const assigneeCount = n.assigneeIds?.length ?? 0;
    if (assigneeCount > 0) bits.push(`${assigneeCount} assignee${assigneeCount === 1 ? '' : 's'}`);
    return bits.join(' ');
  };

  // Parents with blocked descendants, counted from `blocked` so done leaves stay out
  const blockedBelow = blockedBelowCounts(blocked, data.nodes);
  const blockedSubtrees = data.nodes.filter((n) => {
    if (scopeNodeId && !allowedIds.has(n.id)) return false;
    return blockedBelow.has(n.id);
  });

  const lines: string[] = [];
  const scopeNote =
    scopeNodeId
      ? ` (scope: subtree of "${titleById.get(scopeNodeId) ?? scopeNodeId}")`
      : versionId
        ? ` (version ${versionId})`
        : '';
  lines.push(`# Blocked — ${data.map.name}${scopeNote}`);
  lines.push('');

  // In progress with nobody on it (server-side findStalled) — not a
  // blocker, but the same "needs a decision" list, scoped like the rest.
  const inScopeIds = new Set(inScope.map((n) => n.id));
  const blockedIds = new Set(blocked.map((n) => n.id));
  const stalled = (data.stalled ?? []).filter((s) => inScopeIds.has(s.nodeId) && !blockedIds.has(s.nodeId));

  if (blocked.length === 0 && stalled.length === 0) {
    lines.push('_Nothing blocked. 🎉_');
    return lines.join('\n');
  }

  lines.push(
    `**${blocked.length} blocked leaf node(s)** — ${manual.length} manual, ${depWaiting.length} waiting on dependencies` +
      (stalled.length > 0 ? `; **${stalled.length} stalled** (in progress, nobody working on it).` : '.'),
  );
  lines.push('');

  // By cause and unblocker (#322) — the same grouping the PM Cockpit
  // and the Blocked panel show: one action for one person, not 200
  // free-text reasons. Done leaves are not blockers.
  const causeGroups = groupBlockers([
    ...[...manual, ...depWaiting].map((n) => ({ id: n.id, blockedReason: n.blockedReason ?? null, predecessorIds: n.blockedBy?.predecessorIds ?? [] })),
    ...stalled.map((s) => ({ id: s.nodeId, blockedReason: null, predecessorIds: [], stalled: true })),
  ]);
  if (causeGroups.length > 0) {
    lines.push(`## By cause (${causeGroups.length})`);
    for (const g of causeGroups) {
      const sample = g.nodeIds.slice(0, 3).map((id) => `"${titleById.get(id) ?? id}"`).join(', ');
      lines.push(`- **${g.label}** — ${g.nodeIds.length}: ${sample}${g.nodeIds.length > 3 ? ', …' : ''}`);
    }
    lines.push('');
  }

  lines.push(...stalledSectionLines(stalled, (id) => titleById.get(id) ?? id));

  if (manual.length > 0) {
    lines.push(`## Manually blocked (${manual.length})`);
    for (const n of manual.slice(0, 30)) {
      lines.push(`- 🔒 ${fmtNode(n)} — "${n.blockedReason ?? ''}"`);
    }
    if (manual.length > 30) lines.push(`- _… and ${manual.length - 30} more_`);
    lines.push('');
  }

  if (depWaiting.length > 0) {
    lines.push(`## Waiting on dependencies (${depWaiting.length})`);
    for (const n of depWaiting.slice(0, 30)) {
      const predTitles = (n.blockedBy?.predecessorIds ?? [])
        .map((pid) => titleById.get(pid) ?? pid)
        .map((t) => `"${t}"`)
        .join(', ');
      lines.push(`- ⛓ ${fmtNode(n)} — blocked by: ${predTitles}`);
    }
    if (depWaiting.length > 30) lines.push(`- _… and ${depWaiting.length - 30} more_`);
    lines.push('');
  }

  if (blockedSubtrees.length > 0) {
    lines.push(`## Blocked subtrees (${blockedSubtrees.length})`);
    for (const n of blockedSubtrees.slice(0, 15)) {
      lines.push(`- 📁 **${n.text}** — ${blockedBelow.get(n.id)} blocked leaf(s) below`);
    }
    if (blockedSubtrees.length > 15) lines.push(`- _… and ${blockedSubtrees.length - 15} more_`);
  }

  return lines.join('\n');
}

server.tool(
  'blocked_digest',
  'List every blocked node across a map. A node counts as blocked if its `blockedReason` is set (manual) OR it has an incomplete Finish-to-Start predecessor (derived). Also lists STALLED leaves — in progress, no claim held, no change for 2+ hours (typically a worker that died mid-ticket and had its claim released) — with progress, idle time and the last claim holder; those need a decision (park or reopen). Output leads with the blockers grouped BY CAUSE and unblocker (stalled, orphaned claims, code done but cannot merge, waiting on a named decision — per person, PR in review, external party, predecessor tasks, other) — the same grouping as the PM Cockpit and the Blocked panel — then lists manual vs dependency-waiting with blocker text or predecessor titles. Use this to triage what is stuck before a standup or to decide what to unblock first.',
  {
    mapId: z.string().optional().describe('The map ID — or productId'),
    productId: z.string().min(1).optional().describe('A product ID (list_products): the digest of each of its maps you can view, one section per map (instead of mapId)'),
    versionId: z.string().optional().describe('Limit to nodes targeting this version'),
    scopeNodeId: z.string().optional().describe('Limit to descendants of this node'),
  },
  async ({ mapId, productId, versionId, scopeNodeId }) => {
    try {
      if (productId && (versionId || scopeNodeId)) throw new Error('versionId and scopeNodeId belong to one map — not with productId');
      return toolResult(await perMapOrProduct(mapId, productId, (id) => blockedDigest(id, versionId, scopeNodeId)));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'burnup',
  'Burnup / scope-creep detector over a time window. Reports current scope and completed effort, plus the flow through the window: scope added, scope removed, effort completed — per day and in total. Flags when scope is growing faster than completion. Uses change_events, so only shows flow since the change-history feature was deployed.',
  {
    mapId: z.string().describe('The map ID'),
    sinceDays: z.number().int().min(1).max(365).default(14).describe('Look-back window in days'),
    showDaily: z.boolean().default(true).describe('Include the daily breakdown table'),
  },
  async ({ mapId, sinceDays, showDaily }) => {
    try {
      const data = await api.getMap(mapId);
      const leaves = data.nodes.filter((n) => (n.childrenIds?.length ?? 0) === 0);

      // Current cumulative totals
      let currentScope = 0;
      let currentCompleted = 0;
      const estimateById = new Map<string, number>();
      for (const l of leaves) {
        const est = l.effortEstimate ?? 0;
        const prog = l.percentComplete ?? 0;
        currentScope += est;
        currentCompleted += est * (prog / 100);
        estimateById.set(l.id, est);
      }

      const { events: rawEvents } = await api.getChangeHistory(mapId, {
        sinceDays,
        limit: 1000,
      });
      // getChangeHistory returns desc — walk ascending for intuitive daily flow.
      const eventsAsc = [...rawEvents].reverse();

      type Bucket = { scopeAdded: number; scopeRemoved: number; completed: number; eventCount: number };
      const buckets = new Map<string, Bucket>();
      const bump = (day: string, key: keyof Bucket, val: number) => {
        let b = buckets.get(day);
        if (!b) {
          b = { scopeAdded: 0, scopeRemoved: 0, completed: 0, eventCount: 0 };
          buckets.set(day, b);
        }
        b[key] += val;
      };

      for (const e of eventsAsc) {
        const day = e.createdAt.slice(0, 10);
        bump(day, 'eventCount', 1);

        if (e.eventType === 'node.created') {
          const nv = e.newValue as { effortEstimate?: number | null } | null;
          const est = nv?.effortEstimate ?? 0;
          if (est > 0) bump(day, 'scopeAdded', est);
        } else if (e.eventType === 'node.deleted') {
          const ov = e.oldValue as {
            effortEstimate?: number | null;
            percentComplete?: number | null;
            isLeaf?: boolean;
          } | null;
          if (ov?.isLeaf && ov.effortEstimate != null) {
            bump(day, 'scopeRemoved', ov.effortEstimate);
          }
        } else if (e.eventType === 'node.field_changed') {
          if (e.fieldName === 'effortEstimate') {
            const oldEst = Number(e.oldValue ?? 0);
            const newEst = Number(e.newValue ?? 0);
            const delta = newEst - oldEst;
            if (delta > 0) bump(day, 'scopeAdded', delta);
            else if (delta < 0) bump(day, 'scopeRemoved', -delta);
          } else if (e.fieldName === 'percentComplete') {
            const oldProg = Number(e.oldValue ?? 0);
            const newProg = Number(e.newValue ?? 0);
            const deltaProg = newProg - oldProg;
            // Use current estimate as a proxy — for v1, cross-time estimate
            // drift is rare enough to ignore.
            const est = e.nodeId ? (estimateById.get(e.nodeId) ?? 0) : 0;
            if (est > 0) bump(day, 'completed', est * (deltaProg / 100));
          }
        }
      }

      let totalScopeAdded = 0;
      let totalScopeRemoved = 0;
      let totalCompleted = 0;
      for (const b of buckets.values()) {
        totalScopeAdded += b.scopeAdded;
        totalScopeRemoved += b.scopeRemoved;
        totalCompleted += b.completed;
      }
      const netScope = totalScopeAdded - totalScopeRemoved;

      const unit = data.map.effortUnit ?? 'units';
      const pct = currentScope > 0 ? (currentCompleted / currentScope) * 100 : 0;

      const lines: string[] = [];
      lines.push(`Burnup — ${sinceDays} day window`);
      lines.push('');
      lines.push(`Current scope:     ${currentScope.toFixed(2)} ${unit}`);
      lines.push(`Current completed: ${currentCompleted.toFixed(2)} ${unit} (${pct.toFixed(1)}%)`);
      lines.push('');
      lines.push(`## Flow through window`);
      lines.push(`Scope added:       +${totalScopeAdded.toFixed(2)} ${unit}`);
      lines.push(`Scope removed:     -${totalScopeRemoved.toFixed(2)} ${unit}`);
      lines.push(`Net scope change:  ${netScope >= 0 ? '+' : ''}${netScope.toFixed(2)} ${unit}`);
      lines.push(`Effort completed:  ${totalCompleted.toFixed(2)} ${unit}`);
      lines.push('');

      const addRate = totalScopeAdded / sinceDays;
      const completionRate = totalCompleted / sinceDays;
      lines.push(`Scope-add rate:    ${addRate.toFixed(2)} ${unit}/day`);
      lines.push(`Completion rate:   ${completionRate.toFixed(2)} ${unit}/day`);

      if (totalScopeAdded > 0 || totalCompleted > 0) {
        if (totalScopeAdded === 0 && totalCompleted > 0) {
          lines.push(`✓ All flow was completion — no new scope added`);
        } else if (totalScopeAdded > 0 && totalCompleted >= totalScopeAdded) {
          lines.push(`✓ Completion keeping pace with scope growth (${(totalCompleted / totalScopeAdded).toFixed(2)}x)`);
        } else if (totalScopeAdded > 0 && totalCompleted < totalScopeAdded) {
          lines.push(
            `⚠ Scope growing faster than completion (${(totalCompleted / totalScopeAdded).toFixed(2)}x) — possible scope creep`,
          );
        }
      }

      if (showDaily) {
        lines.push('');
        lines.push(`## Daily detail`);
        const sortedDays = [...buckets.keys()].sort();
        if (sortedDays.length === 0) {
          lines.push(`(no change events in the last ${sinceDays} days)`);
        } else {
          lines.push('day         |  +scope  -scope | completed | events');
          lines.push('------------|----------------:|----------:|-------:');
          for (const d of sortedDays) {
            const b = buckets.get(d)!;
            lines.push(
              `${d}  | ${('+' + b.scopeAdded.toFixed(2)).padStart(7)} ${('-' + b.scopeRemoved.toFixed(2)).padStart(7)} | ${b.completed.toFixed(2).padStart(9)} | ${String(b.eventCount).padStart(6)}`,
            );
          }
        }
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'forecast_scorecard',
  'Grade the forecast models against reality. For every version that actually shipped (status transitioned to released), scores each historical daily snapshot\'s predicted finish dates — planned, velocity-adjusted (day model) and ticket model — against the real ship date, bucketed by lead time (how far out the prediction was made). Reports mean absolute error and bias (signed: positive = model predicts too late) per model per bucket, plus a verdict naming the empirically better model. Needs at least one released version with snapshot history; until then it reports what is missing. This is the closed loop that turns "are our estimates good?" from opinion into measurement.',
  {
    mapId: z.string().describe('The map ID'),
  },
  async ({ mapId }) => {
    try {
      const sc = await api.getForecastScorecard(mapId);
      const lines: string[] = [];
      lines.push('Forecast scorecard — predictions vs actual ship dates');
      lines.push('');
      if (sc.versionsScored.length === 0) {
        lines.push('No gradable history yet: needs at least one version whose status');
        lines.push('transitioned to released (stamping released_at) AND daily snapshots');
        lines.push('taken before that date. Snapshots are being written hourly — the');
        lines.push('scorecard fills in by itself as releases ship.');
        return toolResult(lines.join('\n'));
      }
      lines.push('Versions scored:');
      for (const v of sc.versionsScored) {
        lines.push(`  - ${v.name} shipped ${v.shippedOn} (${v.snapshots} snapshot(s) graded)`);
      }
      lines.push('');
      lines.push('Lead time | model    | samples | mean abs error | bias (+ = predicted too late)');
      for (const b of sc.buckets) {
        const models: Array<['planned' | 'velocity' | 'ticket', typeof b.planned]> = [
          ['planned', b.planned],
          ['velocity', b.velocity],
          ['ticket', b.ticket],
        ];
        for (const [name, m] of models) {
          if (!m) continue;
          lines.push(
            `${b.label.padEnd(9)} | ${name.padEnd(8)} | ${String(m.samples).padStart(7)} | ${m.meanAbsErrorDays.toFixed(1).padStart(11)} d | ${m.biasDays >= 0 ? '+' : ''}${m.biasDays.toFixed(1)} d`,
          );
        }
      }
      lines.push('');
      lines.push(sc.verdict ? `Verdict: ${sc.verdict}` : 'Verdict: not enough overlapping samples to compare the models yet.');
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'velocity_report',
  'Measure the empirical focus factor — the fraction of nominal capacity that actually reaches planned-ticket work — from completion history, and recommend a value for the map\'s focusFactor knob (settable via update_map). Reads estimate-weighted percentComplete deltas from change_events over a window (default 8 weeks), so it captures the drag of meetings/support/firefighting/unplanned work without inferring per-ticket duration. Batch writes (hygiene passes, sprint-close) are detected by shared timestamps and excluded from the clean rate. Read-only; it does not change the forecast — set the recommended value with update_map to apply it.',
  {
    mapId: z.string().describe('The map ID'),
    windowDays: z
      .number()
      .int()
      .min(7)
      .max(365)
      .default(56)
      .describe('Look-back window in calendar days (default 56 = 8 weeks). Idle days count against the rate — that is the point.'),
  },
  async ({ mapId, windowDays }) => {
    try {
      const v = await api.getVelocity(mapId, { windowDays });
      const unit = v.effortUnit ?? 'units';
      const lines: string[] = [];

      lines.push(`Velocity / focus factor — ${v.windowDays}-day window`);
      lines.push('');
      lines.push(`Completed (organic):  ${v.estCompleted.toFixed(2)} ${unit} across ${v.completionEvents} completion event(s), ${v.activeDays} active day(s)`);
      lines.push(`Delivery rate:        ${v.deliveryRate.toFixed(3)} ${unit}/calendar-day`);
      lines.push(`Nominal capacity:     ${v.nominalCapacity.toFixed(2)} ${unit}/day (workerCount ${v.workerCount} × ${v.unitsPerDay} ${unit}/day)`);
      lines.push('');
      // The pace is reported uncapped: the focus-factor knob tops out at
      // 1.00, and a team finishing 18× the plan's days must see 18×, not
      // "100%".
      const ratio = v.paceRatio ?? v.deliveryRate / Math.max(1e-9, v.nominalCapacity);
      lines.push(`Pace:                  ${ratio.toFixed(2)}× the plan (${(ratio * v.nominalCapacity).toFixed(2)} ${unit} of estimates finished per calendar day vs ${v.nominalCapacity.toFixed(2)} planned)`);
      if (ratio > 1) {
        lines.push(`Measured focus factor: 1.00 (capped — the knob only models LOSS of capacity). Above 1× either the estimates are larger than the work (get_estimation_accuracy) or more work tracks run in parallel than workerCount (${v.workerCount}) says — e.g. an agent fleet; set workerCount via update_map.`);
      } else {
        lines.push(`Measured focus factor: ${v.measuredFocusFactor.toFixed(2)} (${Math.round(v.measuredFocusFactor * 100)}% of nominal capacity reaches planned work)`);
      }
      lines.push(`Current map setting:   ${v.currentFocusFactor.toFixed(2)}`);
      lines.push('');

      if (v.bulkEventsExcluded > 0) {
        lines.push(`Excluded as bulk:     ${v.estCompletedExcludedAsBulk.toFixed(2)} ${unit} from ${v.bulkGroupsExcluded} batch write(s) (${v.bulkEventsExcluded} events sharing a timestamp — hygiene/sprint-close, not daily throughput)`);
        lines.push(`Raw incl. bulk:       ${v.deliveryRateRaw.toFixed(3)} ${unit}/day → focus ${v.measuredFocusFactorRaw.toFixed(2)}`);
        lines.push('');
      }

      if (!v.sampleSufficient) {
        lines.push(`⚠ Not enough organic completions to trust this yet (need ≥3, have ${v.completionEvents}). Treat the number as indicative, not a setting — let more work complete, then re-run.`);
      } else {
        lines.push(`→ To apply: update_map(mapId, focusFactor: ${v.measuredFocusFactor.toFixed(2)}). This stretches the velocity-adjusted completion_forecast to match real throughput.`);
      }

      // ── Net-of-rework rate + review latency (connected repo) ──
      const rt = v.repoThroughput;
      if (rt) {
        lines.push('');
        lines.push(`── Repo throughput (${rt.repo}, ${v.windowDays}d) — gross vs NET ──`);
        lines.push(`Merged PRs:           ${rt.merged}${rt.truncated ? ' (page cap hit — floor)' : ''}`);
        lines.push(`Rework share:         ${Math.round(rt.reworkFraction * 100)}% (${rt.reworkCount}/${rt.merged} merges are corrections of prior work)`);
        lines.push(`Gross rate:           ${rt.grossRatePerDay.toFixed(2)} ${unit}/day (what you'd forecast off — inflated)`);
        lines.push(`NET rate:             ${rt.netRatePerDay.toFixed(2)} ${unit}/day  ← forecast off THIS (gross × (1 − rework))`);
        lines.push(`Review latency:       median ${rt.medianLatencyHours.toFixed(1)}h | mean ${rt.meanLatencyHours.toFixed(1)}h | max ${rt.maxLatencyHours.toFixed(1)}h | ${rt.offlineMergeCount} waited >6h (reviewer offline)`);
        lines.push(`Rework detection: correction keyword AND a reference to another in-window PR (a fixup pointing at recent work) — not file-overlap; treat rework% as indicative.`);
      }

      lines.push('');
      lines.push(`Note: gross rate is measured in estimate units, so it assumes estimates are roughly unbiased (check get_estimation_accuracy). Idle calendar days are included by design, so the rate reflects real capacity, not burst speed.`);
      if (v.truncated) {
        lines.push(`⚠ Event window hit the fetch cap — the rate may be based on a partial window.`);
      }

      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

const CHANGE_EVENT_TYPES = [
  'node.created',
  'node.deleted',
  'node.moved',
  'node.field_changed',
  'version.field_changed',
  'map.field_changed',
  ...CLAIM_EVENT_TYPES,
] as const;

server.tool(
  'change_history',
  'Read the append-only change log for a map. Returns recent node mutations: creations, deletions, moves, field changes (estimate, progress, status, priority, dates, assignees, version/cycle), and the claim trail (node.claimed / node.released / node.pr_merged: which fleet worker picked a node up, when it was released and why, which PR delivered it). Filter by node, event type(s), field name, or a time window. Use this for "what changed since last review?" digests, audit trails, "who delivered this?", or to feed burnup trend lines. Requires change-events to have been recorded — only events since the feature shipped are present.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().optional().describe('Scope to a single node'),
    eventType: z
      .enum(CHANGE_EVENT_TYPES)
      .optional()
      .describe(
        'Filter by one event type. map.field_changed = map settings incl. the Leidang dispatch knobs (maxActiveClaims / dispatchGate / dispatchPolicy): who put the fleet on hold, when. node.claimed / node.released / node.pr_merged = the claim trail.',
      ),
    eventTypes: z
      .array(z.enum(CHANGE_EVENT_TYPES))
      .optional()
      .describe('Filter by several event types at once (e.g. the three claim-trail types for one node). Wins over eventType.'),
    fieldName: z
      .string()
      .optional()
      .describe('Filter by field name (only meaningful with eventType=node.field_changed)'),
    sinceDays: z.number().int().min(1).optional().describe('Only events from the last N days'),
    limit: z.number().int().min(1).max(1000).default(100).describe('Max events to return'),
  },
  async ({ mapId, nodeId, eventType, eventTypes, fieldName, sinceDays, limit }) => {
    try {
      const result = await api.getChangeHistory(mapId, {
        nodeId,
        eventType,
        eventTypes,
        fieldName,
        sinceDays,
        limit,
      });

      if (result.events.length === 0) {
        return toolResult(
          `No change events found${nodeId ? ` for node ${nodeId}` : ''}${sinceDays ? ` in the last ${sinceDays} days` : ''}.`,
        );
      }

      // Resolve node text from the current map for nicer output. Best-effort
      // — deleted nodes won't be in the current map, so fall back to the id.
      const data = await api.getMap(mapId).catch(() => null);
      const nodeTextById = new Map<string, string>();
      if (data) {
        for (const n of data.nodes) nodeTextById.set(n.id, n.text);
      }

      const fmtValue = (v: unknown): string => {
        if (v == null) return '∅';
        if (typeof v === 'string') return JSON.stringify(v);
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        return JSON.stringify(v);
      };

      const lines: string[] = [];
      lines.push(`Change history — ${result.events.length} event(s)`);
      lines.push('');
      for (const e of result.events) {
        const when = e.createdAt.slice(0, 19).replace('T', ' ');
        const nodeLabel = e.nodeId
          ? `${nodeTextById.get(e.nodeId) ?? '(deleted)'} [${e.nodeId.slice(0, 8)}]`
          : e.eventType.startsWith('map.')
            ? '(map settings)'
            : e.eventType.startsWith('version.')
              ? '(version)'
              : '(no node)';
        // "who" matters most for map settings (who put the fleet on hold?);
        // the log only carries the user id, so it is shown short.
        const by = e.userId ? `  by ${e.userId.slice(0, 8)}` : '';
        const claimLine = describeClaimEvent(e);
        if (claimLine !== null) {
          lines.push(`${when}  ${claimLine}  — ${nodeLabel}${by}`);
        } else if (e.eventType.endsWith('.field_changed')) {
          lines.push(
            `${when}  ${e.fieldName}: ${fmtValue(e.oldValue)} → ${fmtValue(e.newValue)}  — ${nodeLabel}${by}`,
          );
        } else if (e.eventType === 'node.restored') {
          lines.push(`${when}  restored  — ${nodeLabel}${by}`);
        } else if (e.eventType === 'node.created') {
          const newVal = e.newValue as { text?: string } | null;
          lines.push(`${when}  created: "${newVal?.text ?? ''}"  — ${nodeLabel}`);
        } else if (e.eventType === 'node.deleted') {
          const oldVal = e.oldValue as { text?: string } | null;
          lines.push(`${when}  deleted: "${oldVal?.text ?? ''}"  — ${e.nodeId?.slice(0, 8) ?? ''}`);
        } else if (e.eventType === 'node.moved') {
          const oldVal = e.oldValue as { parentId?: string } | null;
          const newVal = e.newValue as { parentId?: string } | null;
          lines.push(
            `${when}  moved: parent ${oldVal?.parentId?.slice(0, 8) ?? '∅'} → ${newVal?.parentId?.slice(0, 8) ?? '∅'}  — ${nodeLabel}`,
          );
        }
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'set_progress',
  'Set percent complete on a leaf node. When you start a ticket, pass etaMinutes too — your ETA, shown on the Kanban card.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID'),
    percent: z.number().min(0).max(100).describe('Percent complete (0-100)'),
    etaMinutes: z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30)
      .optional()
      .describe('Your ETA: minutes from now until you expect to be done. Pass it when you start and again whenever the estimate changes; stored as the node\'s expectedDoneAt.'),
  },
  async ({ mapId, nodeId, percent, etaMinutes }) => {
    try {
      const err = await assertLeafNode(mapId, nodeId, 'set progress');
      if (err) return toolResult(err);
      const expectedDoneAt =
        etaMinutes !== undefined ? new Date(Date.now() + etaMinutes * 60_000).toISOString() : undefined;
      await api.updateNode(mapId, nodeId, {
        percentComplete: percent,
        ...(expectedDoneAt !== undefined && { expectedDoneAt }),
      });
      return toolResult(
        `Set progress on ${nodeId} to ${percent}%.${expectedDoneAt ? ` ETA ${expectedDoneAt}.` : ''}`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'set_status',
  'Set status on a node. Returns a WIP limit warning if moving the node into an in_progress status pushes the map over its configured wipLimit (see update_map).',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID'),
    status: z.string().describe('Status value (must match map\'s status workflow)'),
  },
  async ({ mapId, nodeId, status }) => {
    try {
      const mapData = await api.getMap(mapId);
      const workflow = mapData.map.statusWorkflow ?? [];
      const match = workflow.find(
        (s) => s.id === status || s.name.toLowerCase() === status.toLowerCase(),
      );
      if (!match) {
        const valid = workflow.map((s) => `${s.id} (${s.name})`).join(', ');
        return toolError(
          `Invalid status "${status}". Valid statuses: ${valid || 'none defined'}`,
        );
      }
      await api.updateNode(mapId, nodeId, { status: match.id });

      // ── Soft WIP limit check ──
      // Only relevant when moving a leaf node into an in_progress status.
      const lines: string[] = [`Set status on ${nodeId} to "${match.name}" (${match.id}).`];
      const wipLimit = mapData.map.wipLimit ?? null;
      if (wipLimit != null && match.category === 'in_progress') {
        // Re-fetch to include the just-applied status change.
        const fresh = await api.getMap(mapId);
        const inProgressIds = new Set(
          (fresh.map.statusWorkflow ?? [])
            .filter((s) => s.category === 'in_progress')
            .map((s) => s.id),
        );
        const inProgressNodes = fresh.nodes.filter(
          (n) =>
            n.status != null &&
            inProgressIds.has(n.status) &&
            (n.childrenIds?.length ?? 0) === 0,
        );
        if (inProgressNodes.length > wipLimit) {
          lines.push('');
          lines.push(
            `⚠ WIP LIMIT WARNING: ${inProgressNodes.length} tasks are now in progress (limit: ${wipLimit}).`,
          );
          lines.push('Currently in progress:');
          for (const n of inProgressNodes.slice(0, 10)) {
            const marker = n.id === nodeId ? ' (just added)' : '';
            lines.push(`  - ${n.id} ${n.text}${marker}`);
          }
          if (inProgressNodes.length > 10) {
            lines.push(`  … and ${inProgressNodes.length - 10} more`);
          }
          lines.push('Consider finishing one before starting another.');
        }
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

/** The fleet's phase per ticket (#546) for get_wip_status; empty without a fleet or when the read fails. */
async function fleetPhaseTexts(mapId: string): Promise<Map<string, string>> {
  try {
    const read = await api.getFleetStatus(mapId);
    return wipPhaseTexts(read.hosts, new Date(read.now));
  } catch {
    return new Map();
  }
}

server.tool(
  'get_wip_status',
  'Report how many leaf nodes are currently in an in_progress status, list them, and compare against the map\'s wipLimit (set via update_map). Each entry says who holds its claim, or "(unclaimed)" — and "stalled" when nobody has touched it for 2+ hours (see blocked_digest). A fleet ticket also says where the fleet is with it (Setting up / Agent working / Waiting for CI / CI red / Merge conflict / No CI / Needs a human merge / Fixing) and for how long.',
  {
    mapId: z.string().describe('The map ID'),
  },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);
      const wipLimit = data.map.wipLimit ?? null;
      const inProgressIds = new Set(
        (data.map.statusWorkflow ?? [])
          .filter((s) => s.category === 'in_progress')
          .map((s) => s.id),
      );
      const inProgressNodes = data.nodes.filter(
        (n) =>
          n.status != null &&
          inProgressIds.has(n.status) &&
          (n.childrenIds?.length ?? 0) === 0,
      );
      const lines: string[] = [];
      lines.push(`Limit:   ${wipLimit == null ? 'unlimited' : wipLimit}`);
      lines.push(`Current: ${inProgressNodes.length}`);
      if (wipLimit != null) {
        const over = inProgressNodes.length > wipLimit;
        lines.push(`Over:    ${over ? 'yes ⚠' : 'no'}`);
      }
      const unclaimed = inProgressNodes.filter((n) => !n.claimedBySession).length;
      if (unclaimed > 0) lines.push(`Unclaimed: ${unclaimed}`);
      lines.push('');
      if (inProgressNodes.length === 0) {
        lines.push('No tasks currently in progress.');
      } else {
        const stalledById = new Map((data.stalled ?? []).map((s) => [s.nodeId, s]));
        const phases = await fleetPhaseTexts(mapId);
        lines.push('In progress:');
        for (const n of inProgressNodes) {
          lines.push(`  - ${n.id} ${n.text}${wipClaimMarker(n, stalledById, new Date(), phases.get(n.id))}`);
        }
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

// Note: ready_nodes, claim_node, release_node, conflict_scan are registered
// via the sharedTools loop above (they live in packages/tool-kit allTools).

server.tool(
  'set_priority',
  'Set priority on a node',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID'),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).describe('Priority level'),
  },
  async ({ mapId, nodeId, priority }) => {
    try {
      await api.updateNode(mapId, nodeId, { priority });
      return toolResult(`Set priority on ${nodeId} to ${priority}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'add_dependency',
  'Add a dependency between two nodes ("fromNode depends on toNode"). toNodeId may be a node in another map of the same product (cross-map dependency): the dependent is not pulled (get_next_ticket, ready_nodes) until that node is done in its own map, and get_map lists it as "<map name>: <ticket text>". A target in a map outside this map\'s product is refused (400 DEPENDENCY_VALIDATION_ERROR).',
  {
    mapId: z.string().describe('The map ID (of fromNodeId)'),
    fromNodeId: z.string().describe('The dependent node (downstream)'),
    toNodeId: z.string().describe('The dependency target (upstream) — in this map, or in another map of the same product'),
    type: z.enum(['FS', 'SS', 'FF', 'SF']).describe('Dependency type: FS=Finish-to-Start, SS=Start-to-Start, FF=Finish-to-Finish, SF=Start-to-Finish'),
    lag: z
      .number()
      .optional()
      .describe("Lag in the map's effort unit (default 0): positive delays the dependent, negative lets it overlap. For a wait on someone outside the team that several tasks hang on, prefer leadTime on that node (update_node) over a lag on every edge."),
  },
  async ({ mapId, fromNodeId, toNodeId, type, lag }) => {
    try {
      // Self-reference check
      if (fromNodeId === toNodeId) {
        return toolError('A node cannot depend on itself.');
      }

      const mapData = await api.getMap(mapId);
      const node = mapData.nodes.find((n) => n.id === fromNodeId);
      if (!node) {
        return toolResult(`Error: Node ${fromNodeId} not found in map ${mapId}.`);
      }

      // A target outside this map: the server checks it is in the same
      // product and runs the cycle check across the product's maps.
      const targetNode = mapData.nodes.find((n) => n.id === toNodeId);

      const existingDeps = node.dependencies ?? [];
      const alreadyExists = existingDeps.some(
        (d) => d.targetNodeId === toNodeId && d.type === type,
      );
      if (alreadyExists) {
        return toolResult(`Dependency already exists: ${fromNodeId} -> ${toNodeId} (${type}).`);
      }

      // Circular dependency check: can toNodeId reach fromNodeId via existing deps?
      const visited = new Set<string>();
      const stack: string[] = [toNodeId];
      const nodeIndex = new Map(mapData.nodes.map((n) => [n.id, n]));
      let circular = false;
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (current === fromNodeId) {
          circular = true;
          break;
        }
        if (visited.has(current)) continue;
        visited.add(current);
        const currentNode = nodeIndex.get(current);
        if (currentNode) {
          for (const dep of currentNode.dependencies) {
            stack.push(dep.targetNodeId);
          }
        }
      }
      if (circular) {
        return toolError(
          `Adding dependency ${fromNodeId} -> ${toNodeId} would create a circular dependency.`,
        );
      }

      const newDeps = [...existingDeps, { targetNodeId: toNodeId, type, lag: lag ?? 0 }];
      await api.updateNode(mapId, fromNodeId, { dependencies: newDeps });
      return toolResult(`Added dependency: ${fromNodeId} depends on ${toNodeId}${targetNode ? '' : ' (in another map of the product)'} (${type}${lag ? `, lag ${lag}` : ''}).`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'remove_dependency',
  'Remove a dependency from a node',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node that has the dependency'),
    targetNodeId: z.string().describe('The dependency target to remove'),
  },
  async ({ mapId, nodeId, targetNodeId }) => {
    try {
      const mapData = await api.getMap(mapId);
      const node = mapData.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return toolResult(`Error: Node ${nodeId} not found in map ${mapId}.`);
      }

      const existingDeps = node.dependencies ?? [];
      const newDeps = existingDeps.filter((d) => d.targetNodeId !== targetNodeId);

      if (newDeps.length === existingDeps.length) {
        return toolResult(`No dependency found from ${nodeId} to ${targetNodeId}.`);
      }

      await api.updateNode(mapId, nodeId, { dependencies: newDeps });
      return toolResult(`Removed dependency from ${nodeId} to ${targetNodeId}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

// ── Version tools ──────────────────────────────────────────────

server.tool(
  'list_versions',
  'List all versions for a map',
  {
    mapId: z.string().describe('The map ID'),
  },
  async ({ mapId }) => {
    try {
      const res = await api.listVersions(mapId);
      if (res.length === 0) return toolResult('No versions found.');
      const lines = res.map((v) =>
        `- ${v.name} (id: ${v.id}) [${v.status}]${v.targetDate ? ` target: ${v.targetDate}` : ''}${v.releasedAt ? ` shipped: ${v.releasedAt.slice(0, 10)}` : ''}`,
      );
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'create_version',
  'Create a new version/release scoped to a map',
  {
    mapId: z.string().describe('The map ID'),
    name: z.string().describe('Version name (e.g. "V1", "2.0")'),
    description: z.string().optional().describe('Version description'),
    targetDate: z.string().optional().describe('Target release date (ISO 8601)'),
  },
  async ({ mapId, name, description, targetDate }) => {
    try {
      const version = await api.createVersion(mapId, name, description, targetDate);
      return toolResult(`Created version "${name}" (id: ${version.id}).` + formatVersionWarnings(version.warnings));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'update_version',
  'Update a version — change its name, description, target date, or status. Pass null to clear description or targetDate. If the new target date puts this release out of order with its sortOrder/name order (e.g. V1 now dated after V1.5), the result carries an "Order warning" — the write still succeeds, but the forecast will chain releases in that date order, so re-check the dates.',
  {
    versionId: z.string().describe('The version ID'),
    name: z.string().optional().describe('New name'),
    description: z.string().nullable().optional().describe('New description (null clears)'),
    targetDate: z.string().nullable().optional().describe('Target release date (ISO 8601; null clears)'),
    status: z.enum(['planning', 'active', 'released', 'archived']).optional().describe('Lifecycle status'),
  },
  async ({ versionId, ...fields }) => {
    try {
      const cleanFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) cleanFields[k] = v;
      }
      if (Object.keys(cleanFields).length === 0) return toolResult('No fields to update.');
      const version = await api.updateVersion(versionId, cleanFields);
      return toolResult(
        `Updated version "${version.name}" (${Object.keys(cleanFields).join(', ')}).` +
          formatVersionWarnings(version.warnings),
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

// ── Sprint tools ────────────────────────────────────────────────

server.tool(
  'list_cycles',
  'List all sprints/cycles for a map',
  {
    mapId: z.string().describe('The map ID'),
  },
  async ({ mapId }) => {
    try {
      const cycles = await api.listCycles(mapId);
      if (cycles.length === 0) return toolResult('No sprints found.');
      const lines = cycles.map((c) =>
        `- ${c.name} (id: ${c.id}) [${c.status}] ${c.startDate} to ${c.endDate}${c.versionId ? ` version: ${c.versionId}` : ''}`,
      );
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'create_cycle',
  'Create a new sprint/cycle scoped to a map, optionally within a version',
  {
    mapId: z.string().describe('The map ID'),
    name: z.string().describe('Sprint name'),
    startDate: z.string().describe('Start date (ISO 8601)'),
    endDate: z.string().describe('End date (ISO 8601)'),
    versionId: z.string().optional().describe('Version ID this sprint belongs to (must be in the same map)'),
  },
  async ({ mapId, name, startDate, endDate, versionId }) => {
    try {
      const cycle = await api.createCycle(mapId, name, startDate, endDate, versionId);
      return toolResult(`Created sprint "${name}" (id: ${cycle.id}) from ${startDate} to ${endDate}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'assign_to_sprint',
  'Assign a node to a sprint',
  {
    cycleId: z.string().describe('The sprint/cycle ID'),
    nodeId: z.string().describe('The node ID to assign'),
  },
  async ({ cycleId, nodeId }) => {
    try {
      await api.assignNodeToCycle(cycleId, nodeId);
      return toolResult(`Assigned node ${nodeId} to sprint ${cycleId}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'unassign_from_sprint',
  'Remove a node from its sprint',
  {
    cycleId: z.string().describe('The sprint/cycle ID'),
    nodeId: z.string().describe('The node ID to unassign'),
  },
  async ({ cycleId, nodeId }) => {
    try {
      await api.unassignNodeFromCycle(cycleId, nodeId);
      return toolResult(`Unassigned node ${nodeId} from sprint ${cycleId}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'bulk_assign_to_sprint',
  'Assign multiple nodes to a sprint in a single call',
  {
    cycleId: z.string().describe('The sprint/cycle ID'),
    nodeIds: z.array(z.string()).describe('Array of node IDs to assign'),
  },
  async ({ cycleId, nodeIds }) => {
    const results: string[] = [];
    for (const nodeId of nodeIds) {
      try {
        await api.assignNodeToCycle(cycleId, nodeId);
        results.push(`${nodeId}: OK`);
      } catch (err) {
        results.push(`${nodeId}: FAILED — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return toolResult(`Assigned ${results.filter(r => r.includes('OK')).length}/${nodeIds.length} nodes to sprint ${cycleId}.\n${results.join('\n')}`);
  },
);

server.tool(
  'assign_to_version',
  'Assign a node to a version, or unassign by passing an empty string',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to assign'),
    versionId: z.string().describe('The version ID to assign to (empty string to unassign)'),
  },
  async ({ mapId, nodeId, versionId }) => {
    try {
      const nextVersionId = versionId === '' ? null : versionId;
      await api.updateNode(mapId, nodeId, { versionId: nextVersionId });
      if (nextVersionId) {
        return toolResult(`Assigned node ${nodeId} to version ${nextVersionId}.`);
      } else {
        return toolResult(`Unassigned node ${nodeId} from its version.`);
      }
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'bulk_assign_to_version',
  'Assign multiple nodes to a version in a single call',
  {
    mapId: z.string().describe('The map ID'),
    versionId: z.string().describe('The version ID to assign to (empty string to unassign)'),
    nodeIds: z.array(z.string()).describe('Array of node IDs to assign'),
  },
  async ({ mapId, versionId, nodeIds }) => {
    const nextVersionId = versionId === '' ? null : versionId;
    const results: string[] = [];
    for (const nodeId of nodeIds) {
      try {
        await api.updateNode(mapId, nodeId, { versionId: nextVersionId });
        results.push(`${nodeId}: OK`);
      } catch (err) {
        results.push(`${nodeId}: FAILED — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const action = nextVersionId ? `assigned to version ${nextVersionId}` : 'unassigned from version';
    return toolResult(`${results.filter(r => r.includes('OK')).length}/${nodeIds.length} nodes ${action}.\n${results.join('\n')}`);
  },
);

server.tool(
  'rollover_sprint',
  'Move incomplete items from one sprint to another',
  {
    fromCycleId: z.string().describe('Source sprint ID'),
    toCycleId: z.string().describe('Target sprint ID'),
  },
  async ({ fromCycleId, toCycleId }) => {
    try {
      const result = await api.rolloverCycle(fromCycleId, toCycleId);
      return toolResult(`Rolled over incomplete items from sprint ${fromCycleId} to ${toCycleId}. Result: ${JSON.stringify(result)}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'update_cycle',
  'Update a sprint/cycle — change its name, dates, status, or version. Use this to activate or complete a sprint.',
  {
    cycleId: z.string().describe('The sprint/cycle ID'),
    name: z.string().optional().describe('New sprint name'),
    startDate: z.string().optional().describe('New start date (ISO 8601)'),
    endDate: z.string().optional().describe('New end date (ISO 8601)'),
    status: z.enum(['planned', 'active', 'completed']).optional().describe('Sprint status'),
    versionId: z.string().nullable().optional().describe('Version ID this sprint belongs to (null to unset)'),
  },
  async ({ cycleId, ...fields }) => {
    try {
      const cleanFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) cleanFields[k] = v;
      }
      if (Object.keys(cleanFields).length === 0) {
        return toolResult('No fields to update.');
      }
      const updated = await api.updateCycle(cycleId, cleanFields as Parameters<typeof api.updateCycle>[1]);
      const parts = Object.entries(cleanFields).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
      return toolResult(`Updated sprint "${updated.name}" (id: ${updated.id}): ${parts.join(', ')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

// ── Forge integration tools (GitHub or Gitea) ─────────────────

/** The repo exists now — say so, or the agent retries and hits "already exists". */
function createdNotConnected(fullName: string, url: string, err: unknown) {
  const why = err instanceof Error ? err.message : String(err);
  return toolResult(`Created ${fullName} (${url}) but could NOT connect it to the map: ${why}. Do not create it again; connect the existing repo once the cause is fixed.`);
}

server.tool(
  'create_forge_repo',
  'Create a NEW repository for a project and connect it to the map, using the caller\'s own GitHub or Gitea sign-in (no token needed). GitHub: created in the caller\'s account or one of their organizations that has the MindBlown GitHub App installed; seeded with a README so it has a main branch. Use connect_forge_repo instead for an existing repo. Needs map admin. New issues on the repo then come into the map by themselves.',
  {
    mapId: z.string().describe('The map that plans this repo'),
    name: z.string().describe('Repository name (letters, digits, ".", "-", "_")'),
    owner: z.string().optional().describe('GitHub account or organization login to create it in; default: the caller\'s own account. Ignored for Gitea (always the caller\'s account).'),
    kind: z.enum(['github', 'gitea']).optional().describe('Forge; default "github" when the caller has GitHub connected, else "gitea"'),
    private: z.boolean().optional().describe('Private repository; default true'),
    description: z.string().optional().describe('Repository description; default: none'),
    fleetCanEditCi: z.boolean().optional().describe("GitHub: let the map's fleet change CI workflows (.github/workflows/*) in the new repo; default true, since a new repo has no secrets yet. Only the map's creator can turn it on; for anyone else the repo is connected with CI left closed. Same as update_map(fleetCanEditCi). Ignored for Gitea."),
  },
  async ({ mapId, name, owner, kind, private: isPrivate, description, fleetCanEditCi }) => {
    try {
      const priv = isPrivate ?? true;
      // Connecting needs map admin; check before anything is created on the forge.
      if (!(await api.isMapAdmin(mapId))) {
        return toolResult(`Not created: connecting a repository needs admin permission on map ${mapId}.`);
      }
      const gh = await api.getGitHubInstallStatus().catch(() => null);
      const forge = kind ?? (gh?.connected && gh.installations.length > 0 ? 'github' : 'gitea');
      if (forge === 'gitea') {
        const { map } = await api.getMap(mapId);
        const repo = await api.createGiteaRepository({ name, private: priv, description });
        try {
          await api.bindGiteaRepo(map.workspaceId, repo.owner, repo.name, mapId);
          await api.updateMap(mapId, { autoImportNewIssues: true });
        } catch (err) {
          return createdNotConnected(repo.fullName, repo.htmlUrl, err);
        }
        return toolResult(`Created Gitea repo ${repo.fullName} (${repo.htmlUrl}) and connected it to map ${mapId}.`);
      }
      if (!gh?.connected || !gh.identity) {
        return toolResult('GitHub is not connected for this account. Connect GitHub in MindBlown (map settings or the new-project wizard) first.');
      }
      const target = (owner ?? gh.identity.githubLogin).toLowerCase();
      const inst = gh.installations.find((i) => i.accountLogin.toLowerCase() === target);
      if (!inst) {
        const known = gh.installations.map((i) => i.accountLogin).join(', ') || 'none';
        return toolResult(`The MindBlown GitHub App is not installed on ${owner ?? gh.identity.githubLogin}. Installed on: ${known}.`);
      }
      const repo = await api.createGitHubRepository({ installationId: inst.installationId, name, private: priv, description });
      if (!repo.reachable) {
        return toolResult(
          `Created GitHub repo ${repo.fullName} (${repo.htmlUrl}), but the GitHub App only sees selected repositories, so it is NOT connected yet. ` +
            `Add it to the App at ${repo.addAccessUrl}, then pick it in the map's repository settings (or the setup wizard's Repository step)` +
            ((fleetCanEditCi ?? true) ? ', and run update_map(fleetCanEditCi: true) so the fleet can set up its CI.' : '.'),
        );
      }
      try {
        await api.updateMap(mapId, {
          githubInstallationId: inst.installationId,
          githubRepoOwner: repo.owner,
          githubRepoName: repo.name,
          autoImportNewIssues: true,
        });
      } catch (err) {
        return createdNotConnected(repo.fullName, repo.htmlUrl, err);
      }
      // A call of its own: only the map's creator may open CI, and a refusal
      // must not undo the connection.
      let ci = '';
      if (fleetCanEditCi ?? true) {
        try {
          await api.updateMap(mapId, { fleetCanEditCi: true });
          ci = ' The fleet may set up its CI workflows.';
        } catch (err) {
          // The repo is connected already: report, never throw, or the agent retries the create.
          ci = err instanceof api.ApiError && err.status === 403
            ? " CI stays closed to the fleet: only the map's creator can open it (update_map(fleetCanEditCi: true))."
            : ` CI access could not be set (${err instanceof Error ? err.message : String(err)}); run update_map(fleetCanEditCi: true) to retry.`;
        }
      }
      return toolResult(`Created GitHub repo ${repo.fullName} (${repo.htmlUrl}, ${repo.private ? 'private' : 'public'}) and connected it to map ${mapId}.${ci}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'connect_forge_repo',
  'Connect a GitHub or Gitea/Forgejo repository to a workspace and bind it to a map. Required before importing issues. Stores the forge kind, base URL, owner, repo, and token for API access. Pass mapId: only maps bound to the repo sync with it (a map planning another repo, or none, stays untouched). A self-hosted forge (kind "gitea" or a custom apiBaseUrl) needs an admin web session — API-key auth gets 403 for that; github.com works with any authenticated caller.',
  {
    workspaceId: z.string().describe('The workspace ID'),
    owner: z.string().describe('Repo owner (e.g. "danielhaas")'),
    repo: z.string().describe('Repo name (e.g. "mindblown")'),
    token: z.string().describe('Personal access token with repo scope (GitHub) or repository read/write (Gitea)'),
    webhookSecret: z.string().optional().describe('Webhook secret for verifying webhook payloads'),
    kind: z.enum(['github', 'gitea']).optional().describe('Forge kind; default "github". "gitea" also covers Forgejo.'),
    apiBaseUrl: z.string().optional().describe('Self-hosted instance URL (e.g. "https://git.example.com"); required for gitea, optional GHES API URL for github'),
    webBaseUrl: z.string().optional().describe('Web URL for issue links when it differs from apiBaseUrl'),
    mapId: z.string().optional().describe('The map that plans this repo — it gets bound to it (needs admin permission on that map). Without it the connection is stored but no map syncs with the repo.'),
  },
  async ({ workspaceId, owner, repo, token, webhookSecret, kind, apiBaseUrl, webBaseUrl, mapId }) => {
    try {
      const result = await api.connectGitHubRepo(workspaceId, owner, repo, token, webhookSecret, { kind, apiBaseUrl, webBaseUrl }, mapId);
      const lines = [`Connected ${forgeName(result.provider)} repo ${owner}/${repo} to workspace ${workspaceId} (integration id: ${result.id}).`];
      lines.push(mapId ? `Map ${mapId} is bound to ${owner}/${repo}.` : 'No map bound — pass mapId so a map syncs with this repo.');
      const hook = result.webhook;
      if (hook?.status === 'failed') {
        lines.push(
          `Webhook NOT set up: ${hook.reason}${hook.hint ? ` — ${hook.hint}` : ''}`,
          'Until it is, changes arrive only with the 5-minute poll and pull requests are not seen. Retry from the panel (Webhook → Set up webhook) or POST /api/integrations/forge/webhook { workspaceId }.',
        );
      } else if (hook) {
        lines.push(`Webhook ${hook.status} (#${hook.hookId}) → ${hook.url}.`);
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'import_issues',
  'Import issues from the map\'s connected issue tracker (GitHub or Gitea) into a map. Creates a FUNCTIONAL mindmap structure (grouped by feature area, NOT by version). Milestones are automatically converted to MindBlown versions (the version prefix is extracted from the milestone title). Do NOT use create_node for tracker issues — those won\'t be linked. If no repo is connected yet, use connect_forge_repo first.',
  {
    mapId: z.string().describe('The map ID to import into'),
    parentNodeId: z.string().optional().describe('Parent node ID to import under (defaults to root node)'),
    includeAll: z.boolean().optional().describe('Import all issues including closed ones (default: open only). Use true for full roadmap import.'),
    owner: z.string().optional().describe('GitHub repo owner — if provided with repo, will auto-connect the github.com repo (needs GITHUB_TOKEN) to the workspace before importing'),
    repo: z.string().optional().describe('GitHub repo name — if provided with owner, will auto-connect the github.com repo (needs GITHUB_TOKEN) to the workspace before importing'),
  },
  async ({ mapId, parentNodeId, includeAll, owner, repo }) => {
    try {
      // If owner/repo provided, auto-connect (or update) the GitHub integration
      if (owner && repo) {
        const mapsForConnect = await api.listMaps();
        const mapForConnect = mapsForConnect.find((m) => m.id === mapId);
        if (!mapForConnect) {
          return toolError(`Map ${mapId} not found.`);
        }
        const token = process.env.GITHUB_TOKEN ?? '';
        if (!token) {
          return toolError('owner/repo provided but GITHUB_TOKEN environment variable is not set. Either set GITHUB_TOKEN or use connect_forge_repo to configure the integration first.');
        }
        await api.connectGitHubRepo(mapForConnect.workspaceId, owner, repo, token, undefined, undefined, mapId);
      }

      const maps = await api.listMaps();
      const map = maps.find((m) => m.id === mapId);
      const createdBy = 'mcp-agent';

      const result = await api.importGitHubIssues(mapId, createdBy, parentNodeId, includeAll);
      const lines = [
        `${forgeName(result.forgeKind)} import into "${map?.name ?? mapId}": ${result.imported} created, ${result.linked} linked to existing nodes by title match, ${result.skipped} skipped (already linked).`,
      ];
      if (result.versions && Object.keys(result.versions).length > 0) {
        lines.push('\nVersions created:');
        for (const [name, versionId] of Object.entries(result.versions)) {
          lines.push(`  - "${name}" → version ${versionId}`);
        }
      }
      if (result.nodes.length > 0) {
        lines.push(`\n${result.nodes.length} nodes created (grouped by functional area).`);
        // GitHub issues never carry effort estimates, so every newly created
        // node is unestimated. Surface this so the planner sizes them before
        // forecasts and "ready node" picks under-count.
        lines.push(
          `${result.nodes.length} created node(s) have no effort estimate — use bulk_set_estimate (or set_estimate per node) to size them.`,
        );
      }
      lines.push('\nAll newly created and newly linked nodes will receive webhook updates.');
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'link_issue',
  'Link an existing MindBlown node to an issue on the map\'s issue tracker (GitHub or Gitea). After linking, the node will auto-sync with the issue via webhooks. One issue, one node: linking an issue another node on the map already carries is refused (ISSUE_ALREADY_LINKED, naming that node) — check whether that node IS the task; pass allowDuplicate only when the second link is deliberate (a parent and its sub-issue, a follow-up).',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to link'),
    owner: z.string().describe('Repo owner (e.g. "danielhaas")'),
    repo: z.string().describe('Repo name (e.g. "mindblown")'),
    issueNumber: z.number().describe('Issue number'),
    allowDuplicate: z.boolean().optional().describe('Link even though another node on the map already carries this issue (deliberate double link only)'),
  },
  async ({ mapId, nodeId, owner, repo, issueNumber, allowDuplicate }) => {
    try {
      // Check for duplicate: does this node already have this issue linked?
      const mapData = await api.getMap(mapId);
      const node = mapData.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return toolError(`Node ${nodeId} not found in map ${mapId}.`);
      }
      const externalId = `${owner}/${repo}#${issueNumber}`;
      const existing = node.externalLinks?.find(
        (l) => isForgeLink(l) && l.externalId === externalId,
      );
      if (existing) {
        return toolError(`Node ${nodeId} is already linked to ${externalId}. No duplicate created.`);
      }

      const result = await api.linkGitHubIssue(mapId, nodeId, owner, repo, issueNumber, allowDuplicate);
      const provider = result?.node?.externalLinks?.find((l: { externalId: string }) => l.externalId === externalId)?.provider;
      return toolResult(`Linked node ${nodeId} to ${owner}/${repo}#${issueNumber}. The node will now sync with ${forgeName(provider)}.`);
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'unlink_issue',
  "Remove an issue link (GitHub or Gitea) from a node WITHOUT touching the issue on the forge. This is the safe first step when resolving duplicate-node findings from conflict_scan: strip the duplicate's link first, THEN delete_node — deleting a still-linked node closes its issue as not_planned.",
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to unlink'),
    externalId: z
      .string()
      .optional()
      .describe('Specific link to remove, e.g. "FulcrumCRM/crm#2649". Omit to remove ALL issue links of the node.'),
  },
  async ({ mapId, nodeId, externalId }) => {
    try {
      const mapData = await api.getMap(mapId);
      const node = mapData.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return toolError(`Node ${nodeId} not found in map ${mapId}.`);
      }
      const links = node.externalLinks ?? [];
      const removed = links.filter(
        (l) => isForgeLink(l) && (externalId === undefined || l.externalId === externalId),
      );
      if (removed.length === 0) {
        return toolError(
          externalId
            ? `Node ${nodeId} has no issue link ${externalId}.`
            : `Node ${nodeId} has no issue links.`,
        );
      }
      const remaining = links.filter((l) => !removed.includes(l));
      await api.updateNode(mapId, nodeId, { externalLinks: remaining });
      return toolResult(
        `Unlinked ${removed.map((l) => l.externalId).join(', ')} from node ${nodeId}. The ${forgeName(removed[0].provider)} issue(s) were NOT touched; the node no longer syncs with them.`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'forge_sync_overview',
  'Three-way diff between a MindBlown map and its connected issue tracker repo (GitHub or Gitea): which nodes are linked to issues (synced), which leaf nodes have no issue link yet (onlyInMindBlown), and which repo issues are not yet linked to any node in the map (onlyInGitHub — the bucket keeps that name on Gitea maps too). Use this to audit the sync state before bulk operations or to find gaps worth promoting/linking. Requires the map to have a repo connected.',
  {
    mapId: z.string().describe('The map ID'),
    includeClosed: z.boolean().optional().describe('Include closed issues in the overview. Default: open only.'),
    format: z.enum(['summary', 'full']).optional().describe('summary (default): return just the counts. full: return counts plus every item in each bucket.'),
  },
  async ({ mapId, includeClosed, format }) => {
    try {
      const overview = await api.getGitHubSyncOverview(mapId, includeClosed ?? false);
      const forge = forgeName(overview.forgeKind);
      const lines: string[] = [];
      lines.push(
        `${forge} sync status for ${overview.repo} (${overview.includeClosed ? 'open + closed' : 'open only'}):`,
      );
      lines.push(
        `  synced: ${overview.counts.synced}, only in MindBlown: ${overview.counts.onlyInMindBlown}, only in ${forge}: ${overview.counts.onlyInGitHub}`,
      );
      if (format === 'full') {
        if (overview.synced.length > 0) {
          lines.push(`\nSynced (${overview.synced.length}):`);
          for (const s of overview.synced) {
            lines.push(`  - ${s.externalId} [${s.issueState}] → node ${s.nodeId} "${s.text}"`);
          }
        }
        if (overview.onlyInMindBlown.length > 0) {
          lines.push(`\nOnly in MindBlown — leaf nodes with no ${forge} link (${overview.onlyInMindBlown.length}):`);
          for (const n of overview.onlyInMindBlown) {
            lines.push(`  - ${n.nodeId} "${n.text}"`);
          }
        }
        if (overview.onlyInGitHub.length > 0) {
          lines.push(`\nOnly in ${forge} — issues not linked to any node (${overview.onlyInGitHub.length}):`);
          for (const i of overview.onlyInGitHub) {
            lines.push(`  - #${i.issueNumber} [${i.state}] ${i.title}`);
          }
        }
      } else {
        lines.push(
          '\nCall again with format="full" to see every item in each bucket.',
        );
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'create_issue_from_node',
  'Promote an existing MindBlown node to a new issue on the map\'s issue tracker (GitHub or Gitea). Creates a fresh issue using the node\'s text (title), description (body), tags and priority (labels), then attaches the resulting externalLink to the node so future edits sync bidirectionally. Use this when you brainstormed a node in the mindmap and want to publish it as a real issue. Requires the map to have a repo connected (via connect_forge_repo or the settings UI). Refuses if the node is already linked to any issue — unlink first if you really want a second one.',
  {
    mapId: z.string().describe('The map ID the node belongs to'),
    nodeId: z.string().describe('The node ID to promote to an issue'),
  },
  async ({ mapId, nodeId }) => {
    try {
      // Guard against creating a duplicate issue for an already-linked node.
      const mapData = await api.getMap(mapId);
      const node = mapData.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return toolError(`Node ${nodeId} not found in map ${mapId}.`);
      }
      const existing = node.externalLinks?.find((l) => isForgeLink(l));
      if (existing) {
        return toolError(
          `Node ${nodeId} is already linked to ${forgeName(existing.provider)} issue ${existing.externalId} (${existing.url}). Refusing to create a second issue for the same node. Unlink first if that's really what you want.`,
        );
      }

      const result = await api.createGitHubIssueFromNode(mapId, nodeId);
      const link = result.node.externalLinks.find((l) => isForgeLink(l));
      const forge = forgeName(link?.provider);
      return toolResult(
        `Created ${forge} issue #${result.issue.number} ("${result.issue.title}") and linked it to node ${nodeId}. URL: ${result.issue.html_url}${link ? ` — externalId: ${link.externalId}` : ''}. The node will now sync with ${forge} on future edits.`,
      );
    } catch (err) {
      return toolError(err);
    }
  },
);

toolWithAlias(
  'bulk_link_issues',
  'Link multiple nodes to issues on the map\'s issue tracker (GitHub or Gitea) in a single call. Supports a default owner/repo to avoid repetition. An issue another node on the map already carries is refused per link (ISSUE_ALREADY_LINKED) unless that link sets allowDuplicate.',
  {
    mapId: z.string().describe('The map ID'),
    owner: z.string().optional().describe('Default repo owner (used when link omits owner)'),
    repo: z.string().optional().describe('Default repo name (used when link omits repo)'),
    links: z.array(z.object({
      nodeId: z.string().describe('The node ID to link'),
      owner: z.string().optional().describe('Repo owner (overrides default)'),
      repo: z.string().optional().describe('Repo name (overrides default)'),
      issueNumber: z.number().describe('Issue number'),
      allowDuplicate: z.boolean().optional().describe('Deliberate double link (see link_issue)'),
    })).describe('Array of node-to-issue links'),
  },
  async ({ mapId, owner: defaultOwner, repo: defaultRepo, links }) => {
    const results: string[] = [];
    for (const link of links) {
      const owner = link.owner ?? defaultOwner;
      const repo = link.repo ?? defaultRepo;
      if (!owner || !repo) {
        results.push(`${link.nodeId} → #${link.issueNumber}: FAILED — owner and repo are required`);
        continue;
      }
      try {
        await api.linkGitHubIssue(mapId, link.nodeId, owner, repo, link.issueNumber, link.allowDuplicate);
        results.push(`${link.nodeId} → ${owner}/${repo}#${link.issueNumber}: OK`);
      } catch (err) {
        results.push(`${link.nodeId} → #${link.issueNumber}: FAILED — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return toolResult(`Linked ${results.filter(r => r.includes('OK')).length}/${links.length} issues.\n${results.join('\n')}`);
  },
);

// ── Utility tools ───────────────────────────────────────────────

server.tool(
  'get_schedule',
  'Get computed schedule and critical path for a map, plus every node whose projected end lands after its due date (a due date is a deadline: it never moves or stretches the bar). The critical path is capacity-aware: the chain that decides the projected end under the map\'s workerCount — a task is on it when it waited for a dependency OR for a free worker. Pass versionId to scope the schedule to a single release — the scheduler runs only on nodes in that version (via ancestor inheritance) and any dependencies that cross the version boundary are reported in crossVersionDependencies. Personal leave (#664) of the people who do the work (update_map workers, node assignees; add_leave) is already in the dates; the report names it and lists the leave days per track. A dependency on a node in another map of the product is a fixed date — that node\'s projected finish (or close date) from its own map\'s schedule, with the dependency\'s type and lag — so a slip there moves the dates here; the report lists them under "Waiting on other maps".',
  {
    mapId: z.string().describe('The map ID'),
    versionId: z
      .string()
      .optional()
      .describe('Scope the schedule to nodes tagged with this version (directly or via an ancestor).'),
  },
  async ({ mapId, versionId }) => {
    try {
      const scheduleData = await api.getSchedule(mapId, versionId);
      const mapData = await api.getMap(mapId);
      const lines = [formatScheduleReport(mapData, scheduleData)];
      // Missed deadlines (#113): the projection lands after a node's due date.
      const late = scheduleData.dueViolations ?? [];
      if (late.length > 0) {
        lines.push('', `## Missed due dates (${late.length})`);
        for (const v of late) {
          lines.push(`  - "${v.text}" [${v.nodeId}]: due ${v.dueDate}, projected ${v.projectedEnd} — ${v.lateDays} day(s) late`);
        }
      }
      // Products 6/7: predecessors in other maps are fixed dates from their own schedule.
      const foreign = scheduleData.foreignPredecessors ?? [];
      if (foreign.length > 0) {
        const textOf = new Map(mapData.nodes.map((n) => [n.id, n.text]));
        lines.push('', `## Waiting on other maps (${foreign.length}) — fixed dates from their own schedule`);
        for (const f of foreign) {
          const what = f.mapName ? `${f.mapName}: "${f.text}"` : 'a ticket in another map';
          const when = f.done ? `done ${f.end}` : `projected finish ${f.end}`;
          const waiting = f.dependents.map((d) => `"${textOf.get(d.nodeId) ?? d.nodeId}" (${d.type}${d.lag ? ` +${d.lag}` : ''})`).join(', ');
          lines.push(`  - ${what} [${f.nodeId}] — ${when}${f.behind ? ', BEHIND' : ''} → ${waiting}`);
        }
      }
      if (versionId && scheduleData.crossVersionDependencies && scheduleData.crossVersionDependencies.length > 0) {
        lines.push('', '## Cross-version dependencies (dropped from scheduler)');
        for (const dep of scheduleData.crossVersionDependencies) {
          lines.push(`  - "${dep.fromText}" → "${dep.toText}" (${dep.type})`);
        }
      }
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

// ── AI tools ────────────────────────────────────────────────────

server.tool(
  'ai_breakdown',
  'Break a node into suggested child tasks using the LLM. Returns the suggestions; if apply=true (default), also creates them as children of the target node and returns the created node IDs. The node need not be a leaf — but the LLM is instructed to avoid duplicating existing children.',
  {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node to break down'),
    count: z.number().int().min(1).max(15).optional().describe('How many subtasks to suggest (1-15, default 5)'),
    hint: z.string().optional().describe('Optional extra context to steer the breakdown'),
    apply: z.boolean().optional().describe('If true (default), create the suggested nodes; if false, only return the preview'),
    sessionId: z.string().optional().describe("Your session ID, as in claim_node. Pass it when you break down a ticket you hold: a fleet worker's claim is released when someone else gives the leaf its first child, but not when the claimer does."),
  },
  async ({ mapId, nodeId, count, hint, apply, sessionId }) => {
    try {
      const { suggestions } = await api.aiBreakdown(mapId, nodeId, count, hint);
      if (suggestions.length === 0) {
        return toolResult('Model returned no suggestions.');
      }
      // Suggestions can be nested when the model groups (>6 tasks). Render
      // as an indented tree so the structure is visible in the tool result.
      const renderBreakdown = (
        items: api.BreakdownSuggestion[],
        depth: number,
      ): string[] => {
        const out: string[] = [];
        for (const s of items) {
          const indent = '  '.repeat(depth);
          const isCategory = !!s.children && s.children.length > 0;
          const suffix = isCategory
            ? ' (group)'
            : s.estimate != null ? ` (est ${s.estimate})` : '';
          out.push(`${indent}- ${s.text}${suffix}`);
          if (isCategory) out.push(...renderBreakdown(s.children!, depth + 1));
        }
        return out;
      };
      const previewLines = renderBreakdown(suggestions, 0);
      const countLeaves = (items: api.BreakdownSuggestion[]): number =>
        items.reduce(
          (n, s) =>
            n + (s.children && s.children.length > 0 ? countLeaves(s.children) : 1),
          0,
        );
      const leafCount = countLeaves(suggestions);

      const shouldApply = apply !== false;
      if (!shouldApply) {
        return toolResult(`Suggested ${leafCount} subtask(s) (preview only — pass apply=true to create):\n${previewLines.join('\n')}`);
      }

      const { created } = await api.aiBreakdownAccept(mapId, nodeId, suggestions, sessionId);
      const createdLines = created.map((n, i) => `  ${i + 1}. [${n.id}] ${n.text}`);
      return toolResult(`Created ${created.length} node(s) under ${nodeId}:\n${createdLines.join('\n')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'ai_plan_questions',
  'Before drafting a plan with ai_braindump: the (up to three) questions whose answers would change the plan the most — who uses it, what the first version must do, constraints. Returns none when the description already covers what matters. Ask the person, then pass their answers to ai_braindump as `answers`.',
  {
    mapId: z.string().describe('The map ID'),
    prose: z.string().describe('The project description / brain dump the plan will be drafted from'),
    priorArt: z
      .string()
      .optional()
      .describe('A prior-art report (markdown, e.g. the "Prior art — …" attachment research_prior_art put on the root); the plan builds on its verdict. Capped at 20 000 characters'),
  },
  async ({ mapId, prose, priorArt }) => {
    try {
      const { questions } = await api.aiPlanQuestions(mapId, prose, priorArt);
      if (questions.length === 0) return toolResult('No questions — the description covers what the plan needs. Draft with ai_braindump.');
      return toolResult(`Ask the person, then pass the answers to ai_braindump as answers:\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'ai_braindump',
  'Convert a freeform brain-dump of prose into a nested tree of tasks and (by default) attach it under an existing parent node. Useful for capturing meeting notes or stream-of-consciousness planning. The LLM groups related ideas, strips numbering, and writes imperative task labels.',
  {
    mapId: z.string().describe('The map ID'),
    parentId: z.string().describe('Parent node to attach the new subtree under'),
    prose: z.string().describe('Freeform prose to structure into tasks'),
    maxDepth: z.number().int().min(1).max(3).optional().describe('Maximum nesting depth (1-3, default 3)'),
    apply: z.boolean().optional().describe('If true (default), create the tree; if false, only return the preview'),
    answers: z
      .array(z.object({ question: z.string(), answer: z.string() }))
      .max(3)
      .optional()
      .describe("The person's answers to ai_plan_questions; added to the prose the tree is drafted from"),
    priorArt: z
      .string()
      .optional()
      .describe('A prior-art report (markdown, e.g. the "Prior art — …" attachment research_prior_art put on the root); the tree is planned around its verdict (fork / use the named project instead of rebuilding it). Capped at 20 000 characters'),
  },
  async ({ mapId, parentId, prose, maxDepth, apply, answers, priorArt }) => {
    try {
      const { tree } = await api.aiBraindump(mapId, parentId, prose, maxDepth, answers, priorArt);
      if (tree.length === 0) {
        return toolResult('Model returned no usable tasks.');
      }

      const renderTree = (nodes: api.BraindumpNode[], depth: number): string[] => {
        const out: string[] = [];
        for (const n of nodes) {
          const indent = '  '.repeat(depth);
          out.push(`${indent}- ${n.text}${n.estimate != null ? ` (est ${n.estimate})` : ''}`);
          if (n.children.length > 0) out.push(...renderTree(n.children, depth + 1));
        }
        return out;
      };
      const previewLines = renderTree(tree, 0);

      const shouldApply = apply !== false;
      if (!shouldApply) {
        return toolResult(`Proposed tree (preview only — pass apply=true to create):\n${previewLines.join('\n')}`);
      }

      const { createdCount } = await api.aiBraindumpAccept(mapId, parentId, tree);
      return toolResult(`Created ${createdCount} node(s) under ${parentId}:\n${previewLines.join('\n')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

// ── Ticket intake (#387) ───────────────────────────────────────
//
// The same refine-then-ask loop the mindmap modal runs, for agents:
// describe the work, get a draft that fits the plan (duplicate check,
// placement, version/phase, calibrated estimate, dependencies) plus up
// to three questions; answer by calling again with the intakeId; write
// with ticket_intake_accept. Nothing is created before accept.

function formatIntakeTurn(r: api.IntakeTurnResponse): string {
  const lines: string[] = [`intakeId: ${r.intakeId}${r.provider ? ` (via ${r.provider.model})` : ''}`];
  if (r.text) lines.push('', r.text);
  if (r.draft) {
    const d = r.draft;
    lines.push('', '## Draft', `Title: ${d.title}`, `Parent: "${d.parentText}" [${d.parentId}] — ${d.parentReason}`);
    if (d.priority) lines.push(`Priority: ${d.priority}`);
    lines.push(`Version: ${d.versionName ? `${d.versionName} [${d.versionId}]` : '(none)'}`);
    lines.push(`Phase: ${d.phaseName ? `${d.phaseName} [${d.phaseId}]` : '(none)'}`);
    if (d.tags.length > 0) lines.push(`Tags: ${d.tags.join(', ')}`);
    if (d.estimate) {
      lines.push(
        `Estimate: ${d.estimate.estimate} ${d.estimate.effortUnit} (confidence ${d.estimate.confidence}, ${d.estimate.samplesUsed} samples)${d.estimate.notes ? ` — ${d.estimate.notes}` : ''}`,
        d.estimate.confidence === 'low'
          ? '  (low confidence — pass effortEstimate on accept only if you agree with it)'
          : '  (pass effortEstimate on accept to keep it)',
      );
    }
    if (d.dependencies.length > 0) {
      lines.push('Dependencies (finish-to-start):');
      for (const x of d.dependencies) lines.push(`  - "${x.text}" [${x.nodeId}] — ${x.reason}`);
    }
    if (d.verdict !== 'new') {
      const headline =
        d.verdict === 'covered'
          ? 'ALREADY COVERED by an existing ticket'
          : d.verdict === 'regression'
            ? 'REGRESSION of a ticket that was done'
            : 'EXTENDS an existing ticket';
      lines.push(`Verdict: ${d.verdict} — ${headline}:`);
      for (const x of d.existing) {
        const where = x.nodeId ? `[${x.nodeId}]` : `#${x.issueNumber} (not in this map)`;
        const state = [x.status, x.closedAt ? `done ${x.closedAt.slice(0, 10)}` : '', x.fixedByPr ? 'fixed by merged PR' : '']
          .filter(Boolean)
          .join(', ');
        lines.push(`  - "${x.text}" ${where}${state ? ` — ${state}` : ''}`);
        lines.push(`    ${x.reason}`);
        lines.push(`    recommended: ${x.recommendation}${x.url ? ` — ${x.url}` : ''}`);
      }
      lines.push(
        'Act with ticket_intake_accept(action: "nothing" | "comment" | "reopen", existing: {nodeId | issueNumber}, note) — or action "create" to file the draft anyway (it gets a "relates to" line).',
      );
    }
    lines.push('', 'Description:', d.description);
  }
  if (r.questions.length > 0) {
    lines.push('', '## Questions');
    r.questions.forEach((q, i) => {
      lines.push(`${i + 1}. ${q.question}${q.why ? ` (${q.why})` : ''}`);
      if (q.options.length > 0) lines.push(`   options: ${q.options.join(' | ')}`);
    });
    lines.push('', 'Answer by calling ticket_intake again with this intakeId and your answers as the message.');
  }
  if (r.stepLimit) lines.push('', '(The model ran out of steps before drafting — send a shorter or clearer description.)');
  if (r.draft) {
    lines.push(
      '',
      `Accept with ticket_intake_accept(mapId, intakeId, draft) — edit the draft fields first if needed.${r.repoConnected ? ' createIssue=true also files the issue on the connected repo.' : ''}`,
    );
  }
  return lines.join('\n');
}

server.tool(
  'ticket_intake',
  'Turn a rough ticket description into a well-formed ticket that fits this plan, the way the mindmap "Ticket intake" dialog does: duplicate check, proposed parent, version/phase, calibrated estimate, dependencies, plus up to three clarifying questions. Nothing is created — call ticket_intake_accept with the draft to write it. Pass the returned intakeId on follow-up calls (answers, corrections, the next ticket in the same session so it can depend on earlier ones).',
  {
    mapId: z.string().describe('The map ID'),
    message: z.string().min(1).describe('The rough description, or answers to the previous questions'),
    intakeId: z.string().optional().describe('Session id from a previous call — omit to start a new session'),
    parentHintId: z.string().optional().describe('Node the ticket probably belongs under; the model may place it elsewhere'),
  },
  async ({ mapId, message, intakeId, parentHintId }) => {
    try {
      const r = await api.aiIntake(mapId, message, { intakeId, parentHintId });
      return toolResult(formatIntakeTurn(r));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'ticket_intake_accept',
  'Act on a ticket_intake draft. action "create" (default) creates the node as reviewed — pass the fields you want written; adds finish-to-start dependencies and, with createIssue, files the issue on the connected repo. When the draft came back with a non-new verdict, act on the existing ticket instead: "comment" adds the note to it (node comment + issue comment), "reopen" puts it back to todo and reopens its issue, "nothing" records that it is already covered. Pass the intakeId so the session remembers the outcome.',
  {
    mapId: z.string().describe('The map ID'),
    intakeId: z.string().optional().describe('Session id from ticket_intake'),
    action: z.enum(['create', 'comment', 'reopen', 'nothing']).optional().describe('Default create'),
    existing: z
      .object({ nodeId: z.string().nullable().optional(), issueNumber: z.number().int().nullable().optional() })
      .optional()
      .describe('The existing ticket for comment/reopen/nothing; with create it adds a "relates to" line'),
    note: z.string().optional().describe('Text for comment/reopen; defaults to the draft description'),
    createIssue: z.boolean().optional().describe('Also create the GitHub/Gitea issue (default false)'),
    draft: z.object({
      title: z.string().min(1),
      description: z.string().describe('Markdown body (the reviewed draft description)'),
      parentId: z.string(),
      priority: z.enum(['P0', 'P1', 'P2', 'P3']).nullable().optional(),
      versionId: z.string().nullable().optional(),
      phaseId: z.string().nullable().optional(),
      tags: z.array(z.string()).optional(),
      effortEstimate: z.number().nullable().optional().describe('Omit to leave the node unestimated'),
      dependencies: z.array(z.object({ nodeId: z.string() })).optional(),
    }),
  },
  async ({ mapId, intakeId, createIssue, draft, action, existing, note }) => {
    try {
      if (action && action !== 'create') {
        if (!existing || (!existing.nodeId && existing.issueNumber == null)) {
          return toolResult(`Error: action "${action}" needs existing.nodeId or existing.issueNumber.`);
        }
        const r = await api.aiIntakeExistingAction(
          mapId,
          action === 'nothing' ? 'none' : action,
          existing,
          note ?? draft.description,
          { intakeId },
        );
        if (r.action === 'none') return toolResult('Recorded: already covered, nothing created.');
        const e = r.existing!;
        const lines = [
          `${action === 'reopen' ? 'Reopened' : 'Commented on'} ${e.nodeId ? `node ${e.nodeId}` : ''}${e.issueNumber != null ? ` issue #${e.issueNumber}` : ''}.`,
        ];
        if (e.commentUrl) lines.push(`Comment${e.author?.as === 'user' ? ` as ${e.author.login}` : ''}: ${e.commentUrl}`);
        if (e.warnings.length) lines.push(`Warnings: ${e.warnings.join('; ')}`);
        return toolResult(lines.join('\n'));
      }
      const r = await api.aiIntakeAccept(mapId, draft, { intakeId, createIssue, existing });
      const lines = [`Created node "${r.node.text}" (id: ${r.node.id}) under ${draft.parentId}.`];
      if (r.issue) {
        const a = r.issue.author;
        const by = !a
          ? ''
          : a.as === 'user'
            ? ` as ${a.login}`
            : ` as the repo binding${a.fallbackReason ? ` (${a.fallbackReason})` : ''}`;
        lines.push(`Filed issue #${r.issue.number}${by}: ${r.issue.html_url}`);
      }
      if (r.issueError) lines.push(`Issue: ${r.issueError}`);
      if (r.dependencyErrors?.length) lines.push(`Dependency errors: ${r.dependencyErrors.join('; ')}`);
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'ai_estimate',
  'Generate an effort estimate for a task using the LLM, in RAW planning units — the same scale humans estimate in. Uses up to 30 recently completed leaves (with both estimate and actual) as reference samples. The velocity fudge factor is reported alongside but never multiplied into the estimate: forecasts apply it at read time, so stored estimates stay uncalibrated by design. Pass either text (freeform) or nodeId (existing node — pulls its title, description, and ancestor path).',
  {
    mapId: z.string().describe('The map ID'),
    text: z.string().optional().describe('Freeform text to estimate (alternative to nodeId)'),
    nodeId: z.string().optional().describe('Existing node to estimate (alternative to text)'),
    hint: z.string().optional().describe('Optional hint to steer the estimate'),
  },
  async ({ mapId, text, nodeId, hint }) => {
    try {
      if (!text && !nodeId) {
        return toolResult('Error: must provide either text or nodeId.');
      }
      const result = await api.aiEstimate(mapId, { text, nodeId, hint });
      const lines = [
        `Estimate: ${result.estimate} ${result.effortUnit} (raw planning units — forecasts apply velocity corrections at read time)`,
        `Confidence: ${result.confidence}`,
        `Calibration samples: ${result.samplesUsed}${result.fudgeFactor != null ? `, fudge ${result.fudgeFactor}x (reported, not applied)` : ''}`,
      ];
      if (result.notes) lines.push(`Notes: ${result.notes}`);
      return toolResult(lines.join('\n'));
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'semantic_search',
  'Semantic search over node titles + descriptions in a map using pre-computed embeddings. Returns nodes ranked by cosine similarity to the query. Better than search_nodes when you want concept matches rather than substring matches. Nodes without an embedding are silently skipped — run ai_backfill_embeddings if coverage matters.',
  {
    mapId: z.string().describe('The map ID'),
    q: z.string().describe('The semantic query'),
    limit: z.number().int().min(1).max(50).optional().describe('Max matches to return (1-50, default 10)'),
  },
  async ({ mapId, q, limit }) => {
    try {
      const { matches } = await api.aiSemanticSearch(mapId, q, limit);
      if (matches.length === 0) {
        return toolResult('No matches found.');
      }
      const lines = matches.map(
        (m, i) => `  ${i + 1}. [${m.nodeId}] ${m.text} (score ${m.score.toFixed(3)})`,
      );
      return toolResult(`Found ${matches.length} match(es):\n${lines.join('\n')}`);
    } catch (err) {
      return toolError(err);
    }
  },
);

server.tool(
  'ai_standup',
  'Generate a narrated daily standup for a map. Aggregates recently changed leaves, in-progress leaves, and blocked/behind leaves over the look-back window, then asks the LLM to write a concise three-section narrative (Done / In progress / Blockers).',
  {
    mapId: z.string().describe('The map ID'),
    sinceHours: z.number().int().min(1).max(168).optional().describe('Look-back window in hours (1-168, default 24)'),
  },
  async ({ mapId, sinceHours }) => {
    try {
      const result = await api.aiStandup(mapId, sinceHours);
      const header = `Standup for the last ${result.sinceHours}h — ${result.recentlyChanged} changed, ${result.inProgress} in progress, ${result.blocked} blocked\n`;
      return toolResult(header + result.narrative);
    } catch (err) {
      return toolError(err);
    }
  },
);

// ════════════════════════════════════════════════════════════════
//  RESOURCES
// ════════════════════════════════════════════════════════════════

// Static resource: list all maps
server.resource(
  'maps-list',
  'mindblown://maps',
  { description: 'List of all maps with summary stats', mimeType: 'text/markdown' },
  async (uri) => {
    try {
      const maps = await api.listMaps();
      const lines = ['# MindBlown Maps\n'];
      if (maps.length === 0) {
        lines.push('No maps found.');
      } else {
        for (const m of maps) {
          const health = m.healthSignal === 'on_track' ? 'On Track' : m.healthSignal === 'at_risk' ? 'At Risk' : 'Behind';
          lines.push(`## ${m.name}`);
          lines.push(`- **ID:** ${m.id}`);
          lines.push(`- **Progress:** ${Math.round(m.computedProgress)}%`);
          lines.push(`- **Health:** ${health}`);
          lines.push(`- **Effort unit:** ${m.effortUnit ?? 'hours'}`);
          lines.push(`- **Updated:** ${m.updatedAt}`);
          lines.push('');
        }
      }
      return { contents: [{ uri: uri.href, text: lines.join('\n'), mimeType: 'text/markdown' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error loading maps: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

// Template resources using ResourceTemplate

server.resource(
  'map-tree',
  new ResourceTemplate('mindblown://maps/{mapId}', { list: undefined }),
  { description: 'Full map tree as formatted text with status, progress, effort', mimeType: 'text/markdown' },
  async (uri, variables) => {
    try {
      const mapId = variables.mapId as string;
      const data = await api.getMap(mapId);
      return { contents: [{ uri: uri.href, text: formatMapTree(data), mimeType: 'text/markdown' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

server.resource(
  'map-health',
  new ResourceTemplate('mindblown://maps/{mapId}/health', { list: undefined }),
  { description: 'Health report: at-risk and behind nodes with reasons', mimeType: 'text/markdown' },
  async (uri, variables) => {
    try {
      const mapId = variables.mapId as string;
      const data = await api.getMap(mapId);
      return { contents: [{ uri: uri.href, text: formatHealthReport(data), mimeType: 'text/markdown' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

server.resource(
  'map-schedule',
  new ResourceTemplate('mindblown://maps/{mapId}/schedule', { list: undefined }),
  { description: 'Schedule with critical path and projected dates', mimeType: 'text/markdown' },
  async (uri, variables) => {
    try {
      const mapId = variables.mapId as string;
      const mapData = await api.getMap(mapId);
      const scheduleData = await api.getSchedule(mapId);
      return { contents: [{ uri: uri.href, text: formatScheduleReport(mapData, scheduleData), mimeType: 'text/markdown' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

server.resource(
  'map-sprints',
  new ResourceTemplate('mindblown://maps/{mapId}/sprints', { list: undefined }),
  { description: 'Sprint overview with progress per sprint', mimeType: 'text/markdown' },
  async (uri, variables) => {
    try {
      const mapId = variables.mapId as string;
      const mapData = await api.getMap(mapId);
      return { contents: [{ uri: uri.href, text: await formatSprintOverview(mapData), mimeType: 'text/markdown' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

server.resource(
  'node-detail',
  new ResourceTemplate('mindblown://nodes/{nodeId}', { list: undefined }),
  { description: 'Single node with all properties and computed fields', mimeType: 'text/markdown' },
  async (uri, variables) => {
    try {
      const nodeId = variables.nodeId as string;
      const maps = await api.listMaps();
      for (const m of maps) {
        const data = await api.getMap(m.id);
        const node = data.nodes.find((n) => n.id === nodeId);
        if (node) {
          return { contents: [{ uri: uri.href, text: formatNodeDetail(node, data), mimeType: 'text/markdown' }] };
        }
      }
      return { contents: [{ uri: uri.href, text: `Node ${nodeId} not found.`, mimeType: 'text/plain' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { contents: [{ uri: uri.href, text: `Error: ${msg}`, mimeType: 'text/plain' }] };
    }
  },
);

// ════════════════════════════════════════════════════════════════
//  PROMPTS
// ════════════════════════════════════════════════════════════════

server.prompt(
  'project_status',
  'Summarize the current status of this project',
  { mapId: z.string().describe('The map ID to summarize') },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);
      const tree = formatMapTree(data);
      const health = formatHealthReport(data);

      return {
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `Please summarize the current status of this project.\n\n## Project Tree\n\n${tree}\n\n## Health Report\n\n${health}\n\nProvide a concise executive summary covering:\n1. Overall progress and health\n2. Key areas that are on track\n3. Areas of concern (at-risk or behind)\n4. Recommended next actions`,
          },
        }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        messages: [{
          role: 'user',
          content: { type: 'text', text: `Error loading project data: ${msg}` },
        }],
      };
    }
  },
);

server.prompt(
  'sprint_review',
  'Review the current sprint progress',
  { cycleId: z.string().describe('The sprint/cycle ID to review') },
  async ({ cycleId }) => {
    try {
      const cycleData = await api.getCycle(cycleId);
      const { cycle, nodes, progress, totalNodes, completedNodes } = cycleData;

      const completed = nodes.filter((n) => n.percentComplete === 100);
      const inProgress = nodes.filter((n) => (n.percentComplete ?? 0) > 0 && (n.percentComplete ?? 0) < 100);
      const notStarted = nodes.filter((n) => !n.percentComplete || n.percentComplete === 0);
      const blocked = nodes.filter((n) => n.healthSignal === 'behind');

      let text = `Please review this sprint.\n\n`;
      text += `## Sprint: ${cycle.name}\n`;
      text += `- **Period:** ${cycle.startDate} to ${cycle.endDate}\n`;
      text += `- **Status:** ${cycle.status}\n`;
      text += `- **Progress:** ${Math.round(progress * 100)}%\n`;
      text += `- **Nodes:** ${completedNodes}/${totalNodes} completed\n\n`;

      text += `## Completed (${completed.length})\n`;
      for (const n of completed) {
        text += `- ${n.text} (${n.computedEffort} effort)\n`;
      }

      text += `\n## In Progress (${inProgress.length})\n`;
      for (const n of inProgress) {
        text += `- ${n.text} — ${n.percentComplete}% (${n.computedEffort} effort)\n`;
      }

      text += `\n## Not Started (${notStarted.length})\n`;
      for (const n of notStarted) {
        text += `- ${n.text} (${n.computedEffort} effort)\n`;
      }

      if (blocked.length > 0) {
        text += `\n## Blocked/Behind (${blocked.length})\n`;
        for (const n of blocked) {
          text += `- ${n.text} — ${n.healthSignal}\n`;
        }
      }

      text += `\nProvide a sprint review covering:\n1. Sprint velocity and completion rate\n2. What went well\n3. What's at risk of not completing\n4. Blockers to address\n5. Recommendations for the next sprint`;

      return {
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        messages: [{ role: 'user', content: { type: 'text', text: `Error loading sprint: ${msg}` } }],
      };
    }
  },
);

server.prompt(
  'estimate_tasks',
  'Suggest effort estimates for unestimated tasks',
  { mapId: z.string().describe('The map ID') },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);
      const leafNodes = data.nodes.filter((n) => n.childrenIds.length === 0);
      const unestimated = leafNodes.filter((n) => n.effortEstimate === null || n.effortEstimate === undefined);
      const estimated = leafNodes.filter((n) => n.effortEstimate !== null && n.effortEstimate !== undefined);

      let text = `Please suggest effort estimates for the unestimated tasks in this project.\n\n`;
      text += `**Project:** ${data.map.name}\n`;
      text += `**Effort unit:** ${data.map.effortUnit ?? 'hours'}\n\n`;

      if (estimated.length > 0) {
        text += `## Already Estimated (for reference)\n`;
        for (const n of estimated) {
          text += `- ${n.text}: ${n.effortEstimate} ${data.map.effortUnit ?? 'hours'}${n.status ? ` [${n.status}]` : ''}\n`;
        }
        text += '\n';
      }

      text += `## Unestimated Tasks (${unestimated.length})\n`;
      if (unestimated.length === 0) {
        text += 'All leaf tasks are estimated!\n';
      } else {
        for (const n of unestimated) {
          const parent = data.nodes.find((p) => p.id === n.parentId);
          text += `- **${n.text}** (id: ${n.id})`;
          if (parent) text += ` — under "${parent.text}"`;
          if (n.description) text += `\n  Description: ${n.description}`;
          text += '\n';
        }
      }

      text += `\nFor each unestimated task, suggest an effort estimate in ${data.map.effortUnit ?? 'hours'} with brief reasoning. Consider the complexity relative to already-estimated tasks.`;

      return {
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        messages: [{ role: 'user', content: { type: 'text', text: `Error: ${msg}` } }],
      };
    }
  },
);

server.prompt(
  'identify_risks',
  'Identify current project risks',
  { mapId: z.string().describe('The map ID') },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);
      const health = formatHealthReport(data);

      // Dependency bottlenecks
      const dependencyCount: Record<string, number> = {};
      for (const n of data.nodes) {
        for (const dep of n.dependencies ?? []) {
          dependencyCount[dep.targetNodeId] = (dependencyCount[dep.targetNodeId] ?? 0) + 1;
        }
      }

      const bottlenecks = Object.entries(dependencyCount)
        .filter(([, count]) => count >= 2)
        .sort(([, a], [, b]) => b - a);

      // Overdue
      const now = new Date().toISOString().split('T')[0];
      const overdue = data.nodes.filter(
        (n) => n.dueDate && n.dueDate < now && (n.percentComplete ?? 0) < 100,
      );

      let text = `Please identify and analyze the current risks in this project.\n\n`;
      text += `## Health Report\n\n${health}\n\n`;

      if (bottlenecks.length > 0) {
        text += `## Dependency Bottlenecks\n`;
        text += `These nodes block multiple other tasks:\n`;
        for (const [nodeId, count] of bottlenecks) {
          const node = data.nodes.find((n) => n.id === nodeId);
          text += `- **${node?.text ?? nodeId}** — blocks ${count} other task(s), ${Math.round(node?.computedProgress ?? 0)}% complete\n`;
        }
        text += '\n';
      }

      if (overdue.length > 0) {
        text += `## Overdue Items\n`;
        for (const n of overdue) {
          text += `- **${n.text}** — due ${n.dueDate}, ${Math.round(n.computedProgress ?? 0)}% complete\n`;
        }
        text += '\n';
      }

      text += `Analyze these risks and provide:\n1. Severity ranking of each risk\n2. Impact assessment\n3. Recommended mitigation actions\n4. Priority order for addressing them`;

      return {
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        messages: [{ role: 'user', content: { type: 'text', text: `Error: ${msg}` } }],
      };
    }
  },
);

server.prompt(
  'daily_standup',
  'Generate a daily standup update',
  { mapId: z.string().describe('The map ID') },
  async ({ mapId }) => {
    try {
      const data = await api.getMap(mapId);

      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const recentlyUpdated = data.nodes.filter((n) => n.updatedAt > oneDayAgo);
      const inProgress = data.nodes.filter(
        (n) => (n.percentComplete ?? 0) > 0 && (n.percentComplete ?? 0) < 100,
      );
      const blocked = data.nodes.filter((n) => n.healthSignal === 'behind');

      let text = `Generate a daily standup update for this project.\n\n`;
      text += `**Project:** ${data.map.name}\n\n`;

      text += `## Recently Changed (last 24h)\n`;
      if (recentlyUpdated.length === 0) {
        text += 'No changes in the last 24 hours.\n';
      } else {
        for (const n of recentlyUpdated) {
          text += `- ${n.text} — ${Math.round(n.computedProgress)}%${n.status ? ` [${n.status}]` : ''}\n`;
        }
      }

      text += `\n## Currently In Progress\n`;
      if (inProgress.length === 0) {
        text += 'Nothing currently in progress.\n';
      } else {
        for (const n of inProgress) {
          text += `- ${n.text} — ${n.percentComplete}% complete${n.assigneeIds.length > 0 ? ` (assigned)` : ''}\n`;
        }
      }

      text += `\n## Blocked / Behind\n`;
      if (blocked.length === 0) {
        text += 'Nothing currently blocked.\n';
      } else {
        for (const n of blocked) {
          text += `- ${n.text} — ${n.healthSignal}${n.dueDate ? ` (due: ${n.dueDate})` : ''}\n`;
        }
      }

      text += `\nGenerate a concise standup update in this format:\n- **What was done:** (based on recent changes)\n- **What's in progress:** (current work)\n- **Blockers:** (what needs attention)`;

      return {
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        messages: [{ role: 'user', content: { type: 'text', text: `Error: ${msg}` } }],
      };
    }
  },
);

  return server;
}

// ── Stdio entrypoint (legacy / dev) ─────────────────────────────
//
// The stdio MCP binary is now considered legacy — new clients should
// connect to the HTTP MCP endpoint at https://mind.project.li/mcp using
// an API key generated from Settings → API keys. We keep the stdio
// shim working so unmigrated Claude Code configs don't break.

async function main() {
  if (!process.env.MINDBLOWN_MCP_SILENT) {
    console.error(
      '[mindblown-mcp] stdio transport is deprecated; use the HTTP endpoint at ' +
        (process.env.MINDBLOWN_API_URL ?? 'https://mind.project.li') +
        '/mcp with an API key generated at /settings/api-keys.',
    );
  }
  const server = createMindblownMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only auto-start when this file is the process entrypoint. When imported
// (e.g. from packages/server's HTTP route), the importer drives startup.
const isEntry = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    // import.meta.url is a file:// URL; argv[1] is a path. Compare via URL.
    return new URL(`file://${argv1}`).pathname === new URL(import.meta.url).pathname;
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch((err) => {
    console.error('MCP server failed to start:', err);
    process.exit(1);
  });
}
