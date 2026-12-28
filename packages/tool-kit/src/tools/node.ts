import { z } from 'zod';
import { defineTool } from '../spec.js';
import { DONE_MEANS_MAX, misfiledHint, stepLineText } from '@mindblown/core';
import { formatApproval, formatClaim, formatReporter } from '../formatters.js';
import { optionsText } from './asks.js';
import { doneMeansField, nextStepField, PERSON_STEP_RULE, withPersonStep } from './personStep.js';

/** An ETA given as minutes from now, as the ISO timestamp the server stores. */
export function etaFromMinutes(minutes: number, now: Date = new Date()): string {
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

const LEAD_TIME_DESC =
  "Lead time: how long this leaf waits on someone outside the team (another team's sign-off, credentials, a VM someone else creates), in the map's effort unit. Not worker effort: the scheduler gives it no worker slot (other work runs during the wait), leaves it out of effort and progress roll-ups, and starts everything that depends on it only when the wait is over. Use it instead of an effort estimate on outside items.";
const REQUESTED_AT_DESC =
  'When we asked (YYYY-MM-DD). Starts the lead-time clock: asked early, the wait ends earlier and dependent work moves up. Unset = the scheduler assumes we ask as soon as possible, and risk_scan says "ask now" when the last day to ask comes close.';
const WAITING_ON_DESC = 'Who we are waiting on (free text, e.g. "LOKE engineering"), shown with the wait.';

/** What create_node / bulk_create_nodes say when the server gave a new node the active version. */
export function versionDefaultHint(v: { id: string; name: string }): string {
  return `Added to ${v.name} (versionId: ${v.id}), the map's active version: its dispatch gate names versions, so an unversioned ticket would be invisible to the fleet. Change it with update_node versionId, or pass versionId: null on create to keep it unversioned.`;
}

export const createNodeTool = defineTool({
  name: 'create_node',
  description: `Create a new node (task/idea) in a map under a parent node. ${PERSON_STEP_RULE}`,
  schema: {
    mapId: z.string().describe('The map ID'),
    parentId: z.string().describe('Parent node ID to create under'),
    sessionId: z
      .string()
      .optional()
      .describe("Your session ID, as in claim_node. Pass it when you add children under a ticket you hold: a fleet worker's claim on a leaf is released when someone else gives it its first child (it became a container), but not when the claimer does."),
    text: z.string().describe('Node title/label'),
    description: z.string().optional().describe('Rich text description'),
    nextStep: nextStepField,
    doneMeans: doneMeansField,
    effortEstimate: z.number().optional().describe('Effort estimate (leaf nodes only)'),
    estimateSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the estimate as an AI draft; null accepts it as a person's estimate. Writing effortEstimate without this field makes it a person's estimate."),
    descriptionSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the description as a brief drafted by AI (the brief-draft job writes it for ready tickets that had none); null accepts it as a person's. Writing description without this field makes it a person's."),
    ideaOutcomeNote: z
      .string()
      .nullable()
      .optional()
      .describe("One line for the person who had the idea: how what was built differs from it, and why. A done or in-progress node with a note shows as \"built differently\" on their My page."),
    ideaOutcomeNoteSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the outcome note as an AI draft (hidden from My page until a person approves it); null approves it as a person's. Writing ideaOutcomeNote without this field makes it a person's."),
    percentComplete: z.number().optional().describe('Percent complete (0-100). A leaf set to a done status is 100 % — leave this out, or send 100.'),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional().describe('Priority level'),
    status: z.string().optional().describe("Status (must match map's status workflow)"),
    dueDate: z.string().optional().describe('Due date (ISO 8601)'),
    startDate: z.string().optional().describe('Start date (ISO 8601)'),
    expectedDoneAt: z
      .string()
      .datetime({ offset: true })
      .optional()
      .describe('Your ETA for this node (ISO 8601 with offset): when you expect to be done. Cannot be combined with etaMinutes.'),
    leadTime: z
      .number()
      .min(0)
      .optional()
      .describe(LEAD_TIME_DESC),
    requestedAt: z
      .string()
      .date()
      .optional()
      .describe(REQUESTED_AT_DESC),
    waitingOn: z.string().optional().describe(WAITING_ON_DESC),
    etaMinutes: z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30)
      .optional()
      .describe('Your ETA as minutes from now (stored as expectedDoneAt, computed on the clock of the machine running the tool). Cannot be combined with expectedDoneAt.'),
    versionId: z
      .string()
      .nullable()
      .optional()
      .describe("Version ID to assign this node to. Omitted in a map whose dispatchGate names versions: the map's active version (the answer says so). null keeps it unversioned — outside such a gate, invisible to the fleet."),
    tags: z.array(z.string()).optional().describe('Tags to set on the new node. needs-human or needs-<name> puts it on a person\'s to-do list: pass nextStep and doneMeans too.'),
    scopes: z
      .array(z.string())
      .optional()
      .describe(
        "Free-form scope tags declaring what work this node touches (see update_node.scopes). Examples: 'apps/workflows', 'model:Mandate'.",
      ),
    scopesSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the scopes as an AI draft (the brief-draft job writes them for ready tickets that had none, so the same-files hold can see what the ticket will touch); null accepts them as a person's. Writing scopes without this field makes them a person's — the AI never overwrites a person's scopes."),
    assigneeIds: z
      .array(z.string())
      .optional()
      .describe(
        'Assignee user IDs — must be users with access to the map (same list the Assignees picker in the UI offers). Drives the Workload view and the assignee chips in Kanban/List/Calendar.',
      ),
    autoProgress: z
      .enum(['off', 'children'])
      .optional()
      .describe(
        "Parent-epic auto-progress mode. When set to 'children', the node's percentComplete is auto-computed from the closed/total child-PR ratio based on title-pattern matching (e.g. `[#NNNN-followup]`, `(#NNNN follow-up)`). Use this on parent epics whose work is decomposed across child PRs on the forge (GitHub or Gitea). Default 'off' leaves percentComplete under manual control. Note: this is distinct from the normal leaf-rollup, which always derives a parent's progress from its tree children's weighted estimates × progress regardless of this flag.",
      ),
    parked: z
      .boolean()
      .optional()
      .describe(
        'Park this branch ("later"): the node and its whole subtree stay in the map for context, but get no dates, no critical path and no share of the total duration; roll-ups count them separately (parkedEffort); export_markdown lists them under "Later" without dates; get_next_ticket never hands out a node under it. false un-parks.',
      ),
    priorityRank: z
      .number()
      .nullable()
      .optional()
      .describe(
        'Fractional rank for sibling ordering within the same parent (Gantt slice 1). Lower numbers appear earlier. Use (A.rank + B.rank) / 2 for midpoint insertion. null = no explicit rank (sorts after ranked siblings).',
      ),
    requirementId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Stable business requirement ID (e.g. "MAN-01"). Setting this marks the node as a requirement: it appears in the Requirements view and requirements_overview. Unique per map — creating a duplicate is rejected with REQUIREMENT_ID_CONFLICT.',
      ),
    requirementPriority: z
      .enum(['must', 'should', 'could'])
      .nullable()
      .optional()
      .describe('MoSCoW requirement priority (must/should/could). Only meaningful alongside requirementId.'),
    requirementText: z
      .string()
      .nullable()
      .optional()
      .describe('Business phrasing of the requirement for the register/doc export. Falls back to the node text when null. Not synced to the issue tracker.'),
    phaseId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Phase reference — the id of a PhaseDef from the map\'s `phases` list (shown by get_map). Must reference an existing phase; add new phases via update_map first. Same idiom as versionId.',
      ),
    verificationText: z
      .string()
      .nullable()
      .optional()
      .describe('How to verify this requirement: markdown with numbered steps, expected result and test data, written for a non-technical reviewer. Shown on the review surface next to accept/reject. Not synced to the issue tracker.'),
    verificationUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Deep link to where the requirement is verified (e.g. a staging URL). Rendered as an "open" button on the review surface.'),
    verificationVideoUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Link to a short demo video showing this requirement in action. Rendered as a "watch video" button on the review surface next to the verification link.'),
    verificationVideoPosterUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Still image shown in the video player before playback starts (the <video> poster). Only used when verificationVideoUrl is also set. Without it the player shows the recording\'s own first frame, which for a screen capture is usually a blank page.'),
  },
  handler: async (backend, { mapId, parentId, text, etaMinutes, ...fields }) => {
    if (etaMinutes !== undefined && fields.expectedDoneAt !== undefined) {
      throw new Error('Pass either etaMinutes or expectedDoneAt, not both');
    }
    const cleanFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) cleanFields[k] = v;
    }
    if (etaMinutes !== undefined) cleanFields.expectedDoneAt = etaFromMinutes(etaMinutes);
    const node = await backend.createNode(mapId, parentId, text, await withPersonStep(cleanFields, async () => ({})));
    let out = `Created node "${text}" (id: ${node.id}) under parent ${parentId}`;
    // Flag missing estimate so agents/users don't forget to size new work —
    // unestimated leaves under-count forecasts and "ready node" picks.
    if (fields.effortEstimate == null) {
      out += '. No effort estimate set — call set_estimate (or update_node with effortEstimate) once the size is known.';
    }
    // Wrong-map guard: created, but held from the fleet until it is moved.
    if (node.misfiled) out += `\n${misfiledHint(node.misfiled)}`;
    if (node.versionDefault) out += `\n${versionDefaultHint(node.versionDefault)}`;
    return out;
  },
});

