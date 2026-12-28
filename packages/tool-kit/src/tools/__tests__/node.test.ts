/**
 * Tool-kit schema/handler regression tests.
 *
 * These tests pin the MCP surface of node tools — specifically that
 * `autoProgress` round-trips through both create_node and update_node
 * (#57 follow-up so Jenna can flip an epic into rollup mode through her
 * normal MCP tools instead of a direct REST call).
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createNodeTool, updateNodeTool, restoreNodeTool, listRecentlyDeletedTool, searchNodesTool, clearBlockerTool, flagBlockerTool, etaFromMinutes } from '../node.js';
import type { FlagBlockerInput, ToolBackend } from '../../backend.js';
import type { MapDetail, NodeWithComputed } from '../../types.js';

/**
 * Minimal ToolBackend that records the last call to createNode / updateNode
 * so tests can assert the field reached the backend. Everything not under
 * test throws — keeps surprise dependencies obvious.
 */
function makeRecordingBackend(): {
  backend: ToolBackend;
  lastCreate: { mapId: string; parentId: string; text: string; fields?: Record<string, unknown> } | null;
  lastUpdate: { mapId: string; nodeId: string; fields: Record<string, unknown> } | null;
  lastUnblock: { mapId: string; nodeId: string } | null;
  lastFlag: { mapId: string; nodeId: string; input: FlagBlockerInput } | null;
} {
  const state = {
    lastCreate: null as ReturnType<typeof makeRecordingBackend>['lastCreate'],
    lastUpdate: null as ReturnType<typeof makeRecordingBackend>['lastUpdate'],
    lastUnblock: null as ReturnType<typeof makeRecordingBackend>['lastUnblock'],
    lastFlag: null as ReturnType<typeof makeRecordingBackend>['lastFlag'],
  };
  const stubNode: NodeWithComputed = {
    id: 'node-stub',
    mapId: 'map-stub',
    parentId: null,
    childrenOrder: [],
    text: 'stub',
    description: null,
    collapsed: false,
    x: null,
    y: null,
    effortEstimate: null,
    actualEffort: null,
    percentComplete: null,
    status: null,
    blockedReason: null,
    assigneeIds: [],
    priority: null,
    dueDate: null,
    startDate: null,
    tags: [],
    customFields: {},
    dependencies: [],
    externalLinks: [],
    attachments: [],
    versionId: null,
    cycleId: null,
    autoProgress: 'off',
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: 'test',
    computedProgress: 0,
    computedEffort: 0,
    healthSignal: 'on_track',
  } as unknown as NodeWithComputed;
  const backend: ToolBackend = {
    listMaps: async () => { throw new Error('not implemented'); },
    getMap: async () => { throw new Error('not implemented'); },
    createMap: async () => { throw new Error('not implemented'); },
    updateMap: async () => { throw new Error('not implemented'); },
    deleteMap: async () => { throw new Error('not implemented'); },
    listFleets: async () => { throw new Error('not implemented'); },
    createFleet: async () => { throw new Error('not implemented'); },
    updateFleet: async () => { throw new Error('not implemented'); },
    listProducts: async () => { throw new Error('not implemented'); },
    createProduct: async () => { throw new Error('not implemented'); },
    getProductOverview: async () => { throw new Error('not implemented'); },
    getProductWiki: async () => { throw new Error('not implemented'); },
    searchProductWiki: async () => { throw new Error('not implemented'); },
    getWikiOverlaps: async () => { throw new Error('not implemented'); },
    checkWikiOverlaps: async () => { throw new Error('not implemented'); },
    draftWikiOverlap: async () => { throw new Error('not implemented'); },
    decideWikiOverlap: async () => { throw new Error('not implemented'); },
    removeWikiMainPage: async () => { throw new Error('not implemented'); },
    setProductSharedTopics: async () => { throw new Error('not implemented'); },
    setProductFirstPages: async () => { throw new Error('not implemented'); },
    setWikiFirstPages: async () => { throw new Error('not implemented'); },
    addProductWikiTopics: async () => { throw new Error('not implemented'); },
    updateProductWikiTopic: async () => { throw new Error('not implemented'); },
    deleteProductWikiTopic: async () => { throw new Error('not implemented'); },
    freezeBaseline: async () => { throw new Error('not implemented'); },
    exportMarkdown: async () => { throw new Error('not implemented'); },
    publishToWiki: async () => { throw new Error('not implemented'); },
    createNode: async (mapId, parentId, text, fields) => {
      state.lastCreate = { mapId, parentId, text, fields };
      return stubNode;
    },
    getNode: async () => { throw new Error('not implemented'); },
    updateNode: async (mapId, nodeId, fields) => {
      state.lastUpdate = { mapId, nodeId, fields };
      return stubNode;
    },
    deleteNode: async () => { throw new Error('not implemented'); },
    moveNode: async () => { throw new Error('not implemented'); },
    moveNodeToMap: async () => { throw new Error('not implemented'); },
    restoreNode: async () => { throw new Error('not implemented'); },
    listDeleted: async () => { throw new Error('not implemented'); },
    listTriageDecisions: async () => { throw new Error('not implemented'); },
    overrideTriage: async () => { throw new Error('not implemented'); },
    reclassifyTriage: async () => { throw new Error('not implemented'); },
    confirmTriage: async () => { throw new Error('not implemented'); },
    listNotInMindBlown: async () => { throw new Error('not implemented'); },
    // Orchestration substrate (#111)
    readyNodes: async () => { throw new Error('not implemented'); },
    getNextTicket: async () => { throw new Error('not implemented'); },
    pullFleetTicket: async () => { throw new Error('not implemented'); },
    claimNode: async () => { throw new Error('not implemented'); },
    releaseNode: async () => { throw new Error('not implemented'); },
    unblockNode: async (mapId, nodeId) => {
      state.lastUnblock = { mapId, nodeId };
      return { node: { id: nodeId, text: 'stub', status: 'todo', claimedBySession: null }, statusReset: true };
    },
    flagBlocker: async (mapId, nodeId, input) => {
      state.lastFlag = { mapId, nodeId, input };
      const blockerInfo =
        input.kind === 'question'
          ? { kind: 'question' as const, answerer: input.answerer ?? 'Dan', ...(input.options ? { options: input.options } : {}) }
          : input.kind === 'external'
            ? { kind: 'external' as const, recheckAt: '2026-11-26T08:00:00.000Z' }
            : null;
      return {
        node: { ...stubNode, id: nodeId, blockedReason: input.kind === 'session' ? null : input.reason, blockerInfo },
        kind: input.kind ?? null,
        ...(input.kind === 'waits-on' ? { dependsOn: { id: 'dep-1', text: 'Merge the API PR' } } : {}),
      };
    },
    conflictScan: async () => { throw new Error('not implemented'); },
    getFleetStatus: async () => { throw new Error('not implemented'); },
    getFleetJournal: async () => { throw new Error('not implemented'); },
    getFleetStatusForFleet: async () => { throw new Error('not implemented'); },
    getFleetJournalForFleet: async () => { throw new Error('not implemented'); },
    listAsksForFleet: async () => { throw new Error('not implemented'); },
    answerAskForFleet: async () => { throw new Error('not implemented'); },
    fleetCheckBlockers: async () => { throw new Error('not implemented'); },
    routeAsk: async () => { throw new Error('not implemented'); },
    unrouteAsk: async () => { throw new Error('not implemented'); },
    recommendAsk: async () => { throw new Error('not implemented'); },
    recommendAskForFleet: async () => { throw new Error('not implemented'); },
    clearAskCheck: async () => { throw new Error('not implemented'); },
    clearAskCheckForFleet: async () => { throw new Error('not implemented'); },
    suggestAskAnswerers: async () => { throw new Error('not implemented'); },
    listAsksForMe: async () => { throw new Error('not implemented'); },
    listWikiQuestions: async () => { throw new Error('not implemented'); },
    listWikiQuestionsForMe: async () => { throw new Error('not implemented'); },
    sendWikiQuestions: async () => { throw new Error('not implemented'); },
    setWikiQuestionPerson: async () => { throw new Error('not implemented'); },
    answerWikiQuestion: async () => { throw new Error('not implemented'); },
    decideWikiAnswer: async () => { throw new Error('not implemented'); },
    listPendingApprovals: async () => { throw new Error('not implemented'); },
    listReporterChecks: async () => { throw new Error('not used'); },
    waitingOnHumans: async () => { throw new Error('not used'); },
    markDeployed: async () => { throw new Error('not used'); },
    prSummary: async () => { throw new Error('not used'); },
    mergePr: async () => { throw new Error('not used'); },
    prsWaiting: async () => { throw new Error('not used'); },
    auditClosedIssues: async () => { throw new Error('not implemented'); },
    listAsks: async () => { throw new Error('not implemented'); },
    answerAsk: async () => { throw new Error('not implemented'); },
    addAttachment: async () => { throw new Error('not implemented'); },
    attachFile: async () => { throw new Error('not implemented'); },
    removeAttachment: async () => { throw new Error('not implemented'); },
    readAttachment: async () => { throw new Error('not implemented'); },
    listRepoDocs: async () => { throw new Error('not implemented'); },
    readRepoDoc: async () => { throw new Error('not implemented'); },
    proposeRepoDocEdit: async () => { throw new Error('not implemented'); },
    readRepoFile: async () => { throw new Error('not implemented'); },
    searchRepo: async () => { throw new Error('not implemented'); },
    getReaderVisibility: async () => { throw new Error('not implemented'); },
    setReaderVisibility: async () => { throw new Error('not implemented'); },
    listDocDriftRuns: async () => { throw new Error('not implemented'); },
    runDocDriftNow: async () => { throw new Error('not implemented'); },
    researchPriorArt: async () => { throw new Error('not implemented'); },
    priorArtStatus: async () => { throw new Error('not implemented'); },
    listWebhooks: async () => { throw new Error('not implemented'); },
    webhookStats: async () => { throw new Error('not implemented'); },
    createWebhook: async () => { throw new Error('not implemented'); },
    updateWebhook: async () => { throw new Error('not implemented'); },
    deleteWebhook: async () => { throw new Error('not implemented'); },
    pingWebhook: async () => { throw new Error('not implemented'); },
    addComment: async () => { throw new Error('not implemented'); },
    listComments: async () => { throw new Error('not implemented'); },
    ackFleetNote: async () => { throw new Error('not implemented'); },
    withdrawFleetNote: async () => { throw new Error('not implemented'); },
    listLeave: async () => { throw new Error('not implemented'); },
    addLeave: async () => { throw new Error('not implemented'); },
    removeLeave: async () => { throw new Error('not implemented'); },
    getAnswererName: async () => { throw new Error('not implemented'); },
    setAnswererName: async () => { throw new Error('not implemented'); },
    getSlackSettings: async () => { throw new Error('not implemented'); },
    startSlackLink: async () => { throw new Error('not implemented'); },
    verifySlackLink: async () => { throw new Error('not implemented'); },
    setSlackMuted: async () => { throw new Error('not implemented'); },
    setSlackDigest: async () => { throw new Error('not implemented'); },
    unlinkSlack: async () => { throw new Error('not implemented'); },
    getMapSetup: async () => { throw new Error('not implemented'); },
    getPersonSetup: async () => { throw new Error('not implemented'); },
    listSuggestions: async () => { throw new Error('not implemented'); },
    dismissSuggestion: async () => { throw new Error('not implemented'); },
    getShowcase: async () => { throw new Error('not implemented'); },
    updateShowcaseChapter: async () => { throw new Error('not implemented'); },
    listShowcaseSuggestions: async () => { throw new Error('not implemented'); },
    draftShowcase: async () => { throw new Error('not implemented'); },
    buildQuickShowcase: async () => { throw new Error('not implemented'); },
    importShowcaseDraft: async () => { throw new Error('not implemented'); },
    addAnswerToDocs: async () => { throw new Error('not implemented'); },
    listDocChanges: async () => { throw new Error('not implemented'); },
    listReaderAsks: async () => { throw new Error('not implemented'); },
    listProductReaderAsks: async () => { throw new Error('not implemented'); },
    getDocsFill: async () => { throw new Error('not implemented'); },
    startDocsFill: async () => { throw new Error('not implemented'); },
    listWikiBookmarks: async () => { throw new Error('not implemented'); },
    bookmarkWikiPage: async () => { throw new Error('not implemented'); },
    removeWikiBookmark: async () => { throw new Error('not implemented'); },
    updateWikiBookmark: async () => { throw new Error('not implemented'); },
    proposeWikiStructure: async () => { throw new Error('not implemented'); },
    getWikiTopicSuggestion: async () => { throw new Error('not implemented'); },
    addWikiTopics: async () => { throw new Error('not implemented'); },
    updateWikiTopic: async () => { throw new Error('not implemented'); },
    deleteWikiTopic: async () => { throw new Error('not implemented'); },
    setWikiPageTopic: async () => { throw new Error('not implemented'); },
    getWikiSetup: async () => { throw new Error('not implemented'); },
    fileWikiReaderFix: async () => { throw new Error('not implemented'); },
    listProposals: async () => { throw new Error('not implemented'); },
    getProposal: async () => { throw new Error('not implemented'); },
    propose: async () => { throw new Error('not implemented'); },
    commentOnProposal: async () => { throw new Error('not implemented'); },
    supportProposal: async () => { throw new Error('not implemented'); },
    decideProposal: async () => { throw new Error('not implemented'); },
    listDecisions: async () => { throw new Error('not implemented'); },
    listPeople: async () => { throw new Error('not implemented'); },
    setMyPeopleEntry: async () => { throw new Error('not implemented'); },
    setIdeaGiver: async () => { throw new Error('not implemented'); },
    setExternalDocsSource: async () => { throw new Error('not implemented'); },
    proposeIdeaCredits: async () => { throw new Error('not implemented'); },
    creditIdeas: async () => { throw new Error('not implemented'); },
    draftOutcomeNotes: async () => { throw new Error('not implemented'); },
    listOutcomeDrafts: async () => { throw new Error('not implemented'); },
  };
  return {
    backend,
    get lastCreate() { return state.lastCreate; },
    get lastUpdate() { return state.lastUpdate; },
    get lastUnblock() { return state.lastUnblock; },
    get lastFlag() { return state.lastFlag; },
  };
}

