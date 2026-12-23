import type { Node as CoreNode, MindMap, Fleet, Product, CustomFieldValue } from '@mindblown/core';
import { isAiPolicy, sanitizeLintAutoFix } from '@mindblown/core';

/** Convert a database fleet row to the core Fleet type. */
export function dbFleetToCore(row: Record<string, unknown>): Fleet {
  const get = (camel: string, snake: string) => row[camel] ?? row[snake];
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string));
  return {
    id: get('id', 'id') as string,
    name: get('name', 'name') as string,
    ownerId: get('ownerId', 'owner_id') as string,
    maxActiveClaims: (get('maxActiveClaims', 'max_active_claims') as number) ?? 0,
    autoCheckBlockers: (get('autoCheckBlockers', 'auto_check_blockers') as boolean) ?? false,
    createdAt: iso(get('createdAt', 'created_at')),
    updatedAt: iso(get('updatedAt', 'updated_at')),
  };
}

export function dbProductToCore(row: Record<string, unknown>): Product {
  const get = (camel: string, snake: string) => row[camel] ?? row[snake];
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string));
  return {
    id: get('id', 'id') as string,
    workspaceId: get('workspaceId', 'workspace_id') as string,
    name: get('name', 'name') as string,
    ownerId: get('ownerId', 'owner_id') as string,
    createdAt: iso(get('createdAt', 'created_at')),
  };
}

/**
 * Convert a database node row to the core Node type.
 */
export function dbNodeToCore(row: Record<string, unknown>): CoreNode {
  // Drizzle returns camelCase keys matching the schema definition.
  // Support both camelCase (Drizzle) and snake_case (raw SQL) for safety.
  const get = (camel: string, snake: string) => row[camel] ?? row[snake];

  return {
    id: get('id', 'id') as string,
    mapId: (get('mapId', 'map_id') as string),
    parentId: (get('parentId', 'parent_id') as string) ?? null,
    childrenIds: (get('childrenOrder', 'children_order') as string[]) ?? [],
    text: get('text', 'text') as string,
    description: (get('description', 'description') as string) ?? null,
    x: (get('x', 'x') as number) ?? null,
    y: (get('y', 'y') as number) ?? null,
    collapsed: (get('collapsed', 'collapsed') as boolean) ?? false,
    effortEstimate: (get('effortEstimate', 'effort_estimate') as number) ?? null,
    estimateSource: get('estimateSource', 'estimate_source') === 'ai' ? 'ai' : null,
    descriptionSource: get('descriptionSource', 'description_source') === 'ai' ? 'ai' : null,
    ideaOutcomeNote: (get('ideaOutcomeNote', 'idea_outcome_note') as string) ?? null,
    ideaOutcomeNoteSource: get('ideaOutcomeNoteSource', 'idea_outcome_note_source') === 'ai' ? 'ai' : null,
    actualEffort: (get('actualEffort', 'actual_effort') as number) ?? null,
    percentComplete: (get('percentComplete', 'percent_complete') as number) ?? null,
    status: (get('status', 'status') as string) ?? null,
    blockedReason: (get('blockedReason', 'blocked_reason') as string) ?? null,
    blockedAt: (get('blockedAt', 'blocked_at') instanceof Date
      ? (get('blockedAt', 'blocked_at') as Date).toISOString()
      : (get('blockedAt', 'blocked_at') as string)) ?? null,
    blockerInfo: (get('blockerInfo', 'blocker_info') as CoreNode['blockerInfo']) ?? null,
    assigneeIds: (get('assigneeIds', 'assignee_ids') as string[]) ?? [],
    priority: (get('priority', 'priority') as CoreNode['priority']) ?? null,
    dueDate: (get('dueDate', 'due_date') as string) ?? null,
    startDate: (get('startDate', 'start_date') as string) ?? null,
    tags: (get('tags', 'tags') as string[]) ?? [],
    customFields: (get('customFields', 'custom_fields') as Record<string, CustomFieldValue>) ?? {},
    dependencies: (get('dependencies', 'dependencies') as CoreNode['dependencies']) ?? [],
    versionId: (get('versionId', 'version_id') as string) ?? null,
    cycleId: (get('cycleId', 'cycle_id') as string) ?? null,
    externalLinks: (get('externalLinks', 'external_links') as CoreNode['externalLinks']) ?? [],
    attachments: (get('attachments', 'attachments') as CoreNode['attachments']) ?? [],
    autoProgress: ((get('autoProgress', 'auto_progress') as CoreNode['autoProgress']) ?? 'off'),
    parked: (get('parked', 'parked') as boolean | null) === true,
    priorityRank: (get('priorityRank', 'priority_rank') as number) ?? null,
    completedAt: (get('completedAt', 'completed_at') instanceof Date
      ? (get('completedAt', 'completed_at') as Date).toISOString()
      : (get('completedAt', 'completed_at') as string)) ?? null,
    startedAt: (get('startedAt', 'started_at') instanceof Date
      ? (get('startedAt', 'started_at') as Date).toISOString()
      : (get('startedAt', 'started_at') as string)) ?? null,
    expectedDoneAt: (get('expectedDoneAt', 'expected_done_at') instanceof Date
      ? (get('expectedDoneAt', 'expected_done_at') as Date).toISOString()
      : (get('expectedDoneAt', 'expected_done_at') as string)) ?? null,
    leadTime: (get('leadTime', 'lead_time') as number) ?? null,
    requestedAt: (get('requestedAt', 'requested_at') as string) ?? null,
    waitingOn: (get('waitingOn', 'waiting_on') as string) ?? null,
    requirementId: (get('requirementId', 'requirement_id') as string) ?? null,
    requirementPriority:
      (get('requirementPriority', 'requirement_priority') as CoreNode['requirementPriority']) ?? null,
    requirementText: (get('requirementText', 'requirement_text') as string) ?? null,
    phaseId: (get('phaseId', 'phase_id') as string) ?? null,
    verificationText: (get('verificationText', 'verification_text') as string) ?? null,
    verificationUrl: (get('verificationUrl', 'verification_url') as string) ?? null,
    verificationVideoUrl:
      (get('verificationVideoUrl', 'verification_video_url') as string) ?? null,
    verificationVideoPosterUrl:
      (get('verificationVideoPosterUrl', 'verification_video_poster_url') as string) ?? null,
    // Orchestration substrate (#111)
    claimedBySession: (get('claimedBySession', 'claimed_by_session') as string) ?? null,
    claimedAt: (get('claimedAt', 'claimed_at') instanceof Date
      ? (get('claimedAt', 'claimed_at') as Date).toISOString()
      : (get('claimedAt', 'claimed_at') as string)) ?? null,
    scopes: (get('scopes', 'scopes') as string[]) ?? [],
    scopesSource: get('scopesSource', 'scopes_source') === 'ai' ? 'ai' : null,
    linkedPr: (get('linkedPr', 'linked_pr') as CoreNode['linkedPr']) ?? null,
    createdAt: (get('createdAt', 'created_at') instanceof Date
      ? (get('createdAt', 'created_at') as Date).toISOString()
      : (get('createdAt', 'created_at') as string)),
    updatedAt: (get('updatedAt', 'updated_at') instanceof Date
      ? (get('updatedAt', 'updated_at') as Date).toISOString()
      : (get('updatedAt', 'updated_at') as string)),
    createdBy: get('createdBy', 'created_by') as string,
    reportedBy: (get('reportedBy', 'reported_by') as CoreNode['reportedBy']) ?? null,
    approval: (get('approval', 'approval') as CoreNode['approval']) ?? null,
    revision: (get('revision', 'revision') as number) ?? 1,
    deletedAt: (get('deletedAt', 'deleted_at') instanceof Date
      ? (get('deletedAt', 'deleted_at') as Date).toISOString()
      : (get('deletedAt', 'deleted_at') as string)) ?? null,
  };
}