export const updateNodeTool = defineTool({
  name: 'update_node',
  description: `Update any field on a node. ${PERSON_STEP_RULE} A ticket that already carries the tag is not checked again.`,
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to update'),
    text: z.string().optional().describe('New title/label'),
    description: z.string().optional().describe('Rich text description'),
    nextStep: nextStepField,
    doneMeans: doneMeansField,
    effortEstimate: z.number().nullable().optional().describe('Effort estimate'),
    estimateSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the estimate as an AI draft; null accepts it as a person's estimate. Writing effortEstimate without this field makes it a person's estimate."),
    descriptionSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the description as a brief drafted by AI (the brief-draft job writes it for ready tickets that had none); null accepts it as a person's. Writing description without this field makes it a person's."),
    ideaOutcomeNote: z
      .string()
      .nullable()
      .optional()
      .describe("One line for the person who had the idea: how what was built differs from it, and why. A done or in-progress node with a note shows as \"built differently\" on their My page. null clears it."),
    ideaOutcomeNoteSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the outcome note as an AI draft (hidden from My page until a person approves it); null approves it as a person's. Writing ideaOutcomeNote without this field makes it a person's."),
    percentComplete: z.number().nullable().optional().describe('Percent complete (0-100). A leaf set to a done status is 100 % — leave this out, or send 100.'),
    status: z.string().nullable().optional().describe('Status'),
    blockedReason: z
      .string()
      .nullable()
      .optional()
      .describe('Why this node is blocked (e.g. "waiting on legal"). null/empty to clear.'),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).nullable().optional().describe('Priority'),
    dueDate: z.string().nullable().optional().describe('Due date (ISO 8601)'),
    startDate: z.string().nullable().optional().describe('Start date (ISO 8601)'),
    expectedDoneAt: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .optional()
      .describe('Your ETA for this node (ISO 8601 with offset): when you expect to be done. Shown on the Kanban card, "overdue" once past. null clears it. Cannot be combined with etaMinutes.'),
    leadTime: z
      .number()
      .min(0)
      .nullable()
      .optional()
      .describe(`${LEAD_TIME_DESC} null clears it.`),
    requestedAt: z
      .string()
      .date()
      .nullable()
      .optional()
      .describe(`${REQUESTED_AT_DESC} null clears it.`),
    waitingOn: z.string().nullable().optional().describe(`${WAITING_ON_DESC} null clears it.`),
    etaMinutes: z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30)
      .optional()
      .describe('Your ETA as minutes from now (stored as expectedDoneAt, computed on the clock of the machine running the tool). Set it when you start a ticket and again when your estimate changes. Cannot be combined with expectedDoneAt.'),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        'Tags (REPLACE mode — overwrites the existing tag set). Use `tagsAppend` / `tagsRemove` when you want to add or remove specific tags without clobbering ones you didn\'t name. Mixing `tags` with either merge field in the same call is rejected with TAGS_MODE_CONFLICT.',
      ),
    tagsAppend: z
      .array(z.string())
      .optional()
      .describe(
        'Tags to add to the existing set (dedup on merge). Safe to use when you only know the tag you want to add, not the full target set — e.g. tagging SCOPE-REVIEW on a node that may already carry STATUS-UNSET. Cannot be combined with `tags`.',
      ),
    tagsRemove: z
      .array(z.string())
      .optional()
      .describe(
        'Tags to remove from the existing set (no-op for tags not present). Use to clear a single bookkeeping tag like NEEDS-PRIORITY without touching the rest. Cannot be combined with `tags`.',
      ),
    assigneeIds: z
      .array(z.string())
      .optional()
      .describe(
        'Assignee user IDs (REPLACE mode — overwrites the existing set; pass [] to clear). Must be users with access to the map. Drives the Workload view and the assignee chips in Kanban/List/Calendar.',
      ),
    versionId: z.string().nullable().optional().describe('Version ID (null to unassign)'),
    reportedBy: z
      .string()
      .optional()
      .describe(
        "Credit the node to the person the idea came from: their user id (list_people). Must be a person with access to the map, not a fleet. Map owners/admins only — an agent's own key or an editor is refused. Recorded in the change history as \"credited to <name>\". To credit many at once, see propose_idea_credits / credit_ideas.",
      ),
    clearLinkedPr: z
      .literal(true)
      .optional()
      .describe(
        "Repair escape for the node's PR mirror (shown as `PR #N open` in get_map). The mirror is kept by forge webhooks; when a `pull_request.closed` delivery was lost it can claim a PR is still open that is long merged or closed — that holds the issue close and lists a phantom PR. `true` drops the mirror and nothing else: a done node's issue is then closed by the next status/progress write (re-set status to done to trigger it), through the normal landing check. Only for that case: on a node whose PR really is in flight, clearing it disarms the gate that keeps the issue open until the merge. The next event of a still-open PR rebuilds it.",
      ),
    autoProgress: z
      .enum(['off', 'children'])
      .optional()
      .describe(
        "Parent-epic auto-progress mode. When set to 'children', the node's percentComplete is auto-computed from the closed/total child-PR ratio based on title-pattern matching (e.g. `[#NNNN-followup]`, `(#NNNN follow-up)`). Use this on parent epics whose work is decomposed across child PRs on the forge (GitHub or Gitea). Default 'off' leaves percentComplete under manual control. Note: this is distinct from the normal leaf-rollup, which always derives a parent's progress from its tree children's weighted estimates × progress regardless of this flag.",
      ),
    parked: z
      .boolean()
      .optional()
      .describe(
        'Park this branch ("later"): the node and its whole subtree stay in the map for context, but get no dates, no critical path and no share of the total duration; roll-ups count them separately (parkedEffort); export_markdown lists them under "Later" without dates; get_next_ticket never hands out a node under it. false un-parks.',
      ),
    priorityRank: z
      .number()
      .nullable()
      .optional()
      .describe(
        'Fractional rank for sibling ordering within the same parent (Gantt slice 1). Lower numbers appear first. Use (A.rank + B.rank) / 2 to insert between two nodes. null clears the rank.',
      ),
    requirementId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Stable business requirement ID (e.g. "MAN-01"). Setting this marks the node as a requirement: it appears in the Requirements view and requirements_overview. Unique per map — a duplicate is rejected with REQUIREMENT_ID_CONFLICT. null clears the requirement marker.',
      ),
    requirementPriority: z
      .enum(['must', 'should', 'could'])
      .nullable()
      .optional()
      .describe('MoSCoW requirement priority (must/should/could). null clears it.'),
    requirementText: z
      .string()
      .nullable()
      .optional()
      .describe('Business phrasing for the register/doc export (falls back to node text). Safe to edit freely — never pushed to the issue tracker. null clears it.'),
    phaseId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Phase reference — the id of a PhaseDef from the map\'s `phases` list (shown by get_map). Must reference an existing phase; add new phases via update_map first. null clears the phase. Same idiom as versionId.',
      ),
    verificationText: z
      .string()
      .nullable()
      .optional()
      .describe('How to verify this requirement: markdown with numbered steps, expected result and test data, for a non-technical reviewer. Safe to edit freely — never pushed to the issue tracker. null clears it.'),
    verificationUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Deep link to where the requirement is verified (e.g. a staging URL). null clears it.'),
    verificationVideoUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Link to a short demo video showing this requirement in action, shown as a "watch video" button on the review surface. null clears it.'),
    verificationVideoPosterUrl: z
      .string()
      .nullable()
      .optional()
      .describe('Still image shown in the video player before playback starts (the <video> poster). Only used when verificationVideoUrl is also set. null clears it, and the player falls back to the recording\'s own first frame.'),
    // Orchestration substrate (#111)
    scopes: z
      .array(z.string())
      .optional()
      .describe(
        "What this node will change: repo paths (a file 'packages/server/src/services/wiki.ts', a narrow area 'packages/mindmap/src/wiki' or a glob 'packages/mindmap/src/Wiki*.tsx') or free tags ('model:Mandate'). The pull holds a ready ticket whose scopes overlap with work in flight (its open PR's changed files, else its scopes) — same file or narrow area, never a common file like db/schema.ts alone — and get_next_ticket hands out the next one instead (map setting holdSameFiles). conflict_scan reports overlaps too. Empty array clears all scopes.",
      ),
    scopesSource: z
      .enum(['ai'])
      .nullable()
      .optional()
      .describe("'ai' marks the scopes as an AI draft (the brief-draft job writes them for ready tickets that had none, so the same-files hold can see what the ticket will touch); null accepts them as a person's. Writing scopes without this field makes them a person's — the AI never overwrites a person's scopes."),
  },
  handler: async (backend, { mapId, nodeId, clearLinkedPr, etaMinutes, ...fields }) => {
    if (etaMinutes !== undefined && fields.expectedDoneAt !== undefined) {
      throw new Error('Pass either etaMinutes or expectedDoneAt, not both');
    }
    const cleanFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) cleanFields[k] = v;
    }
    if (clearLinkedPr) cleanFields.linkedPr = null;
    if (etaMinutes !== undefined) cleanFields.expectedDoneAt = etaFromMinutes(etaMinutes);
    if (Object.keys(cleanFields).length === 0) return 'No fields to update.';
    const written = await withPersonStep(cleanFields, () => backend.getNode(mapId, nodeId));
    await backend.updateNode(mapId, nodeId, written);
    return `Updated node ${nodeId}: ${Object.keys(written).join(', ')}`;
  },
});

