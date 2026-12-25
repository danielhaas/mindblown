/**
 * Data shapes returned by backend operations.
 * Mirror the server's API response envelopes (also used by packages/mcp/src/api.ts).
 */
import type { ForeignPredecessor, MergeRiskPolicy, TrustPolicy } from '@mindblown/core';

export interface MapSummary {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  rootNodeId: string;
  effortUnit: string;
  healthThreshold: number;
  computedProgress: number;
  healthSignal: string;
  createdAt: string;
  updatedAt: string;
  /** ISO timestamp when the map was archived; null/absent = active. */
  archivedAt?: string | null;
  /** #491 — only on the reply to an update that set it (admin-only, never broadcast). */
  trustPolicy?: TrustPolicy;
  /** Merge risk levels (#740); null/absent = defaults. */
  mergeRisk?: MergeRiskPolicy | null;
}

export interface NodeWithComputed {
  id: string;
  mapId: string;
  parentId: string | null;
  childrenIds: string[];
  text: string;
  description: string | null;
  effortEstimate: number | null;
  /** 'ai' = an AI draft estimate (#318); null/absent = a person's. */
  estimateSource?: 'ai' | null;
  /** 'ai' = the description is a brief drafted by AI; null/absent = a person's. */
  descriptionSource?: 'ai' | null;
  /** 'ai' = the scopes are drafted by AI; null/absent = a person's. */
  scopesSource?: 'ai' | null;
  /** How what was built differs from the idea, and why (My page 2/7). */
  ideaOutcomeNote?: string | null;
  /** 'ai' = the outcome note is an AI draft; null/absent = a person's. */
  ideaOutcomeNoteSource?: 'ai' | null;
  actualEffort: number | null;
  percentComplete: number | null;
  status: string | null;
  assigneeIds: string[];
  priority: string | null;
  dueDate: string | null;
  startDate: string | null;
  tags: string[];
  dependencies: Array<{ targetNodeId: string; type: string; lag: number }>;
  versionId: string | null;
  cycleId: string | null;
  externalLinks: Array<{
    provider: string;
    externalId: string;
    url: string;
    syncEnabled: boolean;
    lastSyncedAt: string | null;
  }>;
  /** Forge PR mirror (webhook-maintained); absent/null when none. */
  linkedPr?: { number: number; repo: string; state: 'open' | 'closed' | 'merged'; draft?: boolean } | null;
  /** Who asked for the node (#490); server-set, read-only. null = unknown. */
  reportedBy?:
    | { kind: 'user'; userId: string }
    | { kind: 'forge'; provider: string; login: string }
    | null;
  /** The approval stamp (#492); server-set, read-only. Only approved nodes are dispatched. */
  approval?: { state: 'proposed' | 'approved' | 'rejected'; merge: 'auto' | 'pr-only'; by: string | null; at: string } | null;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  // Requirements register — non-null requirementId marks a requirement.
  requirementId: string | null;
  requirementPriority: 'must' | 'should' | 'could' | null;
  requirementText: string | null;
  // References a PhaseDef.id from the map's `phases` list (statusWorkflow
  // idiom). null = no phase assigned.
  phaseId: string | null;
  // Orchestration substrate (#111) — surfaced for slot accounting (#153).
  claimedBySession: string | null;
  claimedAt: string | null;
  /** When work started (core Node field); optional — older servers omit it. */
  startedAt?: string | null;
  /** The worker's own ETA (core Node field); optional — older servers omit it. */
  expectedDoneAt?: string | null;
  /** Parked branch (#655) — out of the schedule and the fleet's pull. Older servers omit it. */
  parked?: boolean;
  /** Lead time (#654): a wait on someone outside the team, map effort unit. */
  leadTime?: number | null;
  /** When we asked (YYYY-MM-DD). */
  requestedAt?: string | null;
  /** Who we wait on. */
  waitingOn?: string | null;
  /** The manual blocker text; null = not blocked. Older servers omit it. */
  blockedReason?: string | null;
  /** When the blocker text was set (ISO 8601). */
  blockedAt?: string | null;
  /** The blocker's kind (flag_blocker); null = unkinded free text, classified after an hour. */
  blockerInfo?: {
    kind: 'question' | 'external';
    answerer?: string | null;
    options?: string[];
    optionNext?: Record<string, 'fleet' | 'done' | 'mine'>;
    recheckAt?: string | null;
    auto?: boolean;
  } | null;
  computedEffort: number;
  /** Effort in parked branches below this node, left out of computedEffort (#655). */
  parkedEffort?: number;
  computedProgress: number;
  healthSignal: string;
  /**
   * Files and links hung on the node (core `Attachment`). Optional here
   * because this is a hand-maintained mirror and older servers omit it;
   * the attachment tools only read it to report a count.
   */
  attachments?: AttachmentSummary[];
  /**
   * Set on create_node's answer when the node names the repo another map
   * plans (wrong-map guard): the node was created but held from the fleet
   * (tag `misfiled?`) — move it with move_node_to_map.
   */
  misfiled?: MisfiledRepoInfo | null;
  /**
   * Set on create's answer when the node came without a version and the
   * server gave it the map's active version (the map's dispatch gate names
   * versions — an unversioned ticket would be invisible to the fleet).
   */
  versionDefault?: { id: string; name: string } | null;
}

