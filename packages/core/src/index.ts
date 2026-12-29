// Types
export type {
  NodeId,
  UserId,
  MapId,
  FleetId,
  ProductId,
  CycleId,
  VersionId,
  DependencyType,
  HealthSignal,
  Priority,
  EffortUnit,
  LayoutMode,
  CustomFieldValue,
  Dependency,
  ExternalLink,
  Attachment,
  LinkedPrState,
  Node,
  ComputedNodeValues,
  BlockedBy,
  CustomFieldDef,
  StatusDef,
  PhaseDef,
  ProfilePolicy,
  AiPolicy,
  Baseline,
  MindMap,
  Fleet,
  FleetWithMaps,
  Product,
  ProductWithMaps,
  ProductOverview,
  ProductOverviewMap,
  ProductOverviewRisk,
  HolidayOverrides,
  User,
  Workspace,
  WorkspaceMember,
  MapPermission,
  Version,
  Cycle,
  Integration,
  SyncLogEntry,
  FieldMapping,
  ScheduledNode,
  CriticalPathResult,
  NodeMap,
} from './types.js';

export { FLAG_BLOCKER_KINDS } from './types.js';
export type { FlagBlockerKind, BlockerInfo } from './types.js';
export { FORGE_LINK_PROVIDERS, isForgeLink, forgeLabel, userReporter, isLeadTimeNode, withApproverRole } from './types.js';
export type { ApprovalState, ApproverRole,ForgeKindName, ForgeProblem, NodeApproval, NodeReporter } from './types.js';

// Computation engine
export {
  computeEffort,
  computeProgress,
  computeHealth,
  leafHealth,
  computeIsBlocked,
  computeTree,
  computeParkedEffort,
  datedHealthLeaves,
  worstLeafHealth,
} from './compute.js';
export type { HealthInput, RollupNode } from './compute.js';
export { parkedNodeIds, askParkedIds, isParkedByTag, isInParkedBranch, parkedHolders, withoutParked } from './parked.js';
export { explainBlockedParent, outsideBranch } from './blockedParent.js';
export type { BlockedRootCause, BlockedParentExplanation } from './blockedParent.js';

// Tree operations
export {
  buildNodeMap,
  isAncestor,
  insertNode,
  moveNode,
  deleteNode,
  reorderChildren,
} from './tree.js';

// Dependency analysis
export {
  hasCycle,
  topologicalSort,
  schedule,
  criticalPath, capacityCriticalPath,
  latestAskDates,
  // Orchestration substrate (#111)
  resolvedSiblingOrder,
  isReady,
  scopeOverlap,
  foreignPredecessorLabel,
  dependencyTargetText,
} from './dependencies.js';
export type { ScheduleConstraint, ScheduleContext, ForeignBar, ScheduleCalendars, DaysOff, ForeignDone, ForeignPredecessor } from './dependencies.js';
export { endOverDaysOff } from './dependencies.js';

// Personal leave (#664)
export { leaveDaysOff, isFleetBuilt, formatLeaveRange, describeLeave, validateLeaveInput, MAX_LEAVE_DAYS } from './leave.js';
export type { LeaveRange, PersonLeave } from './leave.js';

// Business-day calendar helpers
export {
  addBusinessDays,
  businessDaysBetween,
  hoursToBusinessDays,
} from './calendar.js';
export { makeDayMapper, applyHolidayOverrides, hasWorkingCalendar, isIsoDate, isWorkingDate, describeHolidayCalendar } from './workCalendar.js';
export type { DayMapper, OffsetRounding } from './workCalendar.js';

// Status-workflow helpers (#119)
export {
  resolveStatusDef,
  buildIsDonePredicate,
  buildInProgressIds,
  buildTodoIds,
} from './statusWorkflow.js';

// Plan-lint vocabulary shared by engine, MCP tool and panel (docs/plan-linter.md)
export { LINT_RULE_IDS, LINT_ACTIONS, LINT_ACTION_IDS, LINT_FIX_ACTIONS, LINT_DAILY, LINT_AUTO_RULES, lintAutoFixOn, lintDailyOptedIn, LINT_ASK_PREFIX, lintAskId, parseLintAskId, lintAskNodeId, LINT_ASK_LEAVE, lintAnswerAction, sanitizeLintAutoFix, lintDigestLine, buildLintAsk } from './lint.js';
export type { LintRuleId, LintActionId, LintHandling, LintAutoFix, LintRun, LintRunFix, LintRunAsk } from './lint.js';
// Doc-drift sweep (map setting docDriftSweep, server services/docDrift.ts)
export { DOC_DRIFT_TAG, DOC_DRIFT_INTERVAL_DAYS, docDriftTicketTitle, docDriftTicketBrief } from './docDrift.js';
export type { DocDriftEvidence, DocDriftContradiction, DocDriftOutcome, DocDriftDocResult, DocDriftShowcaseOutcome, DocDriftShowcaseResult, DocDriftRun } from './docDrift.js';

// Release ordering
export { compareVersions, effectiveVersionId, findVersionOrderInversions, nodesInVersion } from './versions.js';
// Per-map AI policy (#375)
export { AI_POLICIES, isAiPolicy } from './types.js';
export { COMMENT_KINDS, isCommentKind } from './types.js';
export type { CommentKind, NodeComment, WikiBookmark } from './types.js';
export type { VersionOrderFields, VersionOrderInversion, VersionMembershipNode } from './versions.js';

// Estimation-calibration evidence gate
export {
  assessCalibration,
  calibrationSamplesFromNodes,
  MIN_CALIBRATION_LEAVES,
  MIN_CALIBRATION_DAYS,
  CALIBRATION_BULK_THRESHOLD,
} from './calibration.js';
export type { CalibrationSample, CalibrationAssessment } from './calibration.js';