export const deleteNodeTool = defineTool({
  name: 'delete_node',
  description:
    'Soft-delete a node and all its descendants. The subtree moves to the Trash and stops appearing in get_map / search_nodes / triage. Use restore_node to undo within the retention window; the GC job hard-deletes Trash older than 30 days and only then closes linked issues (GitHub or Gitea) as not_planned.',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to delete'),
  },
  handler: async (backend, { mapId, nodeId }) => {
    await backend.deleteNode(mapId, nodeId);
    return `Deleted node ${nodeId} and its descendants (moved to Trash; use restore_node to undo).`;
  },
});

export const restoreNodeTool = defineTool({
  name: 'restore_node',
  description:
    'Undelete a node from the Trash. Splices the subtree back into its parent\'s children_order at the original position. Fails if the parent is itself in the Trash unless `recursive: true` is passed, in which case the whole trashed ancestor chain is restored. Use list_recently_deleted to find candidates.',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to restore (a subtree root in the Trash)'),
    recursive: z
      .boolean()
      .optional()
      .describe(
        'When true, also restore any soft-deleted ancestors of this node (the parent chain that was in the Trash). When false or omitted, the call fails if the parent is still in the Trash.',
      ),
  },
  handler: async (backend, { mapId, nodeId, recursive }) => {
    const result = await backend.restoreNode(mapId, nodeId, { recursive: recursive === true });
    return `Restored ${result.restoredIds.length} node(s) including ${nodeId}.`;
  },
});