describe('update_node tool', () => {
  it('accepts autoProgress: "children" in the schema', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      autoProgress: 'children',
    });
    expect(parsed.autoProgress).toBe('children');
  });

  it('accepts autoProgress: "off" in the schema', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      autoProgress: 'off',
    });
    expect(parsed.autoProgress).toBe('off');
  });

  it('clearLinkedPr: true drops the PR mirror (linkedPr: null) — the repair escape (#308)', async () => {
    const schema = z.object(updateNodeTool.schema);
    expect(() => schema.parse({ mapId: 'm1', nodeId: 'n1', clearLinkedPr: false })).toThrow();
    const recorder = makeRecordingBackend();
    const result = await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', clearLinkedPr: true } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ linkedPr: null });
    expect(result).toContain('linkedPr');
  });

  it('reportedBy (My page 3/7): a user id in the schema, forwarded to the backend', async () => {
    const schema = z.object(updateNodeTool.schema);
    expect(schema.parse({ mapId: 'm1', nodeId: 'n1', reportedBy: 'u-rita' }).reportedBy).toBe('u-rita');
    expect(() => schema.parse({ mapId: 'm1', nodeId: 'n1', reportedBy: { kind: 'user', userId: 'u' } })).toThrow();
    const recorder = makeRecordingBackend();
    const result = await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', reportedBy: 'u-rita' } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ reportedBy: 'u-rita' });
    expect(result).toContain('reportedBy');
  });

  it('rejects unknown autoProgress values', () => {
    const schema = z.object(updateNodeTool.schema);
    expect(() => schema.parse({ mapId: 'm1', nodeId: 'n1', autoProgress: 'auto' })).toThrow();
  });

  it('forwards autoProgress to the backend', async () => {
    const recorder = makeRecordingBackend();
    const result = await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      autoProgress: 'children',
    } as never);
    expect(recorder.lastUpdate).not.toBeNull();
    expect(recorder.lastUpdate?.fields).toMatchObject({ autoProgress: 'children' });
    // Confirm undefined fields were stripped (handler's clean-fields contract).
    expect('text' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect(result).toContain('autoProgress');
  });

  // #655 — parking a branch is an MCP write, not only a REST one.
  it('accepts parked: boolean and forwards it to the backend', async () => {
    const schema = z.object(updateNodeTool.schema);
    expect(schema.parse({ mapId: 'm1', nodeId: 'n1', parked: true }).parked).toBe(true);
    expect(() => schema.parse({ mapId: 'm1', nodeId: 'n1', parked: 'yes' })).toThrow();
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', parked: true } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ parked: true });
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', parked: false } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ parked: false });
  });

  it('create_node forwards parked to the backend', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'Later idea', parked: true } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ parked: true });
  });

  it('create_node forwards the caller sessionId (a fleet worker breaking down its own claim keeps it)', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'Subtask', sessionId: 'h:slot1:fleet-worker' } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ sessionId: 'h:slot1:fleet-worker' });
    expect('sessionId' in createNodeTool.schema).toBe(true);
  });

  it('omits autoProgress from the backend call when not provided', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      text: 'rename me',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ text: 'rename me' });
    expect('autoProgress' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });

  // Jenna housekeeping digest 2026-06-11 — `bulk_update_nodes` with a flat
  // `tags` array silently clobbered all other tags on a node, blocking any
  // reliable multi-sweep tagging strategy. The merge variants let the caller
  // add or remove specific tags without round-tripping a read first.
  it('forwards tagsAppend through to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      tagsAppend: ['SCOPE-REVIEW'],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ tagsAppend: ['SCOPE-REVIEW'] });
    expect('tags' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });

  it('forwards tagsRemove through to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      tagsRemove: ['NEEDS-PRIORITY'],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ tagsRemove: ['NEEDS-PRIORITY'] });
  });

  it('allows append + remove together for swap-style updates', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      tagsAppend: ['NEEDS-VERSION'],
      tagsRemove: ['STATUS-UNSET'],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      tagsAppend: ['NEEDS-VERSION'],
      tagsRemove: ['STATUS-UNSET'],
    });
  });
});