// Pull-queue (Leidang) gate predicates + queue snapshot — shared by the
// server's get_next_ticket and the cockpit's Dispatch card.
export {
  DEFAULT_DISPATCH_POLICY,
  PHASED_DISPATCH_POLICY,
  defaultDispatchPolicy,
  hasMilestoneRoots,
  DISPATCH_POLICY_KEYS,
  MIX_BUGS_PREFIX,
  MIX_BUGS_REGEX,
  parseMixBugs,
  NEEDS_BRIEF_TAG,
  GATE_BUGS_ONLY,
  GATE_VERSION_PREFIX,
  GATE_MILESTONE_CURRENT,
  milestoneOrder,
  milestoneFence,
  hasMilestoneGate,
  isBugNode,
  hasBrief,
  TITLE_BRIEF_MIN_WORDS,
  parseGateEntry,
  gateVersionIds,
  gatedOutReady,
  defaultVersionForNewLeaf,
  GATE_OR,
  matchesDispatchGate,
  missedGateEntries,
  pullableNodes,
  JUST_FILED_GRACE_MS,
  justFiledWaitMs,
  dispatchQueueSnapshot,
  dispatchSkipTag,
  isDispatchSkipTag,
  isPersonStepTag,
  holdTagPerson,
  dispatchHold,
  approvalHold,
  parentHolds,
  isEpicLeaf,
  EPIC_HOLD_TAG,
  PARKED_HOLD_TAG,
  SESSION_HOLD_TAG,
  isSessionHeld,
  DISPATCH_SKIP_TAGS,
  BLOCKED_TAG,
  FLEET_FIX_TAG,
  holdsCapSlot,
  WORKER_WAIT_NOTE,
  fleetCanFix,
  FLEET_CHECK_TAG,
  MINDBLOWN_LOCAL_TAGS,
  fleetFixAction,
  planUnblock,
  SAME_FILES_RELEASE_MS,
  START_ANYWAY_TAG,
  sameFilesText,
  inFlightFiles,
  holdsItsFiles,
  sameFilesHolds,
} from './dispatch.js';
export type { DispatchNode, DispatchPolicyKey, GateEntry, GateTerm, DispatchState, DispatchQueueSnapshot, DispatchHold, ParentHold, UnblockPlan, GatedOutReady, MilestoneRef, MilestoneFence, SameFilesHold } from './dispatch.js';
export { COMMON_FILE_GLOBS, NARROW_AREA_SEGMENTS, isNarrowArea, isCommonFile, fileOverlap } from './fileScopes.js';

// Wrong-map guard — a ticket that names another map's repo
export { MISFILED_TAG, namedRepos, parseRepoRef, findMisfiledRepo, linkRepo, linksIssueInRepo, misfiledHint } from './misfiled.js';
export type { NamedRepo, RepoBinding, MapRepoCandidate, MisfiledRepo } from './misfiled.js';

// Leidang fleet telemetry — rollup/tick shapes + the reading the Fleet card shows
export {
  ROLLUP_STALE_MIN,
  WORKER_DEAD_MIN,
  parseRollup,
  rollupServedMaps,
  redactRollup,
  redactTick,
  parseTick,
  withoutClaimOutput,
  claimOutput,
  AGENT_OUTPUT_MAX_LINES,
  AGENT_OUTPUT_MAX_LINE_CHARS,
  hostFreshness,
  isWorkerDead,
  effectiveWorkerState,
  summarizeFleet,
  silentSatellites,
  estimateServerNow,
  ticketPhase,
  ticketPhases,
  liveWorkerClaims,
  liveClaimKey,
  stopBlockerReason,
  ticketPhaseText,
  TICK_WINDOW_DEFAULT_LIMIT,
  TICK_HISTORY_DEFAULT_LIMIT,
  TICK_WINDOW_MAX_LIMIT,
  parseTickWindow,
  severityRank,
  summarizeTick,
  FLEET_SHARE_MIN,
  FLEET_SHARE_MAX,
  DEFAULT_FLEET_SHARE,
  clampFleetShare,
  capOnFleetConnect,
  orderFleetPull,
  advanceFleetPull,
} from './fleet.js';
export type {
  FleetPullDeficits,
  FleetWorkerStatus,
  FleetClaimPhase,
  AgentOutput,
  FleetRollup,
  FleetTickPayload,
  TicketPhase,
  HostFreshness,
  HostSummary,
  HeldClaim,
  FleetSummary,
  SilentReason,
  TickWindow,
  TickSummary,
} from './fleet.js';

// Asks inbox — the fleet's open human questions + the write plan of an answer
export {
  ASK_ANSWERERS,
  ASK_HINTS,
  ASK_ACTIONS,
  ASK_STATUSES,
  ASK_NO_QUESTION_HINTS,
  parseAsk,
  parseAskDocument,
  decisionLine,
  decisionCommentBody,
  obsoleteLine,
  obsoleteCommentBody,
  OBSOLETE_WORKER_NOTE,
  isObsoleteAnswer,
  splitOptionAnswer,
  isStepFollowUp,
  parseOptionNext,
  answerFollowUp,
  followUpPatch,
  prependDecision,
  replaceNextStep,
  planAskWrites,
  sortAsks,
  isNoQuestion,
  isVersionOnly,
  questionParts,
  countAsks,
  digestAsks,
  formatAskDigest,
} from './asks.js';
export type {
  Ask,
  AskAnswerer,
  AskHint,
  AskAction,
  AskStatus,
  AskDocument,
  AskDocumentMeta,
  AskAnswerInput,
  StepFollowUp,
  AskWrite,
  AskRow,
  AskNodeState,
  SessionTicket,
  AskWritePlan,
  AskCounts,
  StepWait,
  AskDigest,
  QuestionParts,
} from './asks.js';
export {
  REPLACED_BY_NAME,
  REPLACED_OUTCOME,
  replacedLine,
  isReplacedAnswer,
  replacedAnswer,
  sameQuestionSlot,
  replacedAsks,
  OBSOLETE_CHECK_AFTER_MS,
  sanitizeObsoleteVerdict,
} from './askObsolete.js';
export type { AskObsoleteHint, AskObsoleteVerdict } from './askObsolete.js';
export {
  ASK_CHECK_STALE_HOURS,
  ASK_CHECK_TEXT_MAX,
  ASK_CHECK_REASON_MAX,
  ASK_CHECK_EVIDENCE_MAX,
  ASK_CHECK_EVIDENCE_LINE_MAX,
  ASK_CHECK_BY_MAX,
  parseAskCheckInput,
  askCheckFingerprint,
  askCheckStale,
  askCheckStaleText,
  askCheckTime,
  askCheckLines,
  mootFromHint,
  mootText,
  currentAskCheck,
} from './askCheck.js';
export type { AskCheck, AskCheckInput, AskCheckStale, AskCheckValues, AskCheckVerdict } from './askCheck.js';
// Questions 6: Discuss — talk one ask through with the AI; the person confirms the proposed answer
export {
  DISCUSS_CHAT_TOOLS,
  DISCUSS_PROPOSE_TOOL,
  DISCUSS_RECHECK_TOOL,
  DISCUSS_ACTIONS,
  DISCUSS_DECISION_MAX,
  DISCUSS_LAST_STEP_RULE,
  DISCUSS_WHY_MAX,
  ASK_RECHECK_MAX,
  parseDiscussProposal,
  discussAnswerInput,
  discussProposalText,
  parseRecheckQuestion,
  openRecheck,
  askRecheckLine,
  discussSeed,
  discussSystemPrompt,
} from './askDiscuss.js';
export type { AskDiscussProposal, AskRecheck, DiscussAction, DiscussTicket } from './askDiscuss.js';
export { mayAnswerRouted, isUrgentAsk, matchMember, suggestAnswerers } from './askRouting.js';
export { matchWikiQuestions, parseWikiQuestions, sameWikiQuestion, wikiQuestionKey, WIKI_ANSWER_MAX, WIKI_QUESTION_MAX, WIKI_QUESTIONS_PER_PERSON } from './wikiQuestions.js';
export { applyWikiAnswer, parseWikiAnswerReply, statesValue, wikiAnswerDescription, wikiAnswerMessage, WIKI_ANSWER_PAGE_MAX, WIKI_ANSWER_PROMPT } from './wikiAnswers.js';
export type { WikiAnswerChange, WikiAnswerChangeState, WikiAnswerDecision, WikiAnswerDecisionInput, WikiAnswerDraft, WikiAnswerLine, WikiAnswerRefusal, WikiAnswerReply } from './wikiAnswers.js';
export type { EarlierWikiAnswer, FoundWikiQuestion, WikiQuestion, WikiQuestionAnswerInput, WikiQuestionDecline, WikiQuestionDeclineKind, WikiQuestionForMe, WikiQuestionList, WikiQuestionState } from './wikiQuestions.js';
export type { AskRouteView, RoutingMember, AttributionSignal, AnswererSuggestion, AskHelpItem, AskSuggestResult } from './askRouting.js';