export const listRecentlyDeletedTool = defineTool({
  name: 'list_recently_deleted',
  description:
    'List subtree roots currently in the Trash for a map, newest deletion first. Returns one row per delete operation — internal descendants of trashed subtrees are filtered out. Used to find undelete candidates for restore_node.',
  schema: {
    mapId: z.string().describe('The map ID'),
    sinceDays: z
      .number()
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe('Only deletions in the last N days. Default: all in retention window.'),
    limit: z.number().int().min(1).max(1000).optional().describe('Max rows (default 500).'),
  },
  handler: async (backend, { mapId, sinceDays, limit }) => {
    const rows = await backend.listDeleted(mapId, { sinceDays, limit });
    if (rows.length === 0) return 'No nodes in the Trash for this map.';
    const lines = rows.map(
      (r) =>
        `- ${r.text} (id: ${r.id}, deleted: ${r.deletedAt}, parent: ${r.parentId ?? '<none>'})`,
    );
    return `${rows.length} node(s) in Trash:\n${lines.join('\n')}`;
  },
});

export const moveNodeTool = defineTool({
  name: 'move_node',
  description: 'Move a node to a new parent',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to move'),
    newParentId: z.string().describe('The new parent node ID'),
    index: z.number().optional().describe('Position among siblings (0-based)'),
  },
  handler: async (backend, { mapId, nodeId, newParentId, index }) => {
    await backend.moveNode(mapId, nodeId, newParentId, index);
    return `Moved node ${nodeId} under parent ${newParentId}${index !== undefined ? ` at position ${index}` : ''}.`;
  },
});

export const moveNodeToMapTool = defineTool({
  name: 'move_node_to_map',
  description:
    "Move a node (and its subtree) to another map of the same workspace — for a ticket filed in the wrong map (create_node and plan_lint's misfiled-repo say which map plans the repo it names). It keeps its id, text, description, priority, estimate, progress, tags, reporter, approval, comments and attachments. Per map and so cleared: version, sprint, phase. An issue link keeps syncing only when it points at the target map's repo (else it stays with sync off, with a note); a dependency across the two maps is dropped, with a note on both ends; a claim is released — refused while an agent is working on it. The misfiled? hold comes off. Needs edit on both maps.",
  schema: {
    nodeId: z.string().describe('The node to move'),
    fromMapId: z.string().describe('The map it is in now'),
    toMapId: z.string().describe('The map to move it to'),
    parentId: z.string().optional().describe("Parent in the target map. Default: the target map's root."),
  },
  handler: async (backend, { nodeId, fromMapId, toMapId, parentId }) => {
    const r = await backend.moveNodeToMap(fromMapId, nodeId, toMapId, parentId);
    const count = r.movedIds.length > 1 ? ` with ${r.movedIds.length - 1} node(s) below it` : '';
    const lines = [`Moved "${r.node.text}" (id: ${r.node.id})${count} to map ${r.toMapName} (${r.toMapId}), under ${r.node.parentId}.`];
    for (const n of r.notes) lines.push(`- ${n}`);
    return lines.join('\n');
  },
});