/** The repo a misfiled node names and the map that plans it (mirrors core MisfiledRepo). */
export interface MisfiledRepoInfo {
  repo: string;
  suggestedMapId: string;
  suggestedMapName: string;
}

/** move_node_to_map's answer. */
export interface MoveNodeToMapResult {
  node: NodeWithComputed;
  movedIds: string[];
  fromMapId: string;
  toMapId: string;
  toMapName: string;
  /** What did not come along: dropped issue links and dependencies, a released claim. */
  notes: string[];
}

/** One attachment as the tools report it (mirrors core `Attachment`). */
export interface AttachmentSummary {
  id: string;
  kind: 'file' | 'link';
  url: string;
  title: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  addedAt: string;
  addedBy?: string | null;
}

/** Pull-queue profile routing thresholds (mirrors core ProfilePolicy, #262). */
export interface ProfilePolicy {
  /** Heavy-class floor in hours. Omitted = one day (the map's hoursPerDay). */
  heavyMinHours?: number;
  /** Light-eligible ceiling in hours. Omitted = 2. */
  lightMaxHours?: number;
}

/** Project phase definition (mirrors core PhaseDef; statusWorkflow idiom). */
export interface PhaseDef {
  id: string;
  name: string;
  position: number;
  color?: string;
  targetDate?: string | null;
}

export interface MapDetail {
  map: MapSummary & {
    statusWorkflow: Array<{ id: string; name: string; category: string; color: string; position: number }>;
    baselines: unknown[];
    wipLimit: number | null;
    /** Project phase definitions; `position` = canonical phase order. */
    phases?: PhaseDef[];
    /** #110 — public-holiday calendar; null/absent = every day counts. */
    holidayJurisdiction?: string | null;
    holidayOverrides?: { add: string[]; remove: string[] };
    /** #664 — who does the map's work, one user id per worker track. */
    workers?: string[];
    /** Deploy probe URL, 'none', or null = not set (merged, not live). */
    deployProbe?: string | null;
    /** #477 — the fleet the map is connected to; null/absent = none. */
    fleetId?: string | null;
    fleetName?: string | null;
    fleetShare?: number;
    /** The fleet's repo token may change CI workflows. */
    fleetCanEditCi?: boolean;
    /** Wiki edits by people wait for approval instead of going live at once. */
    wikiEditsNeedApproval?: boolean;
    /** The AI sorts new wiki pages into the map's topics; absent = on. */
    aiSortWikiPages?: boolean;
    /** People are asked the open questions on wiki pages; absent = off. */
    askWikiQuestions?: boolean;
    /** The pull holds tickets on the same files as work in flight; absent = on. */
    holdSameFiles?: boolean;
    /** Products epic — the product the map belongs to; null/absent = none. */
    productId?: string | null;
    productName?: string | null;
    /** The map's own pull-queue cap; 0 = on hold. */
    maxActiveClaims?: number;
    /** Repo binding, derived at read time (core MindMap.forgeKind / forgeProblem). */
    forgeKind?: 'github' | 'gitea' | null;
    forgeProblem?: { kind: 'unbound' | 'refused'; repo: string; message: string } | null;
    githubRepoOwner?: string | null;
    githubRepoName?: string | null;
    /** Guided onboarding: setup checklist finished or dismissed; null = still open. */
    setupCompletedAt?: string | null;
  };
  nodes: NodeWithComputed[];
  /** Dependency targets in another map of the product (Products 5/7); names hidden for maps the caller cannot view. */
  foreignPredecessors?: ForeignPredecessor[];
}