// Rich-text rendering
export { proseMirrorToPlainText } from './richtext.js';

// Linked-PR sync gates
export {
  prBlocksIssueClose,
  prBlocksNodeReopen,
  hasCloseSnapshot,
  isPrematureCloseLink,
  issueCloseAction,
} from './linkedPr.js';
export type { IssueCloseAction } from './linkedPr.js';

// Requirements register helpers
export {
  collectRequirementGhLinks,
  requirementStage,
  stageCounts,
  BUILT_THRESHOLD,
  STAGE_LABEL,
  STAGE_ORDER,
  STAGE_COLOR,
} from './requirements.js';
export type {
  GhLinkSource,
  RequirementGhLink,
  RequirementGate,
  RequirementStage,
  RequirementVerdict,
} from './requirements.js';

// Velocity & capacity helpers
export {
  FOCUS_FACTOR_MIN,
  FOCUS_FACTOR_MAX,
  DEFAULT_FOCUS_FACTOR,
  clampFocusFactor,
  scopedCapacityDays,
  analyzeRepoThroughput,
  netDeliveryRate,
  OFFLINE_MERGE_HOURS,
  assessForecastConfidence,
  summarisePace,
  CONFIDENCE_DIVERGENCE_FLOOR_DAYS,
  CONFIDENCE_DIVERGENCE_RATIO,
} from './velocity.js';
export type { ScopedCapacityInput, PrRecord, RepoThroughput, PaceDay, PaceSummary } from './velocity.js';
export type {
  ForecastConfidence,
  ForecastConfidenceInput,
  ForecastConfidenceLevel,
} from './velocity.js';

// Forecast evidence — how much of a scope's own history stands behind its forecast (#319/#342/#343)
export {
  MIN_OWN_COMPLETIONS,
  MIN_OWN_RATE_COMPLETIONS,
  MIN_OWN_SPAN_DAYS,
  IMPORTED_DONE_WITHIN_MS,
  ownCompletionStats,
  assessForecastEvidence,
  chooseTicketRate,
  forecastHeadline,
} from './forecastEvidence.js';
export type {
  ForecastEvidence,
  ForecastEvidenceState,
  OwnCompletionStats,
  TicketRateChoice,
  ForecastHeadline,
  HeadlineConfidence,
} from './forecastEvidence.js';

// Fleet journal — what the fleet did in a window (ticks, claims, delivered, follow-ups, knob writes)
export { buildFleetJournal, journalWindow, splitSession, JOURNAL_EVENT_TYPES } from './fleetJournal.js';
export type {
  FleetJournal,
  JournalInput,
  JournalEventRow,
  JournalNodeRow,
  JournalWindow,
  JournalPreset,
  JournalWorker,
  JournalMapRef,
  JournalClaim,
  JournalRelease,
  JournalDelivered,
  JournalCreated,
  JournalBlocked,
  JournalKnobWrite,
  JournalTick,
  JournalTotals,
  JournalIssue,
} from './fleetJournal.js';

// Claim trail — change_events payloads for claim/release/delivery + the pure reading of them
export {
  CLAIM_EVENT_TYPES,
  parseSession,
  heldMinutes,
  buildClaimedEvent,
  buildReleasedEvent,
  describeSession,
  formatHeld,
  describeClaimEvent,
  claimTrail,
  claimTrailSummary,
} from './claimTrail.js';
export type {
  ClaimVia,
  ReleaseReason,
  ParsedSession,
  ClaimedEvent,
  ReleasedEvent,
  PrMergedEvent,
  ClaimEventType,
  ChangeEventLike,
  ClaimTrailEntry,
} from './claimTrail.js';

// Sprint signals — state vs dates, overlaps, WIP, stalled (#324)
export { sprintSignals, SPRINT_STALLED_DAYS, planSprintTransitions } from './sprintSignals.js';
export type { SprintLike, SprintItem, SprintSignals, SprintTransition } from './sprintSignals.js';

// Triage pipeline state — N identical triage errors folded into one (#320)
export { triagePipelineState, humaniseTriageCause, triageCauseKey } from './triagePipeline.js';
export type { TriagePipelineState, TriagePipelineInput } from './triagePipeline.js';

// Blockers grouped by root cause / unblocker (#322)
export { classifyBlocker, groupBlockers, STALLED_GROUP_LABEL } from './blockers.js';
export type { BlockerKind, BlockerGroup, BlockedItem } from './blockers.js';

// Stalled — in progress, unclaimed, no change for hours
export {
  STALLED_AFTER_HOURS,
  isStalledCandidate,
  findStalled,
  formatIdle,
  describeStalled,
  STALLED_ASK_AFTER_HOURS,
  STALLED_ASK_PREFIX,
  STALLED_ASK_OPTIONS,
  stalledAskId,
  stalledAskNodeId,
  isStalledAskDue,
  stalledAskAfterHours,
  DECISION_TITLE_RE,
  isOrphanRequeueable,
  buildStalledAsk,
  stalledAnswerAction,
  stalledAnswerNote,
} from './stalled.js';
export type { StalledNodeLike, StalledLeaf, StalledRelease, StalledActivity, StalledAnswer } from './stalled.js';