/** The hold a parked branch puts on a blocker's ask (#701): said instead of a promise of an ask that never comes. */
export function heldWhileParked(holders: { id: string; text: string }[]): string {
  const names = holders.map((h) => `"${h.text}" (${h.id})`).join(', ');
  const calls = holders.map((h) => `update_node parked:false on ${h.id}`).join(', then ');
  return `Held while parked: ${names} ${holders.length > 1 ? 'are' : 'is'} parked, so nobody is asked — no Questions card row, no DM, no Slack message — until the branch is un-parked (${calls}). Un-parked, it is asked at once.`;
}

export const flagBlockerTool = defineTool({
  name: 'flag_blocker',
  description:
    'Mark a node as blocked and route the blocker to whoever can lift it — every blocker reaches a person or resolves itself. Pick a `kind`: ' +
    '"question" — a decision someone has to make: the reason becomes an ask on the Questions card (answerer default the map owner; pass `options` to offer answers); answering it (answer_ask) writes the decision into the description, clears the blocker and requeues the ticket — unless the chosen option says otherwise: give every option that ends the fleet\'s work an `optionNext` ("I\'ll test it myself, close" → done). ' +
    '"person-step" — something only a person can do (a phone check, a store upload, a key): no blocker; the node is tagged needs-human and the reason becomes "Next step (a person)" on Your steps — write it as one concrete action, and pass `doneMeans` (required): when it is done. ' +
    '"session" — work an agent can do, but only one with access the fleet lacks (ssh to a host such as the iMac for iPhone builds, simulators or TestFlight; a signed-in browser; a local device): the node is tagged `session` (the fleet stays off), the reason goes to the top of the description as "Next step (a session)", the blocker is cleared, and no person gets a to-do; it is listed under "For a session" on the Questions page and in list_asks. NOT for accounts, payments, passwords, store consoles, anything on a real phone, or a decision — those are a person-step or a question. When a decision is mixed in, call twice: "session" with only the work, then "question" with only the decision. ' +
    '"external" — waiting on a party outside (vendor, client, another team): the blocker stays with a re-check date (`recheckDays`, default 7); on that date the owner is asked "Still waiting?" again. ' +
    '"waits-on" — waiting on another ticket: adds a dependency on it (`waitsOn`: its node id or the #number of its issue / PR; default the one the reason names) and sets NO blocker — it clears itself when that ticket is done. ' +
    'Without a kind the reason is free text and is classified after an hour: a dependency when it names an open ticket/PR of the same map or a map of the same product ("owner/repo#12", "repo#12", "repo PR #12" — the repo bound to that map); a session\'s work when only the access is missing; a question to the map owner when it reads as one (a "?", a choice); else a person-step (plan_lint blocker-without-question lists it until then). ' +
    'In a parked branch (the node or an ancestor parked) the ask is held — no Questions card row, DM or Slack message — until it is un-parked; the answer says so and names the update_node parked:false call. ' +
    'A blocker sets `blockedReason` (status left alone): the node shows in blocked_digest and risk_scan, and a blocker on a parent holds every ticket below it out of the queue. ' +
    'On a ticket a fleet worker is running right now (get_wip_status shows "Agent working" / "Fixing"), a blocker is also the Stop: the worker stops its agent within about a minute, releases the claim and keeps your blocker; the partial work is discarded, and clearing the blocker requeues the ticket with its description as it is then — so to change a running ticket, flag_blocker, edit the description, then clear_blocker. ' +
    'Undo: clear_blocker releases the ticket back to the queue (status → todo unless done/claimed — NOT the mirror image of this call); update_node with blockedReason: null clears only the reason and keeps the status.',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to flag as blocked'),
    reason: z
      .string()
      .describe('What blocks it, for a person to read (e.g. "Which payment provider — Stripe or Adyen?", "waiting on legal review"). For a question: the question. For a person-step: the step. For a session: the work, with the command and the host. Required except for waits-on.'),
    kind: z
      .enum(['question', 'person-step', 'session', 'external', 'waits-on'])
      .optional()
      .describe('Where the blocker goes: question → an ask on the Questions card; person-step → needs-human, the reason as the next step; session → tagged session, for an agent with access the fleet lacks (ssh, a signed-in browser, a local device), no to-do for a person; external → re-checked on a date; waits-on → a dependency, no blocker. Omit only when you cannot tell — it is classified after an hour.'),
    answerer: z.string().optional().describe('question: who answers (a first name, e.g. "Dan"). Default: the map owner.'),
    options: z.array(z.string()).optional().describe('question: the answers to offer (short, up to five), e.g. ["Stripe", "Adyen"].'),
    optionNext: z
      .record(z.enum(['fleet', 'done', 'mine']))
      .optional()
      .describe('question: what choosing an option does to the ticket, keyed by the exact option text — done = close it, mine = it stays a person\'s (needs-human), fleet = back to the queue (default for options not listed). E.g. {"I\'ll test it myself, close": "done"}.'),
    recheckDays: z.number().min(0).optional().describe('external: days until the owner is asked again whether the wait is over. Default 7.'),
    doneMeans: z.string().max(DONE_MEANS_MAX).optional().describe('person-step: one short line, when the step is done (e.g. "The second start does not ask again"). Shown as "Done means" on the to-do. Required for a person-step.'),
    waitsOn: z.string().optional().describe('waits-on: the ticket it waits on — its node id, or "#12" / "owner/repo#12" of its linked issue or PR. Default: the open ticket the reason names.'),
  },
  handler: async (backend, { mapId, nodeId, reason, kind, answerer, options, optionNext, recheckDays, doneMeans, waitsOn }) => {
    if (kind !== 'waits-on' && !reason.trim()) throw new Error('reason must not be empty');
    if (kind === 'person-step' && !stepLineText(doneMeans ?? '')) {
      throw new Error('Refused, nothing written: a person-step needs doneMeans — when the step is done, one short line, e.g. doneMeans: "The second start does not ask again".');
    }
    const r = await backend.flagBlocker(mapId, nodeId, {
      reason,
      ...(kind ? { kind } : {}),
      ...(answerer ? { answerer } : {}),
      ...(options?.length ? { options } : {}),
      ...(optionNext ? { optionNext } : {}),
      ...(recheckDays !== undefined ? { recheckDays } : {}),
      ...(doneMeans ? { doneMeans } : {}),
      ...(waitsOn ? { waitsOn } : {}),
    });
    const node = r.node;
    const held = r.heldByParked?.length ? r.heldByParked : null;
    let done: string;
    switch (r.kind) {
      case 'question':
        done = `Flagged ${nodeId} as blocked on a question: "${reason}" — ${held ? 'held off' : 'asked on'} the Questions card (answerer: ${node.blockerInfo?.answerer ?? 'the map owner'}${node.blockerInfo?.options?.length ? `; options: ${optionsText(node.blockerInfo.options, node.blockerInfo.optionNext)}` : ''}).`;
        break;
      case 'person-step':
        done = `Tagged ${nodeId} needs-human — "Next step (a person): ${reason}" ${held ? 'goes' : 'is'} on Your steps. No blocker set; the fleet leaves it until a person does the step.`;
        return held ? `${done}\n${heldWhileParked(held)}` : done;
      case 'session': {
        const below = node.childrenIds?.length ?? 0;
        return (
          `Tagged ${nodeId} session — "Next step (a session): ${reason}". The fleet leaves it and no person gets a to-do; it is listed under "For a session" until a session does it.` +
          (node.blockedReason ? `\nThe question on it stays open for ${node.blockerInfo?.answerer ?? 'the map owner'}: "${node.blockedReason}".` : '') +
          (below > 0 ? `\nWarning: this node has ${below} child node(s) — the tag holds every ticket below it out of the queue. If only one child needs a session, take the tag off here and flag that child instead.` : '')
        );
      }
      case 'external':
        done = `Flagged ${nodeId} as waiting on a party outside: "${reason}" — the owner is asked again on ${(node.blockerInfo?.recheckAt ?? '').slice(0, 10) || 'the re-check date'}.`;
        break;
      case 'waits-on':
        return `${nodeId} now depends on "${r.dependsOn?.text}" (${r.dependsOn?.id}) — no blocker; it is ready again once that ticket is done.`;
      default:
        done = `Flagged ${nodeId} as blocked: "${reason}". No kind given: unless you pick one (call again with kind), it is classified in an hour — a dependency if it names an open ticket of this map, a session's work if only the access is missing, a question to the map owner if it reads as one (a "?", a choice), else a person-step.`;
    }
    // A parked branch is "later" (#655): its asks are held — say so, or the answerer is waited on in vain (#701).
    if (held) done += `\n${heldWhileParked(held)}`;
    const children = node.childrenIds?.length ?? 0;
    if (children === 0) return done;
    // A blocker on a container holds its whole subtree out of the queue —
    // on 25.10.2026 one on "Phase 2.5" idled four workers (dispatchHold).
    return `${done}\nWarning: this node has ${children} child node(s) — the blocker holds every ticket below it out of the queue. If only one child is stuck, clear_blocker here and flag that child instead.`;
  },
});

