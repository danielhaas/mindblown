/**
 * The whole-product Kanban (Products 4/7): cards from every map of the
 * product the reader can view, on one board.
 *
 * Maps of one product can have different status workflows, so the board's
 * columns are the status categories (todo / in progress / done), plus the
 * "No status" column. A card keeps its own map's status; dropping it on a
 * category column writes that map's first status of the category.
 */
import type { Node, StatusDef } from '@mindblown/core';
import { hiddenFromBoard, kanbanColumnId } from './kanban.js';

export type StatusCategory = StatusDef['category'];

/** The board's columns, in order (after "No status"). */
export const PRODUCT_CATEGORIES: ReadonlyArray<{ category: StatusCategory; name: string; color: string }> = [
  { category: 'todo', name: 'To do', color: '#94a3b8' },
  { category: 'in_progress', name: 'In progress', color: '#3b82f6' },
  { category: 'done', name: 'Done', color: '#10b981' },
];

/** The default workflow a map without one is shown with (same as the map board). */
export const DEFAULT_WORKFLOW: StatusDef[] = [
  { id: 'todo', name: 'Todo', category: 'todo', color: '#94a3b8', position: 0 },
  { id: 'in_progress', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
  { id: 'done', name: 'Done', category: 'done', color: '#10b981', position: 2 },
];

/** A map's workflow in column order; the default one when it has none. */
export function boardWorkflow(workflow: readonly StatusDef[] | null | undefined): StatusDef[] {
  if (!workflow || workflow.length === 0) return DEFAULT_WORKFLOW;
  return [...workflow].sort((a, b) => a.position - b.position);
}

/** The status category a leaf's card sits in on the product board; null = No status. */
export function productCategory(
  node: { status: string | null; percentComplete: number | null },
  workflow: readonly StatusDef[],
): StatusCategory | null {
  const id = kanbanColumnId(node, workflow);
  return id ? (workflow.find((s) => s.id === id)?.category ?? null) : null;
}

/**
 * The status a card dropped on a category column gets in its own map: the
 * first status of that category in the map's workflow (by position), by
 * name like the map board writes it. null for the No-status column, or
 * when the map's workflow has no status of that category.
 */
export function statusForCategory(workflow: readonly StatusDef[], category: StatusCategory | null): string | null {
  if (!category) return null;
  return boardWorkflow(workflow).find((s) => s.category === category)?.name ?? null;
}

/**
 * Chip colours: distinct, readable as a background with dark text. A map
 * keeps its colour on every load and for every reader — picked by its id.
 */
const MAP_CHIP_COLORS: ReadonlyArray<{ background: string; color: string }> = [
  { background: '#dbeafe', color: '#1e40af' },
  { background: '#dcfce7', color: '#166534' },
  { background: '#fce7f3', color: '#9d174d' },
  { background: '#fef3c7', color: '#92400e' },
  { background: '#ede9fe', color: '#5b21b6' },
  { background: '#cffafe', color: '#155e75' },
  { background: '#ffedd5', color: '#9a3412' },
  { background: '#e0e7ff', color: '#3730a3' },
];

export function mapChipColor(mapId: string): { background: string; color: string } {
  let h = 0;
  for (let i = 0; i < mapId.length; i++) h = (h * 31 + mapId.charCodeAt(i)) >>> 0;
  return MAP_CHIP_COLORS[h % MAP_CHIP_COLORS.length];
}

/** One map's share of the product board. */
export interface ProductBoardMap {
  mapId: string;
  name: string;
  workflow: readonly StatusDef[];
  nodes: readonly Node[];
}

export interface ProductBoardCard {
  node: Node;
  mapId: string;
}

/**
 * The product board's cards by category (key 'none' = No status): the
 * leaves of every map given — only maps the reader can view are ever
 * loaded, so a map they can't adds nothing — narrowed to one map when
 * `onlyMapId` is set. Cancelled tickets and undecided proposals stay off,
 * as on the map board.
 */
export function bucketProductCards(
  maps: readonly ProductBoardMap[],
  onlyMapId: string | null,
): Record<StatusCategory | 'none', ProductBoardCard[]> {
  const out: Record<StatusCategory | 'none', ProductBoardCard[]> = { none: [], todo: [], in_progress: [], done: [] };
  for (const m of maps) {
    if (onlyMapId && m.mapId !== onlyMapId) continue;
    const workflow = boardWorkflow(m.workflow);
    for (const node of m.nodes) {
      if (node.childrenIds.length > 0) continue;
      if (hiddenFromBoard(node, workflow)) continue;
      out[productCategory(node, workflow) ?? 'none'].push({ node, mapId: m.mapId });
    }
  }
  return out;
}

/** "Parent > Child" above a card, the root left out — the map board's breadcrumb. */
export function breadcrumbIn(nodeId: string, nodes: Readonly<Record<string, Node>>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let current = nodes[nodeId];
  while (current?.parentId && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    const parent = nodes[current.parentId];
    if (!parent) break;
    if (parent.parentId !== null) parts.unshift(parent.text);
    current = parent;
  }
  return parts.join(' > ');
}
