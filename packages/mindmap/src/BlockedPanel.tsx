import { useMemo, useState } from 'react';
import type { Node, ComputedNodeValues, StalledLeaf } from '@mindblown/core';
import { groupBlockers, resolveStatusDef, describeStalled, STALLED_GROUP_LABEL } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import { useStalled } from './useStalled.js';
import { dependencyNeighbourhood } from './blockedNeighbourhood.js';
import { hiddenFromBoard, personHolds } from './kanban.js';
import { useClock } from './useClock.js';

type PanelMode = 'cause' | 'kind' | 'around';

const PANEL_WIDTH = 380;

interface BlockedLeaf {
  node: Node;
  cv: ComputedNodeValues;
  predecessorTitles: string[];
  /** Set for a stalled leaf (in progress, nobody on it). */
  stalled?: StalledLeaf;
}

function StalledDetail({ s }: { s: StalledLeaf }) {
  return <span style={{ color: '#92400e' }}>{describeStalled(s)}</span>;
}

/** What the Blocked panel lists — also the header button's count, so the two always agree. */
export function useBlockedLeaves() {
  const nodes = useMindmapStore((s) => s.nodes);
  const computed = useMindmapStore((s) => s.computed);
  const workflow = useMindmapStore((s) => s.currentMap?.statusWorkflow);
  const { manual, depWaiting } = useMemo(() => {
    const manual: BlockedLeaf[] = [];
    const depWaiting: BlockedLeaf[] = [];
    // Done work is not blocked — the Cockpit's rule: a done-category
    // status OR 100 %, for every tab and the header count alike.
    const isDone = (node: Node, cv: ComputedNodeValues) =>
      (cv.computedProgress ?? 0) >= 100 || resolveStatusDef(workflow ?? [], node.status)?.category === 'done';
    for (const node of Object.values(nodes)) {
      if (node.childrenIds.length > 0) continue;
      const cv = computed.get(node.id);
      if (!cv || !cv.isBlocked || isDone(node, cv)) continue;
      const predecessorTitles = (cv.blockedBy?.predecessorIds ?? []).map(
        (pid) => nodes[pid]?.text ?? pid,
      );
      const entry: BlockedLeaf = { node, cv, predecessorTitles };
      if (cv.blockedBy?.manual) manual.push(entry);
      else if (predecessorTitles.length > 0) depWaiting.push(entry);
    }
    return { manual, depWaiting };
  }, [nodes, computed, workflow]);

  // In progress with nobody on it (core findStalled) — not blocked, but the
  // same "needs a decision" list; a leaf already blocked stays where it is.
  const stalledLeaves = useStalled();
  const stalled = useMemo(() => {
    const blockedIds = new Set([...manual, ...depWaiting].map((e) => e.node.id));
    const out: BlockedLeaf[] = [];
    for (const s of stalledLeaves) {
      const node = nodes[s.nodeId];
      const cv = computed.get(s.nodeId);
      if (node && cv && !blockedIds.has(s.nodeId)) out.push({ node, cv, predecessorTitles: [], stalled: s });
    }
    return out;
  }, [stalledLeaves, manual, depWaiting, nodes, computed]);

  // Held for a person (the Kanban's amber "Needs …" cards, kanban personHolds):
  // not blocked by work, but "Nothing blocked 🎉" next to 17 of them read as
  // all clear (PM round, 03.12.2026). Counted apart — open leaves on the
  // board, not already listed above.
  const now = useClock();
  const waitOnPerson = useMemo(() => {
    const listed = new Set([...manual, ...depWaiting, ...stalled].map((e) => e.node.id));
    const isDone = (node: Node) =>
      (computed.get(node.id)?.computedProgress ?? 0) >= 100 || resolveStatusDef(workflow ?? [], node.status)?.category === 'done';
    let n = 0;
    for (const id of personHolds(Object.values(nodes), workflow ?? [], new Date(now)).keys()) {
      const node = nodes[id];
      if (!node || node.childrenIds.length > 0 || listed.has(id) || isDone(node) || hiddenFromBoard(node, workflow ?? [])) continue;
      n++;
    }
    return n;
  }, [nodes, computed, workflow, manual, depWaiting, stalled, now]);

  return { manual, depWaiting, stalled, total: manual.length + depWaiting.length + stalled.length, waitOnPerson };
}