describe('create_node tool', () => {
  it('accepts autoProgress in the schema (symmetry with update_node)', () => {
    const schema = z.object(createNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'epic node',
      autoProgress: 'children',
    });
    expect(parsed.autoProgress).toBe('children');
  });

  it('forwards autoProgress to the backend on create', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'epic node',
      autoProgress: 'children',
    } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ autoProgress: 'children' });
  });

  // assigneeIds was settable on update_node but absent from create_node,
  // and the DB create path hardcoded an empty array — so an agent could
  // only assign work in a second call, and only ever discovered that by
  // reading the round trip. Both halves are covered: schema accepts it,
  // handler forwards it.
  it('accepts assigneeIds in the schema (symmetry with update_node)', () => {
    const schema = z.object(createNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'assigned task',
      assigneeIds: ['u-dan', 'u-mike'],
    });
    expect(parsed.assigneeIds).toEqual(['u-dan', 'u-mike']);
  });

  it('forwards assigneeIds to the backend on create', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'assigned task',
      assigneeIds: ['u-dan'],
    } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ assigneeIds: ['u-dan'] });
  });

  // Bug 2bee313d — created nodes without an estimate were silently
  // shipped as unestimated leaves, breaking forecasts and ready-node
  // picks. The handler must flag missing estimates back to the caller.
  it('flags missing estimate when none is provided', async () => {
    const recorder = makeRecordingBackend();
    const out = await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'unsized task',
    } as never);
    expect(out).toMatch(/no effort estimate set/i);
    expect(out).toMatch(/set_estimate/);
  });

  it('does not flag when an estimate is provided', async () => {
    const recorder = makeRecordingBackend();
    const out = await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'sized task',
      effortEstimate: 4,
    } as never);
    expect(out).not.toMatch(/no effort estimate set/i);
  });
});

// ── Soft-delete / restore (#107) ────────────────────────────────

describe('create_node tool — description and schema parity (#389)', () => {
  // create_node with a `description` argument returned success while the
  // node landed without one: the key was missing from the zod schema, so
  // parsing stripped it silently. A create_github_issue_from_node right
  // after then filed an issue with an empty body.
  it('accepts description in the schema and forwards it to the backend', async () => {
    const schema = z.object(createNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'ticket',
      description: '## Why\n\nbecause',
    });
    expect(parsed.description).toBe('## Why\n\nbecause');

    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, parsed as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ description: '## Why\n\nbecause' });
  });

  it('forwards tags, scopes and percentComplete on create', async () => {
    const parsed = z.object(createNodeTool.schema).parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'ticket',
      tags: ['a', 'b'],
      scopes: ['apps/workflows'],
      percentComplete: 40,
    });
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, parsed as never);
    expect(recorder.lastCreate?.fields).toMatchObject({
      tags: ['a', 'b'],
      scopes: ['apps/workflows'],
      percentComplete: 40,
    });
  });

  // The guard for the whole class: every data field update_node accepts
  // must be accepted by create_node too, unless it is update-only by
  // design. autoProgress, assigneeIds and description were each added
  // to create_node in separate fixes after being found missing at runtime;
  // this pins the set so the next field cannot slip through.
  it('create_node accepts every update_node field except the update-only ones', () => {
    const updateOnly = new Set([
      'nodeId', // addressing, not data
      'tagsAppend', // merge semantics only make sense against an existing set
      'tagsRemove',
      'blockedReason', // a node is blocked after it exists, not at birth
      'clearLinkedPr', // repairs an existing PR mirror; a new node has none
      'reportedBy', // a new node's reporter is its caller (#490); crediting someone else is a later, admin-only rewrite (My page 3/7)
    ]);
    const createKeys = new Set(Object.keys(createNodeTool.schema));
    const missing = Object.keys(updateNodeTool.schema).filter(
      (k) => !updateOnly.has(k) && !createKeys.has(k),
    );
    expect(missing).toEqual([]);
  });
});

describe('update_node tool — assigneeIds', () => {
  it('forwards an assignee set to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      assigneeIds: ['u-dan', 'u-mike'],
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ assigneeIds: ['u-dan', 'u-mike'] });
  });

  it('forwards an empty array as a clear, not an omission', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      assigneeIds: [],
    } as never);
    expect(recorder.lastUpdate?.fields.assigneeIds).toEqual([]);
  });
});

describe('restore_node tool', () => {
  it('forwards recursive: true through to the backend', async () => {
    const calls: Array<{ mapId: string; nodeId: string; opts?: { recursive?: boolean } }> = [];
    const recorder = makeRecordingBackend();
    recorder.backend.restoreNode = async (mapId, nodeId, opts) => {
      calls.push({ mapId, nodeId, opts });
      return { restoredIds: [nodeId, 'child1', 'child2'], node: null };
    };
    const out = await restoreNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      recursive: true,
    } as never);
    expect(calls).toEqual([{ mapId: 'm1', nodeId: 'n1', opts: { recursive: true } }]);
    expect(out).toContain('Restored 3');
  });

  it('defaults recursive to false when omitted', async () => {
    const seen: Array<{ recursive?: boolean }> = [];
    const recorder = makeRecordingBackend();
    recorder.backend.restoreNode = async (_m, _n, opts) => {
      seen.push(opts ?? {});
      return { restoredIds: ['n1'], node: null };
    };
    await restoreNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
    } as never);
    expect(seen[0]).toEqual({ recursive: false });
  });
});

describe('list_recently_deleted tool', () => {
  it('returns "No nodes" when the Trash is empty', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.listDeleted = async () => [];
    const out = await listRecentlyDeletedTool.handler(recorder.backend, {
      mapId: 'm1',
    } as never);
    expect(out).toContain('No nodes in the Trash');
  });

  it('formats one line per trashed root', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.listDeleted = async () => [
      {
        id: 'n1',
        mapId: 'm1',
        parentId: 'root',
        text: 'Backlog',
        deletedAt: '2026-06-04T13:04:22Z',
        effortEstimate: null,
        percentComplete: 0,
      },
      {
        id: 'n2',
        mapId: 'm1',
        parentId: 'root',
        text: 'GitHub Inbox',
        deletedAt: '2026-06-04T13:04:18Z',
        effortEstimate: null,
        percentComplete: null,
      },
    ];
    const out = await listRecentlyDeletedTool.handler(recorder.backend, {
      mapId: 'm1',
    } as never);
    expect(out).toMatch(/^2 node\(s\) in Trash:/);
    expect(out).toContain('Backlog');
    expect(out).toContain('GitHub Inbox');
    expect(out).toContain('id: n1');
    expect(out).toContain('id: n2');
  });

  it('forwards sinceDays + limit to the backend', async () => {
    const seen: Array<{ mapId: string; opts?: { sinceDays?: number; limit?: number } }> = [];
    const recorder = makeRecordingBackend();
    recorder.backend.listDeleted = async (mapId, opts) => {
      seen.push({ mapId, opts });
      return [];
    };
    await listRecentlyDeletedTool.handler(recorder.backend, {
      mapId: 'm1',
      sinceDays: 7,
      limit: 100,
    } as never);
    expect(seen[0]).toEqual({ mapId: 'm1', opts: { sinceDays: 7, limit: 100 } });
  });
});

