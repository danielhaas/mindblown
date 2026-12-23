/**
 * HTTP backend for @mindblown/tool-kit — forwards each call to the
 * REST API via the existing api.ts helpers.
 */

import type { ToolBackend } from '@mindblown/tool-kit';
import * as api from './api.js';

export const httpBackend: ToolBackend = {
  listMaps: () => api.listMaps(),
  getMap: (mapId) => api.getMap(mapId),
  // POST /api/maps answers { map, rootNode }; the tool contract is { id, name }.
  // Before this, create_map over MCP reported "id: undefined" and dropped
  // aiPolicy on the floor — a private map created by an agent came out `any`.
  createMap: async (name, description, options) => {
    const r = await api.createMap(name, description, 'default', options);
    const map = r?.map ?? r;
    return { id: map?.id, name: map?.name ?? name };
  },
  updateMap: (mapId, fields) => api.updateMap(mapId, fields),
  deleteMap: (mapId) => api.deleteMap(mapId),
  // ── Fleets (#477) ───────────────────────────────────────────────
  listFleets: () => api.listFleets(),
  createFleet: (name, maxActiveClaims) => api.createFleet(name, maxActiveClaims),
  updateFleet: (fleetId, fields) => api.updateFleet(fleetId, fields),
  listProducts: () => api.listProducts(),
  createProduct: (name) => api.createProduct(name),
  getProductOverview: (productId) => api.getProductOverview(productId),
  getProductWiki: (productId) => api.getProductWiki(productId),
  searchProductWiki: (productId, query) => api.searchProductWiki(productId, query),
  getWikiOverlaps: (productId) => api.getWikiOverlaps(productId),
  checkWikiOverlaps: (productId) => api.checkWikiOverlaps(productId),
  draftWikiOverlap: (productId, groupId, input) => api.draftWikiOverlap(productId, groupId, input),
  decideWikiOverlap: (productId, groupId, input) => api.decideWikiOverlap(productId, groupId, input),
  removeWikiMainPage: (productId, mapId, path) => api.removeWikiMainPage(productId, mapId, path),
  setProductSharedTopics: (productId, on) => api.setProductSharedTopics(productId, on),
  addProductWikiTopics: (productId, names) => api.addProductWikiTopics(productId, names),
  updateProductWikiTopic: (productId, topicId, input) => api.updateProductWikiTopic(productId, topicId, input),
  deleteProductWikiTopic: (productId, topicId) => api.deleteProductWikiTopic(productId, topicId),
  freezeBaseline: (mapId, name) => api.freezeBaseline(mapId, name),
  exportMarkdown: (mapId, opts) => api.exportMarkdown(mapId, opts),
  listLeave: () => api.listLeave(),
  addLeave: (input) => api.addLeave(input),
  removeLeave: (leaveId) => api.removeLeave(leaveId),
  getAnswererName: () => api.getAnswererName(),
  setAnswererName: (name) => api.setAnswererName(name),
  getSlackSettings: () => api.getSlackSettings(),
  startSlackLink: (slackUserId) => api.startSlackLink(slackUserId),
  verifySlackLink: (code) => api.verifySlackLink(code),
  setSlackMuted: (mapIds) => api.setSlackMuted(mapIds),
  setSlackDigest: (digest) => api.setSlackDigest(digest),
  unlinkSlack: () => api.unlinkSlack(),
  getMapSetup: (mapId) => api.getMapSetup(mapId),
  getPersonSetup: () => api.getPersonSetup(),
  listSuggestions: (mapId) => api.listSuggestions(mapId),
  dismissSuggestion: (mapId, key, choice) => api.dismissSuggestion(mapId, key, choice),
  publishToWiki: (mapId) => api.publishToWiki(mapId),
  getShowcase: (mapId) => api.getShowcase(mapId),
  updateShowcaseChapter: (mapId, chapterId, fields) => api.updateShowcaseChapter(mapId, chapterId, fields),
  listShowcaseSuggestions: (mapId, opts) => api.listShowcaseSuggestions(mapId, opts),
  draftShowcase: (mapId, input) => api.draftShowcase(mapId, input),
  buildQuickShowcase: (mapId) => api.buildQuickShowcase(mapId),
  importShowcaseDraft: (mapId) => api.importShowcaseDraft(mapId),
  addAnswerToDocs: (mapId, question) => api.addAnswerToDocs(mapId, question),
  listDocChanges: (mapId) => api.listDocChanges(mapId),
  listReaderAsks: (mapId) => api.listReaderAsks(mapId),
  listProductReaderAsks: (productId) => api.listProductReaderAsks(productId),
  getDocsFill: (mapId) => api.getDocsFill(mapId),
  startDocsFill: (mapId) => api.startDocsFill(mapId),
  listWikiBookmarks: (mapId) => api.listWikiBookmarks(mapId),
  bookmarkWikiPage: (mapId, input) => api.bookmarkWikiPage(mapId, input),
  removeWikiBookmark: (mapId, bookmarkId) => api.removeWikiBookmark(mapId, bookmarkId),
  updateWikiBookmark: (mapId, bookmarkId, input) => api.updateWikiBookmark(mapId, bookmarkId, input),
  addWikiTopics: (mapId, names) => api.addWikiTopics(mapId, names),
  updateWikiTopic: (mapId, topicId, input) => api.updateWikiTopic(mapId, topicId, input),
  deleteWikiTopic: (mapId, topicId) => api.deleteWikiTopic(mapId, topicId),
  setWikiPageTopic: (mapId, path, topicId) => api.setWikiPageTopic(mapId, path, topicId),
  proposeWikiStructure: (mapId) => api.proposeWikiStructure(mapId),
  getWikiSetup: (mapId) => api.getWikiSetup(mapId),
  fileWikiReaderFix: (mapId) => api.fileWikiReaderFix(mapId),
  createNode: (mapId, parentId, text, fields) => api.createNode(mapId, parentId, text, fields),
  updateNode: (mapId, nodeId, fields) => api.updateNode(mapId, nodeId, fields),
  deleteNode: (mapId, nodeId) => api.deleteNode(mapId, nodeId),
  moveNode: (mapId, nodeId, newParentId, position) => api.moveNode(mapId, nodeId, newParentId, position),
  moveNodeToMap: (fromMapId, nodeId, toMapId, parentId) => api.moveNodeToMap(fromMapId, nodeId, toMapId, parentId),
  // ── Soft-delete + restore (#107) ────────────────────────────────
  restoreNode: (mapId, nodeId, opts) => api.restoreNode(mapId, nodeId, opts),
  listDeleted: (mapId, opts) => api.listDeleted(mapId, opts),
  // ── Triage (#96 Phase 3) ────────────────────────────────────────
  listTriageDecisions: (mapId, filters) => api.listTriageDecisions(mapId, filters),
  overrideTriage: (mapId, decisionId, body) => api.overrideTriage(mapId, decisionId, body),
  reclassifyTriage: (mapId, decisionId) => api.reclassifyTriage(mapId, decisionId),
  confirmTriage: (mapId, decisionId) => api.confirmTriage(mapId, decisionId),
  // ── Not-in-MindBlown unified view (#140) ────────────────────────
  listNotInMindBlown: (mapId, filters) => api.listNotInMindBlown(mapId, filters),
  // ── Orchestration substrate (#111) ──────────────────────────────
  readyNodes: (mapId, opts) => api.readyNodes(mapId, opts),
  getNextTicket: (mapId, sessionId, profile) => api.getNextTicket(mapId, sessionId, profile),
  pullFleetTicket: (fleetId, sessionId, opts) => api.pullFleetTicket(fleetId, sessionId, opts),
  claimNode: (mapId, nodeId, sessionId) => api.claimNode(mapId, nodeId, sessionId),
  releaseNode: (mapId, nodeId, sessionId, reason) => api.releaseNode(mapId, nodeId, sessionId, reason),
  unblockNode: (mapId, nodeId) => api.unblockNode(mapId, nodeId),
  flagBlocker: (mapId, nodeId, input) => api.flagBlocker(mapId, nodeId, input),
  conflictScan: (mapId, candidateNodeId?) => api.conflictScan(mapId, candidateNodeId),
  getFleetStatus: (mapId, opts) => api.getFleetStatus(mapId, opts),
  getFleetJournal: (mapId, opts) => api.getFleetJournal(mapId, opts),
  getFleetStatusForFleet: (fleetId, opts) => api.getFleetStatusForFleet(fleetId, opts),
  getFleetJournalForFleet: (fleetId, opts) => api.getFleetJournalForFleet(fleetId, opts),
  // ── Asks inbox (/leidang-asks) ──────────────────────────────────
  listAsks: (mapId, opts) => api.listAsks(mapId, opts),
  answerAsk: (mapId, askId, input) => api.answerAsk(mapId, askId, input),
  listAsksForFleet: (fleetId, opts) => api.listAsksForFleet(fleetId, opts),
  answerAskForFleet: (fleetId, askId, input, mapId) => api.answerAskForFleet(fleetId, askId, input, mapId),
  fleetCheckBlockers: (fleetId, by) => api.fleetCheckBlockers(fleetId, by),
  routeAsk: (mapId, askId, input) => api.routeAsk(mapId, askId, input),
  unrouteAsk: (mapId, askId) => api.unrouteAsk(mapId, askId),
  suggestAskAnswerers: (mapId, askId) => api.suggestAskAnswerers(mapId, askId),
  listAsksForMe: (mapId) => api.listAsksForMe(mapId),
  // ── Approvals (#494) ────────────────────────────────────────────
  listPendingApprovals: (scope) => api.listPendingApprovals(scope),
  waitingOnHumans: (fleetId, productId) => api.waitingOnHumans(fleetId, productId),
  // ── Proposals (Contributions 1/5) ───────────────────────────────
  listProposals: (mapId) => api.listProposals(mapId),
  getProposal: (mapId, nodeId) => api.getProposal(mapId, nodeId),
  propose: (mapId, input) => api.propose(mapId, input),
  commentOnProposal: (mapId, nodeId, text) => api.commentOnProposal(mapId, nodeId, text),
  supportProposal: (mapId, nodeId, support) => api.supportProposal(mapId, nodeId, support),
  decideProposal: (mapId, nodeId, input) => api.decideProposal(mapId, nodeId, input),
  // ── Decisions (Onboarding 4/6) ──────────────────────────────────
  listDecisions: (mapId, opts) => api.listDecisions(mapId, opts),
  // ── People (Onboarding 6/6) ─────────────────────────────────────
  listPeople: (mapId) => api.listPeople(mapId),
  setMyPeopleEntry: (mapId, input) => api.setMyPeopleEntry(mapId, input),
  setIdeaGiver: (mapId, userId, ideaGiver) => api.setIdeaGiver(mapId, userId, ideaGiver),
  setExternalDocsSource: (mapId, userId, v) => api.setExternalDocsSource(mapId, userId, v),
  proposeIdeaCredits: (mapId, userId) => api.proposeIdeaCredits(mapId, userId),
  creditIdeas: (mapId, userId, nodeIds) => api.creditIdeas(mapId, userId, nodeIds),
  draftOutcomeNotes: (mapId, userId) => api.draftOutcomeNotes(mapId, userId),
  listOutcomeDrafts: (mapId) => api.listOutcomeDrafts(mapId),
  listReporterChecks: (scope) => api.listReporterChecks(scope),
  markDeployed: (mapId) => api.markDeployed(mapId),
  // ── A person merges a fleet PR ──────────────────────────────────
  // ── Comments / notes to the agent (claude-fleet#92) ─────────────
  addComment: (mapId, nodeId, input) => api.addComment(mapId, nodeId, input),
  listComments: (mapId, nodeId, opts) => api.listComments(mapId, nodeId, opts),
  ackFleetNote: (mapId, nodeId, commentId, deliveredAt) => api.ackFleetNote(mapId, nodeId, commentId, deliveredAt),
  withdrawFleetNote: (mapId, nodeId, commentId) => api.withdrawFleetNote(mapId, nodeId, commentId),
  prSummary: (mapId, nodeId) => api.prSummary(mapId, nodeId),
  mergePr: (mapId, nodeId, input) => api.mergePr(mapId, nodeId, input),
  prsWaiting: (scope) => api.prsWaiting(scope),
  // ── Closed-issue audit (premature-close backfill) ───────────────
  auditClosedIssues: (mapId, opts) => api.auditClosedIssues(mapId, opts),
  // ── Attachments ─────────────────────────────────────────────────
  addAttachment: (mapId, nodeId, input) => api.addAttachment(mapId, nodeId, input),
  attachFile: (mapId, nodeId, file) => api.attachFile(mapId, nodeId, file),
  removeAttachment: (mapId, nodeId, attachmentId) => api.removeAttachment(mapId, nodeId, attachmentId),
  readAttachment: (mapId, nodeId, attachmentId, opts) => api.readAttachment(mapId, nodeId, attachmentId, opts),
  // ── Repo docs (#550) ────────────────────────────────────────────
  listRepoDocs: (mapId) => api.listRepoDocs(mapId),
  readRepoDoc: (mapId, path) => api.readRepoDoc(mapId, path),
  proposeRepoDocEdit: (mapId, input) => api.proposeRepoDocEdit(mapId, input),
  readRepoFile: (mapId, path, opts) => api.readRepoFile(mapId, path, opts),
  searchRepo: (mapId, query, pathGlob) => api.searchRepo(mapId, query, pathGlob),
  getReaderVisibility: (mapId) => api.getReaderVisibility(mapId),
  setReaderVisibility: (mapId, setting) => api.setReaderVisibility(mapId, setting),
  // ── Doc-drift sweep ─────────────────────────────────────────────
  listDocDriftRuns: (mapId, limit) => api.listDocDriftRuns(mapId, limit),
  runDocDriftNow: (mapId) => api.runDocDriftNow(mapId),
  // ── Prior art ───────────────────────────────────────────────────
  researchPriorArt: (mapId, nodeId, hint) => api.researchPriorArt(mapId, nodeId, hint),
  priorArtStatus: (mapId, nodeId) => api.priorArtStatus(mapId, nodeId),
  // ── Outgoing webhooks ───────────────────────────────────────────
  listWebhooks: (mapId) => api.listWebhooks(mapId),
  webhookStats: (mapId) => api.webhookStats(mapId),
  createWebhook: (mapId, input) => api.createWebhook(mapId, input),
  updateWebhook: (mapId, webhookId, patch) => api.updateWebhook(mapId, webhookId, patch),
  deleteWebhook: (mapId, webhookId) => api.deleteWebhook(mapId, webhookId),
  pingWebhook: (mapId, webhookId) => api.pingWebhook(mapId, webhookId),
};
