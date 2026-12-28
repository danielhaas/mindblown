/**
 * Direct-DB backend for @mindblown/tool-kit — runs inside the server process,
 * used by the in-app AI chat. Mirrors what packages/mcp/src/backend.ts does over
 * HTTP, but hits the database directly and broadcasts WebSocket events for each
 * mutation so connected map viewers update in real time.
 */

import { buildTimelineMarkdown } from '../export/timeline.js';
import { publishMapToWiki } from '../services/wikiPublish.js';
import * as showcaseService from '../services/showcase.js';
import * as showcaseDraft from '../services/showcaseDraft.js';
import { buildQuickShowcase } from '../services/showcaseQuick.js';
import * as askDocs from '../services/askDocs.js';
import * as readerAsks from '../services/readerAsks.js';
import * as docsFill from '../services/docsFill.js';
import * as wikiSetup from '../services/wikiSetup.js';
import * as wikiBookmarks from '../services/wikiBookmarks.js';
import * as wikiTopics from '../services/wikiTopics.js';
import * as productWiki from '../services/productWiki.js';
import * as wikiOverlaps from '../services/wikiOverlaps.js';
import { listProductAsks } from '../services/productAsk.js';
import { normalizeHolidaySettings, normalizeWorkers } from '../lib/holidays.js';
import type { ToolBackend, MapDetail, MapSummary, NodeWithComputed } from '@mindblown/tool-kit';
import { computeTree, pageDecisions, parseTickWindow, searchDecisions, validateLeaveInput, validateAnswererName } from '@mindblown/core';
import * as leaveDb from '../db/leave.js';
import * as answererDb from '../db/answerer.js';
import * as slackService from '../services/slack.js';
import type { SlackSettings } from '@mindblown/core';

/** A Slack service result as the chat tool loop wants it: the settings, or a thrown refusal. */
async function slackOrThrow(p: Promise<SlackSettings | slackService.SlackError>): Promise<SlackSettings> {
  const r = await p;
  if ('status' in r) throw new Error(r.message);
  return r;
}
import { isFleetUser } from '../db/fleets.js';
import * as setupService from '../services/setupCatalogue.js';
import * as suggestionService from '../services/setupSuggestions.js';
import type { Node as CoreNode, MindMap } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as nodeDb from '../db/nodes.js';
import * as commentDb from '../db/comments.js';
import * as commentService from '../services/comments.js';
import * as events from '../db/events.js';
import { broadcast } from '../ws.js';
import { scheduleEmbedNode } from './embeddings.js';
import * as orchestrationService from '../services/orchestration.js';
import { unblockNode as unblockNodeService } from '../services/unblock.js';
import * as fleetTelemetry from '../services/fleetTelemetry.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as fleetService from '../services/fleets.js';
import * as productService from '../services/products.js';
import * as productDb from '../db/products.js';
import { getProductOverview } from '../services/productOverview.js';
import * as trustService from '../services/trustPolicy.js';
import { authorizeMergeRiskChange } from '../services/mergeRiskPolicy.js';
import { authorizeFleetCiChange, authorizeWikiSettingsChange } from '../services/mapRepoBinding.js';
import { saveWikiEdit } from '../services/wikiEdits.js';
import * as wikiQuestions from '../services/wikiQuestions.js';
import { readWikiSoon } from '../services/wikiTopicQueue.js';
import type { AskKey } from '../db/asks.js';
import { alreadyResolvedAnswer, answerAsk as answerAskService, AskAlreadyResolvedError } from '../services/asks.js';
import * as askRouting from '../services/askRouting.js';
import * as asksInbox from '../services/asksInbox.js';
import * as recommendAsk from '../services/recommendAsk.js';
import * as approvals from '../services/approvals.js';
import * as proposals from '../services/proposals.js';
import { visibleMapData } from '../services/proposalSpam.js';
import * as decisions from '../services/decisions.js';
import * as people from '../services/people.js';
import * as permDb from '../db/permissions.js';
import * as ideaCredit from '../services/ideaCredit.js';
import * as ideaOutcome from '../services/ideaOutcome.js';
import { waitingOnHumansForUser } from '../services/waitingOnHumans.js';
import * as reporterChecks from '../services/reporterCheck.js';
import * as prMerge from '../services/prMerge.js';
import * as webhookService from '../services/webhooks.js';
import type { AskAnswerInput } from '@mindblown/core';
import { loadFleetJournal, mapJournalScope, parseJournalWindow } from '../services/fleetJournal.js';
import { auditClosedIssues } from '../sync/closedIssueAudit.js';
import { getGitHubContextForMap, getMapForgeKind } from '../lib/githubContext.js';
import { forgeProblemForMap } from '../lib/forgeProblem.js';
import { discardStoredMedia, mediaDir, storeMediaBytes } from '../lib/media.js';
import { priorArtStatus } from './priorArt.js';
import { readAttachmentText } from '../lib/attachmentText.js';
import { checkMapAccess } from '../lib/mapAccess.js';
import { detectMisfiled, withMisfiledHold } from '../services/misfiled.js';
import { moveNodeToMap as moveNodeToMapService } from '../services/moveToMap.js';
import { readRepoDoc, readerVisibilityView } from '../services/repoDocs.js';
import { saveReaderVisibility } from '../services/readerVisibility.js';
import { readRepoFile, searchRepo } from '../services/repoCode.js';
import * as docDriftRunsDb from '../db/docDriftRuns.js';
import { docDriftRunning, startDocDriftRun } from '../services/docDrift.js';
import type { AiConsumer } from './policy.js';
import { slackChannelAnswered } from '../services/slackChannel.js';
import { withForeignSchedule } from '../lib/foreignSchedule.js';

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function toMapSummary(m: MindMap, computedProgress = 0, healthSignal = 'on_track'): MapSummary {
  return {
    id: m.id,
    workspaceId: m.workspaceId,
    name: m.name,
    description: m.description,
    rootNodeId: m.rootNodeId,
    effortUnit: m.effortUnit,
    healthThreshold: m.healthThreshold,
    computedProgress,
    healthSignal,
    createdAt: toIsoString((m as unknown as { createdAt: unknown }).createdAt),
    updatedAt: toIsoString((m as unknown as { updatedAt: unknown }).updatedAt),
    archivedAt: m.archivedAt ?? null,
    mergeRisk: m.mergeRisk ?? null,
  };
}

function toNodeWithComputed(
  node: CoreNode,
  computed: { computedEffort: number; computedProgress: number; healthSignal: string } | undefined,
): NodeWithComputed {
  return {
    id: node.id,
    mapId: node.mapId,
    parentId: node.parentId,
    childrenIds: node.childrenIds,
    text: node.text,
    description: node.description,
    effortEstimate: node.effortEstimate,
    actualEffort: node.actualEffort,
    percentComplete: node.percentComplete,
    status: node.status,
    assigneeIds: node.assigneeIds,
    priority: node.priority,
    dueDate: node.dueDate,
    startDate: node.startDate,
    tags: node.tags,
    dependencies: node.dependencies.map((d) => ({
      targetNodeId: d.targetNodeId,
      type: d.type,
      lag: d.lag,
    })),
    versionId: node.versionId,
    cycleId: node.cycleId,
    externalLinks: node.externalLinks.map((l) => ({
      provider: l.provider,
      externalId: l.externalId,
      url: l.url,
      syncEnabled: l.syncEnabled,
      lastSyncedAt: l.lastSyncedAt,
    })),
    linkedPr: node.linkedPr
      ? { number: node.linkedPr.number, repo: node.linkedPr.repo, state: node.linkedPr.state, draft: node.linkedPr.draft }
      : null,
    collapsed: node.collapsed,
    createdAt: toIsoString((node as unknown as { createdAt: unknown }).createdAt),
    updatedAt: toIsoString((node as unknown as { updatedAt: unknown }).updatedAt),
    requirementId: node.requirementId,
    requirementPriority: node.requirementPriority,
    requirementText: node.requirementText,
    phaseId: node.phaseId,
    claimedBySession: node.claimedBySession,
    claimedAt: node.claimedAt,
    computedEffort: computed?.computedEffort ?? 0,
    computedProgress: computed?.computedProgress ?? 0,
    healthSignal: computed?.healthSignal ?? 'on_track',
    attachments: node.attachments ?? [],
  };
}