// "Your steps" — a person's needs-human tickets on the Questions card
export {
  STEP_ASK_PREFIX,
  STEP_ASK_OPTIONS,
  stepAskId,
  stepAskNodeId,
  isDerivedAsk,
  stepParts,
  buildStepAsk,
  STEP_DRAFT_PREFIX,
  stepAnswerAction,
  isStepOption,
  stepAnswerText,
  STEP_FOLLOW_UPS,
  derivedAnswerPreview,
  BLOCKER_ASK_PREFIX,
  BLOCKER_ASK_OPTIONS,
  blockerAskId,
  blockerAskNodeId,
  derivedAskNodeId,
  isPersonStepAsk,
  buildBlockerAsk,
  blockerAnswerAction,
  blockerAnswerText,
  blockerFleetAction,
  autoCheckable,
  staleCheckable,
  namedTickets,
  AUTO_CHECK_BY,
  AUTO_CHECK_GRACE_MINUTES,
  BRIEF_ASK_PREFIX,
  BRIEF_ASK_OPTIONS,
  briefAskId,
  briefAskNodeId,
  buildBriefAsk,
  briefAskAiQuestion,
  briefFromAnswer,
  briefAnswerAction,
  GATE_ASK_PREFIX,
  GATE_ASK_OPTIONS,
  gateAskId,
  gateAskMapId,
  gatedOutSplit,
  buildGateAsk,
  gateAnswerAction,
  stepNotYetDue,
  stepWaitingFor,
  stepStartAhead,
  isNotYetAsk,
} from './humanSteps.js';
export type { ForeignStepPredecessor } from './humanSteps.js';
// The two lines of a person's to-do: "Your step", "Done means"
export {
  nextStepOf,
  doneMeansOf,
  stepSummaryOf,
  isActionStep,
  needsStepDraft,
  buildAskStep,
  setStepLines,
  sessionStepOf,
  setSessionStep,
  stepLineText,
  nextStepLine,
  doneMeansLine,
  STEP_UNCLEAR,
  STEP_TEXT_MAX,
  DONE_MEANS_MAX,
} from './stepText.js';
export type { AskStep, StepDraft } from './stepText.js';
export {
  REVIEW_TAGS,
  REVIEW_CORRECTION_TAG,
  REVIEW_ASK_OPTIONS,
  REVIEW_SECTIONS,
  isReviewStep,
  isReviewCorrection,
  parseReviewSections,
  buildAskReview,
  reviewAnswer,
  correctionDecision,
  confirmedLine,
  correctionTicket,
} from './review.js';
export type { AskReview, ReviewAnswer, ReviewSections } from './review.js';
export type { StepAnswer, StepParts, BlockerAnswer, BriefAnswer, GateAnswer } from './humanSteps.js';

// Every blocker reaches a person or resolves itself: flag_blocker's kinds
export {
  UNKINDED_GRACE_MINUTES,
  EXTERNAL_RECHECK_DAYS,
  QUESTION_ASK_PREFIX,
  EXTERNAL_ASK_PREFIX,
  EXTERNAL_ASK_OPTIONS,
  questionAskId,
  questionAskNodeId,
  externalAskId,
  externalAskNodeId,
  externalRecheckAt,
  externalRecheckDue,
  answererName,
  validateAnswererName,
  ANSWERER_NAME_MAX,
  isWorkerNote,
  isUnkindedBlocker,
  unkindedDue,
  blockerRefs,
  waitedOnNode,
  pureWaitRefs,
  waitState,
  classifyUnkinded,
  readsAsQuestion,
  sessionWork,
  workerSessionWork,
  buildQuestionAsk,
  buildExternalAsk,
  externalAnswerAction,
} from './blockerKinds.js';
export type { SessionWork, BlockerRef, SiblingMap, UnkindedPlan, ExternalAnswer, AnswererSetting } from './blockerKinds.js';

// Which uploaded files stay public capability URLs (#292, decision D)
export { PUBLIC_MEDIA_EXTENSIONS, isPublicMediaFileName } from './media.js';

// Trust policy: who may run the fleet on a map (#491)
export { SAFE_TRUST_LEVEL, defaultTrustPolicy, trustLevel, automationFor, approvalAtCreation, parseTrustPolicy } from './trust.js';
export type { TrustLevel, TrustDispatch, TrustMerge, TrustLevelPolicy, TrustPolicy, TrustAutomation, ForgeUserLink } from './trust.js';
// Deciding on proposed tickets (#494)
export { approvalHints, MAX_ASK_QUESTIONS, MAX_AI_NOTE_LENGTH } from './approval.js';
export { REPORTER_REMIND_AFTER_DAYS, REPORTER_CLOSE_AFTER_DAYS } from './reporterCheck.js';
export type { ReporterCheck, ReporterCheckList, ReporterCheckState, ReporterCheckOutcome, ReopenAfterCheckInput, DeployedResult } from './reporterCheck.js';
export type { PendingApproval, PendingApprovalList, ApproveInput, RejectInput, AskReporterInput, ApprovalReview, ApprovalReviewVerdict, ApprovalAiNote, SetAiNoteInput } from './approval.js';

// A person merges a fleet PR through MindBlown (pr_summary / merge_pr / prs_waiting)
export { PR_SUMMARY_FILES, WAITS_ON_PERSON, waitsOnPerson, ciResult, snapshotCi, waitLabel, NO_CI_GRACE_MS, mergeRefusal, approvalRefusal, noteRefusal, MERGE_APPROVAL_TTL_MS, BASE_MOVED_NOTE } from './prMerge.js';
export type { NoteHoldInput } from './prMerge.js';
// Discuss on a PR (Questions 10)
export { PR_DISCUSS_DECISIONS, PR_DISCUSS_OPENING, parsePrDiscussProposal, prDiscussSeed, prDiscussSystemPrompt } from './prDiscuss.js';
export type { PrDiscussDecision, PrDiscussProposal } from './prDiscuss.js';
// A PR on hold for a note to the agent; a merge the note came too late for
export {
  NOTE_HOLD_WAIT,
  NOTE_HOLD_WAY_OUT,
  pendingNote,
  holdingNotes,
  noteHoldsFrom,
  fleetPushesTo,
  nextHeadSince,
  mirrorPushTime,
  noteTime,
  noteHoldMessage,
  MISSED_NOTE_ASK_PREFIX,
  missedNoteAskId,
  missedNoteAskCommentId,
  buildMissedNoteAsk,
  STUCK_NOTE_AFTER_MS,
  STUCK_NOTE_ASK_PREFIX,
  stuckNoteAskId,
  stuckNoteAskCommentId,
  buildStuckNoteAsk,
} from './noteHold.js';
export type { PendingNote } from './noteHold.js';
export type { PrSummary, PrCheck, PrCheckState, PrCiResult, PrFileStat, MergeRefusal, MergeRefusalCode, MergePrResult, PrWaiting, PrsWaitingList, PrRisk, PrMergeApproval } from './prMerge.js';
export {
  MERGE_RISK_TIERS,
  MERGE_DECISIONS,
  DEFAULT_MERGE_RISK_POLICY,
  DEFAULT_HIGH_RISK_PATHS,
  DEFAULT_SAFE_PATHS,
  HIGH_RISK_LINES,
  MERGE_REVIEW_MAX_REASONS,
  MERGE_REVIEW_MAX_REASON_LEN,
  MERGE_REVIEW_MAX_SUMMARY,
  isMergeRiskTier,
  maxTier,
  globToRegExp,
  pathMatches,
  riskFloor,
  mergeDecision,
  checkMergeRiskPolicy,
  readMergeRiskPolicy,
  ticketMergeRule,
  ADDITIVE_DB_REASON,
  ADDITIVE_DB_REVIEWER_NOTE,
} from './mergeRisk.js';
export type { MergeRiskTier, MergeRiskPolicy, MergeDecision, MergeReview, MergeReviewInput, RiskAssessment } from './mergeRisk.js';
export { additiveDbFile, additiveMigration, additiveSchema, additiveStatement } from './additiveDb.js';
export type { AdditiveCheck } from './additiveDb.js';