describe('search_nodes tool — parentId filter', () => {
  function buildBucketMap(): MapDetail {
    const node = (id: string, parentId: string | null, childrenIds: string[]): NodeWithComputed =>
      ({
        id,
        mapId: 'm1',
        parentId,
        childrenIds,
        text: id,
        description: null,
        effortEstimate: null,
        actualEffort: null,
        percentComplete: null,
        status: null,
        assigneeIds: [],
        priority: null,
        dueDate: null,
        startDate: null,
        tags: [],
        dependencies: [],
        versionId: null,
        cycleId: null,
        externalLinks: [],
        attachments: [],
        collapsed: false,
        createdAt: '2026-06-10T00:00:00Z',
        updatedAt: '2026-06-10T00:00:00Z',
        claimedBySession: null,
        claimedAt: null,
        computedEffort: 0,
        computedProgress: 0,
        healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: { id: 'm1', rootNodeId: 'root' } as unknown as MapDetail['map'],
      nodes: [
        node('root', null, ['bucket-a', 'bucket-b']),
        node('bucket-a', 'root', ['a-leaf-1', 'a-leaf-2']),
        node('a-leaf-1', 'bucket-a', []),
        node('a-leaf-2', 'bucket-a', []),
        node('bucket-b', 'root', ['b-leaf']),
        node('b-leaf', 'bucket-b', []),
      ],
    };
  }

  it('returns only the direct children of the given parent', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildBucketMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      parentId: 'bucket-a',
    } as never);
    expect(out).toContain('Found 2 node(s)');
    expect(out).toContain('id: a-leaf-1');
    expect(out).toContain('id: a-leaf-2');
    expect(out).not.toContain('id: b-leaf');
    expect(out).not.toContain('id: bucket-b');
    expect(out).not.toContain('id: bucket-a');
  });

  it('composes with leavesOnly (children of a parent that are themselves leaves)', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildBucketMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      parentId: 'root',
      leavesOnly: true,
    } as never);
    expect(out).toContain('No nodes');
    expect(out).toContain('parentId=root');
    expect(out).toContain('leavesOnly=true');
  });

  it('reports child count on non-leaf result lines', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildBucketMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      parentId: 'root',
    } as never);
    expect(out).toMatch(/bucket-a[^\n]*\(2 children\)/);
    expect(out).toMatch(/bucket-b[^\n]*\(1 child\)/);
  });
});

// Jenna housekeeping digest 2026-06-11 tick 20:38 (§8.1 beta-feedback
// #9) — `bulk_assign_to_version` was wrongly reported as a no-op for
// 26 leaves that survived 6 re-runs in one day. Root cause was on the
// READ side: a leaf with an explicit versionId=V2 sat under an epic
// parent still carrying versionId=Unversioned, and the ancestor walk
// kept climbing past the explicit assignment. The fix lets the first
// non-null versionId on the path decide membership.
describe('search_nodes tool — versionId ancestor-walk', () => {
  function buildMixedVersionMap(): MapDetail {
    const node = (
      id: string,
      parentId: string | null,
      childrenIds: string[],
      versionId: string | null,
    ): NodeWithComputed =>
      ({
        id,
        mapId: 'm1',
        parentId,
        childrenIds,
        text: id,
        description: null,
        effortEstimate: null,
        actualEffort: null,
        percentComplete: null,
        status: null,
        assigneeIds: [],
        priority: null,
        dueDate: null,
        startDate: null,
        tags: [],
        dependencies: [],
        versionId,
        cycleId: null,
        externalLinks: [],
        attachments: [],
        collapsed: false,
        createdAt: '2026-06-11T00:00:00Z',
        updatedAt: '2026-06-11T00:00:00Z',
        claimedBySession: null,
        claimedAt: null,
        computedEffort: 0,
        computedProgress: 0,
        healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: { id: 'm1', rootNodeId: 'root' } as unknown as MapDetail['map'],
      nodes: [
        node('root', null, ['epic'], null),
        // The Jenna-2026-06-11 shape: epic explicitly Unversioned, leaf
        // explicitly V2. The leaf must NOT be reported as in-Unversioned.
        node('epic', 'root', ['leaf-v2', 'leaf-inherits', 'leaf-other'], 'unversioned-uuid'),
        node('leaf-v2', 'epic', [], 'v2-uuid'),
        node('leaf-inherits', 'epic', [], null),
        node('leaf-other', 'epic', [], 'v1-uuid'),
      ],
    };
  }

  it("doesn't report a child with explicit versionId as belonging to the parent's version", async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildMixedVersionMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      versionId: 'unversioned-uuid',
    } as never);
    // Explicit-versionId children of the Unversioned epic are NOT
    // pulled in; only the epic itself and its null-versionId child
    // (which inherits the epic's assignment) match.
    expect(out).not.toContain('id: leaf-v2');
    expect(out).not.toContain('id: leaf-other');
    expect(out).toContain('id: epic');
    expect(out).toContain('id: leaf-inherits');
  });

  it('still inherits ancestor version when the child has no explicit assignment', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildMixedVersionMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      versionId: 'v2-uuid',
    } as never);
    // Only the explicitly-V2 leaf shows up — the V1-leaf doesn't,
    // the Unversioned-epic doesn't, and the inheriting leaf
    // (which would inherit Unversioned from its epic) doesn't.
    expect(out).toContain('id: leaf-v2');
    expect(out).not.toContain('id: leaf-other');
    expect(out).not.toContain('id: epic');
    expect(out).not.toContain('id: leaf-inherits');
  });
});

describe('search_nodes tool — unversioned filter (#189)', () => {
  // Same fixture as the versionId ancestor-walk suite: root has no
  // version anywhere on its path; everything under `epic` has an
  // effective version (own or inherited).
  function buildMixedVersionMap(): MapDetail {
    const node = (
      id: string,
      parentId: string | null,
      childrenIds: string[],
      versionId: string | null,
    ): NodeWithComputed =>
      ({
        id,
        mapId: 'm1',
        parentId,
        childrenIds,
        text: id,
        description: null,
        effortEstimate: null,
        actualEffort: null,
        percentComplete: null,
        status: null,
        assigneeIds: [],
        priority: null,
        dueDate: null,
        startDate: null,
        tags: [],
        dependencies: [],
        versionId,
        cycleId: null,
        externalLinks: [],
        attachments: [],
        collapsed: false,
        createdAt: '2026-07-23T00:00:00Z',
        updatedAt: '2026-07-23T00:00:00Z',
        claimedBySession: null,
        claimedAt: null,
        computedEffort: 0,
        computedProgress: 0,
        healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: { id: 'm1', rootNodeId: 'root' } as unknown as MapDetail['map'],
      nodes: [
        node('root', null, ['epic', 'orphan-leaf'], null),
        node('epic', 'root', ['leaf-v2', 'leaf-inherits'], 'unversioned-uuid'),
        node('leaf-v2', 'epic', [], 'v2-uuid'),
        node('leaf-inherits', 'epic', [], null),
        // The §8.1 target: no version on itself OR any ancestor.
        node('orphan-leaf', 'root', [], null),
      ],
    };
  }

  it('matches only nodes with no effective version on the whole ancestor path', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildMixedVersionMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      unversioned: true,
    } as never);
    expect(out).toContain('id: orphan-leaf');
    expect(out).toContain('id: root');
    // Inheriting leaf is covered by its epic's version — must NOT be
    // reported, or the §8.1 sweep would re-assign it every tick.
    expect(out).not.toContain('id: leaf-inherits');
    expect(out).not.toContain('id: leaf-v2');
    expect(out).not.toContain('id: epic');
  });

  it('combines with leavesOnly for the §8.1 sweep shape', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildMixedVersionMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      unversioned: true,
      leavesOnly: true,
    } as never);
    expect(out).toContain('id: orphan-leaf');
    expect(out).not.toContain('id: root');
  });

  it('reports the filter in the empty-result message', async () => {
    const recorder = makeRecordingBackend();
    const map = buildMixedVersionMap();
    // Give every node an effective version → no unversioned nodes left.
    map.nodes = map.nodes.map((n) =>
      n.id === 'root' ? ({ ...n, versionId: 'v1-uuid' } as typeof n) : n,
    );
    recorder.backend.getMap = async () => map;
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      unversioned: true,
    } as never);
    expect(out).toContain('unversioned=true');
    expect(out).toContain('No nodes');
  });
});