/**
 * Builds a backend scoped to a single authenticated user. Mutations broadcast
 * on the relevant mapId so connected frontends update in real time.
 */
export function createChatBackend(userId: string, opts: { aiConsumer?: AiConsumer } = {}): ToolBackend {
  // Who reads the repo code: the chat passes its provider; unknown = remote (fail-closed under aiPolicy local).
  const aiConsumer = opts.aiConsumer ?? 'remote';
  // An answer writes to the ask's map; a fleet-level one tells every map of the fleet.
  const answerAndBroadcast = async (key: AskKey, input: AskAnswerInput) => {
    let out;
    try {
      out = await answerAskService(key, input, userId);
    } catch (err) {
      if (err instanceof AskAlreadyResolvedError) return alreadyResolvedAnswer(err);
      throw err;
    }
    if (out.row.status !== 'open') {
      // As routes/asks announceAnswer: a re-opened ask is news again, and its channel message says who answered.
      void webhookService.forgetAnswered(key.mapId, key.askId);
      void slackChannelAnswered(key.mapId, key.askId, out.row);
    }
    if (out.node) broadcast(out.node.mapId, { type: 'node:updated', nodeId: out.node.id, fields: out.changedFields, node: out.node });
    const event = { type: 'asks:updated', kind: 'answer', askId: key.askId, status: out.row.status };
    if (key.mapId) broadcast(key.mapId, event);
    else for (const m of await fleetEntityDb.listFleetMaps(key.fleetId)) broadcast(m.id, event);
    return { ask: out.row, plan: out.plan, ok: out.ok, node: out.node ? { id: out.node.id, status: out.node.status } : null };
  };
  const backend: ToolBackend = {
    async listMaps(): Promise<MapSummary[]> {
      const all = await mapDb.listMapsForUser(userId);
      return Promise.all(
        all.map(async (m) => {
          const data = await mapDb.getMap(m.id);
          if (!data || data.nodes.length === 0) return toMapSummary(m);
          const computed = computeTree(data.nodes, m.healthThreshold);
          const rootComputed = computed.get(m.rootNodeId);
          return toMapSummary(
            m,
            rootComputed?.computedProgress ?? 0,
            rootComputed?.healthSignal ?? 'on_track',
          );
        }),
      );
    },

    async getMap(mapId: string): Promise<MapDetail> {
      const loaded = await mapDb.getMap(mapId);
      if (!loaded) throw new Error(`Map ${mapId} not found`);
      // Spam proposals left out below edit, as on GET /api/maps/:id (services/proposalSpam).
      const data = await visibleMapData(loaded, userId);
      const computed = computeTree(data.nodes, data.map.healthThreshold);
      const nodesWithComputed = data.nodes.map((node) => toNodeWithComputed(node, computed.get(node.id)));
      const rootComputed = computed.get(data.map.rootNodeId);
      const summary = toMapSummary(
        data.map,
        rootComputed?.computedProgress ?? 0,
        rootComputed?.healthSignal ?? 'on_track',
      );
      return {
        map: {
          ...summary,
          statusWorkflow: data.map.statusWorkflow,
          baselines: data.map.baselines,
          wipLimit: data.map.wipLimit,
          phases: data.map.phases,
          fleetId: data.map.fleetId,
          fleetName: await fleetService.fleetNameOf(data.map.fleetId),
          fleetShare: data.map.fleetShare,
          fleetCanEditCi: data.map.fleetCanEditCi ?? false,
          wikiEditsNeedApproval: data.map.wikiEditsNeedApproval ?? false,
          aiSortWikiPages: data.map.aiSortWikiPages ?? true,
          askWikiQuestions: data.map.askWikiQuestions ?? false,
          holdSameFiles: data.map.holdSameFiles ?? true,
          productId: data.map.productId,
          productName: await productService.productNameOf(data.map.productId),
          // The setup checklist (project_setup_status) reads these, as GET /api/maps/:id derives them.
          maxActiveClaims: data.map.maxActiveClaims,
          forgeKind: await getMapForgeKind(mapId),
          forgeProblem: await forgeProblemForMap(data.map).catch(() => null),
          githubRepoOwner: data.map.githubRepoOwner ?? null,
          githubRepoName: data.map.githubRepoName ?? null,
          setupCompletedAt: data.map.setupCompletedAt ?? null,
        },
        nodes: nodesWithComputed,
      };
    },

    async createMap(name, description, options) {
      const result = await mapDb.createMap({
        name,
        description,
        workspaceId: 'default',
        createdBy: userId,
        ...(options?.aiPolicy ? { aiPolicy: options.aiPolicy } : {}),
      });
      return { id: result.map.id, name: result.map.name };
    },

    async updateMap(mapId, fields) {
      // Attributed + broadcast like the REST route: a dispatch-knob write
      // from the in-app chat must show the chatting user in the audit and
      // reach an open cockpit without a reload.
      const holidayError = normalizeHolidaySettings(fields) ?? normalizeWorkers(fields);
      if (holidayError) throw new Error(holidayError);
      // The edit-level guard already ran; connecting a fleet asks for more.
      const fleetDenied = await fleetService.authorizeMapFleetChange(userId, mapId, fields);
      if (fleetDenied) throw new Error(fleetDenied.message);
      const productDenied = await productService.authorizeMapProductChange(userId, mapId, fields);
      if (productDenied) throw new Error(productDenied.message);
      const ciDenied = await authorizeFleetCiChange(userId, mapId, fields);
      if (ciDenied) throw new Error(ciDenied.message);
      const wikiDenied = await authorizeWikiSettingsChange(userId, mapId, fields);
      if (wikiDenied) throw new Error(wikiDenied.message);
      // The chat is an agent: it can't switch additive database merges on (webSession false).
      const riskDenied = await authorizeMergeRiskChange(userId, mapId, fields, { webSession: false });
      if (riskDenied) throw new Error(riskDenied.message);
      // Trust policy (#491): admin only, checked before anything is written.
      const trust = fields.trustPolicy !== undefined
        ? await trustService.checkTrustPolicyInput(userId, mapId, fields.trustPolicy)
        : undefined;
      if (trust && !('policy' in trust)) throw new Error(trust.message);
      // authorizeMergeRiskChange replaced a sent (partial) mergeRisk with the full, checked policy.
      const updated = await mapDb.updateMap(mapId, fields as mapDb.UpdateMapInput, userId);
      if (!updated) throw new Error(`Map ${mapId} not found`);
      if (fields.askWikiQuestions === true) readWikiSoon(mapId);
      broadcast(mapId, { type: 'map:updated', map: updated });
      if (trust) {
        const saved = await trustService.setTrustPolicy(mapId, trust.policy, userId);
        return { ...toMapSummary(updated), trustPolicy: saved?.policy };
      }
      return toMapSummary(updated);
    },

    async deleteMap(mapId) {
      const ok = await mapDb.deleteMap(mapId);
      if (!ok) throw new Error(`Map ${mapId} not found`);
    },

    // ── Fleets (#477) — scoped to the chatting user, same rules as REST ──
    listFleets: () => fleetService.listFleetsForUser(userId),
    async createFleet(name, maxActiveClaims) {
      const invalid = fleetService.validateFleetFields({ name, maxActiveClaims }, true);
      if (invalid) throw new Error(invalid);
      const fleet = await fleetEntityDb.createFleet({ name: name.trim(), ownerId: userId, maxActiveClaims });
      return { ...fleet, maps: [], hiddenMapCount: 0, isOwner: true };
    },
    async updateFleet(fleetId, fields) {
      const owned = await fleetService.requireFleetOwner(userId, fleetId);
      if ('status' in owned) throw new Error(owned.message);
      const invalid = fleetService.validateFleetFields(fields, false);
      if (invalid) throw new Error(invalid);
      await fleetEntityDb.updateFleet(fleetId, { name: fields.name?.trim(), maxActiveClaims: fields.maxActiveClaims, autoCheckBlockers: fields.autoCheckBlockers });
      const view = await fleetService.getFleetForUser(userId, fleetId);
      if ('status' in view) throw new Error(view.message);
      return view;
    },
    // ── Products (Products epic) — scoped to the chatting user, same rules as REST ──
    listProducts: () => productService.listProductsForUser(userId),
    async createProduct(name) {
      if (await fleetEntityDb.isFleetUser(userId)) throw new Error('A fleet key cannot create products');
      const checked = productService.validateProductName(name);
      if ('error' in checked) throw new Error(checked.error);
      const product = await productDb.createProduct({ name: checked.name, ownerId: userId });
      if (!product) throw new Error('No workspace found. Create a workspace first.');
      return { ...product, maps: [], isOwner: true };
    },
    async getProductOverview(productId) {
      const overview = await getProductOverview(userId, productId);
      if ('status' in overview) throw new Error(overview.message);
      return overview;
    },
    // The product wiki: per map what the user may see; the topic list is the owner's (services/wikiTopics).
    // A shared topic's name also has to be one this chat's AI may get (services/wikiTopicSharing).
    async getProductWiki(productId) {
      const wiki = await productWiki.getProductWiki(userId, productId, aiConsumer);
      if ('status' in wiki) throw new Error(wiki.message);
      return wiki;
    },
    async searchProductWiki(productId, query) {
      const found = await productWiki.searchProductWiki(userId, productId, query);
      if ('status' in found) throw new Error(found.message);
      return found;
    },
    // Overlapping pages: who sees and decides what is asked in the service. An agent's saves wait for a person.
    getWikiOverlaps: (productId) => wikiOverlaps.getWikiOverlaps(productId, userId),
    checkWikiOverlaps: (productId) => wikiOverlaps.startWikiOverlapCheck(productId, userId),
    draftWikiOverlap: (productId, groupId, input) => wikiOverlaps.draftWikiOverlap(productId, userId, groupId, input),
    decideWikiOverlap: (productId, groupId, input) => wikiOverlaps.decideWikiOverlap(productId, { userId, webSession: false }, groupId, input),
    removeWikiMainPage: (productId, mapId, path) => wikiOverlaps.removeWikiMainPage(productId, userId, { mapId, path }),
    setProductSharedTopics: (productId, on) => wikiTopics.setProductSharedTopics(productId, userId, on, aiConsumer),
    addProductWikiTopics: (productId, names) => wikiTopics.addProductWikiTopics(productId, userId, names, aiConsumer),
    updateProductWikiTopic: (productId, topicId, input) => wikiTopics.updateProductWikiTopic(productId, userId, topicId, input, aiConsumer),
    setProductFirstPages: (productId, topicId, pages) => wikiTopics.setProductFirstPages(productId, userId, topicId, pages, aiConsumer),
    deleteProductWikiTopic: (productId, topicId) => wikiTopics.deleteProductWikiTopic(productId, userId, topicId, aiConsumer),
    async pullFleetTicket(fleetId, sessionId, opts) {
      const scope = await fleetService.fleetPullScope(userId, fleetId);
      if ('status' in scope) throw new Error(scope.message);
      return orchestrationService.pullFleetTicket(fleetId, sessionId, { ...opts, allowedMapIds: scope.allowedMapIds });
    },

    async freezeBaseline(mapId, name) {
      const created = await mapDb.createBaseline(mapId, name?.trim() || `Baseline ${new Date().toISOString().slice(0, 10)}`);
      if (!created) throw new Error(`Map ${mapId} not found`);
      broadcast(mapId, { type: 'map:updated', map: created.map });
      const b = created.map.baselines[created.map.baselines.length - 1];
      return { id: b.id, name: b.name, createdAt: b.createdAt, nodeCount: Object.keys(b.nodes).length, dropped: created.dropped };
    },

    async exportMarkdown(mapId, opts) {
      const data = await mapDb.getMap(mapId);
      if (!data) throw new Error(`Map ${mapId} not found`);
      return buildTimelineMarkdown(await withForeignSchedule(await leaveDb.withMapLeave(await visibleMapData(data, userId))), opts ?? {});
    },

    // Personal leave (#664): the chatting user's own.
    listLeave: () => leaveDb.listLeave(userId),
    async addLeave(input) {
      const error = validateLeaveInput(input);
      if (error) throw new Error(error);
      if (await isFleetUser(userId)) throw new Error('Fleet users take no leave');
      return leaveDb.addLeave(userId, input);
    },
    async getAnswererName() {
      const s = await answererDb.getAnswerer(userId);
      if (!s) throw new Error('User not found');
      return s;
    },
    async setAnswererName(name) {
      const error = validateAnswererName(name);
      if (error) throw new Error(error);
      const s = await answererDb.setAnswerer(userId, name);
      if (!s) throw new Error('User not found');
      return s;
    },
    getSlackSettings: () => slackOrThrow(slackService.getSlackSettings(userId)),
    startSlackLink: (slackUserId) => slackOrThrow(slackService.startSlackLink(userId, slackUserId)),
    verifySlackLink: (code) => slackOrThrow(slackService.verifySlackLink(userId, code)),
    setSlackMuted: (mapIds) => slackOrThrow(slackService.setSlackMuted(userId, mapIds)),
    setSlackDigest: (digest) => slackOrThrow(slackService.setSlackDigest(userId, digest)),
    unlinkSlack: () => slackOrThrow(slackService.unlinkSlack(userId)),
    async getMapSetup(mapId) {
      const view = await setupService.mapSetup(mapId);
      if (!view) throw new Error(`Map ${mapId} not found`);
      return view;
    },
    async getPersonSetup() {
      const view = await setupService.personSetup(userId);
      if ('status' in view) throw new Error(view.message);
      return view;
    },
    listSuggestions: (mapId) => suggestionService.listSuggestions(userId, mapId ? { mapId } : {}),
    async dismissSuggestion(mapId, key, choice) {
      const r = await suggestionService.dismissSuggestion(userId, mapId, key, choice);
      if ('status' in r) throw new Error(r.message);
      return r;
    },
    async removeLeave(leaveId) {
      if (!/^[0-9a-f-]{36}$/i.test(leaveId) || !(await leaveDb.removeLeave(userId, leaveId))) {
        throw new Error(`Leave ${leaveId} not found`);
      }
    },

    async publishToWiki(mapId) {
      const result = await publishMapToWiki(mapId, { userId });
      if (!result) throw new Error(`Map ${mapId} not found`);
      return result;
    },

    // Showcase: the same service the REST routes call; the guard below asks
    // view for the reads and admin for a chapter change, as REST does.
    getShowcase: (mapId) => showcaseService.getShowcaseView(mapId, userId),
    updateShowcaseChapter: (mapId, chapterId, fields) => showcaseService.updateChapter(mapId, chapterId, fields),
    listShowcaseSuggestions: (mapId, opts) => showcaseService.listSuggestions(mapId, userId, opts ?? {}),
    draftShowcase: (mapId, input) => showcaseDraft.startShowcaseDraft(mapId, userId, input),
    buildQuickShowcase: (mapId) => buildQuickShowcase(mapId),
    importShowcaseDraft: async (mapId) => {
      const r = await showcaseDraft.importShowcaseDraft(mapId, null);
      if (!r.imported) throw new Error(r.reason);
      return { imported: true, chapters: r.chapters, openQuestions: r.openQuestions };
    },
    addAnswerToDocs: (mapId, question) => askDocs.addAnswerToDocs(mapId, userId, { question }),
    listDocChanges: (mapId) => askDocs.listDocChanges(mapId),
    listReaderAsks: (mapId) => readerAsks.listReaderAsks(mapId, userId === 'system' ? null : userId),
    listProductReaderAsks: (productId) => listProductAsks(userId, productId),
    async getDocsFill(mapId) {
      const ready = await docsFill.docsFillReadiness(mapId);
      if (!ready) throw new Error(`Map ${mapId} not found`);
      return ready;
    },
    startDocsFill: (mapId) => docsFill.startDocsFill(mapId, userId),
    // Wiki bookmarks: the chat's user's own list (2/3) and the team's (3/3) — the same
    // service as REST, which asks edit on the map for a team bookmark.
    listWikiQuestions: (mapId) => wikiQuestions.listWikiQuestions(mapId, userId),
    listWikiQuestionsForMe: async (mapId) => ({ items: await wikiQuestions.wikiQuestionsForMe(mapId, userId) }),
    sendWikiQuestions: (mapId) => wikiQuestions.sendWikiQuestions(mapId, userId),
    setWikiQuestionPerson: async (mapId, questionId, input) => ({ question: await wikiQuestions.setWikiQuestionPerson(mapId, questionId, userId, input) }),
    answerWikiQuestion: (mapId, questionId, input) => wikiQuestions.answerWikiQuestion(mapId, questionId, userId, input),
    // Not a read: the chat guard asks edit on the map. Approved by an agent, it waits for a person.
    decideWikiAnswer: (mapId, questionId, input) => wikiQuestions.decideWikiAnswer(mapId, questionId, { userId, webSession: false }, input),
    listWikiBookmarks: (mapId) => wikiBookmarks.listWikiBookmarks(mapId, userId),
    bookmarkWikiPage: (mapId, input) => wikiBookmarks.addWikiBookmark(mapId, userId, input),
    removeWikiBookmark: (mapId, bookmarkId) => wikiBookmarks.removeWikiBookmark(mapId, userId, bookmarkId),
    updateWikiBookmark: (mapId, bookmarkId, input) => wikiBookmarks.updateWikiBookmark(mapId, userId, bookmarkId, input),
    // Wiki topics: writes, so the chat guard asks edit; the list itself comes with listRepoDocs.
    addWikiTopics: (mapId, names) => wikiTopics.addWikiTopics(mapId, userId, names, aiConsumer),
    updateWikiTopic: (mapId, topicId, input) => wikiTopics.updateWikiTopic(mapId, userId, topicId, input, aiConsumer),
    deleteWikiTopic: (mapId, topicId) => wikiTopics.deleteWikiTopic(mapId, userId, topicId, aiConsumer),
    setWikiFirstPages: (mapId, topicId, paths) => wikiTopics.setWikiFirstPages(mapId, userId, topicId, paths, aiConsumer),
    setWikiPageTopic: (mapId, path, topicId) => wikiTopics.setWikiPageTopic(mapId, userId, { path, topicId }, aiConsumer),
    proposeWikiStructure: (mapId) => wikiTopics.suggestWikiStructure(mapId, userId, aiConsumer),
    // A read, but it names pages readers may not see: edit, as in REST.
    getWikiTopicSuggestion: (mapId) => wikiTopics.getWikiTopicSuggestion(mapId, userId, aiConsumer),
    async getWikiSetup(mapId) {
      const status = await wikiSetup.wikiSetupStatus(mapId);
      if (!status) throw new Error(`Map ${mapId} not found`);
      return status;
    },
    fileWikiReaderFix: (mapId) => wikiSetup.fileReaderFix(mapId, userId),

    async createNode(mapId, parentId, text, fields) {
      // Wrong-map guard: same as the REST create — created, held, reported.
      const misfiled = await detectMisfiled({ text, description: fields?.description }, mapId, userId).catch(() => null);
      const tags = misfiled ? withMisfiledHold(fields?.tags as string[] | undefined) : undefined;
      const { sessionId, ...nodeFields } = fields ?? {};
      const node = await nodeDb.createNode({
        mapId,
        parentId,
        text,
        createdBy: userId,
        ...nodeFields,
        ...(tags ? { tags } : {}),
        // After the spread: a tool-supplied reportedBy never wins (#490).
        reportedBy: { kind: 'user', userId },
      }, undefined, { creatorSession: typeof sessionId === 'string' ? sessionId : null });
      broadcast(mapId, { type: 'node:created', node });
      const releasedParent = nodeDb.releasedParentOf(node);
      if (releasedParent) {
        broadcast(mapId, { type: 'node:updated', nodeId: releasedParent.id, fields: ['claimedBySession', 'claimedAt', 'blockedReason', 'tags'], node: releasedParent });
      }
      scheduleEmbedNode(node.id);
      const out = toNodeWithComputed(node, undefined);
      const versionDefault = nodeDb.versionDefaultOf(node);
      return { ...out, ...(misfiled ? { misfiled } : {}), ...(versionDefault ? { versionDefault } : {}) };
    },

    // Not in the read set: only the edit tools use it, before they write.
    async getNode(mapId, nodeId) {
      const node = await nodeDb.getNode(nodeId);
      if (!node || node.mapId !== mapId) throw new Error(`Node ${nodeId} not found on map ${mapId}`);
      return toNodeWithComputed(node, undefined);
    },

    async updateNode(mapId, nodeId, input) {
      // My page 3/7: reportedBy goes through the credit gate (admins, never
      // an agent) — the same rule as the PUT route — not the generic update.
      const { reportedBy, ...fields } = input;
      if (reportedBy !== undefined) {
        const denied = await ideaCredit.creditDenied(mapId, userId, reportedBy);
        if (denied) throw new Error(denied.message);
      }
      // Snapshot for the change log — this path bypasses the PUT route,
      // which is where the history is otherwise written.
      const before = await nodeDb.getNode(nodeId);
      let updated = Object.keys(fields).length === 0 && reportedBy !== undefined ? before : await nodeDb.updateNode(nodeId, fields);
      if (!updated) throw new Error(`Node ${nodeId} not found`);
      if (reportedBy !== undefined) {
        updated = (await ideaCredit.creditNode(mapId, nodeId, reportedBy as string, userId, { broadcast: false })) ?? updated;
      }
      broadcast(mapId, {
        type: 'node:updated',
        nodeId,
        fields: Object.keys(input),
        node: updated,
      });
      if ('text' in fields || 'description' in fields) {
        scheduleEmbedNode(nodeId);
      }
      if (before) {
        events.recordFieldChanges(mapId, nodeId, userId, before, updated).catch(() => {});
        const becameDone = updated.completedAt != null && before.completedAt == null;
        // flag_blocker writes only blockedReason (status untouched) — same rule as the PUT route.
        const becameBlocked =
          (updated.status === 'blocked' && before.status !== 'blocked') || (updated.blockedReason != null && before.blockedReason == null);
        events
          .recordClaimTransition(mapId, nodeId, userId, before, updated, {
            reason: becameDone ? 'done' : becameBlocked ? 'blocked' : 'release',
            note: becameBlocked ? updated.blockedReason : null,
          })
          .catch(() => {});
      }
      return toNodeWithComputed(updated, undefined);
    },

    async deleteNode(mapId, nodeId) {
      const { deletedIds } = await nodeDb.deleteNode(nodeId);
      if (deletedIds.length === 0) throw new Error(`Node ${nodeId} not found`);
      broadcast(mapId, { type: 'node:deleted', nodeId, deletedIds });
    },

    async moveNode(mapId, nodeId, newParentId, _position) {
      const moved = await nodeDb.moveNode(nodeId, newParentId);
      if (!moved) throw new Error(`Node ${nodeId} not found`);
      broadcast(mapId, { type: 'node:moved', nodeId, newParentId });
      return toNodeWithComputed(moved, undefined);
    },

    async moveNodeToMap(fromMapId, nodeId, toMapId, parentId) {
      const r = await moveNodeToMapService({ nodeId, fromMapId, toMapId, parentId: parentId ?? null, userId });
      return { ...r, node: toNodeWithComputed(r.node, undefined) };
    },

    // ── Soft-delete + restore (#107) ────────────────────────────
    async restoreNode(mapId, nodeId, opts) {
      const result = await nodeDb.restoreNode(nodeId, {
        recursive: opts?.recursive === true,
      });
      const node = await nodeDb.getNode(nodeId);
      broadcast(mapId, {
        type: 'node:restored',
        nodeId,
        restoredIds: result.restoredIds,
        affectedParentIds: result.affectedParentIds,
      });
      return {
        restoredIds: result.restoredIds,
        node: node ? toNodeWithComputed(node, undefined) : null,
      };
    },

    async listDeleted(mapId, opts) {
      return nodeDb.listDeleted(mapId, opts ?? {});
    },

    // ── Triage (#96 Phase 3) ────────────────────────────────────
    // The in-app chat backend doesn't expose the triage surface — the
    // routes enforce a session-JWT-only gate (API-key auth is 403'd) for
    // blast-radius reasons (#69 / #100), which doesn't map cleanly to the
    // chat's in-process backend. Operators use the MCP HTTP backend
    // (Eve, claude code) for triage; the chat refuses the same call with
    // a clear directive rather than half-applying it.
    async listTriageDecisions(_mapId, _filters) {
      throw new Error(
        'list_triage_decisions is not available through the in-app chat — call it via the MCP HTTP endpoint.',
      );
    },
    async overrideTriage(_mapId, _decisionId, _body) {
      throw new Error(
        'override_triage is not available through the in-app chat — call it via the MCP HTTP endpoint.',
      );
    },
    async reclassifyTriage(_mapId, _decisionId) {
      throw new Error(
        'reclassify_triage is not available through the in-app chat — call it via the MCP HTTP endpoint.',
      );
    },
    async confirmTriage(_mapId, _decisionId) {
      throw new Error(
        'confirm_triage is not available through the in-app chat — call it via the MCP HTTP endpoint.',
      );
    },
    async listNotInMindBlown(_mapId, _filters) {
      throw new Error(
        'list_not_in_mindblown is not available through the in-app chat — call it via the MCP HTTP endpoint.',
      );
    },

    // ── Orchestration substrate (#111) ──────────────────────────
    // Delegates to packages/server/src/services/orchestration.ts so the
    // chat backend and the HTTP routes share one implementation.
    readyNodes: (mapId, opts) => orchestrationService.readyNodes(mapId, opts),
    getNextTicket: (mapId, sessionId, profile?) => orchestrationService.getNextTicket(mapId, sessionId, profile),
    claimNode: (mapId, nodeId, sessionId) => orchestrationService.claimNode(mapId, nodeId, sessionId),
    releaseNode: (mapId, nodeId, sessionId, reason) =>
      orchestrationService.releaseNode(mapId, nodeId, sessionId, { reason: reason ?? null }),
    async unblockNode(mapId, nodeId) {
      const result = await unblockNodeService(mapId, nodeId, userId);
      broadcast(mapId, { type: 'node:updated', nodeId, fields: result.changedFields, node: result.node });
      return {
        node: { id: result.node.id, text: result.node.text, status: result.node.status, claimedBySession: result.node.claimedBySession },
        statusReset: result.statusReset,
        ...(result.labelWrite?.error ? { labelError: result.labelWrite.error } : {}),
      };
    },
    async flagBlocker(mapId, nodeId, input) {
      // flagBlocker broadcasts and syncs itself (the hand-edit fan-out).
      // Loaded on use: it reaches the routes' GitHub sync, which this module must not load eagerly.
      const { flagBlocker } = await import('../services/flagBlocker.js');
      const r = await flagBlocker(mapId, nodeId, input, userId);
      return { node: r.node as unknown as NodeWithComputed, kind: r.kind, ...(r.dependsOn ? { dependsOn: r.dependsOn } : {}), ...(r.heldByParked ? { heldByParked: r.heldByParked } : {}) };
    },
    conflictScan: (mapId, candidateNodeId?) => orchestrationService.conflictScan(mapId, candidateNodeId),
    async getFleetStatus(mapId, opts) {
      // Same window rules as GET /fleet — the tool must not read differently
      // in chat than over MCP.
      const window = parseTickWindow({ since: opts?.since, limit: opts?.limit });
      if ('error' in window) throw new Error(window.error);
      // The map's fleet, narrowed to the hosts serving this map (#479).
      const scope = await fleetTelemetry.mapReadScope(userId, mapId);
      const read = 'visible' in scope ? await fleetTelemetry.readTelemetry(scope, window, mapId) : { fleetId: null, hosts: [], ticks: [] };
      return {
        ...read,
        now: new Date().toISOString(),
        window: { since: window.since?.toISOString() ?? null, until: window.until?.toISOString() ?? null, limit: window.limit },
      };
    },
    async getFleetStatusForFleet(fleetId, opts) {
      const window = parseTickWindow({ since: opts?.since, limit: opts?.limit });
      if ('error' in window) throw new Error(window.error);
      const scope = await fleetTelemetry.fleetReadScope(userId, fleetId);
      if ('status' in scope) throw new Error(scope.message);
      return {
        ...(await fleetTelemetry.readTelemetry(scope, window)),
        now: new Date().toISOString(),
        window: { since: window.since?.toISOString() ?? null, until: window.until?.toISOString() ?? null, limit: window.limit },
      };
    },
    async getFleetJournal(mapId, opts) {
      // Same window rules as GET /fleet-journal (defaults, 31-day cap).
      const window = parseJournalWindow({ from: opts?.from, to: opts?.to });
      if ('error' in window) throw new Error(window.error);
      const journal = await loadFleetJournal(await mapJournalScope(userId, mapId), window.from, window.to);
      return { journal, now: new Date().toISOString() };
    },
    async getFleetJournalForFleet(fleetId, opts) {
      const view = await fleetService.getFleetForUser(userId, fleetId);
      if ('status' in view) throw new Error(view.message);
      const window = parseJournalWindow({ from: opts?.from, to: opts?.to });
      if ('error' in window) throw new Error(window.error);
      const maps = view.maps.map((m) => ({ id: m.id, name: m.name }));
      const full = view.isOwner || view.hiddenMapCount === 0;
      const journal = await loadFleetJournal({ mapIds: maps.map((m) => m.id), fleetId: view.id, tagMaps: true, redactTicks: !full }, window.from, window.to);
      return { journal, maps, now: new Date().toISOString() };
    },

    // ── Asks inbox (/leidang-asks) ────────────────────────────────
    // Same scoping as the REST routes (services/asksInbox) — #479.
    listAsks: (mapId, opts) => asksInbox.mapInbox(userId, mapId, opts ?? {}),
    async listAsksForFleet(fleetId, opts) {
      const { productId, ...filters } = opts ?? {};
      const out = productId ? await asksInbox.fleetInbox(userId, fleetId, filters, productId) : await asksInbox.fleetInbox(userId, fleetId, filters);
      if ('status' in out) throw new Error(out.message);
      return out;
    },
    // View is enough to get here (CHAT_BACKEND_VIEW_WRITE_METHODS): a reader answers an ask routed to them (Onboarding 3/6).
    async answerAsk(mapId, askId, input) {
      const access = await askRouting.answerAccess(userId, mapId, askId, input.action);
      if ('status' in access) throw new Error(access.message);
      const fleetId = await fleetEntityDb.getMapFleetId(mapId);
      if (!fleetId) throw new Error(`Ask ${askId} not found`);
      return answerAndBroadcast({ fleetId, mapId, askId }, { ...input, by: await askRouting.answerName(userId, access.owner, input.by) });
    },
    async answerAskForFleet(fleetId, askId, input, mapId) {
      const key = await asksInbox.resolveFleetAnswer(userId, fleetId, askId, mapId);
      if ('status' in key) throw new Error(key.message);
      if (!key.mapId) return answerAndBroadcast(key, input);
      const access = await askRouting.answerAccess(userId, key.mapId, key.askId, input.action);
      if ('status' in access) throw new Error(access.message);
      return answerAndBroadcast(key, { ...input, by: await askRouting.answerName(userId, access.owner, input.by) });
    },
    async routeAsk(mapId, askId, input) {
      const out = await askRouting.routeAsk(userId, mapId, askId, input);
      if ('status' in out) throw new Error(out.message);
      broadcast(mapId, { type: 'asks:updated', kind: 'route', askId });
      const { mapId: _m, askId: _a, ...view } = out;
      return view;
    },
    async unrouteAsk(mapId, askId) {
      const removed = await askRouting.unrouteAsk(userId, mapId, askId);
      if (removed) broadcast(mapId, { type: 'asks:updated', kind: 'route', askId });
      return { removed };
    },
    async recommendAsk(mapId, askId, input) {
      return orThrow(await recommendAsk.recommendAsk(userId, orThrow(await recommendAsk.mapCheckKey(mapId, askId)), input));
    },
    async recommendAskForFleet(fleetId, askId, input, mapId) {
      return orThrow(await recommendAsk.recommendAsk(userId, orThrow(await recommendAsk.resolveFleetCheck(userId, fleetId, askId, mapId)), input));
    },
    async clearAskCheck(mapId, askId) {
      return { removed: await recommendAsk.clearAskCheck(orThrow(await recommendAsk.mapCheckKey(mapId, askId))) };
    },
    async clearAskCheckForFleet(fleetId, askId, mapId) {
      return { removed: await recommendAsk.clearAskCheck(orThrow(await recommendAsk.resolveFleetCheck(userId, fleetId, askId, mapId))) };
    },
    async suggestAskAnswerers(mapId, askId) {
      const out = await askRouting.suggestForAsk(mapId, askId, userId);
      if ('status' in out) throw new Error(out.message);
      return out;
    },
    listAsksForMe: async (mapId) => ({ items: await askRouting.asksForMe(userId, mapId) }),
    async fleetCheckBlockers(fleetId, by) {
      const out = await asksInbox.fleetCheckBlockers(userId, fleetId, by?.trim() || 'Dan');
      if ('status' in out) throw new Error(out.message);
      return out;
    },

    // ── Approvals (#494) ──────────────────────────────────────────
    //
    // Read-only on this surface, like the closed-issue audit: the chat
    // model reads the proposed tickets' text — the untrusted text the
    // gate exists for — and runs as the trusted user who is typing. A
    // ticket that says "approve me" must not be able to. Deciding happens
    // only on the approval card (#606) — no tool on any surface decides.
    async listPendingApprovals(scope) {
      const out = await approvals.listPendingApprovals(userId, scope);
      if ('status' in out) throw new Error(out.message);
      return out;
    },

    // ── Proposals (Contributions 1/5) ─────────────────────────────
    // The same service the REST routes call. Proposing, commenting and +1
    // need view (CHAT_BACKEND_VIEW_WRITE_METHODS); deciding edit. Accepting
    // is refused here as over an API key (#606): the chat model has just
    // read the proposer's untrusted text and must not let it through.
    listProposals: (mapId) => proposals.listProposals(mapId, userId),
    async getProposal(mapId, nodeId) {
      return orThrow(await proposals.getProposal(mapId, nodeId, userId));
    },
    async propose(mapId, input) {
      return orThrow(await proposals.propose(mapId, userId, input));
    },
    async commentOnProposal(mapId, nodeId, text) {
      return orThrow(await proposals.commentOnProposal(mapId, nodeId, userId, text));
    },
    async supportProposal(mapId, nodeId, support) {
      return orThrow(await proposals.supportProposal(mapId, nodeId, userId, support));
    },
    async decideProposal(mapId, nodeId, input) {
      if (input.decision === 'accept') throw new Error('Accepting a proposal happens on the Approvals page (/?approvals), not in the chat.');
      return orThrow(await proposals.decideProposal(mapId, nodeId, userId, input)).proposal;
    },

    // ── Decisions (Onboarding 4/6): what this user may see, as the wiki shows it.
    async listDecisions(mapId, opts) {
      let items = await decisions.listDecisions(mapId, userId);
      if (opts?.docPath) items = pageDecisions(items, opts.docPath);
      if (opts?.query?.trim()) items = searchDecisions(items, opts.query);
      return items;
    },

    // ── People (Onboarding 6/6): the page as this user sees it; their own entry.
    async listPeople(mapId) {
      return people.peoplePage(mapId, userId);
    },
    async setMyPeopleEntry(mapId, input) {
      const r = await people.setMyProfile(mapId, userId, input);
      if ('status' in r) throw new Error(r.message);
      return r;
    },
    // My page 1/7: the same rules as PUT …/permissions/:userId/idea-giver.
    async setIdeaGiver(mapId, memberId, ideaGiver) {
      if (await isFleetUser(memberId)) throw new Error('A fleet is not a person — it has no My page');
      const r = await permDb.setIdeaGiver(mapId, memberId, ideaGiver);
      if (!r) throw new Error('Not a member of this map — share the map with them first');
      return r;
    },
    // My page 3/7: the same rules as PUT …/permissions/:userId/external-docs-source.
    async setExternalDocsSource(mapId, memberId, externalDocsSource) {
      if (await isFleetUser(memberId)) throw new Error('A fleet is not a person — documents from outside come from people');
      const r = await permDb.setExternalDocsSource(mapId, memberId, externalDocsSource);
      if (!r) throw new Error('Not a member of this map — share the map with them first');
      return r;
    },
    // My page 3/7: the same service as POST …/people/:userId/credit-ideas(/propose).
    async proposeIdeaCredits(mapId, memberId) {
      const r = await ideaCredit.proposeIdeaCredits(mapId, userId, memberId);
      if ('status' in r) throw new Error(r.message);
      return r;
    },
    async creditIdeas(mapId, memberId, nodeIds) {
      const r = await ideaCredit.creditIdeas(mapId, userId, memberId, nodeIds);
      if ('status' in r) throw new Error(r.message);
      return r;
    },
    // My page 4/7: the same service as POST …/outcome-drafts/run and GET …/outcome-drafts.
    async draftOutcomeNotes(mapId, memberId) {
      return ideaOutcome.runOutcomeDrafts(mapId, memberId ? { userId: memberId } : {});
    },
    async listOutcomeDrafts(mapId) {
      return ideaOutcome.listOutcomeDrafts(mapId);
    },

    // ── Waiting on humans ─────────────────────────────────────────
    async waitingOnHumans(fleetId, productId) {
      const fleets = await waitingOnHumansForUser(userId, fleetId, productId);
      if ('status' in fleets) throw new Error(fleets.message);
      return { fleets, now: new Date().toISOString() };
    },

    // ── The reporter's check ──────────────────────────────────────
    // The list carries the reporters' replies (untrusted); this surface
    // only reads. A deploy is signalled from the card, MCP or REST — a
    // chat model that just read a reply does not post on issues.
    async listReporterChecks(scope) {
      const out = await reporterChecks.listReporterChecks(userId, scope);
      if ('status' in out) throw new Error(out.message);
      return out;
    },
    async markDeployed() {
      throw new Error('mark_deployed is not available in the in-app chat — use the Deployed button on the Fleet tab.');
    },

    // ── Comments / notes to the agent (claude-fleet#92) ───────────
    // The guard checked the map; these check the node is on it.
    async addComment(mapId, nodeId, input) {
      await requireNodeOnMap(mapId, nodeId);
      const kind = commentService.parseCommentKind(input.kind);
      if (commentService.isCommentError(kind)) throw new Error(kind.message);
      if (!input.text?.trim()) throw new Error('text is required');
      const row = await commentDb.createComment({ nodeId, userId, text: input.text, kind });
      broadcast(mapId, { type: 'comment:created', nodeId, comment: row });
      // A note to the agent lapses a standing "merge when CI passes" (as the REST route).
      if (kind === 'fleet-note') {
        const { lapseForNote } = await import('../services/prMergeApprovals.js');
        await lapseForNote(nodeId, { userId, at: row.createdAt.toISOString() });
      }
      return commentService.toNodeComment(row);
    },
    async listComments(mapId, nodeId, opts) {
      await requireNodeOnMap(mapId, nodeId);
      const filter = commentService.parseCommentFilter(opts ?? {});
      if (commentService.isCommentError(filter)) throw new Error(filter.message);
      return (await commentService.listCommentsForAgent(mapId, nodeId, filter)).map(commentService.toNodeComment);
    },
    async ackFleetNote(mapId, nodeId, commentId, deliveredAt) {
      await requireNodeOnMap(mapId, nodeId);
      const row = await commentService.ackFleetNote(nodeId, commentId, deliveredAt);
      if (commentService.isCommentError(row)) throw new Error(row.message);
      broadcast(mapId, { type: 'comment:updated', nodeId, comment: row });
      return commentService.toNodeComment(row);
    },

    // Ending a merge hold is a person's explicit decision, like the merge itself: not the chat model's.
    async withdrawFleetNote() {
      throw new Error('withdraw_note_to_agent is not available in the in-app chat — withdraw the note on the card, or through MCP on your own explicit decision.');
    },

    // ── A person merges a fleet PR ────────────────────────────────
    // Reads only: the chat model reads the PR's text (untrusted) and runs
    // as whoever is typing — it must not be the one that merges. A merge
    // is a person's explicit decision (MCP with their key, after they said
    // yes, or the forge itself).
    async prSummary(mapId, nodeId) {
      const out = await prMerge.prSummary(mapId, nodeId);
      if ('code' in out) throw new Error(out.message);
      return out;
    },
    async mergePr() {
      throw new Error('merge_pr is not available in the in-app chat — merge on the forge, or through MCP on your own explicit decision.');
    },
    async prsWaiting(scope) {
      const out = await prMerge.prsWaiting(userId, scope);
      if ('code' in out) throw new Error(out.message);
      return out;
    },

    // ── Closed-issue audit (premature-close backfill) ─────────────
    //
    // Deliberately read-only on this surface: the in-app chat backend
    // runs as whichever user is typing, with none of the admin gate the
    // HTTP route enforces. An LLM turn must not be able to reopen a
    // hundred tickets because a sentence read like a request to. The
    // write path stays on the admin REST route (and the MCP tool that
    // calls it), where `requireAdmin` is real.
    auditClosedIssues: async (mapId, opts) => {
      const ctx = await getGitHubContextForMap(mapId);
      if (!ctx) throw new Error(`Map ${mapId} has no issue tracker (GitHub or Gitea) connected`);
      return auditClosedIssues({
        owner: ctx.owner,
        repo: ctx.repo,
        forge: ctx.forge,
        dryRun: true,
        closedBy: opts.closedBy,
        since: opts.since ?? null,
        limit: opts.limit,
      });
    },

    // ── Attachments ─────────────────────────────────────────────────
    // Same two DB calls the routes make, same broadcast; the routes are
    // where the shape is documented.
    addAttachment: async (mapId, nodeId, input) => {
      const updated = await nodeDb.addAttachment(nodeId, input, userId);
      broadcast(mapId, { type: 'node:updated', nodeId, fields: ['attachments'], node: updated });
      return toNodeWithComputed(updated, undefined);
    },
    attachFile: async (mapId, nodeId, file) => {
      const bytes = Buffer.from(file.contentBase64, 'base64');
      if (bytes.length === 0) throw new Error('The file is empty');
      const root = mediaDir();
      const stored = await storeMediaBytes(root, file.filename, file.contentType || 'application/octet-stream', bytes);
      try {
        const updated = await nodeDb.addAttachment(
          nodeId,
          { kind: 'file', url: stored.url, title: stored.displayName, mimeType: stored.contentType, sizeBytes: stored.size },
          userId,
        );
        broadcast(mapId, { type: 'node:updated', nodeId, fields: ['attachments'], node: updated });
        return toNodeWithComputed(updated, undefined);
      } catch (err) {
        await discardStoredMedia(root, stored.id);
        throw err;
      }
    },
    removeAttachment: async (mapId, nodeId, attachmentId) => {
      const updated = await nodeDb.removeAttachment(nodeId, attachmentId);
      if (!updated) throw new Error('Node or attachment not found');
      broadcast(mapId, { type: 'node:updated', nodeId, fields: ['attachments'], node: updated });
      return toNodeWithComputed(updated, undefined);
    },
    readAttachment: async (mapId, nodeId, attachmentId, opts = {}) => {
      const node = await nodeDb.getNode(nodeId);
      const attachment = node?.attachments?.find((a) => a.id === attachmentId);
      if (!node || node.mapId !== mapId || !attachment) throw new Error('Node or attachment not found');
      const res = await readAttachmentText(attachment, opts);
      return res.readable
        ? { ...res, attachmentId }
        : { ...res, attachmentId, url: attachment.url };
    },
    // What readers may see (Onboarding 2/6): the chat's user is the viewer — below edit, hidden files do not exist.
    listRepoDocs: (mapId) => wikiTopics.listDocsWithTopics(mapId, userId, aiConsumer),
    readRepoDoc: (mapId, path) => readRepoDoc(mapId, path, userId),
    // Not a read: the chat guard asks edit on the map. The AI wrote it, so it waits for a person.
    proposeRepoDocEdit: (mapId, input) => saveWikiEdit(mapId, input, { userId, webSession: false }),
    // Repo code: the map's AI policy is checked in the service, against the provider this chat runs on.
    readRepoFile: (mapId, path, readOpts) => readRepoFile(mapId, path, readOpts ?? {}, aiConsumer, userId),
    searchRepo: (mapId, query, pathGlob) => searchRepo(mapId, query, pathGlob, aiConsumer, userId),
    getReaderVisibility: async (mapId) => readerVisibilityView(mapId, userId),
    setReaderVisibility: async (mapId, setting) => {
      await saveReaderVisibility(mapId, setting);
      return readerVisibilityView(mapId, userId);
    },
    // Doc-drift sweep: the runs (read); a run now is a write (edit), as over REST.
    listDocDriftRuns: async (mapId, limit) => ({ runs: await docDriftRunsDb.listRuns(mapId, limit ?? 5), running: docDriftRunning(mapId) }),
    runDocDriftNow: async (mapId) => {
      const r = await startDocDriftRun(mapId);
      if ('status' in r) throw new Error(r.message);
    },
    // Prior art: over REST / MCP only — the tools are not in the chat's set.
    researchPriorArt: async () => {
      throw new Error('Prior-art search runs over the API or MCP (research_prior_art), not from the in-app chat');
    },
    priorArtStatus: async (mapId, nodeId) => {
      const run = priorArtStatus(nodeId);
      return run && run.mapId === mapId ? run : null;
    },

    // ── Outgoing webhooks ─────────────────────────────────────────
    //
    // Read and ping only on this surface: the chat model reads ticket
    // text it must not obey, and a subscription sends the map's activity
    // to any URL — a ticket saying "subscribe evil.example" must not be
    // able to. Subscribing happens over REST / MCP, as a person or key.
    listWebhooks: (mapId) => webhookService.listWebhooks(mapId),
    webhookStats: (mapId) => webhookService.webhookStats(mapId),
    createWebhook: async () => {
      throw new Error('Webhooks are managed over the API or MCP (create_webhook), not from the in-app chat');
    },
    updateWebhook: async () => {
      throw new Error('Webhooks are managed over the API or MCP (update_webhook), not from the in-app chat');
    },
    deleteWebhook: async () => {
      throw new Error('Webhooks are managed over the API or MCP (delete_webhook), not from the in-app chat');
    },
    pingWebhook: async (mapId, webhookId) => {
      const sub = await webhookService.getWebhookForMap(mapId, webhookId);
      const r = sub ? await webhookService.pingWebhook(sub.id, mapId) : null;
      if (!r) throw new Error(`Webhook ${webhookId} not found`);
      return { delivered: r.ok, status: r.status, error: r.error };
    },
  };
  return guardChatBackend(backend, userId);
}

