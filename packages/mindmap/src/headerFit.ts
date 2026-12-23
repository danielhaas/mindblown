/**
 * What fits in the map header (App.tsx) at the current width. The buttons on
 * the right give way first (into "More tools"), then the view tabs (into
 * "More"); Wiki and the open tab never do. Pure sums over measured widths —
 * the measuring is in ViewSwitcher and HeaderActions.
 */

export const TAB_GAP = 1;
export const ACTION_GAP = 14;

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/** The ids that stay on the bar, in order: all of them, or the pinned ones plus as many from the left as fit beside "More". */
export function fitTabs<T extends string>({
  ids,
  widths,
  room,
  moreWidth,
  alwaysMore,
  pinned,
}: {
  ids: T[];
  widths: Partial<Record<T, number>>;
  room: number;
  /** What the "More" button takes, its margin included. */
  moreWidth: number;
  /** "More" is there anyway (a view-only reader's). */
  alwaysMore: boolean;
  pinned: T[];
}): T[] {
  const need = (list: T[]) => sum(list.map((id) => (widths[id] ?? 0) + TAB_GAP));
  if (need(ids) + (alwaysMore ? moreWidth : 0) <= room) return ids;
  let bar = ids.filter((id) => pinned.includes(id));
  for (const id of ids) {
    if (bar.includes(id)) continue;
    const next = ids.filter((x) => x === id || bar.includes(x));
    if (need(next) + moreWidth > room) break;
    bar = next;
  }
  return bar;
}

export interface FitAction {
  key: string;
  /** Its own width plus the gap (and divider) before it. */
  width: number;
  /** Lower goes first; `null` never goes. */
  fold: number | null;
  /** Goes only once the tabs are down to their minimum. */
  late?: boolean;
}

/** The keys that go into "More tools". */
export function fitActions({
  actions,
  room,
  tabs,
  menuWidth,
}: {
  actions: FitAction[];
  /** Header width left for the tabs and the actions together. */
  room: number;
  tabs: { natural: number; min: number };
  menuWidth: number;
}): string[] {
  const folded = new Set<string>();
  const used = () => sum(actions.filter((a) => !folded.has(a.key)).map((a) => a.width)) + (folded.size > 0 ? menuWidth : 0);
  const byFold = actions.filter((a) => a.fold !== null).sort((a, b) => a.fold! - b.fold!);
  for (const late of [false, true]) {
    for (const a of byFold.filter((x) => !!x.late === late)) {
      if (used() + (late ? tabs.min : tabs.natural) <= room) break;
      folded.add(a.key);
    }
  }
  // The last one out may have left room for a smaller one: the most used first.
  for (const a of byFold.reverse()) {
    if (!folded.delete(a.key)) continue;
    if (used() + (a.late ? tabs.min : tabs.natural) > room) folded.add(a.key);
  }
  return actions.filter((a) => folded.has(a.key)).map((a) => a.key);
}