// Guided onboarding: the project setup checklist
export { projectSetup } from './setup.js';
export type { SetupStepId, SetupStep, ProjectSetup } from './setup.js';
// Setup catalogue: every capability with its "counts as on" rule
export { mapSetupCatalogue, personSetupCatalogue, SETTINGS_ANCHORS, isSettingsAnchor, settingsHref } from './setupCatalogue.js';
export type { SetupScope, SetupState, SetupEntry, MapSetupEntryId, PersonSetupEntryId, SettingsAnchor, SetupSlackChannel, MapSetupInput, PersonSetupInput, MapSetupView, PersonSetupView } from './setupCatalogue.js';

// The kanban board at a glance (home-screen widget, #589)
export { summarizeBoard, BOARD_SUMMARY_DEFAULT_LIMIT } from './boardSummary.js';
export type { BoardSummary, BoardSummaryItem, BoardSummaryBlocked } from './boardSummary.js';

// Outgoing webhooks: per map/workspace event subscriptions
export { WEBHOOK_EVENTS, WEBHOOK_PING_EVENT, isWebhookEvent, statusCategory, webhookNodeRef, webhookEventsForNodeUpdate, ticketProposedData, OPT_IN_WEBHOOK_EVENTS, webhookHears, SLACK_TARGET_PREFIX, slackChannelOfTarget, validateSlackChannelId, slackChannelName } from './webhooks.js';
export { slackChannelPost, slackEventLine, slackDigestMessage, slackChannelAskKey, slackChannelApprovalKey, slackTicketOf, slackTicketState, slackTicketParentMessage } from './slackChannel.js';
export type { SlackChannelContext, SlackChannelPost, SlackTicketState } from './slackChannel.js';
export type { WebhookEvent, WebhookEventStat, WebhookSubscription, WebhookPayload, WebhookNodeRef, FleetWaitingOnHumanData, TicketProposedData } from './webhooks.js';

// Waiting on humans: is a fleet idle, and what do people hold up
export {
  fleetIdleState,
  isWaitingWorkerState,
  waitingItemsFromAsks,
  ownerPerson,
  summarizeWaiting,
  waitingCountsGrew,
  waitingAlertDue,
  WAITING_TOP_N,
  DEFAULT_WAITING_PERSON,
  WAITING_ALERT_THROTTLE_MS,
} from './waitingOnHumans.js';
export type {
  WaitingKind,
  WaitingItem,
  WaitingCounts,
  PersonWaiting,
  FleetIdleState,
  FleetWaitingOnHumans,
  WaitingOnHumansResult,
  WaitingAlertState,
} from './waitingOnHumans.js';

// A map (or subtree) as a Markdown timeline for readers outside the project (#637)
export {
  renderTimelineMarkdown,
  timelineMilestones,
  timelineLater,
  formatTimelineDay,
  isTimeZone,
  isWaitingLeaf,
  TIMELINE_DETAILS,
  EXTERNAL_TAG,
} from './timelineExport.js';
export type { TimelineDetail, TimelineSpan, TimelineInput, TimelineMilestone, TimelineWaiting, MilestoneStatus } from './timelineExport.js';

// Merged, not live — a per-map deploy probe (follow-up to #645)
export {
  DEPLOY_PROBE_NONE,
  DEPLOY_PROBE_ASK_PREFIX,
  DEPLOY_PROBE_ASK_OPTIONS,
  isProbeUrl,
  normalizeDeployProbe,
  parseProbeBody,
  notLiveLabel,
  deployProbeAskId,
  deployProbeAskMapId,
  buildDeployProbeAsk,
  deployProbeFromAnswer,
} from './deployProbe.js';
export { CLAUDE_REFUSAL_ASK_PREFIX, claudeRefusalLine, claudeRefusalAskId, isClaudeRefusalAskId, buildClaudeRefusalAsk } from './claudeRefusal.js';
export type { ClaudeRefusalView } from './claudeRefusal.js';
export type { SlackLinkView, SlackSettings, SlackItem, SlackItemRef, SlackSentRow, SlackRoundPlan, SlackMessage, SlackActionValue, SlackAnswerContext, SlackMergeContext, DeployState } from './slack.js';
export {
  validateSlackUserId,
  validateSlackCode,
  askSlackItems,
  slackDmWorthyAsk,
  foldBlockerAsksIntoPrs,
  approvalSlackItems,
  prSlackItems,
  deploySlackItems,
  slackMergeView,
  slackSendBackView,
  slackWithdrawNoteView,
  slackCheckAgainBlocks,
  slackAnsweredLine,
  slackOffersWhenCiPasses,
  slackTime,
  parseSlackMergeContext,
  SLACK_MERGE_VIEW,
  SLACK_SEND_BACK_VIEW,
  SLACK_WITHDRAW_NOTE_VIEW,
  planSlackRound,
  SLACK_POSTS_PER_ROUND,
  slackEscape,
  slackItemSummary,
  slackItemMessage,
  slackResolvedMessage,
  slackLinkedMessage,
  slackSafeUrl,
  slackDoneMessage,
  slackAnswerView,
  parseSlackAnswerContext,
  encodeSlackAction,
  decodeSlackAction,
  SLACK_ACTION,
  SLACK_ANSWER_VIEW,
  APPROVAL_DETAIL_CHARS,
  SLACK_TEXT_MAX,
  slackShorten,
} from './slack.js';
export {
  slackLinkSuggestion,
  deployProbeSuggestion,
  markDeployedSuggestion,
  slackApprovalsSuggestion,
  withTicketProposed,
  parkedQuestionSuggestions,
  estimateDraftsSuggestion,
  suggestionOpen,
  dismissSuggestionState,
  isSuggestionDismissal,
  SUGGESTION_IDS,
  SUGGESTION_DISMISSALS,
  SUGGESTION_NOT_NOW_DAYS,
  SUGGESTION_WAIT_MS,
  SUGGESTION_DEPLOY_WAIT_DAYS,
  SUGGESTION_FORECAST_READ_DAYS,
} from './setupSuggestions.js';
export type {
  SuggestionId,
  SuggestionAudience,
  SuggestionAction,
  Suggestion,
  SuggestionView,
  SuggestionList,
  SuggestionDismissal,
  SuggestionActResult,
  SuggestionState,
  SlackLinkInput,
  DeployProbeInput,
  SlackApprovalsInput,
  MarkDeployedInput,
  EstimateDraftsInput,
} from './setupSuggestions.js';