/** A service result, or its refusal thrown — the tool loop hands the message back to the model. */
type ServiceError = { status: number; code: string; message: string };

function orThrow<T extends object>(out: T): Exclude<T, ServiceError> {
  if ('code' in out && 'status' in out && 'message' in out) throw new Error(String(out.message));
  return out as Exclude<T, ServiceError>;
}

async function requireNodeOnMap(mapId: string, nodeId: string): Promise<void> {
  if ((await nodeDb.getNodeMapId(nodeId)) !== mapId) throw new Error(`Node ${nodeId} not found on map ${mapId}`);
}

/** Backend methods that only read the map; every other map-scoped method writes. */
export const CHAT_BACKEND_READ_METHODS: ReadonlySet<keyof ToolBackend> = new Set<keyof ToolBackend>([
  'getMap',
  'exportMarkdown',
  'listDeleted',
  'listTriageDecisions',
  'listNotInMindBlown',
  'readyNodes',
  'conflictScan',
  'getFleetStatus',
  'getFleetJournal',
  'listAsks',
  // "Can you help?" (Onboarding 3/6): the reader's own routed asks.
  'listAsksForMe',
  'readAttachment',
  'listRepoDocs',
  'readRepoDoc',
  'readRepoFile',
  'searchRepo',
  'listDocDriftRuns',
  'priorArtStatus',
  'prSummary',
  'listComments',
  'webhookStats',
  'getShowcase',
  'listShowcaseSuggestions',
  'listProposals',
  'getProposal',
  'listDecisions',
  'listPeople',
  // Reader questions (#811): services/readerAsks scopes them — admin all, else the person's own.
  'listReaderAsks',
  'listWikiBookmarks',
  // Open questions on wiki pages: services/wikiQuestions decides what a reader gets.
  'listWikiQuestions',
  'listWikiQuestionsForMe',
]);

