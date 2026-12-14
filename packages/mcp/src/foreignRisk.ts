/**
 * risk_scan's "behind elsewhere" bucket (Products 6/7): open leaves in scope
 * that wait on a predecessor in another map of the product that is behind
 * there. A dependency of a parent holds back every leaf under it.
 */
import type { ScheduleResult } from './api.js';

type TreeNode = { id: string; childrenIds: string[]; percentComplete: number | null };

export interface BehindElsewhere<L> {
  node: L;
  /** `<map name>: "<ticket>"`, or "a ticket in another map" for a map the caller cannot view. */
  on: string;
  /** The predecessor's projected last day. */
  end: string;
}

export function behindElsewhere<L extends TreeNode>(
  leaves: L[],
  nodes: TreeNode[],
  foreign: NonNullable<ScheduleResult['foreignPredecessors']>,
): BehindElsewhere<L>[] {
  const inScope = new Map(leaves.filter((l) => (l.percentComplete ?? 0) < 100).map((l) => [l.id, l]));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const leavesUnder = (id: string): L[] => {
    const n = byId.get(id);
    if (!n) return [];
    if (n.childrenIds.length === 0) return inScope.has(id) ? [inScope.get(id)!] : [];
    return n.childrenIds.flatMap(leavesUnder);
  };
  const out: BehindElsewhere<L>[] = [];
  const seen = new Set<string>();
  for (const f of foreign) {
    if (!f.behind) continue;
    const on = f.mapName ? `${f.mapName}: "${f.text}"` : 'a ticket in another map';
    for (const d of f.dependents) {
      for (const node of leavesUnder(d.nodeId)) {
        const key = `${node.id}:${f.nodeId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ node, on, end: f.end });
      }
    }
  }
  return out;
}