describe('search_nodes tool — statusIsNull filter (#189 sibling, §8.5)', () => {
  it('matches only nodes whose own status is null', async () => {
    const recorder = makeRecordingBackend();
    const base = {
      mapId: 'm1',
      description: null,
      effortEstimate: null,
      actualEffort: null,
      percentComplete: null,
      assigneeIds: [],
      priority: null,
      dueDate: null,
      startDate: null,
      tags: [],
      dependencies: [],
      versionId: null,
      cycleId: null,
      externalLinks: [],
      attachments: [],
      collapsed: false,
      createdAt: '2026-07-23T00:00:00Z',
      updatedAt: '2026-07-23T00:00:00Z',
      claimedBySession: null,
      claimedAt: null,
      computedEffort: 0,
      computedProgress: 0,
      healthSignal: 'on_track',
    };
    recorder.backend.getMap = async () =>
      ({
        map: { id: 'm1', rootNodeId: 'root' },
        nodes: [
          { ...base, id: 'root', parentId: null, childrenIds: ['a', 'b'], text: 'root', status: null },
          { ...base, id: 'a', parentId: 'root', childrenIds: [], text: 'a', status: 'todo' },
          { ...base, id: 'b', parentId: 'root', childrenIds: [], text: 'b', status: null },
        ],
      }) as unknown as MapDetail;
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      statusIsNull: true,
      leavesOnly: true,
    } as never);
    expect(out).toContain('id: b');
    expect(out).not.toContain('id: a');
    expect(out).not.toContain('id: root');
  });
});

describe('search_nodes tool — phaseId ancestor-walk', () => {
  function buildPhaseMap(): MapDetail {
    const node = (
      id: string,
      parentId: string | null,
      childrenIds: string[],
      phaseId: string | null,
    ): NodeWithComputed =>
      ({
        id,
        mapId: 'm1',
        parentId,
        childrenIds,
        text: id,
        description: null,
        effortEstimate: null,
        actualEffort: null,
        percentComplete: null,
        status: null,
        assigneeIds: [],
        priority: null,
        dueDate: null,
        startDate: null,
        tags: [],
        dependencies: [],
        versionId: null,
        cycleId: null,
        phaseId,
        externalLinks: [],
        attachments: [],
        collapsed: false,
        createdAt: '2026-07-19T00:00:00Z',
        updatedAt: '2026-07-19T00:00:00Z',
        claimedBySession: null,
        claimedAt: null,
        computedEffort: 0,
        computedProgress: 0,
        healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: {
        id: 'm1',
        rootNodeId: 'root',
        phases: [
          { id: 'ph-mvp', name: 'MVP', position: 0 },
          { id: 'ph-later', name: 'Later', position: 1 },
        ],
      } as unknown as MapDetail['map'],
      nodes: [
        node('root', null, ['epic'], null),
        node('epic', 'root', ['leaf-inherits', 'leaf-later'], 'ph-mvp'),
        node('leaf-inherits', 'epic', [], null),
        node('leaf-later', 'epic', [], 'ph-later'),
      ],
    };
  }

  it('inherits the ancestor phase, with an explicit child phase overriding', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildPhaseMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      phaseId: 'ph-mvp',
    } as never);
    expect(out).toContain('id: epic');
    expect(out).toContain('id: leaf-inherits');
    expect(out).not.toContain('id: leaf-later');
    expect(out).not.toContain('id: root');
  });

  it('matches an explicitly-phased leaf under a differently-phased epic', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildPhaseMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      phaseId: 'ph-later',
    } as never);
    expect(out).toContain('id: leaf-later');
    expect(out).not.toContain('id: epic');
    expect(out).not.toContain('id: leaf-inherits');
  });
});

// Requirements register — requirementId marks a node as a business
// requirement (unique per map); requirementPriority is MoSCoW. Both must
// round-trip through create_node AND update_node or the register is
// invisible to MCP agents (the CLAUDE.md layer-6 failure mode).
describe('requirement fields', () => {
  it('accepts requirementId + requirementPriority on update_node', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      requirementId: 'MAN-01',
      requirementPriority: 'must',
    });
    expect(parsed.requirementId).toBe('MAN-01');
    expect(parsed.requirementPriority).toBe('must');
  });

  it('rejects unknown requirementPriority values', () => {
    const schema = z.object(updateNodeTool.schema);
    expect(() =>
      schema.parse({ mapId: 'm1', nodeId: 'n1', requirementPriority: 'urgent' }),
    ).toThrow();
  });

  it('accepts null to clear both fields', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      requirementId: null,
      requirementPriority: null,
    });
    expect(parsed.requirementId).toBeNull();
    expect(parsed.requirementPriority).toBeNull();
  });

  it('forwards requirement fields to the backend on update', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      requirementId: 'DOK-08',
      requirementPriority: 'should',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      requirementId: 'DOK-08',
      requirementPriority: 'should',
    });
  });

  it('forwards requirement fields to the backend on create', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'Mandate können liquidiert werden',
      requirementId: 'MAN-15',
      requirementPriority: 'could',
    } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({
      requirementId: 'MAN-15',
      requirementPriority: 'could',
    });
  });

  it('forwards requirementText on update', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      requirementText: 'Mandate können liquidiert werden.',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      requirementText: 'Mandate können liquidiert werden.',
    });
  });

  it('forwards verification fields on update', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      verificationText: '1. Einloggen\n2. Mandat öffnen\n\n**Erwartet:** Badge sichtbar',
      verificationUrl: 'https://staging.example.com/mandates',
      verificationVideoUrl: 'https://videos.example.com/man-14.mp4',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      verificationText: '1. Einloggen\n2. Mandat öffnen\n\n**Erwartet:** Badge sichtbar',
      verificationUrl: 'https://staging.example.com/mandates',
      verificationVideoUrl: 'https://videos.example.com/man-14.mp4',
    });
  });

  // The MCP setter is how the how-to-verify text, the deep link and the demo
  // video actually get onto a requirement — an agent-written register with
  // no way to set the video field leaves the review surface half-empty.
  //
  // Asserted against the zod shape, not just the handler: the handler
  // spreads `...fields` through verbatim, so it forwards a field that the
  // schema never declared — and the schema is the entire MCP surface an
  // agent sees. A handler-only test passes with layer 6 missing.
  it('declares verificationVideoUrl on the update_node schema', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      verificationText: '1. Einloggen\n2. Prüfen',
      verificationUrl: 'https://staging.example.com/mandates',
      verificationVideoUrl: 'https://videos.example.com/man-14.mp4',
    });
    expect(parsed.verificationText).toBe('1. Einloggen\n2. Prüfen');
    expect(parsed.verificationUrl).toBe('https://staging.example.com/mandates');
    expect(parsed.verificationVideoUrl).toBe('https://videos.example.com/man-14.mp4');
  });

  it('declares verificationVideoUrl on the create_node schema', () => {
    const schema = z.object(createNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'Neue Anforderung',
      verificationVideoUrl: 'https://videos.example.com/admin-demo.mp4',
    });
    expect(parsed.verificationVideoUrl).toBe('https://videos.example.com/admin-demo.mp4');
  });

  it('accepts null on verificationVideoUrl to clear it', () => {
    const schema = z.object(updateNodeTool.schema);
    expect(schema.parse({ mapId: 'm1', nodeId: 'n1', verificationVideoUrl: null })
      .verificationVideoUrl).toBeNull();
  });

  it('clears verificationVideoUrl when explicitly set to null', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      verificationVideoUrl: null,
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ verificationVideoUrl: null });
  });

  // Same reasoning as verificationVideoUrl above, and the same trap: the
  // handler spreads `...fields`, so a handler-level assertion passes even
  // when the zod shape never declares the field — and the shape is the
  // whole MCP surface. The recording pipeline writes a poster.jpg per
  // clip; an agent that cannot name the field has nowhere to put it.
  it('declares verificationVideoPosterUrl on the update_node schema', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      nodeId: 'n1',
      verificationVideoPosterUrl: 'https://videos.example.com/man-14-poster.jpg',
    });
    expect(parsed.verificationVideoPosterUrl).toBe(
      'https://videos.example.com/man-14-poster.jpg',
    );
  });

  it('declares verificationVideoPosterUrl on the create_node schema', () => {
    const schema = z.object(createNodeTool.schema);
    const parsed = schema.parse({
      mapId: 'm1',
      parentId: 'p1',
      text: 'Neue Anforderung',
      verificationVideoPosterUrl: 'https://videos.example.com/admin-demo-poster.jpg',
    });
    expect(parsed.verificationVideoPosterUrl).toBe(
      'https://videos.example.com/admin-demo-poster.jpg',
    );
  });

  it('accepts null on verificationVideoPosterUrl to clear it', () => {
    const schema = z.object(updateNodeTool.schema);
    expect(
      schema.parse({ mapId: 'm1', nodeId: 'n1', verificationVideoPosterUrl: null })
        .verificationVideoPosterUrl,
    ).toBeNull();
  });

  it('forwards verificationVideoPosterUrl through to the backend', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      verificationVideoPosterUrl: 'https://videos.example.com/man-14-poster.jpg',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({
      verificationVideoPosterUrl: 'https://videos.example.com/man-14-poster.jpg',
    });
  });

  it('forwards verification fields on create', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'Neue Anforderung',
      verificationText: 'Prüfen im Admin-Panel',
      verificationUrl: 'https://staging.example.com/admin',
      verificationVideoUrl: 'https://videos.example.com/admin-demo.mp4',
    } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({
      verificationText: 'Prüfen im Admin-Panel',
      verificationUrl: 'https://staging.example.com/admin',
      verificationVideoUrl: 'https://videos.example.com/admin-demo.mp4',
    });
  });

  it('omits requirement fields from the backend call when not provided', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      text: 'rename me',
    } as never);
    expect('requirementId' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect('requirementPriority' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect('verificationText' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect('verificationUrl' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
    expect('verificationVideoUrl' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });
});

// Jenna housekeeping digest 2026-06-11 (§8.6) — `unestimated:true`
// without a status-exclusion filter returns thousands of done leaves
// whose effortEstimate is null, drowning out the actionable subset.
// `notStatus:"done"` collapses the post-filter back to one call.
describe('search_nodes tool — notStatus filter', () => {
  function buildStatusMap(): MapDetail {
    const node = (id: string, status: string | null): NodeWithComputed =>
      ({
        id,
        mapId: 'm1',
        parentId: 'root',
        childrenIds: [],
        text: id,
        description: null,
        effortEstimate: null,
        actualEffort: null,
        percentComplete: null,
        status,
        assigneeIds: [],
        priority: null,
        dueDate: null,
        startDate: null,
        tags: [],
        dependencies: [],
        versionId: null,
        cycleId: null,
        externalLinks: [],
        attachments: [],
        collapsed: false,
        createdAt: '2026-06-10T00:00:00Z',
        updatedAt: '2026-06-10T00:00:00Z',
        claimedBySession: null,
        claimedAt: null,
        computedEffort: 0,
        computedProgress: 0,
        healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: { id: 'm1', rootNodeId: 'root' } as unknown as MapDetail['map'],
      nodes: [
        { ...node('root', null), parentId: null } as NodeWithComputed,
        node('todo-1', 'todo'),
        node('inprogress-1', 'in_progress'),
        node('done-1', 'done'),
        node('done-2', 'done'),
      ],
    };
  }

  it('excludes nodes matching the given status', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildStatusMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: '*',
      notStatus: 'done',
    } as never);
    expect(out).toContain('id: todo-1');
    expect(out).toContain('id: inprogress-1');
    expect(out).not.toContain('id: done-1');
    expect(out).not.toContain('id: done-2');
  });

  it('reports notStatus in the empty-result filter line', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => buildStatusMap();
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: 'nope',
      notStatus: 'done',
    } as never);
    expect(out).toContain('No nodes matching');
    expect(out).toContain('notStatus=done');
  });
});