// Showcase: a map's guided read-through (chapters, dives, reader suggestions)
export {
  SHOWCASE_STATUSES,
  SHOWCASE_CHAPTER_STATUSES,
  SHOWCASE_DIVE_STATES,
  SHOWCASE_SUGGESTION_KINDS,
  SHOWCASE_SUGGESTION_STATUSES,
  canSeeDive,
  showcaseParagraphs,
  replaceShowcaseParagraph,
  validateShowcaseSources,
  validateShowcaseAudiences,
  validateShowcaseChapterInput,
  validateShowcaseDiveInput,
  normaliseDiveTitle,
  validateDiveTopic,
  diveTopicItems,
  diveExampleQuestion,
  validateShowcaseSuggestionInput,
  validateShowcaseSettingsInput,
  validateShowcaseDecisionInput,
  showcaseSuggestionLabel,
  showcaseSourceHits,
  showcaseTestNamed,
  showcaseFreshness,
  showcaseFreshnessLines,
  showcaseStaleCause,
  LIVE_BLOCK_KINDS,
  LIVE_BLOCKS_GUIDE,
  LIVE_RECENTLY_SHIPPED_DEFAULT,
  LIVE_RECENTLY_SHIPPED_MAX,
  splitLiveMarkers,
} from './showcase.js';
export type {
  ShowcaseStatus,
  ShowcaseChapterStatus,
  ShowcaseDiveState,
  ShowcaseSuggestionKind,
  ShowcaseSuggestionStatus,
  ShowcaseAudience,
  ShowcaseSource,
  Showcase,
  ShowcaseChapter,
  ShowcaseDive,
  ShowcaseSuggestion,
  ShowcaseChapterView,
  ShowcaseView,
  ShowcaseChapterInput,
  ShowcaseDiveInput,
  ShowcaseDiveOpenResult,
  DiveTopicMark,
  DiveTopicItem,
  ShowcaseSuggestionInput,
  ShowcaseSettingsInput,
  ShowcaseDecisionInput,
  ShowcaseReview,
  ShowcaseReviewItem,
  ShowcaseReviewDive,
  ShowcaseStaleState,
  ShowcaseStaleFlag,
  ShowcaseChangedFile,
  ShowcaseFreshness,
  LiveBlockKind,
  ShowcaseBodyPart,
} from './showcase.js';

// ── Showcase: "Ask about this project" (the reader's chat) ──────────
export {
  SHOWCASE_UNANSWERED_MARKER,
  READER_QUESTION_TAG,
  READER_QUESTIONS_PARENT,
  SHOWCASE_CHAT_TOOLS,
  parseShowcaseAnswer,
  showcaseToolLabel,
  showcaseReadPaths,
  showcaseAnswerText,
  SHOWCASE_LAST_STEP_RULE,
  SHOWCASE_TOPIC_RULE,
  isToolCallText,
  readerAskOutcome,
  shouldAddAnswerToDocs,
} from './showcaseAsk.js';
export type { ShowcaseAnswerSource, ParsedShowcaseAnswer, ReaderAsk, ReaderAskOutcome, ReaderAskDocs, ReaderAskRating } from './showcaseAsk.js';
export { ASK_RATING_PARENT, ASK_RATING_TAG, ASK_RATING_NOTE_MAX } from './showcaseAsk.js';
// Status questions in the reader's chat (#817): the map answers them, matched up front
export { isStatusQuestion, statusQueryTerms, matchStatusNodes, statusLabel, renderStatusContext, STATUS_ANSWER_RULES, MAP_SOURCE_ITEM } from './statusAsk.js';
export type { StatusNode, StatusMatch } from './statusAsk.js';
// My page 6/7: one box — an idea lands in later credited to the viewer, a question goes to the wiki Ask
export {
  IDEA_TAG,
  IDEA_DAILY_LIMIT,
  IDEA_MAX_CHARS,
  IDEA_ADDED_TEXT,
  WHERE_ANSWER_RULES,
  guessOneBoxKind,
  isWhereQuestion,
  ideaTitle,
  typicalAskMs,
  aboutDurationText,
  nodeLinkRule,
} from './myPageBox.js';
export type { OneBoxKind } from './myPageBox.js';

