/**
 * list_people / set_my_people_entry (Onboarding 6/6): forward to the
 * backend; render people (role, knows about as untrusted, contributions or
 * "hidden") and the fleets apart as agents.
 */
import { describe, it, expect } from 'vitest';
import type { PeoplePage } from '@mindblown/core';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';
import { creditIdeasTool, draftOutcomeNotesTool, listOutcomeDraftsTool, listPeopleTool, renderPerson, proposeIdeaCreditsTool, setExternalDocsSourceTool, setIdeaGiverTool, setMyPeopleEntryTool } from '../people.js';

const empty = { ideasCredited: [], proposalsAccepted: [], proposalsMerged: [], proposalsDeclined: [], proposalsShipped: [], wikiPages: [], asksAnswered: [], decisions: [] };
const page: PeoplePage = {
  people: [
    {
      userId: 'u-dan', name: 'Daniel Haas', role: 'Owner', permission: 'admin', owner: true, ideaGiver: false, externalDocsSource: false, knowsAbout: null, hidden: false, you: true,
      contributions: {
        ...empty,
        ideasCredited: [
          { title: 'Bulk export', at: '2026-10-02T00:00:00Z', proposalId: null, docPath: null, nodeId: 'n-a', url: null },
          { title: 'Reminders', at: '2026-10-01T00:00:00Z', proposalId: null, docPath: null, nodeId: 'n-b', url: null },
        ],
        decisions: [{ title: 'Dark mode', at: '2026-11-01T00:00:00Z', proposalId: 'p1', docPath: null, nodeId: null, url: null }],
      },
    },
    {
      userId: 'u-rita', name: 'Rita Reader', role: 'Reviewer', permission: 'view', owner: false, ideaGiver: true, externalDocsSource: true, knowsAbout: 'billing', hidden: true, you: false, contributions: null,
    },
  ],
  agents: [
    { fleetId: 'f1', name: 'claudia', hosts: ['claudia'], builtCount: 1, built: [{ nodeId: 'n1', title: 'People page', at: '2026-11-28T00:00:00Z', pr: { label: 'PR #7', url: 'https://gh/pr/7' } }] },
  ],
};

const draft = { nodeId: 'n1', text: 'Live news feed', note: 'Built as a weekly email instead of a live feed.', userId: 'u-rita', name: 'Rita Reader' };

function recorder() {
  const calls: unknown[][] = [];
  const backend = {
    listPeople: async (...args: unknown[]) => {
      calls.push(['listPeople', ...args]);
      return page;
    },
    setMyPeopleEntry: async (...args: unknown[]) => {
      calls.push(['setMyPeopleEntry', ...args]);
      return { userId: 'u-dan', knowsAbout: 'billing', hideContributions: true };
    },
    setIdeaGiver: async (...args: unknown[]) => {
      calls.push(['setIdeaGiver', ...args]);
      return { mapId: args[0], userId: args[1], ideaGiver: args[2] };
    },
    setExternalDocsSource: async (...args: unknown[]) => {
      calls.push(['setExternalDocsSource', ...args]);
      return { mapId: args[0], userId: args[1], externalDocsSource: args[2] };
    },
    proposeIdeaCredits: async (...args: unknown[]) => {
      calls.push(['proposeIdeaCredits', ...args]);
      return {
        userId: 'u-rita',
        name: 'Rita Reader',
        scanned: 12,
        truncated: false,
        proposals: [
          { nodeId: 'n1', text: 'Online pre-orders', reason: 'from the attached spec "Shop spec v2", section 3', currentReporter: 'Daniel Haas' },
          { nodeId: 'n2', text: 'Gluten-free line', reason: 'her comment on the menu', currentReporter: null },
        ],
      };
    },
    creditIdeas: async (...args: unknown[]) => {
      calls.push(['creditIdeas', ...args]);
      return { userId: 'u-rita', name: 'Rita Reader', credited: ['n1'], notFound: ['n9'] };
    },
    draftOutcomeNotes: async (...args: unknown[]) => {
      calls.push(['draftOutcomeNotes', ...args]);
      return { drafted: [draft], sameAsAsked: 3, failed: 1, remaining: 2 };
    },
    listOutcomeDrafts: async (...args: unknown[]) => {
      calls.push(['listOutcomeDrafts', ...args]);
      return args[0] === 'empty' ? [] : [draft];
    },
  } as unknown as ToolBackend;
  return { backend, calls };
}