// Phase column — node.phaseId references a PhaseDef.id from the map's
// `phases` list (statusWorkflow idiom). Must round-trip through
// create_node AND update_node (the CLAUDE.md layer-6 failure mode), and
// null must clear it.
describe('phase fields', () => {
  it('accepts phaseId on update_node', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({ mapId: 'm1', nodeId: 'n1', phaseId: 'ph-1' });
    expect(parsed.phaseId).toBe('ph-1');
  });

  it('accepts null to clear the phase', () => {
    const schema = z.object(updateNodeTool.schema);
    const parsed = schema.parse({ mapId: 'm1', nodeId: 'n1', phaseId: null });
    expect(parsed.phaseId).toBeNull();
  });

  it('forwards phaseId to the backend on update (set)', async () => {
    const recorder = makeRecordingBackend();
    const out = await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      phaseId: 'ph-1',
    } as never);
    expect(recorder.lastUpdate?.fields).toMatchObject({ phaseId: 'ph-1' });
    expect(out).toContain('phaseId');
  });

  it('forwards phaseId: null to the backend on update (clear)', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      phaseId: null,
    } as never);
    // null is a real value (clear), not an omitted field — it must survive
    // the handler's undefined-stripping.
    expect(recorder.lastUpdate?.fields).toMatchObject({ phaseId: null });
    expect('phaseId' in (recorder.lastUpdate?.fields ?? {})).toBe(true);
  });

  it('forwards phaseId to the backend on create', async () => {
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      parentId: 'p1',
      text: 'phased task',
      phaseId: 'ph-2',
    } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ phaseId: 'ph-2' });
  });

  it('omits phaseId from the backend call when not provided', async () => {
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, {
      mapId: 'm1',
      nodeId: 'n1',
      text: 'rename me',
    } as never);
    expect('phaseId' in (recorder.lastUpdate?.fields ?? {})).toBe(false);
  });
});

describe('search_nodes tool — phase name in output', () => {
  it('renders the phase NAME (resolved via map.phases), not the raw id', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => ({
      map: {
        id: 'm1',
        rootNodeId: 'root',
        phases: [{ id: 'ph-1', name: 'M1 – Grundgerüst', position: 0 }],
      } as unknown as MapDetail['map'],
      nodes: [
        {
          id: 'n1',
          mapId: 'm1',
          parentId: null,
          childrenIds: [],
          text: 'phased node',
          description: null,
          effortEstimate: null,
          actualEffort: null,
          percentComplete: null,
          status: null,
          assigneeIds: [],
          priority: null,
          dueDate: null,
          startDate: null,
          tags: [],
          dependencies: [],
          versionId: null,
          cycleId: null,
          phaseId: 'ph-1',
          externalLinks: [],
          attachments: [],
          collapsed: false,
          createdAt: '2026-07-16T00:00:00Z',
          updatedAt: '2026-07-16T00:00:00Z',
          claimedBySession: null,
          claimedAt: null,
          computedEffort: 0,
          computedProgress: 0,
          healthSignal: 'on_track',
        } as unknown as NodeWithComputed,
      ],
    });
    const out = await searchNodesTool.handler(recorder.backend, {
      mapId: 'm1',
      query: 'phased',
    } as never);
    expect(out).toContain('phase: M1 – Grundgerüst');
  });
});

describe('clear_blocker tool', () => {
  it('goes through unblockNode (the one-call undo), not a blockedReason-only update', async () => {
    const rec = makeRecordingBackend();
    const out = await clearBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'n-blocked' } as never);
    expect(rec.lastUnblock).toEqual({ mapId: 'm1', nodeId: 'n-blocked' });
    // The old implementation wrote {blockedReason: null} via updateNode and
    // left status=blocked — the node stayed out of the queue.
    expect(rec.lastUpdate).toBeNull();
    expect(out).toContain('status reset to todo');
    expect(out).toContain('"blocked" tag removed');
  });

  it('returns its normal message when the issue label came off, and warns when it did not (#622)', async () => {
    const rec = makeRecordingBackend();
    const out = await clearBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'n-blocked' } as never);
    expect(out).toBe('Released "stub" (n-blocked): blockedReason cleared, "blocked" tag removed, status reset to todo — pullable again.');

    const failing = {
      ...rec.backend,
      unblockNode: async (_m: string, nodeId: string) => ({
        node: { id: nodeId, text: 'stub', status: 'todo', claimedBySession: null },
        statusReset: true,
        labelError: 'Forge API error 500',
      }),
    } as ToolBackend;
    const warned = await clearBlockerTool.handler(failing, { mapId: 'm1', nodeId: 'n-blocked' } as never);
    expect(warned.split('\n')[0]).toBe(out);
    expect(warned).toContain('the "blocked" label is still on the linked issue');
    expect(warned).toContain('Forge API error 500');
  });
});

