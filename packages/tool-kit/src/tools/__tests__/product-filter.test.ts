/**
 * Products 3/7 — the cross-map tools take `productId`: two products, each
 * with its maps; filtering by one leaves the other's items out, and every
 * row or section names its map.
 */
import { describe, it, expect } from 'vitest';
import type { Ask, AskHelpItem, AskRow, PendingApprovalList, ProductWithMaps, WaitingOnHumansResult } from '@mindblown/core';
import { listAsksTool, asksDigestTool, listMyAsksTool } from '../asks.js';
import { listPendingApprovalsTool } from '../approvals.js';
import { waitingOnHumansTool } from '../waitingOnHumans.js';
import type { AskListResult, ToolBackend } from '../../backend.js';

const mapEntry = (id: string, name: string, archivedAt: string | null = null) => ({ id, name, computedProgress: 0, healthSignal: 'on_track' as const, archivedAt });
const PRODUCTS: ProductWithMaps[] = [
  { id: 'pA', name: 'Shop', ownerId: 'u1', workspaceId: null, createdAt: 'x', updatedAt: 'x', isOwner: true, maps: [mapEntry('mA1', 'Shop Web'), mapEntry('mA2', 'Shop App'), mapEntry('mA3', 'Shop Old', '2026-01-01')] },
  { id: 'pB', name: 'Billing', ownerId: 'u1', workspaceId: null, createdAt: 'x', updatedAt: 'x', isOwner: true, maps: [mapEntry('mB1', 'Billing API')] },
] as unknown as ProductWithMaps[];

function ask(id: string, answerer = 'Dan'): Ask {
  return {
    id, ticket: null, requirement: null, title: `Question ${id}`, url: null, sources: ['tick:decision'], question: `What about ${id}?`, question_author: 'worker',
    options: [], answerer, hint: 'decision', priority: null, milestone: null, needs_version: false, idle_hours: null, moot: false,
    unblocks: { node_id: null, node_title: null, node_status: null, claimed_by: null, worker: null, pr: null, pr_state: null },
  };
}
function row(a: Ask, over: Partial<AskRow> = {}): AskRow {
  return { ask: a, status: 'open', pushedAt: '2026-12-14T09:00:00Z', firstSeenAt: '2026-12-14T09:00:00Z', answer: null, answeredBy: null, answeredAt: null, writes: [], workerPending: false, ...over };
}
function result(items: AskRow[], pushedAt: string | null = '2026-12-14T09:00:00Z'): AskListResult {
  return { items, counts: { total: items.length, byAnswerer: {}, byHint: {}, byStatus: {} } as never, pushedAt, meta: null, now: 'x' };
}

/** Each map's own asks — the map read returns rows without a mapId, as an older server might. */
const ASKS: Record<string, AskRow[]> = {
  mA1: [row(ask('#1'))],
  mA2: [row(ask('#2', 'Rita'))],
  mA3: [row(ask('#3'))],
  mB1: [row(ask('#9'))],
};

function backend(over: Partial<ToolBackend> = {}): { b: ToolBackend; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const b = {
    listProducts: async () => PRODUCTS,
    listAsks: async (mapId: string, opts: unknown) => {
      calls.push(['listAsks', mapId, opts]);
      return result(ASKS[mapId] ?? [], mapId === 'mA2' ? '2026-12-14T10:00:00Z' : '2026-12-14T09:00:00Z');
    },
    listAsksForFleet: async (fleetId: string, opts: unknown) => {
      calls.push(['listAsksForFleet', fleetId, opts]);
      return { ...result([row(ask('#1'), { mapId: 'mA1' })]), maps: [{ id: 'mA1', name: 'Shop Web' }] };
    },
    ...over,
  } as unknown as ToolBackend;
  return { b, calls };
}

describe('list_asks with productId', () => {
  it('reads each live map of the product, merges them and names each row\'s map', async () => {
    const { b, calls } = backend();
    const out = await listAsksTool.handler(b, { productId: 'pA', status: 'open' } as never);
    expect(calls.map((c) => c[1])).toEqual(['mA1', 'mA2']);
    expect(out).toContain('Asks: 2 (pushed 2026-12-14T10:00:00Z');
    expect(out).toContain('[Shop Web] #1 Question #1');
    expect(out).toContain('[Shop App] #2 Question #2');
    // The other product's map, and the archived one, stay out.
    expect(out).not.toContain('#9');
    expect(out).not.toContain('#3');
  });

  it('the other product shows only its own', async () => {
    const { b } = backend();
    const out = await listAsksTool.handler(b, { productId: 'pB' } as never);
    expect(out).toContain('[Billing API] #9');
    expect(out).not.toContain('#1 ');
    expect(out).not.toContain('#2 ');
  });

  it('with fleetId: one fleet read, the server cuts it to the product', async () => {
    const { b, calls } = backend();
    const out = await listAsksTool.handler(b, { fleetId: 'f1', productId: 'pA' } as never);
    expect(calls).toEqual([['listAsksForFleet', 'f1', { status: undefined, hint: undefined, answerer: undefined, limit: undefined, notYet: true, productId: 'pA' }]]);
    expect(out).toContain('[Shop Web] #1');
  });

  it('refuses mapId with productId, and an unknown product', async () => {
    const { b } = backend();
    await expect(listAsksTool.handler(b, { mapId: 'mA1', productId: 'pA' } as never)).rejects.toThrow(/mapId/);
    await expect(listAsksTool.handler(b, {} as never)).rejects.toThrow(/mapId/);
    await expect(listAsksTool.handler(b, { productId: 'nope' } as never)).rejects.toThrow(/Product nope not found/);
  });

  it('the zod schema takes productId', () => {
    expect(listAsksTool.schema.productId.safeParse('pA').success).toBe(true);
    expect(listAsksTool.schema.productId.safeParse(undefined).success).toBe(true);
    expect(listAsksTool.schema.productId.safeParse('').success).toBe(false);
  });
});