// Showcase draft: the file a map's fleet writes, imported on merge (server services/showcaseDraft.ts)
export {
  SHOWCASE_DRAFT_PATH,
  SHOWCASE_DRAFT_TAG,
  SHOWCASE_DEFAULT_AUDIENCE,
  SHOWCASE_LIVE_MARKER,
  SHOWCASE_LIVE_BLOCKS,
  SHOWCASE_QUESTION_ASK_PREFIX,
  ShowcaseDraftParseError,
  parseShowcaseDraft,
  parseShowcaseSources,
  showcaseQuestionAskId,
  showcaseQuestionAskMapId,
  buildShowcaseQuestionAsk,
} from './showcaseDraft.js';
export type { ParsedShowcaseDraft, ParsedShowcaseChapter, ParsedShowcaseDive, ShowcaseDraftReadiness } from './showcaseDraft.js';
// Showcase 13: the quick version — from the README, docs and map, in seconds (server services/showcaseQuick.ts)
export {
  SHOWCASE_QUICK_NOTE,
  QUICK_SHOWCASE_MAX_TOKENS,
  QUICK_SHOWCASE_SYSTEM_PROMPT,
  assembleQuickShowcase,
  pickReadme,
  quickDocSummary,
  quickPlainText,
  quickShowcaseAnswer,
  quickShowcaseBranches,
  quickShowcasePrompt,
  quickShowcaseReplaceNote,
  readmeOpening,
  showcaseEditedChapters,
} from './showcaseQuick.js';
export type { QuickShowcaseBranch, QuickShowcaseDoc, QuickShowcaseInput } from './showcaseQuick.js';
// "This is wrong" (Showcase 8/12): a reader's report → a change ticket or a text fix
export {
  SHOWCASE_WRONG_CASES,
  SHOWCASE_CHANGE_TAG,
  SHOWCASE_CHANGES_PARENT,
  validateShowcaseWrongInput,
  showcaseWrongTitle,
  parseShowcaseWrongReply,
  docBlockAt,
  reanchorWrongReport,
  showcaseChangeTicketBody,
  ticketRef,
  changeRequestBadge,
} from './showcaseWrong.js';
export type {
  ShowcaseWrongCase,
  ShowcaseWrongTarget,
  ShowcaseWrongCheckInput,
  ShowcaseWrongCheck,
  ShowcaseWrongInput,
  ShowcaseChangeRequest,
  ShowcaseWrongOutcome,
} from './showcaseWrong.js';
export {
  ASK_DOCS_PER_DAY,
  ASK_DOCS_HARD_CAP_PER_DAY,
  DOCS_COVERED_MARKER,
  QUESTION_ECHO_WORDS,
  validateDocChangeInput,
  isDocsMarkdownPath,
  parseDocWriteReply,
  docSectionAnchor,
  relativeRepoLink,
  docSectionText,
  insertDocSection,
  newDocText,
  removeDocSection,
  replaceDocParagraph,
  docHeadingAbove,
  docFixPrTitle,
  echoesQuestion,
  scanDocText,
  parseDocCheckVerdict,
  withinDocChangeLimit,
  docChangeMergeDecision,
  hiddenCitationReason,
  docChangePrTitle,
  docChangePrBody,
  docMarkdownProblems,
  stripSourcesLines,
  cleanRepoPath,
  CODE_OVER_COMMENTS_RULE,
  docChangeRevertBody,
  docChangeLabel,
  groupWaitingDocChanges,
  waitingDocFixLabel,
  wikiEditHold,
  WIKI_EDIT_NEEDS_APPROVAL,
} from './askDocs.js';
export type {
  DocChange,
  DocChangeCheck,
  DocChangeInput,
  DocChangeStatus,
  DocWriteDraft,
  DocScanFinding,
  DocChangeMergeInput,
  WaitingDocPr,
  WaitingDocPrList,
  WaitingDocChange,
  WaitingDocText,
  DocPrDecision,
} from './askDocs.js';
// Fill the docs (Showcase 16; server services/docsFill.ts)
export {
  DOCS_FILL_TAG,
  DOCS_FILL_MAX_PAGES,
  DOCS_FILL_DIR,
  DOCS_FILL_PAGES,
  isReferenceDocCandidate,
  docsPagePath,
  docsGapCheck,
  docsGapLine,
  addedSection,
  citedFiles,
  sectionHeading,
  pageForPath,
  docsFillPrIssues,
  isDocsPagePath,
} from './docsFill.js';
// The Wiki tab (epic 99c56387): home page, sidebar sections, search
export { isWikiPagePath, wikiReadsText, wikiHeading, wikiTitle, buildWiki, newDocPathProblem, findDocPath, docPathForTitle, suggestDocPath, topicPagesFirst, wikiSidebarPages } from './wiki.js';
export type { WikiDocInput, WikiPageLink, WikiReferencePage, WikiGroup, WikiTopicGroup, WikiStructure } from './wiki.js';
// Wiki topics: the map's own topic list, a topic per page, "Suggest topics"
export {
  WIKI_START_TOPICS,
  WIKI_UNSORTED,
  WIKI_TOPIC_NAME_MAX,
  WIKI_TOPICS_MAX,
  WIKI_SUGGEST_PAGES_MAX,
  WIKI_TOPICS_SYSTEM_PROMPT,
  WIKI_TOPIC_LARGE,
  WIKI_SORT_SYSTEM_PROMPT,
  WIKI_SPLIT_SYSTEM_PROMPT,
  wikiSplitMessage,
  parseWikiSplitReply,
  isDroppedWikiSuggestion,
  canHaveWikiTopic,
  cleanWikiTopicName,
  wikiTopicKey,
  wikiTopicNameProblem,
  wikiTopicsMessage,
  wikiTopicsMaxTokens,
  parseWikiTopicsReply,
  splitWikiSortReply,
  WIKI_START_HERE_MAX,
  wikiStructurePrompt,
  wikiStructureMessage,
  parseWikiStructureReply,
  wikiTopicSharingText,
  wikiFirstPlaces,
  mergeFirstPages,
  WIKI_FIRST_PAGES_MAX,
} from './wikiTopics.js';
export type { WikiTopic, WikiTopicSharing,WikiTopicSuggestion, WikiSuggestedPage, WikiSplitPage, WikiDroppedPage, WikiStartHereProposal, WikiStructureMissing, WikiSuggestPage } from './wikiTopics.js';
export { indexWiki, searchWiki } from './wikiSearch.js';
export type { WikiSearchHit, WikiSearchIndex } from './wikiSearch.js';
// Pages that cover the same subject: one is the main page (server services/wikiOverlaps.ts)
export {
  addToWikiPage,
  changedMaterially,
  mainHitsFirst,
  mainPagesFirst,
  movedLinks,
  overlapClusters,
  parseWikiOverlapAdditions,
  parseWikiOverlapReply,
  parseWikiOverlapSummary,
  relativeDocLink,
  shortWikiPage,
  textSketch,
  wikiOverlapMergeMessage,
  wikiOverlapMessage,
  wikiOverlapSummaryMessage,
  WIKI_OVERLAP_CLUSTERS_MAX,
  WIKI_OVERLAP_DRAFT_CHARS,
  WIKI_OVERLAP_MERGE_PROMPT,
  WIKI_OVERLAP_SUMMARY_PROMPT,
  WIKI_OVERLAP_SYSTEM_PROMPT,
} from './wikiOverlaps.js';
export type {
  WikiAddition,
  WikiMainPageLink,
  WikiOverlapChange,
  WikiOverlapDecision,
  WikiOverlapDraft,
  WikiOverlapDraftChange,
  WikiOverlapGroup,
  WikiOverlapInput,
  WikiOverlapPage,
  WikiOverlaps,
  WikiPageRef,
} from './wikiOverlaps.js';
// The product wiki: the wikis of all maps of a product as one
export { productPageHref, productPageKey, parseProductPageKey, productWikiPages, productWikiStructure } from './productWiki.js';
// Ask in the product wiki: one answer from the pages of all the product's maps
export { namedProductRefs, parseProductRef, productAnswer, productAnswerText, productDocsTargets, productRefsForModel, productSourceLabel } from './productAsk.js';
export type { ParsedProductAnswer, ProductAskAnswer, ProductAskInfo, ProductAskMap, ProductAskSource } from './productAsk.js';
export type { ProductWiki, ProductWikiPage, ProductWikiStartLink, ProductWikiHit, ProductWikiSearch } from './productWiki.js';
export { wikiFreshness, wikiDriftReason, wikiCheckedLine } from './wikiFreshness.js';
export type { WikiFreshness } from './wikiFreshness.js';
export type { DocsPageKind, DocsGapStatus, DocsPageSpec, DocsGapEntry, DocsGap, RepoDocInput, DocsFillPrFile, DocsFillReadiness, DocsFillStart } from './docsFill.js';
// What readers may see (Onboarding 2/6): repo files hidden from users below edit (server services/readerVisibility.ts)
export {
  READER_VISIBILITY_DEFAULT,
  READER_VISIBILITY_DEFAULT_HIDDEN,
  READER_VISIBILITY_DEFAULT_SHOWN,
  READER_HIDDEN_DIRS,
  readerHiddenPathReason,
  READER_VISIBILITY_MAX_ENTRIES,
  READER_VISIBILITY_MAX_LEN,
  INTERNAL_FILE_LABEL,
  checkReaderVisibility,
  readReaderVisibility,
  readerHiddenByPath,
  readerHiddenReason,
  readerScanReason,
  hiddenProbePath,
  pathsNamedIn,
  readerHiddenEntries,
  readerOnlySourcesRule,
} from './readerVisibility.js';
export type { ReaderVisibility } from './readerVisibility.js';
// Proposals (Contributions 1/5): a reader's change or addition, waiting in the approval gate
export {
  PROPOSAL_KINDS,
  PROPOSAL_DECISIONS,
  PROPOSAL_TAG,
  PROPOSAL_SPAM_TAG,
  PROPOSALS_PARENT,
  MAX_PROPOSAL_TITLE,
  MAX_PROPOSAL_TEXT,
  MAX_PROPOSAL_COMMENT,
  MAX_DECLINE_REASON,
  validateProposeInput,
  validateDecideInput,
  validateProposalComment,
  proposalStage,
  proposalDigestLine,
  isOpenProposal,
  isWaitingProposal,
  sortProposals,
  paragraphProposals,
  proposalMarkerLabel,
  proposalStatusLabel,
  yourInput,
  decidedSince,
  decidedSinceLine,
  proposalUrl,
  proposalCreditLine,
  proposalDecisionNotice,
  proposalShippedNotice,
  validateDecideBatchInput,
  MAX_BATCH_DECISIONS,
  PROPOSAL_RATE_LIMITS,
  proposalRateRefusal,
  DUPLICATE_WINDOW_MS,
  nearIdenticalTitles,
  isJunkRequest,
  UNCLEAR_REQUEST,
  proposalTakesSupport,
  proposalTakesComments,
  isProposer,
} from './proposals.js';
export type {
  ProposalKind,
  ProposalAnchor,
  ProposalStage,
  ProposalSupporter,
  Proposal,
  ProposalDetail,
  ProposeInput,
  ProposalDecision,
  DecideProposalInput,
  OpenProposal,
  OpenProposalList,
  ProposalMergeTarget,
  ProposalSort,
  ProposalShipped,
  ProposalTicket,
  ProposalChangeLink,
  ProposalNotice,
  DecideProposalsInput,
  DecideProposalsResult,
  ProposalRateKind,
} from './proposals.js';
// "Suggest a change" / "Suggest an idea" (Contributions 2/5): the AI step and the duplicate offer
export {
  MAX_PROPOSAL_QUESTIONS,
  MAX_TICKET_MATCHES,
  MAX_PAGE_MATCHES,
  PLAIN_MATCH_THRESHOLD,
  PROPOSAL_INTAKE_SYSTEM_PROMPT,
  validateProposalDraftInput,
  validateProposalPlusOne,
  plainProposalDraft,
  proposalWords,
  proposalMatchScore,
  rankTicketCandidates,
  rankPageCandidates,
  plainMatchReason,
  proposalIntakeMessage,
  parseProposalIntakeReply,
} from './proposalIntake.js';
export type {
  ProposalDraftInput,
  ProposalQuestion,
  ProposalTicketMatch,
  ProposalPageMatch,
  ProposalDraftResult,
  ProposalPlusOneInput,
  ProposalPlusOneResult,
  TicketCandidate,
  PageCandidate,
  ProposalIntakeReply,
} from './proposalIntake.js';

