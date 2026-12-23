import { describe, it, expect } from 'vitest';
import { readyNodesTool } from '../orchestration.js';
import type { ToolBackend, ReadyNodesResult } from '../../backend.js';

const backendWith = (result: ReadyNodesResult, seen: unknown[] = []) =>
  ({ readyNodes: async (_m: string, opts: unknown) => (seen.push(opts), result) }) as unknown as ToolBackend;

const n = (p: Partial<ReadyNodesResult['ready'][number]>) => ({
  id: 'a', text: 'Fix login', status: null, priority: 'P0', priorityRank: null, scopes: [],
  claimedBySession: null, claimedAt: null, parentId: 'e', ...p,
});

describe('ready_nodes output (#323)', () => {
  it('names the sprint scope and shows where each leaf sits and what waits on it', async () => {
    const seen: unknown[] = [];
    const out = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 1, returned: 1, ready: [n({ breadcrumb: ['Portal', 'Auth'], dependents: 2 })],
        sprintScope: { mode: 'active', cycles: [{ id: 'c1', name: 'Sprint 7' }] },
        awaitingApproval: [],
      }, seen),
      { mapId: 'm' } as never,
    );
    expect(out).toContain('sprint "Sprint 7"');
    expect(out).toContain('"Fix login" [P0] — in Portal › Auth · 2 waiting on it');
    expect(seen[0]).toMatchObject({ sprint: undefined });
  });

  it('an empty sprint points at sprint: "all"; the no-sprint fallback is stated', async () => {
    const empty = await readyNodesTool.handler(
      backendWith({ mapId: 'm', total: 0, returned: 0, ready: [], sprintScope: { mode: 'active', cycles: [{ id: 'c1', name: 'S7' }] }, awaitingApproval: [] }),
      { mapId: 'm' } as never,
    );
    expect(empty).toContain('Pass sprint: "all"');
    const fallback = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 1, returned: 1, ready: [n({})],
        sprintScope: { mode: 'active', cycles: [], note: 'No active sprint on this map — showing the whole map.' },
        awaitingApproval: [],
      }),
      { mapId: 'm' } as never,
    );
    expect(fallback).toContain('whole map');
    expect(fallback).toContain('No active sprint');
  });

  it('lists what awaits approval apart, also when nothing is ready (#492)', async () => {
    const out = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 0, returned: 0, ready: [], sprintScope: { mode: 'all', cycles: [] },
        awaitingApproval: [
          { id: 'x', text: 'From a stranger', approval: 'proposed', heldBy: null },
          { id: 'y', text: 'Follow-up', approval: 'rejected', heldBy: { id: 'e', text: 'Epic' } },
        ],
      }),
      { mapId: 'm' } as never,
    );
    expect(out).toContain('No ready leaves');
    expect(out).toContain('Awaiting approval (2)');
    expect(out).toContain('x "From a stranger" [proposed]');
    expect(out).toContain('y "Follow-up" [rejected — via parent e "Epic"]');
  });

  it('lists the leaves outside the gate and those without a brief apart, with the reason', async () => {
    const out = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 1, returned: 1, ready: [n({})], sprintScope: { mode: 'all', cycles: [] },
        awaitingApproval: [],
        outsideGate: [{ id: 'g', text: 'Avatar frames', reason: 'gate wants version "V1" — this leaf has version "V2"', missedGate: ['version:v1'] }],
        needsBrief: [{ id: 'b', text: 'Avatar crop', reason: 'no description, no linked issue, title under 10 words' }],
      }),
      { mapId: 'm' } as never,
    );
    expect(out).toContain('(1 of 1)');
    expect(out).toContain('Outside the dispatch gate (1)');
    expect(out).toContain('g "Avatar frames" — gate wants version "V1" — this leaf has version "V2"');
    expect(out).toContain('Needs a brief (1)');
    expect(out).toContain('b "Avatar crop" — no description, no linked issue, title under 10 words');
  });

  it('lists a just-filed leaf apart with the seconds until the fleet may pull it', async () => {
    const out = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 0, returned: 0, ready: [], sprintScope: { mode: 'all', cycles: [] }, awaitingApproval: [],
        justFiled: [{ id: 'j', text: 'Onboarding 1', pullableInSeconds: 73 }],
      }),
      { mapId: 'm' } as never,
    );
    expect(out).toContain('No ready leaves');
    expect(out).toContain('Just filed (1)');
    expect(out).toContain('j "Onboarding 1" — Just filed: pullable in 73s');
  });

  it('lists the leaves waiting for work in flight on the same files apart, with the reason', async () => {
    const out = await readyNodesTool.handler(
      backendWith({
        mapId: 'm', total: 1, returned: 1, ready: [n({ id: 'c', text: 'View as' })], sprintScope: { mode: 'all', cycles: [] }, awaitingApproval: [],
        sameFiles: [{ id: 'b', text: 'Wiki setup', reason: 'waits for "Wiki sorting": same files (packages/mindmap/src/DocsView.tsx)', waitsFor: { id: 'a', text: 'Wiki sorting' }, areas: ['packages/mindmap/src/DocsView.tsx'] }],
      }),
      { mapId: 'm' } as never,
    );
    expect(out).toContain('Same files as work in flight (1)');
    expect(out).toContain('b "Wiki setup" — waits for "Wiki sorting": same files (packages/mindmap/src/DocsView.tsx)');
    expect(readyNodesTool.description).toMatch(/holdSameFiles/);
  });

  it('the description names the brief and gate rules', () => {
    expect(readyNodesTool.description).toMatch(/dispatch gate/);
    expect(readyNodesTool.description).toMatch(/brief/);
    expect(readyNodesTool.description).toMatch(/10 words/);
    expect(readyNodesTool.description).toMatch(/2 minutes/);
  });
});