describe('flag_blocker tool', () => {
  it('without a kind: the plain blocker, and says it is classified in an hour', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: 'waiting on legal' } as never);
    expect(rec.lastFlag).toEqual({ mapId: 'm1', nodeId: 'leaf', input: { reason: 'waiting on legal' } });
    expect(rec.lastUpdate).toBeNull();
    expect(out).toContain('Flagged leaf as blocked: "waiting on legal".');
    expect(out).toContain('classified in an hour');
  });

  it('question: passes kind, answerer and options, and names the card', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, {
      mapId: 'm1', nodeId: 'leaf', reason: 'Stripe or Adyen?', kind: 'question', answerer: 'Rita', options: ['Stripe', 'Adyen'],
    } as never);
    expect(rec.lastFlag?.input).toEqual({ reason: 'Stripe or Adyen?', kind: 'question', answerer: 'Rita', options: ['Stripe', 'Adyen'] });
    expect(out).toContain('Questions card');
    expect(out).toContain('answerer: Rita');
    expect(out).toContain('Stripe | Adyen');
  });

  it('question: passes what an option does to the ticket (optionNext)', async () => {
    const rec = makeRecordingBackend();
    const optionNext = { 'I test it myself, close': 'done' };
    await flagBlockerTool.handler(rec.backend, {
      mapId: 'm1', nodeId: 'leaf', reason: 'Who tests it?', kind: 'question', options: ['I test it myself, close', 'Fleet can do it'], optionNext,
    } as never);
    expect(rec.lastFlag?.input).toMatchObject({ optionNext });
    expect(flagBlockerTool.schema.optionNext.safeParse(optionNext).success).toBe(true);
    expect(flagBlockerTool.schema.optionNext.safeParse({ x: 'close' }).success).toBe(false);
  });

  it('question under a parked branch: held, with the un-park call — not a promise of an ask (#701)', async () => {
    const rec = makeRecordingBackend();
    const backend = {
      ...rec.backend,
      flagBlocker: async (mapId: string, nodeId: string, input: Parameters<ToolBackend['flagBlocker']>[2]) => ({
        ...(await rec.backend.flagBlocker(mapId, nodeId, input)),
        heldByParked: [{ id: 'later', text: 'Later ideas' }],
      }),
    } as ToolBackend;
    const out = await flagBlockerTool.handler(backend, { mapId: 'm1', nodeId: 'leaf', reason: 'Stripe or Adyen?', kind: 'question' } as never);
    expect(out).toContain('held off the Questions card');
    expect(out).not.toContain('asked on the Questions card');
    expect(out).toContain('Held while parked: "Later ideas" (later) is parked');
    expect(out).toContain('update_node parked:false on later');
  });

  it('person-step: needs-human, no blocker', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: 'Upload the build to the store', kind: 'person-step', doneMeans: 'The store lists it' } as never);
    expect(rec.lastFlag?.input).toMatchObject({ kind: 'person-step', doneMeans: 'The store lists it' });
    expect(out).toContain('needs-human');
    expect(out).toContain('Next step (a person): Upload the build to the store');
  });

  it('session: the session tag, no to-do for a person; the description names the kind and its limits', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: 'Run deploy/store-screenshots.sh ios on the iMac', kind: 'session' } as never);
    expect(rec.lastFlag?.input).toEqual({ reason: 'Run deploy/store-screenshots.sh ios on the iMac', kind: 'session' });
    expect(out).toContain('Next step (a session): Run deploy/store-screenshots.sh ios on the iMac');
    expect(out).toContain('no person gets a to-do');
    expect(flagBlockerTool.description).toContain('"session" — work an agent can do, but only one with access the fleet lacks');
    expect(flagBlockerTool.description).toContain('NOT for accounts, payments, passwords, store consoles');
  });

  it('person-step without doneMeans is refused, nothing written', async () => {
    const rec = makeRecordingBackend();
    for (const doneMeans of [undefined, '  ']) {
      await expect(flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: 'Upload the build', kind: 'person-step', doneMeans } as never)).rejects.toThrow(/doneMeans/);
    }
    expect(rec.lastFlag).toBeNull();
  });

  it('external: passes recheckDays and names the re-check date', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: 'LOKE sends the keys', kind: 'external', recheckDays: 7 } as never);
    expect(rec.lastFlag?.input).toEqual({ reason: 'LOKE sends the keys', kind: 'external', recheckDays: 7 });
    expect(out).toContain('asked again on 2026-11-26');
  });

  it('waits-on: a dependency, no blocker — reason may be empty', async () => {
    const rec = makeRecordingBackend();
    const out = await flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: '', kind: 'waits-on', waitsOn: '#62' } as never);
    expect(rec.lastFlag?.input).toEqual({ reason: '', kind: 'waits-on', waitsOn: '#62' });
    expect(out).toContain('now depends on "Merge the API PR" (dep-1)');
    expect(out).toContain('no blocker');
  });

  it('refuses an empty reason for every kind but waits-on', async () => {
    const rec = makeRecordingBackend();
    await expect(flagBlockerTool.handler(rec.backend, { mapId: 'm1', nodeId: 'leaf', reason: '  ', kind: 'question' } as never)).rejects.toThrow('reason');
    expect(rec.lastFlag).toBeNull();
  });

  it('the zod schema takes the kinds and nothing else', () => {
    const kind = flagBlockerTool.schema.kind;
    for (const k of ['question', 'person-step', 'session', 'external', 'waits-on']) expect(kind.safeParse(k).success).toBe(true);
    expect(kind.safeParse('vendor').success).toBe(false);
    expect(kind.safeParse(undefined).success).toBe(true);
  });

  it('warns that a blocker on a container holds its subtree (Phase 2.5, 25.10.2026)', async () => {
    const rec = makeRecordingBackend();
    const backend = {
      ...rec.backend,
      flagBlocker: async () => ({ node: { id: 'phase', childrenIds: ['a', 'b', 'c'] } as unknown as NodeWithComputed, kind: null }),
    } as ToolBackend;
    const out = await flagBlockerTool.handler(backend, { mapId: 'm1', nodeId: 'phase', reason: 'cannot do a container' } as never);
    expect(out).toContain('Flagged phase as blocked');
    expect(out).toContain('3 child node(s)');
    expect(out).toContain('flag that child instead');
  });
});

describe('search_nodes tool — issue references (#348)', () => {
  function issueMap(): MapDetail {
    const node = (id: string, text: string, externalIds: string[], description: string | null = null): NodeWithComputed =>
      ({
        id, mapId: 'm1', parentId: 'root', childrenIds: [], text, description,
        effortEstimate: null, actualEffort: null, percentComplete: null, status: null, assigneeIds: [], priority: null,
        dueDate: null, startDate: null, tags: [], dependencies: [], versionId: null, cycleId: null,
        externalLinks: externalIds.map((externalId) => ({ provider: 'github', externalId, url: 'u', syncEnabled: true })),
        attachments: [], collapsed: false, createdAt: '2026-06-10T00:00:00Z', updatedAt: '2026-06-10T00:00:00Z',
        claimedBySession: null, claimedAt: null, computedEffort: 0, computedProgress: 0, healthSignal: 'on_track',
      }) as unknown as NodeWithComputed;
    return {
      map: { id: 'm1', rootNodeId: 'root' } as unknown as MapDetail['map'],
      nodes: [
        node('linked', 'Login page renders blank', ['FulcrumCRM/crm#9307']),
        node('mentions', 'Unrelated', [], 'see also #9307 in the notes'),
        node('longer', 'Other ticket', ['FulcrumCRM/crm#93070']),
        node('other-repo', 'Same number elsewhere', ['dan/other#9307']),
      ],
    };
  }

  it('a query that is an issue ref finds the node LINKED to it (exact number), besides text matches', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => issueMap();
    const out = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '#9307' } as never);
    expect(out).toContain('id: linked');
    expect(out).toContain('id: mentions'); // description text match, as before
    expect(out).toContain('id: other-repo');
    expect(out).not.toContain('id: longer'); // #93070 is a different issue
  });

  it('issueRef with a repo is the exact existence check', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => issueMap();
    const out = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '*', issueRef: 'fulcrumcrm/crm#9307' } as never);
    expect(out).toContain('Found 1 node(s)');
    expect(out).toContain('id: linked');
  });

  it('issueRef as a bare number matches any repo; a malformed ref is explained', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => issueMap();
    const any = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '*', issueRef: '9307' } as never);
    expect(any).toContain('Found 2 node(s)');
    const bad = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '*', issueRef: 'crm 9307' } as never);
    expect(bad).toMatch(/not an issue reference/);
    // A forgotten `#` after the repo is refused, not misread as crm930#7.
    const noHash = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '*', issueRef: 'FulcrumCRM/crm9307' } as never);
    expect(noHash).toMatch(/not an issue reference/);
  });

  it('a bare number in the text query stays text — it does not pull in linked nodes', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => issueMap();
    const out = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: '9307' } as never);
    expect(out).toContain('id: mentions'); // description text
    expect(out).not.toContain('id: linked');
  });

  it('the query ref is case-insensitive and issueRef narrows a real text query', async () => {
    const recorder = makeRecordingBackend();
    recorder.backend.getMap = async () => issueMap();
    const upper = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: 'FULCRUMCRM/CRM#9307' } as never);
    expect(upper).toContain('id: linked');
    const narrowed = await searchNodesTool.handler(recorder.backend, { mapId: 'm1', query: 'Same number', issueRef: '#9307' } as never);
    expect(narrowed).toContain('Found 1 node(s)');
    expect(narrowed).toContain('id: other-repo');
  });
});