export const clearBlockerTool = defineTool({
  name: 'clear_blocker',
  description:
    'Release a blocked node back into the work queue — the one-call undo of a fleet worker\'s give-up (blocked.sh) or a flag_blocker. Clears `blockedReason`, removes the `blocked` tag, and moves the status back to the map\'s todo status (also from in_progress — NOT symmetric with flag_blocker, which leaves the status alone). Status is left untouched when the node is done (finished work is never re-opened), still claimed by a session (a claimed node is not pullable; release the claim first if the worker is really gone), or has a status id the workflow does not know. After a status reset the pull queue (get_next_ticket) can hand the ticket out again. To clear only the reason and keep the status, use update_node with blockedReason: null.',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to unblock'),
  },
  handler: async (backend, { mapId, nodeId }) => {
    const result = await backend.unblockNode(mapId, nodeId);
    const status = result.statusReset
      ? `status reset to ${result.node.status ?? 'todo'} — pullable again`
      : result.node.claimedBySession
        ? `status left at ${result.node.status ?? 'none'} — still claimed by "${result.node.claimedBySession}", so NOT pullable; release_node first if that worker is gone`
        : `status left at ${result.node.status ?? 'none'}`;
    const done = `Released "${result.node.text}" (${nodeId}): blockedReason cleared, "blocked" tag removed, ${status}.`;
    return result.labelError ? `${done}\nWarning: the "blocked" label is still on the linked issue — removing it failed: ${result.labelError}` : done;
  },
});



/**
 * "owner/repo#123", "#123" or "123" → the parts; anything else → null.
 * With a repo the `#` is required — "owner/crm9307" must not read as
 * "owner/crm930#7" and answer a false "no such node".
 */
