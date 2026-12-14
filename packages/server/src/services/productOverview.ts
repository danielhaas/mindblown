/**
 * Product overview (Products 2/7) — when is the whole product done, how much
 * is left, what is at risk: one line per map the reader can view, a combined
 * line, and the at-risk leaves across them. REST GET /api/products/:id/overview
 * and the `product_status` tool read it.
 *
 * Nothing new is forecast here: each map's finish is completion_forecast's
 * headline (lib/mapForecast), remaining effort is the same sum, health and
 * progress are the root's rollup, blocked counts blocked_digest's way.
 * Maps the reader can't view are neither listed nor counted.
 */
import { computeTree, parkedNodeIds } from '@mindblown/core';
import type {
  EffortUnit,
  HealthSignal,
  MindMap,
  Node as CoreNode,
  ProductOverview,
  ProductOverviewMap,
  ProductOverviewRisk,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import { computeMapForecast } from '../lib/mapForecast.js';
import { mapInbox } from './asksInbox.js';
import { readable, type ProductAccessError } from './products.js';

const HEALTH_RANK: Record<HealthSignal, number> = { on_track: 0, at_risk: 1, behind: 2 };

type Log = { warn: (obj: unknown, msg: string) => void };

/** Done the Cockpit's way (blocked_digest): 100 %, or a status of category done. */
function doneCheck(map: MindMap): (n: CoreNode) => boolean {
  const doneStatusIds = new Set((map.statusWorkflow ?? []).filter((s) => s.category === 'done').map((s) => s.id));
  return (n) =>
    (n.percentComplete ?? 0) >= 100 || (n.status != null && (doneStatusIds.has(n.status) || n.status.toLowerCase() === 'done'));
}

async function mapLine(
  userId: string,
  m: MindMap,
  log?: Log,
): Promise<{ line: ProductOverviewMap; risks: ProductOverviewRisk[] }> {
  const data = await mapDb.getMap(m.id);
  const nodes = data?.nodes ?? [];
  const unit: EffortUnit = m.effortUnit ?? 'hours';
  const line: ProductOverviewMap = {
    id: m.id,
    name: m.name,
    archivedAt: m.archivedAt ?? null,
    computedProgress: 0,
    healthSignal: 'on_track',
    remainingEffort: 0,
    effortUnit: unit,
    forecastFinish: null,
    forecastNote: 'No open work in scope.',
    openLeaves: 0,
    openAsks: 0,
    blocked: 0,
  };
  const asks = await mapInbox(userId, m.id, { status: 'open' }).catch(() => null);
  line.openAsks = asks?.items.length ?? 0;
  if (!data || nodes.length === 0) return { line, risks: [] };

  const computed = computeTree(nodes, m.healthThreshold);
  const root = computed.get(m.rootNodeId);
  line.computedProgress = root?.computedProgress ?? 0;
  line.healthSignal = root?.healthSignal ?? 'on_track';

  const forecast = await computeMapForecast(m.id, data, {}, log);
  if (!('error' in forecast)) {
    line.remainingEffort = forecast.remainingEffort;
    line.forecastFinish = forecast.headline.date;
    line.forecastNote = forecast.headline.reason;
    line.openLeaves = forecast.remainingTickets;
  }

  // Open, planned leaves: blocked count and the at-risk list.
  const parked = parkedNodeIds(nodes);
  const isDone = doneCheck(m);
  const risks: ProductOverviewRisk[] = [];
  for (const n of nodes) {
    if ((n.childrenIds?.length ?? 0) > 0 || parked.has(n.id) || isDone(n)) continue;
    const c = computed.get(n.id);
    if (!c) continue;
    if (c.isBlocked) line.blocked++;
    if (c.healthSignal !== 'on_track') {
      risks.push({
        mapId: m.id,
        mapName: m.name,
        nodeId: n.id,
        text: n.text,
        healthSignal: c.healthSignal,
        percentComplete: n.percentComplete ?? 0,
        dueDate: n.dueDate ?? null,
      });
    }
  }
  return { line, risks };
}

/** Behind before at risk, then the earliest due date first (undated last). */
function riskOrder(a: ProductOverviewRisk, b: ProductOverviewRisk): number {
  const h = HEALTH_RANK[b.healthSignal] - HEALTH_RANK[a.healthSignal];
  if (h !== 0) return h;
  if (a.dueDate !== b.dueDate) {
    if (!a.dueDate) return 1;
    if (!b.dueDate) return -1;
    return a.dueDate < b.dueDate ? -1 : 1;
  }
  return a.text.localeCompare(b.text);
}

export const MAX_PRODUCT_RISKS = 10;

/** The overview as this reader sees it; an unreadable product is a 404. */
export async function getProductOverview(
  userId: string,
  productId: string,
  log?: Log,
): Promise<ProductOverview | ProductAccessError> {
  const r = await readable(userId, productId);
  if ('status' in r) return r;
  const visible = r.visible.filter((m) => m.productId === productId).sort((a, b) => a.name.localeCompare(b.name));
  const lines = await Promise.all(visible.map((m) => mapLine(userId, m, log)));

  const maps = lines.map((l) => l.line);
  const remainingByUnit: Partial<Record<EffortUnit, number>> = {};
  let forecastFinish: string | null = null;
  let unforecastMaps = 0;
  let healthSignal: HealthSignal = 'on_track';
  for (const m of maps) {
    if (m.remainingEffort > 0 || m.openLeaves > 0) {
      remainingByUnit[m.effortUnit] = (remainingByUnit[m.effortUnit] ?? 0) + m.remainingEffort;
    }
    if (m.forecastFinish) {
      if (!forecastFinish || m.forecastFinish > forecastFinish) forecastFinish = m.forecastFinish;
    } else if (m.openLeaves > 0) {
      unforecastMaps++;
    }
    if (HEALTH_RANK[m.healthSignal] > HEALTH_RANK[healthSignal]) healthSignal = m.healthSignal;
  }
  const allRisks = lines.flatMap((l) => l.risks).sort(riskOrder);

  return {
    product: { ...r.product, isOwner: r.product.ownerId === userId },
    maps,
    combined: {
      remainingByUnit,
      forecastFinish,
      unforecastMaps,
      healthSignal,
      onTrackMaps: maps.filter((m) => m.healthSignal === 'on_track').length,
      openAsks: maps.reduce((s, m) => s + m.openAsks, 0),
      blocked: maps.reduce((s, m) => s + m.blocked, 0),
    },
    risks: allRisks.slice(0, MAX_PRODUCT_RISKS),
    riskCount: allRisks.length,
    today: new Date().toISOString().slice(0, 10),
  };
}
