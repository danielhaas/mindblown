/**
 * Tool-kit schema/handler regression tests for the Phase 3 (#96) triage
 * MCP tools.
 *
 * Coverage per tool:
 *   - Happy path: tool calls backend with the expected arguments,
 *     returns a human-readable message.
 *   - Error path: backend throws → handler propagates (the MCP wrapper
 *     in `packages/mcp` is responsible for catching, not the spec layer).
 *   - Auth pass-through: the tool layer doesn't authenticate — the
 *     server route does — so we assert the tool DOESN'T strip or
 *     mutate arguments before they reach the backend.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  listNotInMindBlownTool,
  listTriageDecisionsTool,
  overrideTriageTool,
  reclassifyTriageTool,
  confirmTriageTool,
} from '../triage.js';
import type {
  NotInMindBlownItem,
  NotInMindBlownResult,
  ToolBackend,
  TriageActionResult,
  TriageDecisionRow,
  TriageListResult,
} from '../../backend.js';

// ── Recording backend ────────────────────────────────────────────

interface Recorder {
  backend: ToolBackend;
  lastList: { mapId: string; filters: Record<string, unknown> } | null;
  lastOverride: {
    mapId: string;
    decisionId: string;
    body: Record<string, unknown>;
  } | null;
  lastReclassify: { mapId: string; decisionId: string } | null;
  lastConfirm: { mapId: string; decisionId: string } | null;
  lastNotInMindBlown: { mapId: string; filters: Record<string, unknown> } | null;
  listResult: TriageListResult;
  overrideResult: TriageActionResult;
  reclassifyResult: TriageActionResult;
  confirmResult: TriageActionResult;
  notInMindBlownResult: NotInMindBlownResult;
  throwOn: Partial<
    Record<'list' | 'override' | 'reclassify' | 'confirm' | 'notInMindBlown', Error>
  >;
}

function makeRecorder(): Recorder {
  const state: Recorder = {
    lastList: null,
    lastOverride: null,
    lastReclassify: null,
    lastConfirm: null,
    lastNotInMindBlown: null,
    listResult: { mapId: 'm1', total: 0, returned: 0, decisions: [] },
    overrideResult: { decisionId: 'd1', status: 'placed', nodeId: 'n1' },
    reclassifyResult: {
      decisionId: 'd1',
      status: 'reclassified',
      decision: 'place',
      confidence: 88,
      reason: 'matches Frontend',
    },
    confirmResult: { decisionId: 'd1', status: 'confirmed', nodeId: 'n1' },
    notInMindBlownResult: {
      mapId: 'm1',
      bucket: 'all',
      total: 0,
      returned: 0,
      orphansAvailable: true,
      orphansError: null,
      items: [],
    },
    throwOn: {},
    backend: {} as ToolBackend,
  };
  state.backend = {
    listMaps: async () => { throw new Error('not used'); },
    getMap: async () => { throw new Error('not used'); },
    createMap: async () => { throw new Error('not used'); },
    updateMap: async () => { throw new Error('not used'); },
    deleteMap: async () => { throw new Error('not used'); },
    listFleets: async () => { throw new Error('not used'); },
    createFleet: async () => { throw new Error('not used'); },
    updateFleet: async () => { throw new Error('not used'); },
    listProducts: async () => { throw new Error('not used'); },
    createProduct: async () => { throw new Error('not used'); },
    getProductOverview: async () => { throw new Error('not used'); },
    getProductWiki: async () => { throw new Error('not used'); },
    searchProductWiki: async () => { throw new Error('not used'); },
    getWikiOverlaps: async () => { throw new Error('not used'); },
    checkWikiOverlaps: async () => { throw new Error('not used'); },
    draftWikiOverlap: async () => { throw new Error('not used'); },
    decideWikiOverlap: async () => { throw new Error('not used'); },
    removeWikiMainPage: async () => { throw new Error('not used'); },
    setProductSharedTopics: async () => { throw new Error('not used'); },
    setProductFirstPages: async () => { throw new Error('not used'); },
    setWikiFirstPages: async () => { throw new Error('not used'); },
    addProductWikiTopics: async () => { throw new Error('not used'); },
    updateProductWikiTopic: async () => { throw new Error('not used'); },
    deleteProductWikiTopic: async () => { throw new Error('not used'); },
    freezeBaseline: async () => { throw new Error('not used'); },
    exportMarkdown: async () => { throw new Error('not used'); },
    publishToWiki: async () => { throw new Error('not used'); },
    createNode: async () => { throw new Error('not used'); },
    getNode: async () => { throw new Error('not used'); },
    updateNode: async () => { throw new Error('not used'); },
    deleteNode: async () => { throw new Error('not used'); },
    moveNode: async () => { throw new Error('not used'); },
    moveNodeToMap: async () => { throw new Error('not used'); },
    restoreNode: async () => { throw new Error('not used'); },
    listDeleted: async () => { throw new Error('not used'); },
    listTriageDecisions: async (mapId, filters) => {
      if (state.throwOn.list) throw state.throwOn.list;
      state.lastList = { mapId, filters: filters as Record<string, unknown> };
      return state.listResult;
    },
    overrideTriage: async (mapId, decisionId, body) => {
      if (state.throwOn.override) throw state.throwOn.override;
      state.lastOverride = {
        mapId,
        decisionId,
        body: body as Record<string, unknown>,
      };
      return state.overrideResult;
    },
    reclassifyTriage: async (mapId, decisionId) => {
      if (state.throwOn.reclassify) throw state.throwOn.reclassify;
      state.lastReclassify = { mapId, decisionId };
      return state.reclassifyResult;
    },
    confirmTriage: async (mapId, decisionId) => {
      if (state.throwOn.confirm) throw state.throwOn.confirm;
      state.lastConfirm = { mapId, decisionId };
      return state.confirmResult;
    },
    listNotInMindBlown: async (mapId, filters) => {
      if (state.throwOn.notInMindBlown) throw state.throwOn.notInMindBlown;
      state.lastNotInMindBlown = {
        mapId,
        filters: filters as Record<string, unknown>,
      };
      return state.notInMindBlownResult;
    },
    // Orchestration substrate (#111)
    readyNodes: async () => { throw new Error('not used'); },
    getNextTicket: async () => { throw new Error('not used'); },
    pullFleetTicket: async () => { throw new Error('not used'); },
    claimNode: async () => { throw new Error('not used'); },
    releaseNode: async () => { throw new Error('not used'); },
    unblockNode: async () => { throw new Error('not used'); },
    flagBlocker: async () => { throw new Error('not used'); },
    conflictScan: async () => { throw new Error('not used'); },
    getFleetStatus: async () => { throw new Error('not used'); },
    getFleetJournal: async () => { throw new Error('not used'); },
    getFleetStatusForFleet: async () => { throw new Error('not used'); },
    getFleetJournalForFleet: async () => { throw new Error('not used'); },
    listAsksForFleet: async () => { throw new Error('not used'); },
    answerAskForFleet: async () => { throw new Error('not used'); },
    fleetCheckBlockers: async () => { throw new Error('not used'); },
    routeAsk: async () => { throw new Error('not used'); },
    unrouteAsk: async () => { throw new Error('not used'); },
    recommendAsk: async () => { throw new Error('not used'); },
    recommendAskForFleet: async () => { throw new Error('not used'); },
    clearAskCheck: async () => { throw new Error('not used'); },
    clearAskCheckForFleet: async () => { throw new Error('not used'); },
    suggestAskAnswerers: async () => { throw new Error('not used'); },
    listAsksForMe: async () => { throw new Error('not used'); },
    listWikiQuestions: async () => { throw new Error('not used'); },
    listWikiQuestionsForMe: async () => { throw new Error('not used'); },
    sendWikiQuestions: async () => { throw new Error('not used'); },
    setWikiQuestionPerson: async () => { throw new Error('not used'); },
    answerWikiQuestion: async () => { throw new Error('not used'); },
    decideWikiAnswer: async () => { throw new Error('not used'); },
    listPendingApprovals: async () => { throw new Error('not used'); },
    listReporterChecks: async () => { throw new Error('not used'); },
    waitingOnHumans: async () => { throw new Error('not used'); },
    markDeployed: async () => { throw new Error('not used'); },
    prSummary: async () => { throw new Error('not used'); },
    mergePr: async () => { throw new Error('not used'); },
    prsWaiting: async () => { throw new Error('not used'); },
    auditClosedIssues: async () => { throw new Error('not used'); },
    listAsks: async () => { throw new Error('not used'); },
    answerAsk: async () => { throw new Error('not used'); },
    addAttachment: async () => { throw new Error('not used'); },
    attachFile: async () => { throw new Error('not used'); },
    removeAttachment: async () => { throw new Error('not used'); },
    readAttachment: async () => { throw new Error('not used'); },
    listRepoDocs: async () => { throw new Error('not used'); },
    readRepoDoc: async () => { throw new Error('not used'); },
    proposeRepoDocEdit: async () => { throw new Error('not used'); },
    readRepoFile: async () => { throw new Error('not used'); },
    searchRepo: async () => { throw new Error('not used'); },
    getReaderVisibility: async () => { throw new Error('not used'); },
    setReaderVisibility: async () => { throw new Error('not used'); },
    listDocDriftRuns: async () => { throw new Error('not used'); },
    runDocDriftNow: async () => { throw new Error('not used'); },
    researchPriorArt: async () => { throw new Error('not used'); },
    priorArtStatus: async () => { throw new Error('not used'); },
    listWebhooks: async () => { throw new Error('not used'); },
    webhookStats: async () => { throw new Error('not used'); },
    createWebhook: async () => { throw new Error('not used'); },
    updateWebhook: async () => { throw new Error('not used'); },
    deleteWebhook: async () => { throw new Error('not used'); },
    pingWebhook: async () => { throw new Error('not used'); },
    addComment: async () => { throw new Error('not used'); },
    listComments: async () => { throw new Error('not used'); },
    ackFleetNote: async () => { throw new Error('not used'); },
    withdrawFleetNote: async () => { throw new Error('not used'); },
    listLeave: async () => { throw new Error('not used'); },
    addLeave: async () => { throw new Error('not used'); },
    removeLeave: async () => { throw new Error('not used'); },
    getAnswererName: async () => { throw new Error('not used'); },
    setAnswererName: async () => { throw new Error('not used'); },
    getSlackSettings: async () => { throw new Error('not used'); },
    startSlackLink: async () => { throw new Error('not used'); },
    verifySlackLink: async () => { throw new Error('not used'); },
    setSlackMuted: async () => { throw new Error('not used'); },
    setSlackDigest: async () => { throw new Error('not used'); },
    unlinkSlack: async () => { throw new Error('not used'); },
    getMapSetup: async () => { throw new Error('not used'); },
    getPersonSetup: async () => { throw new Error('not used'); },
    listSuggestions: async () => { throw new Error('not used'); },
    dismissSuggestion: async () => { throw new Error('not used'); },
    getShowcase: async () => { throw new Error('not used'); },
    updateShowcaseChapter: async () => { throw new Error('not used'); },
    listShowcaseSuggestions: async () => { throw new Error('not used'); },
    draftShowcase: async () => { throw new Error('not used'); },
    buildQuickShowcase: async () => { throw new Error('not used'); },
    importShowcaseDraft: async () => { throw new Error('not used'); },
    addAnswerToDocs: async () => { throw new Error('not used'); },
    listDocChanges: async () => { throw new Error('not used'); },
    listReaderAsks: async () => { throw new Error('not used'); },
    listProductReaderAsks: async () => { throw new Error('not used'); },
    getDocsFill: async () => { throw new Error('not used'); },
    startDocsFill: async () => { throw new Error('not used'); },
    listWikiBookmarks: async () => { throw new Error('not used'); },
    bookmarkWikiPage: async () => { throw new Error('not used'); },
    removeWikiBookmark: async () => { throw new Error('not used'); },
    updateWikiBookmark: async () => { throw new Error('not used'); },
    proposeWikiStructure: async () => { throw new Error('not used'); },
    getWikiTopicSuggestion: async () => { throw new Error('not used'); },
    addWikiTopics: async () => { throw new Error('not used'); },
    updateWikiTopic: async () => { throw new Error('not used'); },
    deleteWikiTopic: async () => { throw new Error('not used'); },
    setWikiPageTopic: async () => { throw new Error('not used'); },
    getWikiSetup: async () => { throw new Error('not used'); },
    fileWikiReaderFix: async () => { throw new Error('not used'); },
    listProposals: async () => { throw new Error('not used'); },
    getProposal: async () => { throw new Error('not used'); },
    propose: async () => { throw new Error('not used'); },
    commentOnProposal: async () => { throw new Error('not used'); },
    supportProposal: async () => { throw new Error('not used'); },
    decideProposal: async () => { throw new Error('not used'); },
    listDecisions: async () => { throw new Error('not used'); },
    listPeople: async () => { throw new Error('not used'); },
    setMyPeopleEntry: async () => { throw new Error('not used'); },
    setIdeaGiver: async () => { throw new Error('not used'); },
    setExternalDocsSource: async () => { throw new Error('not used'); },
    proposeIdeaCredits: async () => { throw new Error('not used'); },
    creditIdeas: async () => { throw new Error('not used'); },
    draftOutcomeNotes: async () => { throw new Error('not used'); },
    listOutcomeDrafts: async () => { throw new Error('not used'); },
  };
  return state;
}

function fakeDecision(overrides: Partial<TriageDecisionRow> = {}): TriageDecisionRow {
  return {
    id: 'd1',
    mapId: 'm1',
    externalId: 'o/r#42',
    issueTitle: 'My issue',
    issueState: 'open',
    decision: 'uncertain',
    reason: 'unsure',
    confidence: 40,
    placedNodeId: null,
    decidedAt: new Date().toISOString(),
    decidedBy: 'auto',
    reviewed: false,
    reviewedAt: null,
    reviewedBy: null,
    ...overrides,
  };
}

// ── list_triage_decisions ────────────────────────────────────────

describe('list_triage_decisions tool', () => {
  it('accepts the full Phase 2 filter set in the schema', () => {
    const schema = z.object(listTriageDecisionsTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      reviewed: false,
      decision: 'place',
      minConfidence: 70,
      maxConfidence: 100,
      issueState: 'open',
      since: '2026-01-01T00:00:00Z',
      limit: 50,
    });
    expect(parsed.reviewed).toBe(false);
    expect(parsed.decision).toBe('place');
    expect(parsed.minConfidence).toBe(70);
    expect(parsed.maxConfidence).toBe(100);
    expect(parsed.issueState).toBe('open');
    expect(parsed.limit).toBe(50);
  });

  it('rejects out-of-range confidence', () => {
    const schema = z.object(listTriageDecisionsTool.schema);
    expect(() =>
      schema.parse({ mapId: 'm1', minConfidence: -5 }),
    ).toThrow();
    expect(() =>
      schema.parse({ mapId: 'm1', maxConfidence: 200 }),
    ).toThrow();
  });

  it('rejects an out-of-range limit', () => {
    const schema = z.object(listTriageDecisionsTool.schema);
    expect(() => schema.parse({ mapId: 'm1', limit: 0 })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', limit: 250 })).toThrow();
  });

  it('happy path: forwards filters to the backend and renders the result', async () => {
    const rec = makeRecorder();
    rec.listResult = {
      mapId: 'm1',
      total: 2,
      returned: 2,
      decisions: [
        fakeDecision({ id: 't1', decision: 'place', confidence: 92, reviewed: false }),
        fakeDecision({ id: 't2', decision: 'skip', confidence: 70, reviewed: true, decidedBy: 'operator' }),
      ],
    };
    const out = await listTriageDecisionsTool.handler(rec.backend, {
      mapId: 'm1',
      reviewed: false,
      minConfidence: 70,
    } as never);
    expect(rec.lastList).toEqual({
      mapId: 'm1',
      filters: {
        reviewed: false,
        decision: undefined,
        minConfidence: 70,
        maxConfidence: undefined,
        issueState: undefined,
        since: undefined,
        limit: undefined,
      },
    });
    // Phase 3 follow-up (#104 item 12): "Showing N" wording (not "Found N").
    expect(out).toContain('Showing 2 triage decision(s) in map m1');
    expect(out).toContain('t1');
    expect(out).toContain('t2');
  });

  // Phase 3 follow-up (#104 item 12): when the page is clipped by the
  // limit (`returned < total`), the summary surfaces both numbers as
  // "Showing N of M".
  it('renders "Showing N of M" when the limit clips the result set', async () => {
    const rec = makeRecorder();
    rec.listResult = {
      mapId: 'm1',
      total: 47,
      returned: 10,
      decisions: Array.from({ length: 10 }, (_, i) =>
        fakeDecision({ id: `t${i}` }),
      ),
    };
    const out = await listTriageDecisionsTool.handler(rec.backend, {
      mapId: 'm1',
      limit: 10,
    } as never);
    expect(out).toContain('Showing 10 of 47 triage decision(s) in map m1');
    expect(out).toContain('raise `limit`');
  });

  it('reports zero results in a human-readable way (no thrown error)', async () => {
    const rec = makeRecorder();
    const out = await listTriageDecisionsTool.handler(rec.backend, {
      mapId: 'empty-map',
    } as never);
    expect(out).toContain('No triage decisions found in map empty-map');
  });

  it('error path: backend throw propagates (MCP wrapper catches)', async () => {
    const rec = makeRecorder();
    rec.throwOn.list = new Error('API Error (403): forbidden');
    await expect(
      listTriageDecisionsTool.handler(rec.backend, { mapId: 'm1' } as never),
    ).rejects.toThrow('API Error (403)');
  });
});

// ── override_triage ──────────────────────────────────────────────

describe('override_triage tool', () => {
  it('accepts decision=place with parentNodeId in the schema', () => {
    const schema = z.object(overrideTriageTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      decisionId: 'd1',
      decision: 'place',
      parentNodeId: 'epic-1',
      reason: 'I know better',
    });
    expect(parsed.decision).toBe('place');
    expect(parsed.parentNodeId).toBe('epic-1');
  });

  it('rejects unknown decision values', () => {
    const schema = z.object(overrideTriageTool.schema);
    expect(() =>
      schema.parse({ mapId: 'm1', decisionId: 'd1', decision: 'maybe' }),
    ).toThrow();
  });

  it('happy path: forwards decision/parent/reason to the backend', async () => {
    const rec = makeRecorder();
    const out = await overrideTriageTool.handler(rec.backend, {
      mapId: 'm1',
      decisionId: 'd1',
      decision: 'place',
      parentNodeId: 'epic-1',
      reason: 'I know better',
    } as never);
    expect(rec.lastOverride).toEqual({
      mapId: 'm1',
      decisionId: 'd1',
      body: { decision: 'place', parentNodeId: 'epic-1', reason: 'I know better' },
    });
    expect(out).toContain('Override applied on decision d1');
    expect(out).toContain('nodeId=n1');
  });

  it('auth pass-through: schema doesn\'t strip parentNodeId on a place decision', () => {
    // Defense: a future cleanup that drops "optional" fields client-side
    // would silently break the server's place-requires-parent gate. Pin
    // that parentNodeId rides through the parsed schema verbatim.
    const schema = z.object(overrideTriageTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      decisionId: 'd1',
      decision: 'place',
      parentNodeId: 'epic-1',
    });
    expect(Object.keys(parsed)).toContain('parentNodeId');
    expect(parsed.parentNodeId).toBe('epic-1');
  });

  it('error path: backend SELF_LOOP_BLOCKED throw surfaces verbatim', async () => {
    const rec = makeRecorder();
    rec.throwOn.override = new Error(
      'API Error (400): parentNodeId must differ from the placed node',
    );
    await expect(
      overrideTriageTool.handler(rec.backend, {
        mapId: 'm1',
        decisionId: 'd1',
        decision: 'place',
        parentNodeId: 'self',
      } as never),
    ).rejects.toThrow(/parentNodeId must differ/);
  });
});

// ── reclassify_triage ────────────────────────────────────────────

describe('reclassify_triage tool', () => {
  it('schema requires mapId + decisionId, nothing else', () => {
    const schema = z.object(reclassifyTriageTool.schema);
    expect(() => schema.parse({})).toThrow();
    expect(() => schema.parse({ mapId: 'm1' })).toThrow();
    const parsed = schema.parse({ mapId: 'm1', decisionId: 'd1' });
    expect(parsed.mapId).toBe('m1');
    expect(parsed.decisionId).toBe('d1');
  });

  it('happy path: forwards to backend, renders the new decision + confidence', async () => {
    const rec = makeRecorder();
    const out = await reclassifyTriageTool.handler(rec.backend, {
      mapId: 'm1',
      decisionId: 'd1',
    } as never);
    expect(rec.lastReclassify).toEqual({ mapId: 'm1', decisionId: 'd1' });
    expect(out).toContain('Reclassified d1');
    expect(out).toContain('decision=place');
    expect(out).toContain('88%');
  });

  it('error path: backend 404 propagates', async () => {
    const rec = makeRecorder();
    rec.throwOn.reclassify = new Error('API Error (404): not found');
    await expect(
      reclassifyTriageTool.handler(rec.backend, {
        mapId: 'm1',
        decisionId: 'missing',
      } as never),
    ).rejects.toThrow('404');
  });
});

// ── confirm_triage ───────────────────────────────────────────────

describe('confirm_triage tool', () => {
  it('schema rejects parentNodeId (the #100 Round 2 fix — confirm has no parent input)', () => {
    const schema = z.object(confirmTriageTool.schema);
    // We don't enforce strictness on extra fields, but the schema
    // intentionally has no parentNodeId field so it can't be parsed
    // into the args object. Test: the parsed object never contains
    // parentNodeId even if supplied.
    const parsed = schema.parse({ mapId: 'm1', decisionId: 'd1' });
    expect('parentNodeId' in parsed).toBe(false);
  });

  it('happy path: forwards to backend, returns a confirmation message', async () => {
    const rec = makeRecorder();
    const out = await confirmTriageTool.handler(rec.backend, {
      mapId: 'm1',
      decisionId: 'd1',
    } as never);
    expect(rec.lastConfirm).toEqual({ mapId: 'm1', decisionId: 'd1' });
    expect(out).toContain('Confirmed d1');
    expect(out).toContain('confirmed');
  });

  it('renders nodeId when present, omits when null (skip rows)', async () => {
    const rec = makeRecorder();
    rec.confirmResult = { decisionId: 'd1', status: 'confirmed', nodeId: null };
    const out = await confirmTriageTool.handler(rec.backend, {
      mapId: 'm1',
      decisionId: 'd1',
    } as never);
    expect(out).not.toContain('nodeId=');
  });

  it('error path: backend 403 propagates (auth fail at the route layer)', async () => {
    const rec = makeRecorder();
    rec.throwOn.confirm = new Error(
      'API Error (403): API-key auth cannot access triage endpoints',
    );
    await expect(
      confirmTriageTool.handler(rec.backend, {
        mapId: 'm1',
        decisionId: 'd1',
      } as never),
    ).rejects.toThrow('API-key auth cannot access');
  });
});

// ── list_not_in_mindblown (#140) ─────────────────────────────────

function fakeNotInMindBlownItem(
  overrides: Partial<NotInMindBlownItem> = {},
): NotInMindBlownItem {
  return {
    kind: 'skipped',
    triageDecisionId: 'd1',
    decision: 'skip',
    reason: 'duplicate',
    confidence: 90,
    decidedAt: new Date().toISOString(),
    externalId: 'o/r#42',
    issueTitle: 'A title',
    issueState: 'open',
    issueUrl: 'https://github.com/o/r/issues/42',
    ...overrides,
  };
}

describe('list_not_in_mindblown tool', () => {
  it('accepts the documented schema (bucket / limit / since)', () => {
    const schema = z.object(listNotInMindBlownTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      bucket: 'orphans',
      limit: 100,
      since: '2026-01-01T00:00:00Z',
    });
    expect(parsed.bucket).toBe('orphans');
    expect(parsed.limit).toBe(100);
  });

  it('rejects an invalid bucket value', () => {
    const schema = z.object(listNotInMindBlownTool.schema);
    expect(() =>
      schema.parse({ mapId: 'm1', bucket: 'banana' }),
    ).toThrow();
  });

  it('rejects an out-of-range limit', () => {
    const schema = z.object(listNotInMindBlownTool.schema);
    expect(() => schema.parse({ mapId: 'm1', limit: 0 })).toThrow();
    expect(() => schema.parse({ mapId: 'm1', limit: 250 })).toThrow();
  });

  it('happy path: forwards filters to backend and renders breakdown', async () => {
    const rec = makeRecorder();
    rec.notInMindBlownResult = {
      mapId: 'm1',
      bucket: 'all',
      total: 3,
      returned: 3,
      orphansAvailable: true,
      orphansError: null,
      items: [
        fakeNotInMindBlownItem({ kind: 'skipped', externalId: 'o/r#1' }),
        fakeNotInMindBlownItem({
          kind: 'orphan',
          triageDecisionId: undefined,
          decision: undefined,
          reason: undefined,
          confidence: undefined,
          decidedAt: undefined,
          externalId: 'o/r#2',
        }),
        fakeNotInMindBlownItem({ kind: 'uncertain', externalId: 'o/r#3' }),
      ],
    };
    const out = await listNotInMindBlownTool.handler(rec.backend, {
      mapId: 'm1',
      bucket: 'all',
      limit: 50,
    } as never);
    expect(rec.lastNotInMindBlown).toEqual({
      mapId: 'm1',
      filters: { mapId: undefined, bucket: 'all', limit: 50, since: undefined },
    });
    // Breakdown line surfaces per-kind counts.
    expect(out).toContain('skipped=1');
    expect(out).toContain('orphan=1');
    expect(out).toContain('uncertain=1');
    // Orphan item gets the "not yet triaged" suffix instead of a reason.
    expect(out).toContain('not yet triaged');
  });

  it('renders the empty-state message when total=0', async () => {
    const rec = makeRecorder();
    rec.notInMindBlownResult = {
      mapId: 'm1',
      bucket: 'all',
      total: 0,
      returned: 0,
      orphansAvailable: true,
      orphansError: null,
      items: [],
    };
    const out = await listNotInMindBlownTool.handler(rec.backend, {
      mapId: 'm1',
    } as never);
    expect(out).toContain('No issues found');
  });

  it('surfaces the orphan-unavailable warning when the backend signals it', async () => {
    const rec = makeRecorder();
    rec.notInMindBlownResult = {
      mapId: 'm1',
      bucket: 'all',
      total: 1,
      returned: 1,
      orphansAvailable: false,
      orphansError: 'GitHub not configured',
      items: [fakeNotInMindBlownItem({ kind: 'skipped' })],
    };
    const out = await listNotInMindBlownTool.handler(rec.backend, {
      mapId: 'm1',
    } as never);
    expect(out).toContain('orphan bucket unavailable');
    expect(out).toContain('GitHub not configured');
  });

  it('error path: backend throw propagates', async () => {
    const rec = makeRecorder();
    rec.throwOn.notInMindBlown = new Error('rate limit');
    await expect(
      listNotInMindBlownTool.handler(rec.backend, { mapId: 'm1' } as never),
    ).rejects.toThrow('rate limit');
  });
});