export function parseIssueRef(ref: string): { repo: string | null; number: number } | null {
  const m = /^(?:([\w.-]+\/[\w.-]+)#|#?)(\d+)$/.exec(ref);
  if (!m) return null;
  return { repo: m[1]?.toLowerCase() ?? null, number: Number(m[2]) };
}

function linksToIssue(
  n: { externalLinks?: Array<{ externalId: string }> },
  ref: { repo: string | null; number: number },
): boolean {
  return (n.externalLinks ?? []).some((l) => {
    const m = /^(.+)#(\d+)$/.exec(l.externalId);
    return m != null && Number(m[2]) === ref.number && (ref.repo == null || m[1].toLowerCase() === ref.repo);
  });
}
export const searchNodesTool = defineTool({
  name: 'search_nodes',
  description:
    'Search nodes by text across a map, with optional structured filters. Pass an empty string or "*" as query to match all nodes and filter by status/priority/tag/unestimated/leavesOnly/versionId/unversioned/statusIsNull/phaseId/parentId only. Use parentId to enumerate the direct children of a specific node (e.g. before merging duplicate buckets or flattening a wrapper chain): query="*", parentId:"<id>". Common pre-flight checks: query="*", issueRef:"owner/repo#123" before creating a node for an issue (a query like "#123" also finds the node linked to that issue); query="*", unestimated:true, versionId:"<id>" to find V-N leaves still missing estimates; query="*", unversioned:true, leavesOnly:true to find leaves with no version assigned (the §8.1 sweep).',
  schema: {
    mapId: z.string().describe('The map ID'),
    query: z
      .string()
      .describe('Search text (case-insensitive substring match). Empty string or "*" matches all nodes.'),
    status: z.string().optional().describe('Filter by status (exact match)'),
    notStatus: z
      .string()
      .optional()
      .describe(
        'Exclude nodes with this status (exact match). Use with `unestimated:true` to answer "which non-done leaves still need an estimate?" — the canonical Jenna §8.6 sweep. Most useful values: "done" (skip completed work).',
      ),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional().describe('Filter by priority'),
    tag: z.string().optional().describe('Filter by tag (nodes must include this tag)'),
    unestimated: z
      .boolean()
      .optional()
      .describe('When true, only nodes whose effortEstimate is null. Combine with leavesOnly:true and versionId to answer "do all V1 leaves have estimates?". When false, only nodes whose effortEstimate is set.'),
    leavesOnly: z
      .boolean()
      .optional()
      .describe('When true, only leaf nodes (no children) are returned. Useful with `unestimated` since estimates apply to leaves.'),
    versionId: z
      .string()
      .optional()
      .describe('Filter by version. Matches nodes whose own versionId is this OR any ancestor on the path inherits it.'),
    unversioned: z
      .boolean()
      .optional()
      .describe(
        'When true, only nodes with NO effective version — versionId is null on the node AND on every ancestor up to the root (same inheritance walk as the versionId filter, so leaves under a versioned epic do NOT count as unversioned). The §8.1 unversioned sweep: query="*", unversioned:true, leavesOnly:true. Mutually exclusive with versionId — combining both matches nothing.',
      ),
    statusIsNull: z
      .boolean()
      .optional()
      .describe(
        'When true, only nodes whose status was never set (null). Status is not inherited, so this checks the node itself. The §8.5 STATUS-UNSET sweep: query="*", statusIsNull:true, leavesOnly:true.',
      ),
    phaseId: z
      .string()
      .optional()
      .describe('Filter by phase. Matches nodes whose effective phase is this — nearest non-null phaseId on the node→root path decides, like the UI phase filter.'),
    parentId: z
      .string()
      .optional()
      .describe('Filter to direct children of this node id. Combine with query="*" to enumerate the contents of a specific bucket — the only way to do so, since get_map truncates on large maps.'),
    issueRef: z
      .string()
      .optional()
      .describe('Filter to nodes linked to this issue: "owner/repo#123", "#123" or "123" (exact number, any repo unless one is given). The existence check before creating a node for an issue: query="*", issueRef:"owner/repo#123".'),
  },
  handler: async (backend, { mapId, query, status, notStatus, priority, tag, unestimated, leavesOnly, versionId, unversioned, statusIsNull, phaseId, parentId, issueRef }) => {
    const data = await backend.getMap(mapId);
    const trimmedQ = query.trim();
    const matchAll = trimmedQ === '' || trimmedQ === '*';
    const lowerQ = trimmedQ.toLowerCase();
    // A query that IS an issue ref ("#9307", "owner/repo#9307") also finds
    // the node linked to that issue (#348) — before, only text and
    // description were searched, so the linked node was missed and an
    // existence check created a duplicate.
    // Only a query with a `#` is read as a ref — a bare "2026" stays text.
    const queryRef = matchAll || !trimmedQ.includes('#') ? null : parseIssueRef(trimmedQ);
    let matches = matchAll
      ? data.nodes.slice()
      : data.nodes.filter(
          (n) =>
            n.text.toLowerCase().includes(lowerQ) ||
            (n.description?.toLowerCase().includes(lowerQ) ?? false) ||
            (queryRef != null && linksToIssue(n, queryRef)),
        );
    if (issueRef !== undefined) {
      const ref = parseIssueRef(issueRef.trim());
      if (!ref) return `issueRef "${issueRef}" is not an issue reference — use "owner/repo#123", "#123" or "123".`;
      matches = matches.filter((n) => linksToIssue(n, ref));
    }
    if (status) matches = matches.filter((n) => n.status === status);
    if (notStatus) matches = matches.filter((n) => n.status !== notStatus);
    if (priority) matches = matches.filter((n) => n.priority === priority);
    if (tag) matches = matches.filter((n) => n.tags.includes(tag));
    if (leavesOnly) matches = matches.filter((n) => (n.childrenIds?.length ?? 0) === 0);
    if (parentId) matches = matches.filter((n) => n.parentId === parentId);
    if (unestimated === true) matches = matches.filter((n) => n.effortEstimate == null);
    else if (unestimated === false) matches = matches.filter((n) => n.effortEstimate != null);
    if (statusIsNull) matches = matches.filter((n) => n.status == null);
    if (unversioned) {
      const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      // Effective-version walk, inverse of the versionId filter below:
      // a node is unversioned only when NO node on its path to the root
      // carries a versionId. A leaf under a versioned epic inherits that
      // version and must not show up in the §8.1 sweep — otherwise the
      // sweep would re-assign already-covered leaves every tick.
      const hasEffectiveVersion = (id: string): boolean => {
        let cur = nodeById.get(id);
        while (cur) {
          if (cur.versionId != null) return true;
          cur = cur.parentId ? nodeById.get(cur.parentId) : undefined;
        }
        return false;
      };
      matches = matches.filter((n) => !hasEffectiveVersion(n.id));
    }
    if (versionId) {
      const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      // Explicit-assignment-wins inheritance: walk up the ancestor chain
      // and let the FIRST non-null versionId on the path decide membership.
      // Pre-fix, the walk kept climbing past a leaf's own non-matching
      // versionId — so a leaf explicitly assigned to V2 whose epic parent
      // still carried the legacy `Unversioned` row would be reported as
      // "in Unversioned" on every sweep, and Jenna's §8.1 fire would
      // re-bulk-assign-to-V2 the same 26 leaves hour after hour (digest
      // 2026-06-11 tick 20:38, beta-feedback #9). Now an explicit child
      // assignment overrides the ancestor's, matching the "leaf knows
      // best" semantics users expect.
      const inVersion = (id: string): boolean => {
        let cur = nodeById.get(id);
        while (cur) {
          if (cur.versionId != null) return cur.versionId === versionId;
          cur = cur.parentId ? nodeById.get(cur.parentId) : undefined;
        }
        return false;
      };
      matches = matches.filter((n) => inVersion(n.id));
    }
    if (phaseId) {
      const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      // Same explicit-assignment-wins walk as versionId above (and the
      // frontend scopeFilter.ts): the nearest non-null phaseId on the
      // node→root path decides membership.
      const inPhase = (id: string): boolean => {
        let cur = nodeById.get(id);
        while (cur) {
          if (cur.phaseId != null) return cur.phaseId === phaseId;
          cur = cur.parentId ? nodeById.get(cur.parentId) : undefined;
        }
        return false;
      };
      matches = matches.filter((n) => inPhase(n.id));
    }

    if (matches.length === 0) {
      const filters = [
        status && `status=${status}`,
        notStatus && `notStatus=${notStatus}`,
        priority && `priority=${priority}`,
        tag && `tag=${tag}`,
        unestimated !== undefined && `unestimated=${unestimated}`,
        statusIsNull && `statusIsNull=true`,
        unversioned && `unversioned=true`,
        leavesOnly && `leavesOnly=true`,
        versionId && `versionId=${versionId}`,
        phaseId && `phaseId=${phaseId}`,
        parentId && `parentId=${parentId}`,
      ].filter(Boolean);
      const filterStr = filters.length > 0 ? ` (filters: ${filters.join(', ')})` : '';
      const subject = matchAll ? 'nodes' : `nodes matching "${query}"`;
      return `No ${subject}${filterStr} found in map ${mapId}.`;
    }

    const phaseNameById = new Map(
      (data.map.phases ?? []).map((p) => [p.id, p.name] as const),
    );
    const lines = matches.map((n) => {
      const health =
        n.healthSignal === 'on_track' ? '[OK]' : n.healthSignal === 'at_risk' ? '[AT RISK]' : '[BEHIND]';
      const progress = Math.round(n.computedProgress);
      const links = n.externalLinks?.length > 0
        ? ' ' + n.externalLinks.map((l) => `[${l.externalId}]`).join(' ')
        : '';
      const claim = ' ' + formatClaim(n.claimedBySession, n.claimedAt);
      const reporter = formatReporter(n.reportedBy);
      const reported = reporter ? ` reported: ${reporter}` : '';
      const approval = formatApproval(n.approval);
      const approvalStr = approval ? ` approval: ${approval}` : '';
      const kids = n.childrenIds?.length ?? 0;
      const kidsStr = kids > 0 ? ` (${kids} child${kids === 1 ? '' : 'ren'})` : '';
      const phase = n.phaseId
        ? ` (phase: ${phaseNameById.get(n.phaseId) ?? n.phaseId})`
        : '';
      return `- "${n.text}" (id: ${n.id}) — ${progress}% ${health}${n.status ? ` [${n.status}]` : ''}${n.priority ? ` ${n.priority}` : ''}${phase}${kidsStr}${links}${claim}${reported}${approvalStr}`;
    });

    return `Found ${matches.length} node(s) matching "${query}":\n${lines.join('\n')}`;
  },
});

/**
 * set_priority_rank — single-node convenience for drag-to-reorder.
 *
 * Updates only the `priorityRank` field. Drop between sibling A (rank=a) and
 * sibling B (rank=b) by passing `rank: (a + b) / 2`. When ranks collide
 * within epsilon the caller should trigger a full renumber of the sibling
 * group (outside this tool's scope — UI handles renumber on its side).
 */
export const setPriorityRankTool = defineTool({
  name: 'set_priority_rank',
  description:
    'Update the priorityRank of a single node for drag-to-reorder within its sibling group. Drop a node between sibling A (rankA) and sibling B (rankB) by passing rank = (rankA + rankB) / 2. Pass null to clear the rank (node will sort after all ranked siblings). Use this on the dragged node after the user drops it into its new position in the Gantt task list.',
  schema: {
    mapId: z.string().describe('The map ID'),
    nodeId: z.string().describe('The node ID to rerank'),
    rank: z
      .number()
      .nullable()
      .describe(
        'New fractional rank. (A.rank + B.rank) / 2 to insert between A and B. null to clear.',
      ),
  },
  handler: async (backend, { mapId, nodeId, rank }) => {
    await backend.updateNode(mapId, nodeId, { priorityRank: rank });
    return rank === null
      ? `Cleared priorityRank on node ${nodeId}.`
      : `Set priorityRank = ${rank} on node ${nodeId}.`;
  },
});

export const nodeTools = [
  createNodeTool,
  updateNodeTool,
  deleteNodeTool,
  restoreNodeTool,
  listRecentlyDeletedTool,
  moveNodeTool,
  moveNodeToMapTool,
  flagBlockerTool,
  clearBlockerTool,
  searchNodesTool,
  setPriorityRankTool,
];