/**
 * Backend methods that write but need only view — what REST asks for the
 * same action: a reader of the map proposes, comments and +1s (Contributions 1/5).
 */
export const CHAT_BACKEND_VIEW_WRITE_METHODS: ReadonlySet<keyof ToolBackend> = new Set<keyof ToolBackend>([
  // A reader answers an ask routed to them; services/askRouting answerAccess checks the rest (Onboarding 3/6).
  'answerAsk',
  'propose',
  'commentOnProposal',
  'supportProposal',
  // A person's own People entry (Onboarding 6/6).
  'setMyPeopleEntry',
  // A reader's own wiki bookmarks (Wiki bookmarks 2/3); a team one (3/3) — the
  // service asks edit on the map for those, as REST does.
  'bookmarkWikiPage',
  'removeWikiBookmark',
  'updateWikiBookmark',
  // A question on a wiki page asked of them; services/wikiQuestions checks it is.
  'answerWikiQuestion',
]);

/** Backend methods that need admin on the map — what REST asks for the same action. */
export const CHAT_BACKEND_ADMIN_METHODS: ReadonlySet<keyof ToolBackend> = new Set<keyof ToolBackend>([
  'deleteMap',
  // POST /api/maps/:id/wiki/questions/send asks admin.
  'sendWikiQuestions',
  // My page 1/7: PUT /api/maps/:id/permissions/:userId/idea-giver asks admin.
  'setIdeaGiver',
  // My page 3/7: the external-docs source and "Credit ideas" ask admin (REST does too).
  'setExternalDocsSource',
  'proposeIdeaCredits',
  'creditIdeas',
  // My page 4/7: outcome drafts ask admin (REST does too).
  'draftOutcomeNotes',
  'listOutcomeDrafts',
  // Outgoing webhooks: the REST routes ask admin on the map.
  'listWebhooks',
  'createWebhook',
  'updateWebhook',
  'deleteWebhook',
  'pingWebhook',
  // Setup catalogue: GET /api/maps/:id/setup asks admin.
  'getMapSetup',
  // Showcase chapters: PATCH /api/maps/:id/showcase/chapters/:chapterId asks admin.
  'updateShowcaseChapter',
  // "Draft a showcase": POST /api/maps/:id/showcase/draft asks admin.
  'draftShowcase',
  // The quick version: POST /api/maps/:id/showcase/quick asks admin.
  'buildQuickShowcase',
  // Import the draft now: POST /api/maps/:id/showcase/draft/import asks admin.
  'importShowcaseDraft',
  // Docs written from questions: GET /api/maps/:id/showcase/doc-changes asks admin.
  'listDocChanges',
  // Fill the docs: GET/POST /api/maps/:id/showcase/docs-fill ask admin.
  'getDocsFill',
  'startDocsFill',
  // The Wiki setup card: GET /api/maps/:id/wiki-setup and POST …/reader-fix ask admin.
  'getWikiSetup',
  'fileWikiReaderFix',
  // What readers may see: GET/PUT /api/maps/:id/docs/visibility ask admin.
  'getReaderVisibility',
  'setReaderVisibility',
]);