describe('asks_digest with productId', () => {
  it('sums the product\'s maps only', async () => {
    const answered = (id: string) => row(ask(id), { status: 'answered', answeredBy: 'Dan', answeredAt: '2026-12-14T11:00:00Z', answer: { action: 'answered', by: 'Dan', decision: 'yes' } });
    const perMap: Record<string, AskRow[]> = { mA1: [answered('#1')], mA2: [], mB1: [answered('#9')] };
    const { b, calls } = backend({ listAsks: (async (mapId: string, opts: unknown) => {
      calls.push(['listAsks', mapId, opts]);
      return result(perMap[mapId] ?? []);
    }) as never });
    const out = await asksDigestTool.handler(b, { productId: 'pA', since: '2026-12-14T00:00:00Z' } as never);
    expect(calls.map((c) => c[1])).toEqual(['mA1', 'mA2']);
    expect(calls[0][2]).toEqual({ status: 'all', since: '2026-12-14T00:00:00Z' });
    // #9 (the other product) would make it 2.
    expect(out).toContain('1 answered');
  });
});

describe('list_my_asks with productId', () => {
  it('one section per map of the product that has something for me', async () => {
    const help = (askId: string): AskHelpItem => ({ askId, title: `Help ${askId}`, question: 'Which?', options: [], askedBy: 'Dan', forMe: true, whoKnows: null, urgent: false, context: {} } as unknown as AskHelpItem);
    const byMap: Record<string, AskHelpItem[]> = { mA1: [], mA2: [help('#2')], mB1: [help('#9')] };
    const { b } = backend({ listAsksForMe: (async (mapId: string) => ({ items: byMap[mapId] ?? [] })) as never });
    const out = await listMyAsksTool.handler(b, { productId: 'pA' } as never);
    expect(out).toContain('## Shop App (mapId: mA2)');
    expect(out).toContain('#2 Help #2');
    expect(out).not.toContain('Shop Web');
    expect(out).not.toContain('#9');
    const none = await listMyAsksTool.handler(backend({ listAsksForMe: (async () => ({ items: [] })) as never }).b, { productId: 'pB' } as never);
    expect(none).toContain('Nothing routed to you on the maps of Billing');
  });
});

describe('list_pending_approvals with productId', () => {
  it('passes the product to the backend; rows name their map', async () => {
    const scopes: unknown[] = [];
    const list: PendingApprovalList = { items: [], now: 'x' };
    const { b } = backend({ listPendingApprovals: (async (scope: unknown) => { scopes.push(scope); return list; }) as never });
    await listPendingApprovalsTool.handler(b, { productId: 'pA' } as never);
    await listPendingApprovalsTool.handler(b, { fleetId: 'f1', productId: 'pA' } as never);
    await listPendingApprovalsTool.handler(b, {} as never);
    expect(scopes).toEqual([{ mapId: undefined, fleetId: undefined, productId: 'pA' }, { mapId: undefined, fleetId: 'f1', productId: 'pA' }, { mapId: undefined, fleetId: undefined }]);
    await expect(listPendingApprovalsTool.handler(b, { mapId: 'm', productId: 'pA' } as never)).rejects.toThrow();
  });
});

describe('waiting_on_humans with productId', () => {
  it('passes the product and names each item\'s map', async () => {
    const calls: unknown[][] = [];
    const res: WaitingOnHumansResult = {
      now: 'x',
      fleets: [{
        fleetId: 'f1', fleetName: 'claudia', idle: true, idleSince: null, activeClaims: 0, hostsReporting: 1,
        workers: { working: 0, waiting: 1, total: 1 },
        total: { decisions: 1, steps: 0, prs: 0, approvals: 0, unblocks: 1 },
        people: [{ person: 'Dan', decisions: 1, steps: 0, prs: 0, approvals: 0, unblocks: 1, top: { decisions: [{ kind: 'decision', person: 'Dan', ref: '#1', title: 'Question #1', mapId: 'mA1', nodeId: null, since: null, url: null }], steps: [], prs: [], approvals: [] } }],
      }],
    } as unknown as WaitingOnHumansResult;
    const { b } = backend({ waitingOnHumans: (async (...a: unknown[]) => { calls.push(a); return res; }) as never });
    const out = await waitingOnHumansTool.handler(b, { productId: 'pA' } as never);
    expect(calls).toEqual([[undefined, 'pA']]);
    expect(out).toContain('- [Shop Web] #1 Question #1');
  });
});