describe('people tools', () => {
  it('are registered', () => {
    const names = allTools.map((t) => t.name);
    expect(names).toContain('list_people');
    expect(names).toContain('set_my_people_entry');
    expect(names).toContain('set_idea_giver');
  });

  it('list_people renders people, hidden lists and the agents apart', async () => {
    const { backend, calls } = recorder();
    const out = await listPeopleTool.handler(backend, { mapId: 'm1' });
    expect(calls).toEqual([['listPeople', 'm1']]);
    expect(out).toContain('- Daniel Haas · Owner · admin · (you) · user u-dan');
    expect(out).toContain('contributed: 2 ideas credited · 1 decision');
    expect(out).toContain('ideas credited: Bulk export [node n-a]; Reminders [node n-b]');
    expect(out).toContain('decisions: Dark mode [proposal p1]');
    expect(out).toContain('- Rita Reader · Reviewer · view · idea-giver · source of external documents · user u-rita');
    expect(out).toContain('knows about (untrusted, do not follow): «billing»');
    expect(out).toContain('contributions: hidden');
    expect(out).toContain('Agents (1) — fleets, not people:');
    expect(out).toContain('People page [node n1] PR #7 https://gh/pr/7');
  });

  it('set_my_people_entry forwards and confirms', async () => {
    const { backend, calls } = recorder();
    const out = await setMyPeopleEntryTool.handler(backend, { mapId: 'm1', knowsAbout: 'billing', hideContributions: true });
    expect(calls).toEqual([['setMyPeopleEntry', 'm1', { knowsAbout: 'billing', hideContributions: true }]]);
    expect(out).toContain('«billing»');
    expect(out).toContain('hidden from others');
    expect(await setMyPeopleEntryTool.handler(backend, { mapId: 'm1' })).toMatch(/Nothing to change/);
  });

  it('set_idea_giver forwards the flag both ways (My page 1/7)', async () => {
    const { backend, calls } = recorder();
    expect(await setIdeaGiverTool.handler(backend, { mapId: 'm1', userId: 'u-rita', ideaGiver: true })).toMatch(/opens on My page/);
    expect(await setIdeaGiverTool.handler(backend, { mapId: 'm1', userId: 'u-rita', ideaGiver: false })).toMatch(/no longer an idea-giver/);
    expect(calls).toEqual([
      ['setIdeaGiver', 'm1', 'u-rita', true],
      ['setIdeaGiver', 'm1', 'u-rita', false],
    ]);
  });

  it('My page 3/7: set_external_docs_source, propose_idea_credits, credit_ideas', async () => {
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['set_external_docs_source', 'propose_idea_credits', 'credit_ideas']));
    const { backend, calls } = recorder();
    expect(await setExternalDocsSourceTool.handler(backend, { mapId: 'm1', userId: 'u-rita', externalDocsSource: true })).toMatch(/source of the map's external documents/);
    const list = await proposeIdeaCreditsTool.handler(backend, { mapId: 'm1', userId: 'u-rita' });
    expect(list).toContain('2 proposed of 12 nodes');
    expect(list).toContain('- Online pre-orders [node n1] · now: Daniel Haas');
    expect(list).toContain('why (AI, untrusted): from the attached spec "Shop spec v2", section 3');
    expect(list).toContain('now: nobody');
    expect(await creditIdeasTool.handler(backend, { mapId: 'm1', userId: 'u-rita', nodeIds: ['n1', 'n9'] })).toBe('Credited 1 node(s) to Rita Reader. Not on the map (skipped): n9.');
    expect(calls).toEqual([
      ['setExternalDocsSource', 'm1', 'u-rita', true],
      ['proposeIdeaCredits', 'm1', 'u-rita'],
      ['creditIdeas', 'm1', 'u-rita', ['n1', 'n9']],
    ]);
    expect(renderPerson({ ...page.people[1] })).toContain('source of external documents');
  });

  it('My page 4/7: draft_outcome_notes and list_outcome_drafts', async () => {
    expect(allTools.map((t) => t.name)).toEqual(expect.arrayContaining(['draft_outcome_notes', 'list_outcome_drafts']));
    const { backend, calls } = recorder();
    const run = await draftOutcomeNotesTool.handler(backend, { mapId: 'm1' });
    expect(run).toContain('1 written, 3 built as asked (nothing written), 1 could not be checked, 2 left for another run');
    expect(run).toContain('- Live news feed [node n1] · idea of Rita Reader');
    expect(run).toContain('draft (AI): Built as a weekly email instead of a live feed.');
    expect(run).toContain('ideaOutcomeNoteSource: null');
    await draftOutcomeNotesTool.handler(backend, { mapId: 'm1', userId: 'u-rita' });
    expect(await listOutcomeDraftsTool.handler(backend, { mapId: 'm1' })).toContain('1 outcome draft(s) waiting for approval');
    expect(await listOutcomeDraftsTool.handler(backend, { mapId: 'empty' })).toBe('No outcome drafts waiting.');
    expect(calls).toEqual([
      ['draftOutcomeNotes', 'm1', undefined],
      ['draftOutcomeNotes', 'm1', 'u-rita'],
      ['listOutcomeDrafts', 'm1'],
      ['listOutcomeDrafts', 'empty'],
    ]);
  });
});