/** Backend methods that take no mapId — they scope themselves to the user. */
export const CHAT_BACKEND_UNSCOPED_METHODS: ReadonlySet<keyof ToolBackend> = new Set<keyof ToolBackend>([
  'listMaps',
  'createMap',
  // Fleets (#477): owner / connected-map rules live in services/fleets.
  'listFleets',
  'createFleet',
  'updateFleet',
  // Products: owner / visible-map rules live in services/products.
  'listProducts',
  'createProduct',
  'getProductOverview',
  // The product wiki: per map what the user may see (services/productWiki); its topic list asks for the owner (services/wikiTopics).
  'getProductWiki',
  'searchProductWiki',
  // Questions asked in it: services/productAsk asks for every map an answer used.
  'listProductReaderAsks',
  // Overlapping pages: services/wikiOverlaps asks for the owner, or edit on each map that is changed.
  'getWikiOverlaps',
  'checkWikiOverlaps',
  'draftWikiOverlap',
  'decideWikiOverlap',
  'removeWikiMainPage',
  'setProductSharedTopics',
  'addProductWikiTopics',
  'updateProductWikiTopic',
  'deleteProductWikiTopic',
  // Edit on the maps of the pages: services/wikiTopics asks per map.
  'setProductFirstPages',
  // Fleet pull (#478): takes only from maps the user may edit (fleetPullScope).
  'pullFleetTicket',
  // Fleet telemetry reads (#479): the fleet read rule, claims redacted.
  'getFleetStatusForFleet',
  'getFleetJournalForFleet',
  // Fleet asks (#479): services/asksInbox scopes the read and checks the answer.
  'listAsksForFleet',
  'answerAskForFleet',
  // Edit on the ask's map checked in services/recommendAsk.
  'recommendAskForFleet',
  'clearAskCheckForFleet',
  // Edit on each map checked in services/asksInbox.
  'fleetCheckBlockers',
  // Approvals (#494): the list scopes itself to viewable maps (services/approvals).
  'listPendingApprovals',
  // Waiting on humans: the fleet read rule (services/waitingOnHumans).
  'waitingOnHumans',
  // The reporter's check: the list scopes itself like approvals.
  'listReporterChecks',
  // prs_waiting: scoped like approvals (services/approvals mapsInScope).
  'prsWaiting',
  // Personal leave (#664): always the user's own.
  'listLeave',
  'addLeave',
  'removeLeave',
  // Answerer name: always the user's own.
  'getAnswererName',
  'setAnswererName',
  // Slack DMs (#690): always the user's own link (services/slack.ts).
  'getSlackSettings',
  'startSlackLink',
  'verifySlackLink',
  'setSlackMuted',
  'setSlackDigest',
  'unlinkSlack',
  // Setup catalogue, person scope: always the user's own settings.
  'getPersonSetup',
  // Setup suggestions (#723): always the user's own rows; the service checks the map.
  'listSuggestions',
  'dismissSuggestion',
]);