// Decisions page (Onboarding 4/6)
export {
  parseDecisionDate,
  parseDecisionLines,
  proposalDecisionEntry,
  nodeDecisionEntries,
  mergeAskDecisions,
  revertDecisionEntry,
  sortDecisions,
  visibleDecisions,
  searchDecisions,
  pageDecisions,
  matchingDecisions,
  decisionSummary,
  MAX_DECISION_MATCHES,
  DECISION_MATCH_THRESHOLD,
  DECISION_TAG,
  decisionOptions,
  openDecisions,
} from './decisions.js';
export type { DecisionSource, DecisionOutcome, DecisionEntry, DecisionList, DecisionLine, DecisionNode, AnsweredAsk, RevertedDocChange, OpenDecision, OpenDecisionNode } from './decisions.js';
export {
  WEEKLY_WINDOW_DAYS,
  WEEKLY_SECTION_MAX,
  WEEKLY_TOP_PROPOSALS,
  WEEKLY_DEFAULT_WEEKDAY,
  WEEKDAY_NAMES,
  isWeekday,
  weekWindow,
  shippedThisWeek,
  plainTitle,
  buildWeeklyDigest,
  weeklySubject,
  weeklyText,
} from './weeklyDigest.js';
export type {
  WeeklySectionKey,
  WeeklyLine,
  WeeklySection,
  WeeklyDigest,
  WeeklyNode,
  WeeklyDocChange,
  WeeklyProposal,
  WeeklyDecision,
  WeeklyAsk,
  WeeklyInput,
} from './weeklyDigest.js';

// People page (Onboarding 6/6)
export {
  MAX_KNOWS_ABOUT,
  AGENT_RECENT_DAYS,
  AGENT_BUILDS_SHOWN,
  validateProfileInput,
  normalizeKnowsAbout,
  memberByName,
  buildContributions,
  contributionSummary,
  peopleEntries,
  knowsWords,
  knowsAboutSignals,
  fleetSessionHost,
  agentEntries,
} from './people.js';
export type { PersonProfile, PeopleMember, ContributionLink, Contributions, PersonEntry, AgentBuild, AgentEntry, PeoplePage, PersonProfileInput, FinishedClaim, IdeaCreditProposal, IdeaCreditProposals, IdeaCreditResult } from './people.js';
export { markdownToPlain, htmlImagesToMarkdown } from './markdownText.js';
// The Wiki setup card: what is open before a map's wiki is ready (server services/wikiSetup.ts)
export { WIKI_SETUP_STEPS, WIKI_READER_FIX_TAG, WIKI_INVITE_STEPS, isWikiSetupStepId, wikiSetupSteps, wikiInviteGaps, checkWikiSetupDismissed, readWikiSetupDismissed } from './wikiSetup.js';
export type { WikiSetupStepId, WikiSetupState, WikiSetupAction, WikiSetupTicket, WikiSetupStep, WikiCitationHit, WikiReaderSummary, WikiSetupInput, WikiSetupStatus } from './wikiSetup.js';
// My page 2/7 — "Your ideas": every node credited to the viewer and what became of it
export { myIdeas, ideaCreditedTo, personOutcomeNote, ideaPrs, outcomeDraftCandidates, IDEA_STATE_LABEL } from './myIdeas.js';
export type { IdeaState, IdeaPr, MyIdeaRow, MyIdeasContext, OutcomeDraftCandidate, OutcomeDraft, OutcomeDraftRun } from './myIdeas.js';
export { finishedIdeasSince, ideaGiverHasNews, ideaGiverLine, ideaGiverSubject } from './ideaGiverMail.js';
export type { FinishedIdea, IdeaGiverNews } from './ideaGiverMail.js';