/**
 * Convert a database map row to the core MindMap type.
 */
export function dbMapToCore(row: Record<string, unknown>): MindMap {
  const get = (camel: string, snake: string) => row[camel] ?? row[snake];

  return {
    id: get('id', 'id') as string,
    workspaceId: get('workspaceId', 'workspace_id') as string,
    name: get('name', 'name') as string,
    description: (get('description', 'description') as string) ?? null,
    rootNodeId: get('rootNodeId', 'root_node_id') as string,
    effortUnit: (get('effortUnit', 'effort_unit') as MindMap['effortUnit']) ?? 'days',
    statusWorkflow: (get('statusWorkflow', 'status_workflow') as MindMap['statusWorkflow']) ?? [],
    customFieldDefs: (get('customFieldDefs', 'custom_field_defs') as MindMap['customFieldDefs']) ?? [],
    defaultLayout: (get('defaultLayout', 'default_layout') as MindMap['defaultLayout']) ?? 'tree_lr',
    healthThreshold: (get('healthThreshold', 'health_threshold') as number) ?? 0.2,
    phases: (get('phases', 'phases') as MindMap['phases']) ?? [],
    baselines: (get('baselines', 'baselines') as MindMap['baselines']) ?? [],
    wipLimit: (get('wipLimit', 'wip_limit') as number) ?? null,
    projectStartDate: (get('projectStartDate', 'project_start_date') as string) ?? null,
    hoursPerDay: (get('hoursPerDay', 'hours_per_day') as number) ?? 8,
    workerCount: (get('workerCount', 'worker_count') as number) ?? 1,
    workers: (() => {
      const v = get('workers', 'workers');
      return Array.isArray(v) ? v.filter((u): u is string => typeof u === 'string') : [];
    })(),
    focusFactor: (get('focusFactor', 'focus_factor') as number) ?? 1,
    maxActiveClaims: (get('maxActiveClaims', 'max_active_claims') as number) ?? 0,
    dispatchGate: (get('dispatchGate', 'dispatch_gate') as string[]) ?? [],
    dispatchPolicy: (get('dispatchPolicy', 'dispatch_policy') as string[]) ?? [],
    // maps.dispatch_mix_acc (persisted mix:bugs weave phase) is DELIBERATELY
    // not mapped: internal pull-queue state owned by services/orchestration,
    // not part of the core MindMap surface (REST/MCP/UI never see it).
    profilePolicy: (get('profilePolicy', 'profile_policy') as MindMap['profilePolicy']) ?? null,
    fleetId: (get('fleetId', 'fleet_id') as string | null) ?? null,
    fleetShare: (get('fleetShare', 'fleet_share') as number) ?? 1,
    fleetCanEditCi: (get('fleetCanEditCi', 'fleet_can_edit_ci') as boolean) ?? false,
    productId: (get('productId', 'product_id') as string | null) ?? null,
    mergeRisk: (get('mergeRisk', 'merge_risk') as MindMap['mergeRisk']) ?? null,
    createdAt: (get('createdAt', 'created_at') instanceof Date
      ? (get('createdAt', 'created_at') as Date).toISOString()
      : (get('createdAt', 'created_at') as string)),
    updatedAt: (get('updatedAt', 'updated_at') instanceof Date
      ? (get('updatedAt', 'updated_at') as Date).toISOString()
      : (get('updatedAt', 'updated_at') as string)),
    createdBy: get('createdBy', 'created_by') as string,
    archivedAt: (get('archivedAt', 'archived_at') instanceof Date
      ? (get('archivedAt', 'archived_at') as Date).toISOString()
      : (get('archivedAt', 'archived_at') as string)) ?? null,
    setupCompletedAt: (get('setupCompletedAt', 'setup_completed_at') instanceof Date
      ? (get('setupCompletedAt', 'setup_completed_at') as Date).toISOString()
      : (get('setupCompletedAt', 'setup_completed_at') as string)) ?? null,
    githubInstallationId: (get('githubInstallationId', 'github_installation_id') as string) ?? null,
    githubRepoOwner: (get('githubRepoOwner', 'github_repo_owner') as string) ?? null,
    githubRepoName: (get('githubRepoName', 'github_repo_name') as string) ?? null,
    autoImportNewIssues: (get('autoImportNewIssues', 'auto_import_new_issues') as boolean) ?? false,
    githubInboxNodeId: (get('githubInboxNodeId', 'github_inbox_node_id') as string) ?? null,
    triageEnabled: (get('triageEnabled', 'triage_enabled') as boolean) ?? false,
    triageLabelWriteback: (get('triageLabelWriteback', 'triage_label_writeback') as boolean) ?? false,
    aiEstimateDrafts: (get('aiEstimateDrafts', 'ai_estimate_drafts') as boolean) ?? true,
    aiBriefDrafts: (get('aiBriefDrafts', 'ai_brief_drafts') as boolean) ?? true,
    docDriftSweep: (get('docDriftSweep', 'doc_drift_sweep') as boolean) ?? false,
    docsFill: (get('docsFill', 'docs_fill') as boolean) ?? false,
    wikiEditsNeedApproval: (get('wikiEditsNeedApproval', 'wiki_edits_need_approval') as boolean) ?? false,
    aiSortWikiPages: (get('aiSortWikiPages', 'ai_sort_wiki_pages') as boolean) ?? true,
    askWikiQuestions: (get('askWikiQuestions', 'ask_wiki_questions') as boolean) ?? false,
    holdSameFiles: (get('holdSameFiles', 'hold_same_files') as boolean) ?? true,
    lintAutoFix: sanitizeLintAutoFix(get('lintAutoFix', 'lint_auto_fix')),
    holidayJurisdiction: (get('holidayJurisdiction', 'holiday_jurisdiction') as string | null) ?? null,
    deployProbe: (get('deployProbe', 'deploy_probe') as string | null) ?? null,
    holidayOverrides: (() => {
      const v = get('holidayOverrides', 'holiday_overrides') as { add?: unknown; remove?: unknown } | null;
      const list = (x: unknown) => (Array.isArray(x) ? x.filter((d): d is string => typeof d === 'string') : []);
      return { add: list(v?.add), remove: list(v?.remove) };
    })(),
    aiPolicy: (() => {
      const v = get('aiPolicy', 'ai_policy');
      return isAiPolicy(v) ? v : 'any';
    })(),
  };
}