describe('estimateSource round trip (#318)', () => {
  it('create_node and update_node accept it and forward it', async () => {
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      expect(schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', estimateSource: 'ai' }).estimateSource).toBe('ai');
      expect(schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', estimateSource: null }).estimateSource).toBeNull();
      expect(() => schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', estimateSource: 'human' })).toThrow();
    }
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'x', effortEstimate: 2, estimateSource: 'ai' } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ effortEstimate: 2, estimateSource: 'ai' });
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', estimateSource: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ estimateSource: null });
  });
});

describe('descriptionSource round trip (AI brief drafts)', () => {
  it('create_node and update_node accept it and forward it', async () => {
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      expect(schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', descriptionSource: 'ai' }).descriptionSource).toBe('ai');
      expect(schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', descriptionSource: null }).descriptionSource).toBeNull();
      expect(() => schema.parse({ mapId: 'm', nodeId: 'n', parentId: 'p', text: 't', descriptionSource: 'human' })).toThrow();
    }
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'x', description: 'Do it.', descriptionSource: 'ai' } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ description: 'Do it.', descriptionSource: 'ai' });
    // "Accept" on an AI brief.
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', descriptionSource: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ descriptionSource: null });
  });
});

describe('scopesSource round trip (same files: AI scope drafts)', () => {
  it('create_node and update_node accept it and forward it with the scopes', async () => {
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      const base = { mapId: 'm', nodeId: 'n', parentId: 'p', text: 't' };
      expect(schema.parse({ ...base, scopes: ['packages/server/src/services/wiki.ts'], scopesSource: 'ai' }).scopesSource).toBe('ai');
      expect(schema.parse({ ...base, scopesSource: null }).scopesSource).toBeNull();
      expect(() => schema.parse({ ...base, scopesSource: 'person' })).toThrow();
    }
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'x', scopes: ['packages/mindmap/src/wiki'], scopesSource: 'ai' } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ scopes: ['packages/mindmap/src/wiki'], scopesSource: 'ai' });
    // "Accept" on AI scopes, and a person's own scopes.
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', scopesSource: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ scopesSource: null });
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', scopes: ['packages/mindmap/src/DocsView.tsx'] } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ scopes: ['packages/mindmap/src/DocsView.tsx'] });
  });
});

describe('ideaOutcomeNote round trip (My page 2/7)', () => {
  it('create_node and update_node accept the note and its source', () => {
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      const base = { mapId: 'm', nodeId: 'n', parentId: 'p', text: 't' };
      expect(schema.parse({ ...base, ideaOutcomeNote: 'CSV, not PDF.' }).ideaOutcomeNote).toBe('CSV, not PDF.');
      expect(schema.parse({ ...base, ideaOutcomeNote: null }).ideaOutcomeNote).toBeNull();
      expect(schema.parse({ ...base, ideaOutcomeNoteSource: 'ai' }).ideaOutcomeNoteSource).toBe('ai');
      expect(schema.parse({ ...base, ideaOutcomeNoteSource: null }).ideaOutcomeNoteSource).toBeNull();
      expect(() => schema.parse({ ...base, ideaOutcomeNoteSource: 'human' })).toThrow();
    }
  });

  it('a note written through the tools comes back on the node', async () => {
    // A backend that keeps what it is given, so the round trip is real.
    const stored = new Map<string, Record<string, unknown>>();
    const backend = {
      createNode: async (_mapId: string, parentId: string, text: string, fields: Record<string, unknown> = {}) => {
        const node = { id: `n${stored.size + 1}`, parentId, text, ...fields };
        stored.set(node.id, node);
        return node;
      },
      updateNode: async (_mapId: string, nodeId: string, fields: Record<string, unknown>) => {
        const node = { ...stored.get(nodeId)!, ...fields };
        stored.set(nodeId, node);
        return node;
      },
    } as unknown as ToolBackend;

    await createNodeTool.handler(backend, { mapId: 'm1', parentId: 'p1', text: 'Export', ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' } as never);
    expect(stored.get('n1')).toMatchObject({ ideaOutcomeNote: 'Draft.', ideaOutcomeNoteSource: 'ai' });

    // A person rewrites it and approves it — My page now shows "built differently".
    const out = await updateNodeTool.handler(backend, { mapId: 'm1', nodeId: 'n1', ideaOutcomeNote: 'CSV, not PDF — the bank reads CSV.', ideaOutcomeNoteSource: null } as never);
    expect(out).toContain('ideaOutcomeNote');
    expect(stored.get('n1')).toMatchObject({ ideaOutcomeNote: 'CSV, not PDF — the bank reads CSV.', ideaOutcomeNoteSource: null });

    await updateNodeTool.handler(backend, { mapId: 'm1', nodeId: 'n1', ideaOutcomeNote: null } as never);
    expect(stored.get('n1')!.ideaOutcomeNote).toBeNull();
  });
});

describe('expectedDoneAt / etaMinutes — the worker\'s ETA', () => {
  it('create_node and update_node accept an ISO timestamp with offset and forward it', async () => {
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      const base = { mapId: 'm', nodeId: 'n', parentId: 'p', text: 't' };
      expect(schema.parse({ ...base, expectedDoneAt: '2026-10-20T15:40:00+02:00' }).expectedDoneAt).toBe('2026-10-20T15:40:00+02:00');
      expect(() => schema.parse({ ...base, expectedDoneAt: 'in an hour' })).toThrow();
    }
    expect(z.object(updateNodeTool.schema).parse({ mapId: 'm', nodeId: 'n', expectedDoneAt: null }).expectedDoneAt).toBeNull();
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'x', expectedDoneAt: '2026-10-20T13:40:00Z' } as never);
    expect(recorder.lastCreate?.fields).toMatchObject({ expectedDoneAt: '2026-10-20T13:40:00Z' });
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', expectedDoneAt: null } as never);
    expect(recorder.lastUpdate?.fields).toEqual({ expectedDoneAt: null });
  });

  it('update_node etaMinutes becomes expectedDoneAt, minutes from now', async () => {
    const recorder = makeRecordingBackend();
    const before = Date.now();
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', etaMinutes: 45 } as never);
    const eta = Date.parse(recorder.lastUpdate?.fields.expectedDoneAt as string);
    expect(eta).toBeGreaterThanOrEqual(before + 45 * 60_000);
    expect(eta).toBeLessThanOrEqual(Date.now() + 45 * 60_000);
    expect(recorder.lastUpdate?.fields).not.toHaveProperty('etaMinutes');
  });

  it('update_node rejects etaMinutes together with expectedDoneAt, and non-positive minutes', async () => {
    const recorder = makeRecordingBackend();
    await expect(
      updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', etaMinutes: 30, expectedDoneAt: null } as never),
    ).rejects.toThrow(/either/);
    expect(recorder.lastUpdate).toBeNull();
    expect(() => z.object(updateNodeTool.schema).parse({ mapId: 'm', nodeId: 'n', etaMinutes: 0 })).toThrow();
  });

  it('etaFromMinutes adds the minutes to now', () => {
    expect(etaFromMinutes(90, new Date('2026-10-20T12:00:00Z'))).toBe('2026-10-20T13:30:00.000Z');
  });
});

describe('leadTime / requestedAt / waitingOn — waits on outside parties (#654)', () => {
  it('create_node and update_node accept the three fields and forward them', async () => {
    const fields = { leadTime: 5, requestedAt: '2026-11-12', waitingOn: 'LOKE engineering' };
    for (const tool of [createNodeTool, updateNodeTool]) {
      const schema = z.object(tool.schema);
      const base = { mapId: 'm', nodeId: 'n', parentId: 'p', text: 't' };
      expect(schema.parse({ ...base, ...fields })).toMatchObject(fields);
      expect(() => schema.parse({ ...base, leadTime: -1 })).toThrow();
      expect(() => schema.parse({ ...base, requestedAt: 'last week' })).toThrow();
    }
    const recorder = makeRecordingBackend();
    await createNodeTool.handler(recorder.backend, { mapId: 'm1', parentId: 'p1', text: 'x', ...fields } as never);
    expect(recorder.lastCreate?.fields).toMatchObject(fields);
    await updateNodeTool.handler(recorder.backend, { mapId: 'm1', nodeId: 'n1', ...fields } as never);
    expect(recorder.lastUpdate?.fields).toEqual(fields);
  });

  it('update_node clears them with null', async () => {
    const parsed = z
      .object(updateNodeTool.schema)
      .parse({ mapId: 'm', nodeId: 'n', leadTime: null, requestedAt: null, waitingOn: null });
    const recorder = makeRecordingBackend();
    await updateNodeTool.handler(recorder.backend, parsed as never);
    expect(recorder.lastUpdate?.fields).toEqual({ leadTime: null, requestedAt: null, waitingOn: null });
  });
});