/** `blocked` comes from the header's useBlockedLeaves(), so the panel opens with the button's count. */
export function BlockedPanel({ onClose, blocked }: { onClose: () => void; blocked: ReturnType<typeof useBlockedLeaves> }) {
  const nodes = useMindmapStore((s) => s.nodes);
  const computed = useMindmapStore((s) => s.computed);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const setFocusNode = useMindmapStore((s) => s.setFocusNode);
  const selectedNodeId = useMindmapStore((s) => s.selectedNodeId);
  const [mode, setMode] = useState<PanelMode>('cause');
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const { manual, depWaiting, stalled, total, waitOnPerson } = blocked;
  // The held cards are on the Kanban, each badged with who it needs.
  const personLink = (lead: string) => (
    <button
      type="button"
      data-testid="blocked-wait-on-person"
      onClick={() => setActiveView('kanban')}
      title="On the Kanban, each card says who it needs"
      style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: '#92400e', fontSize: 13, fontWeight: 600, fontFamily: 'inherit' }}
    >
      {lead}
      {waitOnPerson} wait{waitOnPerson === 1 ? 's' : ''} on a person →
    </button>
  );

  // By cause and unblocker (#322) — the PM Cockpit's grouping (core
  // groupBlockers): one action for one person, not N free-text reasons.
  const byCause = useMemo(() => {
    const entryById = new Map([...manual, ...depWaiting, ...stalled].map((e) => [e.node.id, e]));
    return groupBlockers(
      [...entryById.values()].map((e) => ({
        id: e.node.id,
        blockedReason: e.stalled ? null : (e.node.blockedReason ?? null),
        predecessorIds: e.stalled ? [] : (e.cv.blockedBy?.predecessorIds ?? []),
        stalled: e.stalled != null,
      })),
    ).map((g) => ({ ...g, entries: g.nodeIds.map((id) => entryById.get(id)!) }));
  }, [manual, depWaiting, stalled]);

  const around = useMemo(
    () => (mode === 'around' && selectedNodeId && nodes[selectedNodeId] ? dependencyNeighbourhood(nodes, computed, selectedNodeId) : null),
    [mode, selectedNodeId, nodes, computed],
  );

  const jumpTo = (nodeId: string) => {
    selectNode(nodeId);
    setFocusNode(nodeId);
  };

  return (
    <div
      style={{
        width: PANEL_WIDTH,
        // The property panel sits beside the work panel rather than in the
        // same else-chain (see App.tsx), so two panels can be side by side.
        // Without this, both shrink as soon as space runs short.
        flexShrink: 0,
        height: '100%',
        borderLeft: '1px solid #e2e8f0',
        background: '#ffffff',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid #e2e8f0',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <span style={{ fontSize: 16 }}>🔒</span>
        <span style={{ fontSize: 14, fontWeight: 700, color: '#1e293b', flex: 1 }}>
          Blocked
          {total > 0 && (
            <span style={{ marginLeft: 8, fontSize: 12, color: '#94a3b8', fontWeight: 500 }}>
              {total} item{total === 1 ? '' : 's'}
            </span>
          )}
        </span>
        <button
          onClick={onClose}
          style={{
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '4px',
            color: '#94a3b8',
            fontSize: 16,
            fontFamily: 'inherit',
            lineHeight: 1,
          }}
          title="Close"
        >
          x
        </button>
      </div>

      {/* Mode tabs */}
      <div style={{ display: 'flex', gap: 4, padding: '8px 16px', borderBottom: '1px solid #f1f5f9' }}>
        {(
          [
            ['cause', 'By cause'],
            ['kind', 'By kind'],
            ['around', 'Around selected'],
          ] as Array<[PanelMode, string]>
        ).map(([m, label]) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: '3px 10px',
              borderRadius: 4,
              border: 'none',
              cursor: 'pointer',
              background: mode === m ? '#4f46e5' : '#f1f5f9',
              color: mode === m ? '#ffffff' : '#475569',
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {mode !== 'around' && total > 0 && waitOnPerson > 0 && (
          <div style={{ padding: '10px 16px', borderBottom: '1px solid #f1f5f9' }}>{personLink('Not listed here: ')}</div>
        )}
        {mode === 'around' ? (
          !around ? (
            <div style={{ padding: 20, textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
              Select a node on the map to see what it waits on and what waits on it.
            </div>
          ) : (
            <>
              <div style={{ padding: '10px 16px', fontSize: 12, color: '#334155', borderBottom: '1px solid #f1f5f9' }}>
                Around <strong>{nodes[selectedNodeId!]?.text}</strong>
              </div>
              <NodeList
                title="It waits on (unfinished)"
                empty="Nothing — no unfinished predecessor."
                nodes={around.upstream}
                computed={computed}
                jumpTo={jumpTo}
              />
              <NodeList
                title="Waiting on it"
                empty="Nothing depends on it."
                nodes={around.downstream}
                computed={computed}
                jumpTo={jumpTo}
              />
            </>
          )
        ) : total === 0 ? (
          <div style={{ padding: 20, textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
            {waitOnPerson > 0 ? personLink('Nothing blocked by work; ') : 'Nothing blocked. 🎉'}
          </div>
        ) : mode === 'cause' ? (
          <>
            {byCause.map((g) => (
              <BlockedSection
                key={`${g.kind}:${g.label}`}
                title={g.label}
                count={g.entries.length}
                entries={g.entries}
                jumpTo={jumpTo}
                renderDetail={(e) =>
                  e.stalled ? (
                    <StalledDetail s={e.stalled} />
                  ) : e.node.blockedReason ? (
                    <span style={{ color: '#991b1b' }}>"{e.node.blockedReason}"</span>
                  ) : (
                    <span style={{ color: '#475569' }}>
                      Blocked by: {e.predecessorTitles.map((t) => `"${t}"`).join(', ')}
                    </span>
                  )
                }
              />
            ))}
          </>
        ) : (
          <>
            <BlockedSection
              title="Manually blocked"
              count={manual.length}
              entries={manual}
              jumpTo={jumpTo}
              renderDetail={(e) => (
                <span style={{ color: '#991b1b' }}>"{e.node.blockedReason ?? ''}"</span>
              )}
            />
            <BlockedSection
              title="Waiting on dependencies"
              count={depWaiting.length}
              entries={depWaiting}
              jumpTo={jumpTo}
              renderDetail={(e) => (
                <span style={{ color: '#475569' }}>
                  Blocked by: {e.predecessorTitles.map((t) => `"${t}"`).join(', ')}
                </span>
              )}
            />
            <BlockedSection
              title={STALLED_GROUP_LABEL}
              count={stalled.length}
              entries={stalled}
              jumpTo={jumpTo}
              renderDetail={(e) => <StalledDetail s={e.stalled!} />}
            />
          </>
        )}
      </div>

      {/* Footer hint */}
      <div
        style={{
          padding: '10px 16px',
          borderTop: '1px solid #f1f5f9',
          fontSize: 10,
          color: '#94a3b8',
          background: '#f8fafc',
        }}
      >
        {mode === 'around'
          ? 'Click a node to walk the chain from there.'
          : 'Manually blocked: someone flagged what is in the way. Waiting on dependencies: a step it needs first is not finished yet.'}
      </div>
    </div>
  );
}

function BlockedSection({
  title,
  count,
  entries,
  jumpTo,
  renderDetail,
}: {
  title: string;
  count: number;
  entries: BlockedLeaf[];
  jumpTo: (nodeId: string) => void;
  renderDetail: (entry: BlockedLeaf) => React.ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div>
      <div
        style={{
          padding: '8px 16px',
          fontSize: 11,
          fontWeight: 700,
          color: '#64748b',
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          background: '#f8fafc',
          borderBottom: '1px solid #f1f5f9',
        }}
      >
        {title} ({count})
      </div>
      {entries.map((entry) => (
        <div
          key={entry.node.id}
          onClick={() => jumpTo(entry.node.id)}
          style={{
            padding: '10px 16px',
            borderBottom: '1px solid #f1f5f9',
            cursor: 'pointer',
            fontSize: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            transition: 'background 0.1s',
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontWeight: 600, color: '#1e293b', flex: 1 }}>
              {entry.node.text}
            </span>
            {entry.node.priority && (
              <span style={{ fontSize: 10, fontWeight: 600, color: '#64748b' }}>
                {entry.node.priority}
              </span>
            )}
            {entry.node.dueDate && (
              <span style={{ fontSize: 10, color: '#94a3b8' }}>due {entry.node.dueDate}</span>
            )}
          </div>
          <div style={{ fontSize: 11 }}>{renderDetail(entry)}</div>
          {entry.node.assigneeIds.length > 0 && (
            <div style={{ fontSize: 10, color: '#64748b' }}>
              Assignees: {entry.node.assigneeIds.join(', ')}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function NodeList({
  title,
  empty,
  nodes,
  computed,
  jumpTo,
}: {
  title: string;
  empty: string;
  nodes: Node[];
  computed: Map<string, ComputedNodeValues>;
  jumpTo: (nodeId: string) => void;
}) {
  return (
    <div>
      <div
        style={{
          padding: '8px 16px',
          fontSize: 11,
          fontWeight: 700,
          color: '#64748b',
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          background: '#f8fafc',
          borderBottom: '1px solid #f1f5f9',
        }}
      >
        {title} ({nodes.length})
      </div>
      {nodes.length === 0 && <div style={{ padding: '10px 16px', fontSize: 12, color: '#94a3b8' }}>{empty}</div>}
      {nodes.map((n) => {
        const cv = computed.get(n.id);
        const pct = Math.round(cv?.computedProgress ?? n.percentComplete ?? 0);
        return (
          <div
            key={n.id}
            onClick={() => jumpTo(n.id)}
            style={{ padding: '8px 16px', borderBottom: '1px solid #f1f5f9', cursor: 'pointer', fontSize: 12, display: 'flex', gap: 8 }}
            onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <span style={{ flex: 1, fontWeight: 600, color: '#1e293b' }}>{n.text}</span>
            {cv?.isBlocked && <span style={{ fontSize: 10, fontWeight: 700, color: '#475569' }}>BLOCKED</span>}
            <span style={{ fontSize: 11, color: '#94a3b8' }}>{pct}%</span>
          </div>
        );
      })}
    </div>
  );
}
