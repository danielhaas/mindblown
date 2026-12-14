/**
 * Products 3/7 — status_digest and blocked_digest take `productId`: the
 * single-map digest runs over each live map of the product, one section per
 * map; the other product's maps are not read. Drives the real registered
 * tools through the in-process injector, the way the /mcp route does.
 */
import { describe, it, expect } from 'vitest';
import { createMindblownMcpServer, runWithApiContext, type Injector } from '../index.js';

interface Tool {
  handler: (args: unknown, extra: unknown) => Promise<{ content?: Array<{ text?: string }>; isError?: boolean }>;
  inputSchema?: { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
}
const tools = (createMindblownMcpServer() as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;

const mapEntry = (id: string, name: string, archivedAt: string | null = null) => ({ id, name, computedProgress: 0, healthSignal: 'on_track', archivedAt });
const PRODUCTS = [
  { id: 'pA', name: 'Shop', maps: [mapEntry('mA1', 'Shop Web'), mapEntry('mA2', 'Shop App'), mapEntry('mA3', 'Shop Old', '2026-01-01')] },
  { id: 'pB', name: 'Billing', maps: [mapEntry('mB1', 'Billing API')] },
];
const NAMES: Record<string, string> = { mA1: 'Shop Web', mA2: 'Shop App', mA3: 'Shop Old', mB1: 'Billing API' };

function mapDetail(id: string) {
  const blocked = { id: `${id}-leaf`, text: `Blocked on ${NAMES[id]}`, childrenIds: [], status: 'todo', percentComplete: 0, isBlocked: true, blockedReason: 'waiting', blockedBy: { manual: true, predecessorIds: [] } };
  return {
    map: { id, name: NAMES[id], statusWorkflow: [{ id: 'in_progress', name: 'In progress', category: 'in_progress', color: '', position: 1 }], effortUnit: 'days' },
    nodes: [{ id: `${id}-root`, text: NAMES[id], childrenIds: [blocked.id] }, { ...blocked, parentId: `${id}-root` }],
    stalled: [],
  };
}

function injector(read: string[]): Injector {
  return async ({ url }) => {
    const path = url.split('?')[0];
    const send = (status: number, body: unknown) => ({ statusCode: status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    if (path === '/api/products') return send(200, PRODUCTS);
    const m = /^\/api\/maps\/([^/]+)(\/.*)?$/.exec(path);
    if (!m) return send(404, { error: { code: 'NOT_FOUND', message: path } });
    const [, id, rest] = m;
    if (!rest) {
      read.push(id);
      return send(200, mapDetail(id));
    }
    if (rest === '/changes') return send(200, { events: [] });
    // Forecast, velocity, triage: side signals the digest tolerates missing.
    return send(404, { error: { code: 'NOT_FOUND', message: path } });
  };
}

async function call(name: string, args: Record<string, unknown>, read: string[] = []): Promise<string> {
  const tool = tools[name];
  const parsed = tool.inputSchema!.safeParse(args);
  if (!parsed.success) throw new Error(`invalid args for ${name}`);
  const res = await runWithApiContext({ baseUrl: 'http://unused.invalid', token: 't', injector: injector(read) }, () => tool.handler(parsed.data, {}));
  return (res.content ?? []).map((c) => c.text ?? '').join('\n');
}

describe('status_digest with productId', () => {
  it('one section per live map of the product, under a product header', async () => {
    const read: string[] = [];
    const out = await call('status_digest', { productId: 'pA' }, read);
    expect(read).toEqual(['mA1', 'mA2']);
    expect(out).toContain('# Shop — 2 map(s): Shop Web, Shop App');
    expect(out).toContain('# Status digest — Shop Web');
    expect(out).toContain('# Status digest — Shop App');
    expect(out).not.toContain('Billing');
    expect(out).not.toContain('Shop Old');
  });

  it('the other product shows only its own map', async () => {
    const read: string[] = [];
    const out = await call('status_digest', { productId: 'pB' }, read);
    expect(read).toEqual(['mB1']);
    expect(out).toContain('# Status digest — Billing API');
    expect(out).not.toContain('Shop');
  });

  it('productId wins over the mapId the in-app chat always passes; mapId alone is the single-map digest', async () => {
    const read: string[] = [];
    await call('status_digest', { mapId: 'mB1', productId: 'pA' }, read);
    expect(read).toEqual(['mA1', 'mA2']);
    const single = await call('status_digest', { mapId: 'mB1' });
    expect(single.startsWith('# Status digest — Billing API')).toBe(true);
  });

  it('an unknown product is an error, as is neither id', async () => {
    expect(await call('status_digest', { productId: 'nope' })).toMatch(/Product nope not found/);
    expect(await call('status_digest', {})).toMatch(/mapId or productId/);
  });
});

describe('blocked_digest with productId', () => {
  it('labels each section by map and leaves the other product out', async () => {
    const out = await call('blocked_digest', { productId: 'pA' });
    expect(out).toContain('# Blocked — Shop Web');
    expect(out).toContain('# Blocked — Shop App');
    expect(out).toContain('Blocked on Shop Web');
    expect(out).not.toContain('Blocked on Billing API');
  });

  it('versionId / scopeNodeId belong to one map', async () => {
    expect(await call('blocked_digest', { productId: 'pA', versionId: 'v1' })).toMatch(/not with productId/);
  });
});