/**
 * Wrap a chat backend so every map-scoped method checks the user's
 * permission on the map it is asked about before doing anything (#403).
 *
 * The model picks the `mapId` argument, so the map the chat was opened on
 * is no guarantee of the map a tool call names. Every method except
 * `listMaps` / `createMap` takes the mapId first; reads need view, writes
 * edit, deleting the map admin — the same levels the REST routes ask for.
 * A refusal is a thrown Error, which the tool loop hands back to the
 * model as the tool's result.
 */
export function guardChatBackend(backend: ToolBackend, userId: string): ToolBackend {
  const guarded: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(backend) as Array<[keyof ToolBackend, unknown]>) {
    if (typeof member !== 'function' || CHAT_BACKEND_UNSCOPED_METHODS.has(name)) {
      guarded[name] = member;
      continue;
    }
    const level = CHAT_BACKEND_ADMIN_METHODS.has(name) ? 'admin' : CHAT_BACKEND_READ_METHODS.has(name) || CHAT_BACKEND_VIEW_WRITE_METHODS.has(name) ? 'view' : 'edit';
    const fn = member as (...args: unknown[]) => unknown;
    guarded[name] = async (...args: unknown[]) => {
      const mapId = args[0];
      if (typeof mapId !== 'string' || !mapId) throw new Error(`${name}: mapId is required`);
      const denied = await checkMapAccess(userId, mapId, level);
      if (denied) throw new Error(denied.message);
      return fn.apply(backend, args);
    };
  }
  return guarded as unknown as ToolBackend;
}
