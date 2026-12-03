import { useCallback, useEffect, useMemo, useState } from 'react';
import { useClock } from './useClock.js';
import { useMindmapStore } from './store.js';
import { collectScopeMatches, hasActiveScopeFilter } from './scopeFilter.js';
import type { Node, NodeId, StatusDef, HealthSignal, Priority, BlockedBy } from '@mindblown/core';
import { isForgeLink } from '@mindblown/core';
import { ForgeIcon } from './icons/ForgeIcon.js';
import { useTicketPhases, type CardPhase } from './useTicketPhases.js';
import { StopTicketButton } from './StopTicketButton.js';
import { NoteToAgentButton } from './NoteToAgent.js';
import { groupDone, groupByPriority, cardBlockState, hiddenFromBoard, kanbanColumnId, needsBriefOnBoard, startedLabel, etaLabel, durationLabels, outsideGate, personHolds, holdPersonName, needsLabel, type CardBlock } from './kanban.js';

// ── Constants ────────────────────────────────────────────────────

const WIP_LIMIT = 8;
const NO_STATUS_COLUMN_ID = '__unset__';

const PRIORITY_COLORS: Record<Priority, string> = {
  P0: '#dc2626',
  P1: '#f97316',
  P2: '#3b82f6',
  P3: '#9ca3af',
};

const HEALTH_BORDER: Record<HealthSignal, string> = {
  on_track: '#10b981',
  at_risk: '#f59e0b',
  behind: '#ef4444',
};

// ── Types ────────────────────────────────────────────────────────

interface KanbanColumn {
  id: string;
  name: string;
  color: string;
  /** The status category; 'done' columns are grouped by completion time. */
  category: string | null;
  cards: KanbanCard[];
}

interface KanbanCard {
  node: Node;
  breadcrumb: string;
  healthSignal: HealthSignal;
  computedProgress: number;
  /** From the computed tree — the same source as the Blocked panel. */
  blockedBy: BlockedBy | null;
}

// ── Helpers ──────────────────────────────────────────────────────

function formatEffort(estimate: number | null, unit: string): string | null {
  if (estimate == null) return null;
  const abbrev = unit === 'hours' ? 'h' : unit === 'days' ? 'd' : 'pts';
  return `${estimate}${abbrev}`;
}

function getInitials(userId: string): string {
  // UserIds are opaque strings; show first 2 chars uppercased as initials
  return userId.slice(0, 2).toUpperCase();
}

function isOverdue(dueDate: string | null): boolean {
  if (!dueDate) return false;
  return new Date(dueDate) < new Date();
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  const month = d.toLocaleString('en-US', { month: 'short' });
  return `${month} ${d.getDate()}`;
}

// ── Card Component ───────────────────────────────────────────────

/** Card + badge colours per block kind: grey in the way, amber yours (a brief is too), indigo a later version. */
function blockLook(block: CardBlock, who = 'Needs a person') {
  if (!block) return null;
  if (block.kind === 'human' || block.kind === 'brief') {
    return { label: block.kind === 'brief' ? 'Needs brief' : who, card: '#fffbeb', border: '#f59e0b', badge: '#fde68a', text: '#92400e' };
  }
  if (block.kind === 'later') return { label: 'Later', card: '#eef2ff', border: '#a5b4fc', badge: '#e0e7ff', text: '#3730a3' };
  if (block.kind === 'session') return { label: 'Session', card: '#eef2ff', border: '#a5b4fc', badge: '#e0e7ff', text: '#3730a3' };
  if (block.kind === 'fleet') return { label: 'Fleet', card: '#eef2ff', border: '#6366f1', badge: '#c7d2fe', text: '#3730a3' };
  return { label: block.kind === 'blocked' ? 'Blocked' : 'Waiting', card: '#e2e8f0', border: '#94a3b8', badge: '#cbd5e1', text: '#475569' };
}

/** Phase chip: the fleet at work, waiting on CI, or waiting on a person or a fix. */
const PHASE_LOOK: Record<CardPhase['tone'], { background: string; color: string }> = {
  active: { background: '#e0e7ff', color: '#3730a3' },
  waiting: { background: '#f1f5f9', color: '#475569' },
  problem: { background: '#fee2e2', color: '#b91c1c' },
};

function Card({
  card,
  effortUnit,
  selected,
  block,
  who,
  showStarted,
  phase,
  onClick,
  onDragStart,
}: {
  card: KanbanCard;
  effortUnit: string;
  selected: boolean;
  /**
   * Blocked or waiting on a predecessor (cardBlockState) — greyed out; held
   * for a person — amber, it is yours to act on. Detail on hover.
   */
  block: CardBlock;
  /** A person's hold: who it waits on (`needsLabel`) — "Needs you" only for that person. */
  who?: string;
  /** In-progress columns show when the work started. */
  showStarted: boolean;
  /** Where the fleet is with this ticket (#546); null for a ticket no fresh rollup reports. */
  phase: CardPhase | null;
  onClick: () => void;
  onDragStart: (e: React.DragEvent) => void;
}) {
  const { node, breadcrumb, healthSignal, computedProgress } = card;
  const effort = formatEffort(node.effortEstimate, effortUnit);
  const overdue = isOverdue(node.dueDate);
  const borderColor = HEALTH_BORDER[healthSignal];
  const progress = node.percentComplete ?? computedProgress;
  const githubLink = node.externalLinks.find((l) => isForgeLink(l));
  const started = showStarted ? startedLabel(node.startedAt) : null;
  const eta = showStarted ? etaLabel(node.expectedDoneAt) : null;
  const { took, planned, over } = durationLabels(node);
  const human = block?.kind === 'human' || block?.kind === 'brief';
  const later = block?.kind === 'later';
  const greyed = block !== null && !human && !later && block.kind !== 'fleet' && block.kind !== 'session';
  const look = blockLook(block, who);

  return (
    <div
      draggable
      onDragStart={onDragStart}
      onClick={onClick}
      title={block?.detail}
      style={{
        background: look?.card ?? '#ffffff',
        opacity: greyed ? 0.7 : later ? 0.85 : 1,
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 6,
        cursor: 'grab',
        borderLeft: `3px solid ${look?.border ?? borderColor}`,
        boxShadow: selected
          ? '0 0 0 2px #4f46e5, 0 1px 4px rgba(0,0,0,0.08)'
          : '0 1px 3px rgba(0,0,0,0.06)',
        transition: 'box-shadow 0.15s, transform 0.15s',
        userSelect: 'none' as const,
      }}
      onMouseOver={(e) => {
        if (!selected) e.currentTarget.style.boxShadow = '0 2px 8px rgba(0,0,0,0.1)';
      }}
      onMouseOut={(e) => {
        if (!selected) e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.06)';
      }}
    >
      {/* Breadcrumb */}
      {breadcrumb && (
        <div
          style={{
            fontSize: 10,
            color: '#94a3b8',
            marginBottom: 4,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {breadcrumb}
        </div>
      )}

      {/* Title row */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginBottom: 6 }}>
        {/* Priority dot */}
        {node.priority && (
          <div
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: PRIORITY_COLORS[node.priority],
              flexShrink: 0,
              marginTop: 4,
            }}
            title={node.priority}
          />
        )}
        <span
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: '#1e293b',
            lineHeight: '1.3',
            flex: 1,
            wordBreak: 'break-word',
          }}
        >
          {node.text}
        </span>
        {block && (
          <span
            data-testid={`kanban-card-${block.kind}`}
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: look?.text,
              background: look?.badge,
              padding: '1px 6px',
              borderRadius: 4,
              flexShrink: 0,
              marginTop: 2,
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
            }}
          >
            {look?.label}
          </span>
        )}
        {githubLink && (
          <a
            href={githubLink.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={githubLink.externalId}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              flexShrink: 0,
              marginTop: 2,
              color: githubLink.syncEnabled ? '#1f2937' : '#9ca3af',
              textDecoration: 'none',
            }}
          >
            <ForgeIcon kind={githubLink.provider} size={12} color="currentColor" />
          </a>
        )}
      </div>

      {/* The reason on the card, two lines; the whole text on hover. */}
      {block?.kind === 'blocked' && block.detail !== 'Blocked' && (
        <div
          data-testid="kanban-card-reason"
          style={{
            fontSize: 11,
            lineHeight: 1.35,
            color: '#475569',
            margin: '-2px 0 6px',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            wordBreak: 'break-word',
          }}
        >
          {/* The worker's session name eats a line; the hover keeps it. */}
          {block.detail.replace(/^Blocked: /, '').replace(/^Fleet worker \S+: /, '')}
        </div>
      )}

      {/* Progress bar */}
      {progress != null && progress > 0 && (
        <div
          style={{
            width: '100%',
            height: 3,
            borderRadius: 2,
            background: '#e2e8f0',
            overflow: 'hidden',
            marginBottom: 6,
          }}
        >
          <div
            style={{
              width: `${Math.min(100, Math.round(progress))}%`,
              height: '100%',
              borderRadius: 2,
              background: progress >= 100 ? '#059669' : '#4f46e5',
              transition: 'width 0.3s',
            }}
          />
        </div>
      )}

      {/* Meta row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
        }}
      >
        {/* Effort badge */}
        {effort && (
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              background: '#eef2ff',
              color: '#4f46e5',
              padding: '1px 6px',
              borderRadius: 4,
            }}
          >
            {effort}
          </span>
        )}

        {/* Due date */}
        {node.dueDate && (
          <span
            style={{
              fontSize: 10,
              fontWeight: 500,
              color: overdue ? '#dc2626' : '#64748b',
            }}
          >
            {formatDate(node.dueDate)}
          </span>
        )}

        {/* The fleet's phase */}
        {phase && (
          <span
            data-testid="kanban-card-phase"
            title={phase.prNumber ? `Fleet: ${phase.text} — PR #${phase.prNumber}` : `Fleet: ${phase.text}`}
            style={{ fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 4, ...PHASE_LOOK[phase.tone] }}
          >
            {phase.text}
          </span>
        )}
        <StopTicketButton nodeId={node.id} phase={phase} />
        <NoteToAgentButton nodeId={node.id} phase={phase} />

        {/* Started */}
        {started && (
          <span
            data-testid="kanban-card-started"
            title={started.full}
            style={{ fontSize: 10, color: '#64748b' }}
          >
            {started.short}
          </span>
        )}

        {/* The worker's ETA */}
        {eta && (
          <span
            data-testid="kanban-card-eta"
            title={eta.full}
            style={{ fontSize: 10, color: eta.overdue ? '#dc2626' : '#64748b', fontWeight: eta.overdue ? 600 : undefined }}
          >
            {eta.short}
          </span>
        )}

        {/* How long a done ticket took, and what the worker planned */}
        {took && (
          <span
            data-testid="kanban-card-took"
            title={planned ? `${took}, ${planned}` : took}
            style={{ fontSize: 10, color: over ? '#dc2626' : '#64748b', fontWeight: over ? 600 : undefined }}
          >
            {took}
          </span>
        )}
        {planned && (
          <span data-testid="kanban-card-planned" style={{ fontSize: 10, color: '#64748b' }}>
            {planned}
          </span>
        )}

        <div style={{ flex: 1 }} />

        {/* Assignee initials */}
        {node.assigneeIds.length > 0 && (
          <div style={{ display: 'flex', gap: 2 }}>
            {node.assigneeIds.slice(0, 3).map((uid) => (
              <div
                key={uid}
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  background: '#e2e8f0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 9,
                  fontWeight: 700,
                  color: '#475569',
                }}
                title={uid}
              >
                {getInitials(uid)}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Column Component ─────────────────────────────────────────────

function Column({
  column,
  effortUnit,
  selectedNodeId,
  swimlanes,
  nodes,
  holds,
  who,
  later,
  phases,
  onSelectNode,
  onDragStart,
  onDragOver,
  onDrop,
}: {
  column: KanbanColumn;
  effortUnit: string;
  selectedNodeId: string | null;
  swimlanes: boolean;
  nodes: Record<string, Node>;
  /** Tickets held for a person (`personHolds`) → hover text. */
  holds: Map<string, string>;
  /** Held tickets → the badge naming who they wait on (`needsLabel`). */
  who: Map<string, string>;
  /** Tickets outside the dispatch gate (`outsideGate`) → hover text. */
  later: Map<string, string>;
  /** Fleet tickets' phases (`useTicketPhases`), shown in in-progress columns. */
  phases: Map<string, CardPhase>;
  onSelectNode: (id: string) => void;
  onDragStart: (e: React.DragEvent, nodeId: string) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent, columnId: string) => void;
}) {
  const totalEffort = column.cards.reduce((sum, c) => sum + (c.node.effortEstimate ?? 0), 0);
  const isDone = column.category === 'done';
  const isNoStatus = column.id === NO_STATUS_COLUMN_ID;
  // A WIP limit is about work in flight — a long Done or No-status column is not over it.
  const overWip = !isDone && !isNoStatus && column.cards.length > WIP_LIMIT;

  // Done: Today / This week / Earlier (collapsed by default) — the history
  // stays one click away instead of burying this week's work.
  // No status: by priority, P0/P1 open — see groupByPriority.
  // Keyed on the local date too, so a board left open overnight moves
  // yesterday's cards out of "Today" on the next render.
  const dayKey = new Date().toDateString();
  const groups = useMemo(
    () =>
      isDone
        ? groupDone(column.cards, (c) => c.node.completedAt)
        : isNoStatus
          ? groupByPriority(column.cards, (c) => c.node.priority)
          : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isDone, isNoStatus, column.cards, dayKey],
  );
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const isOpen = (g: { key: string; defaultOpen: boolean }) => openGroups[g.key] ?? g.defaultOpen;

  // Group by parent branch for swimlanes
  const laneGroups = (cards: KanbanCard[]): Record<string, KanbanCard[]> => {
    const groups: Record<string, KanbanCard[]> = {};
    for (const card of cards) {
      // Use the first ancestor (direct parent) as the swimlane label
      const parent = card.node.parentId ? nodes[card.node.parentId] : null;
      const lane = parent ? parent.text : 'Root';
      if (!groups[lane]) groups[lane] = [];
      groups[lane].push(card);
    }
    return groups;
  };

  // One block state per card: drives the card badge and the column's ready count.
  const blocks = new Map(
    column.cards.map((c) => [
      c.node.id,
      cardBlockState(c.node, c.blockedBy, isDone, (id) => nodes[id]?.text ?? id, holds.get(c.node.id) ?? null, later.get(c.node.id) ?? null, needsBriefOnBoard(c.node, column.category)),
    ]),
  );
  // Ready = nothing in its way: not blocked, not waiting on a dependency, not held for a person, not fenced out by the gate.
  const readyCount = isDone ? 0 : column.cards.filter((c) => blocks.get(c.node.id) === null).length;

  const renderCard = (card: KanbanCard) => (
    <Card
      key={card.node.id}
      card={card}
      effortUnit={effortUnit}
      selected={card.node.id === selectedNodeId}
      block={blocks.get(card.node.id) ?? null}
      who={who.get(card.node.id)}
      showStarted={column.category === 'in_progress'}
      phase={column.category === 'in_progress' ? phases.get(card.node.id) ?? null : null}
      onClick={() => onSelectNode(card.node.id)}
      onDragStart={(e) => onDragStart(e, card.node.id)}
    />
  );

  // An empty column folds to a slim strip so the full-width columns are the
  // ones with work in them. Still a drop target; widens again on the first card.
  if (column.cards.length === 0) {
    return (
      <div
        data-testid={`kanban-column-collapsed-${column.id}`}
        title={`${column.name} — no items`}
        style={{
          flex: '0 0 40px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 8,
          padding: '10px 0',
          minHeight: 160,
          background: '#f1f5f9',
          borderRadius: 10,
        }}
        onDragOver={onDragOver}
        onDrop={(e) => onDrop(e, column.id)}
      >
        <div style={{ width: 10, height: 10, borderRadius: 3, background: column.color, flexShrink: 0 }} />
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: '#64748b',
            background: '#e2e8f0',
            padding: '1px 6px',
            borderRadius: 10,
          }}
        >
          0
        </span>
        <span
          style={{
            writingMode: 'vertical-rl',
            fontSize: 13,
            fontWeight: 700,
            color: '#64748b',
            whiteSpace: 'nowrap',
          }}
        >
          {column.name}
        </span>
      </div>
    );
  }

  return (
    <div
      style={{
        flex: '1 0 260px',
        maxWidth: 340,
        minWidth: 260,
        // The board aligns columns to the top, so without a cap a long column
        // grows past the board and is clipped; capped, its cards area scrolls.
        maxHeight: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: '#f1f5f9',
        borderRadius: 10,
        overflow: 'hidden',
      }}
      onDragOver={onDragOver}
      onDrop={(e) => onDrop(e, column.id)}
    >
      {/* Column header */}
      <div
        style={{
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          borderBottom: overWip ? '2px solid #eab308' : '2px solid transparent',
        }}
      >
        <div
          style={{
            width: 10,
            height: 10,
            borderRadius: 3,
            background: column.color,
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: 13, fontWeight: 700, color: '#334155', flex: 1 }}>
          {column.name}
        </span>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: overWip ? '#92400e' : '#64748b',
            background: overWip ? '#fef3c7' : '#e2e8f0',
            padding: '1px 7px',
            borderRadius: 10,
          }}
          title={overWip ? `Over WIP limit (${WIP_LIMIT})` : undefined}
        >
          {column.cards.length}
        </span>
        {readyCount > 0 && (
          <span
            data-testid={`kanban-ready-${column.id}`}
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: '#047857',
              background: '#d1fae5',
              padding: '1px 7px',
              borderRadius: 10,
            }}
            title={`${readyCount} of ${column.cards.length} have nothing in their way: not blocked, not waiting on a dependency, not waiting for a person, not outside the fleet's gate, not missing a brief`}
          >
            {readyCount} ready
          </span>
        )}
        {totalEffort > 0 && (
          <span style={{ fontSize: 10, color: '#94a3b8', fontWeight: 500 }}>
            {formatEffort(Math.round(totalEffort * 10) / 10, effortUnit)}
          </span>
        )}
        {overWip && (
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              color: '#92400e',
              background: '#fef3c7',
              padding: '1px 5px',
              borderRadius: 4,
            }}
            title={`WIP limit exceeded (${WIP_LIMIT})`}
          >
            WIP
          </span>
        )}
      </div>

      {/* Cards area */}
      <div
        style={{
          flex: 1,
          padding: 8,
          overflowY: 'auto',
          minHeight: 60,
        }}
      >
        {groups
          ? groups.map((g) => (
              <div key={g.key} style={{ marginBottom: 6 }}>
                <button
                  type="button"
                  onClick={() => setOpenGroups((o) => ({ ...o, [g.key]: !isOpen(g) }))}
                  aria-expanded={isOpen(g)}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 4px 6px',
                    marginBottom: isOpen(g) && g.items.length > 0 ? 6 : 0,
                    background: 'none',
                    border: 'none',
                    borderBottom: '1px solid #e2e8f0',
                    cursor: 'pointer',
                    fontSize: 10,
                    fontWeight: 600,
                    color: '#64748b',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    textAlign: 'left',
                  }}
                >
                  <span style={{ width: 10 }}>{isOpen(g) ? '▾' : '▸'}</span>
                  <span style={{ flex: 1 }}>{g.label}</span>
                  {/* What the group adds up to, not just how many cards (Dan). */}
                  {(() => {
                    const total = g.items.reduce((sum, c) => sum + (c.node.effortEstimate ?? 0), 0);
                    return total > 0 ? (
                      <span style={{ fontWeight: 600, color: '#475569', textTransform: 'none' }}>
                        {formatEffort(Math.round(total * 10) / 10, effortUnit)}
                      </span>
                    ) : null;
                  })()}
                  <span style={{ fontWeight: 600, color: '#94a3b8' }}>{g.items.length}</span>
                </button>
                {isOpen(g) && renderCards(g.items)}
              </div>
            ))
          : renderCards(column.cards)}
      </div>
    </div>
  );

  function renderCards(cards: KanbanCard[]) {
    if (!swimlanes) return cards.map(renderCard);
    return Object.entries(laneGroups(cards)).map(([lane, laneCards]) => (
      <div key={lane} style={{ marginBottom: 8 }}>
        <div
          style={{
            fontSize: 10,
            fontWeight: 600,
            color: '#94a3b8',
            textTransform: 'uppercase',
            letterSpacing: '0.05em',
            padding: '4px 4px 6px',
            borderBottom: '1px solid #e2e8f0',
            marginBottom: 6,
          }}
        >
          {lane}
        </div>
        {laneCards.map(renderCard)}
      </div>
    ));
  }
}

// ── KanbanView ───────────────────────────────────────────────────

export function KanbanView() {
  const nodes = useMindmapStore((s) => s.nodes);
  const currentMap = useMindmapStore((s) => s.currentMap);
  const computed = useMindmapStore((s) => s.computed);
  const selectedNodeId = useMindmapStore((s) => s.selectedNodeId);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const updateNode = useMindmapStore((s) => s.updateNode);
  const getLeafNodes = useMindmapStore((s) => s.getLeafNodes);
  const getNodeBreadcrumb = useMindmapStore((s) => s.getNodeBreadcrumb);
  const activeCycleFilter = useMindmapStore((s) => s.activeCycleFilter);
  const activeVersionFilter = useMindmapStore((s) => s.activeVersionFilter);
  const activePhaseFilter = useMindmapStore((s) => s.activePhaseFilter);
  const rootNodeId = useMindmapStore((s) => s.rootNodeId);

  const [swimlanes, setSwimlanes] = useState(false);
  const [dragNodeId, setDragNodeId] = useState<string | null>(null);

  // Build status columns from map's statusWorkflow
  const statusColumns: StatusDef[] = useMemo(() => {
    if (!currentMap?.statusWorkflow || currentMap.statusWorkflow.length === 0) {
      return [
        { id: 'todo', name: 'Todo', category: 'todo', color: '#94a3b8', position: 0 },
        { id: 'in_progress', name: 'In Progress', category: 'in_progress', color: '#3b82f6', position: 1 },
        { id: 'done', name: 'Done', category: 'done', color: '#10b981', position: 2 },
      ];
    }
    return [...currentMap.statusWorkflow].sort((a, b) => a.position - b.position);
  }, [currentMap]);

  const effortUnit = currentMap?.effortUnit ?? 'days';

  const workflow = currentMap?.statusWorkflow;
  // The clock too: a step whose start date passes turns from Later to "Needs you" on an open board.
  const now = useClock();
  const holds = useMemo(() => personHolds(Object.values(nodes), workflow ?? [], new Date(now)), [nodes, workflow, now]);
  // Who each hold waits on (PM round, 03.12.2026): a needs-<name> tag names
  // them; otherwise the map owner — the map's one admin, when there is just one.
  const viewer = useMindmapStore((s) => s.user);
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const members = useMindmapStore((s) => (s.membersMapId === currentMapId ? s.members : null));
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (currentMapId) void loadMembers();
  }, [currentMapId, loadMembers]);
  const who = useMemo(() => {
    const admins = (members ?? []).filter((m) => m.permission === 'admin' && m.kind !== 'fleet');
    const owner = admins.length === 1 ? { id: admins[0].userId, name: admins[0].name } : null;
    const nodeMap = new Map(Object.values(nodes).map((n) => [n.id, n]));
    const out = new Map<string, string>();
    for (const id of holds.keys()) {
      const node = nodes[id];
      if (node) out.set(id, needsLabel(holdPersonName(node, nodeMap), viewer, owner));
    }
    return out;
  }, [holds, nodes, members, viewer]);
  const phases = useTicketPhases();
  const versions = useMindmapStore((s) => s.versions);
  const gate = currentMap?.dispatchGate;
  const later = useMemo(
    () => outsideGate(Object.values(nodes), gate ?? [], statusColumns, (id) => versions.find((v) => v.id === id)?.name ?? null),
    [nodes, gate, statusColumns, versions],
  );

  // Build columns with cards
  const columns: KanbanColumn[] = useMemo(() => {
    // Kanban shows ALL leaves regardless of the mindmap's collapse state or
    // depth limit — those are mindmap-only concerns. We still respect the
    // explicit version/sprint/phase filters via ancestor inheritance
    // (shared walk in scopeFilter.ts, same semantics as getVisibleNodes).
    let leafNodes = getLeafNodes();

    const scopeFilters = {
      versionId: activeVersionFilter,
      cycleId: activeCycleFilter,
      phaseId: activePhaseFilter,
    };
    if (hasActiveScopeFilter(scopeFilters) && rootNodeId) {
      const inScope = collectScopeMatches(nodes, rootNodeId, scopeFilters);
      leafNodes = leafNodes.filter((n) => inScope.has(n.id));
    }

    // Bucket leaves by status
    const buckets: Record<string, KanbanCard[]> = {};
    const unset: KanbanCard[] = [];

    // Initialize buckets
    for (const s of statusColumns) {
      buckets[s.id] = [];
    }

    for (const node of leafNodes) {
      if (hiddenFromBoard(node, statusColumns)) continue;
      const cv = computed.get(node.id as NodeId);
      const card: KanbanCard = {
        node,
        breadcrumb: getNodeBreadcrumb(node.id as NodeId),
        healthSignal: cv?.healthSignal ?? 'on_track',
        computedProgress: cv?.computedProgress ?? 0,
        blockedBy: cv?.blockedBy ?? null,
      };

      const columnId = kanbanColumnId(node, statusColumns);
      if (columnId) {
        buckets[columnId].push(card);
      } else {
        unset.push(card);
      }
    }

    const result: KanbanColumn[] = [];

    // "No status" column first if there are such cards (same name as mobile)
    if (unset.length > 0) {
      result.push({
        id: NO_STATUS_COLUMN_ID,
        name: 'No status',
        color: '#cbd5e1',
        category: null,
        cards: unset,
      });
    }

    for (const s of statusColumns) {
      result.push({
        id: s.id,
        name: s.name,
        color: s.color,
        category: s.category,
        cards: buckets[s.id],
      });
    }

    return result;
  }, [statusColumns, getLeafNodes, getNodeBreadcrumb, computed, activeCycleFilter, activeVersionFilter, activePhaseFilter, nodes, rootNodeId]);

  // Drag and drop handlers
  const handleDragStart = useCallback((e: React.DragEvent, nodeId: string) => {
    setDragNodeId(nodeId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', nodeId);
    // Make the drag image slightly transparent
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.style.opacity = '0.5';
      requestAnimationFrame(() => {
        if (e.currentTarget instanceof HTMLElement) {
          e.currentTarget.style.opacity = '1';
        }
      });
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent, columnId: string) => {
      e.preventDefault();
      const nodeId = e.dataTransfer.getData('text/plain');
      if (!nodeId) return;

      setDragNodeId(null);

      // Determine the new status value
      let newStatus: string | null = null;
      if (columnId === NO_STATUS_COLUMN_ID) {
        newStatus = null;
      } else {
        const col = statusColumns.find((s) => s.id === columnId);
        newStatus = col?.name ?? null;
      }

      // Update the node
      const node = nodes[nodeId];
      if (node && node.status !== newStatus) {
        updateNode(nodeId, { status: newStatus });
        // The server stamps completedAt and broadcasts it a moment later;
        // mirror it locally now so a card dropped on Done lands under
        // "Today" instead of vanishing into the collapsed "Earlier" group
        // (and leaves the done groups when dragged back out). Same for
        // startedAt: a card dropped on In Progress reads "started just now".
        const toCategory = statusColumns.find((s) => s.id === columnId)?.category;
        const toDone = toCategory === 'done';
        const fromDone = statusColumns.find(
          (s) => s.id === node.status || s.name.toLowerCase() === (node.status ?? '').toLowerCase(),
        )?.category === 'done';
        const stampStart = toCategory === 'in_progress' && !node.startedAt;
        const clearStart = toCategory === 'todo' && (node.startedAt != null || node.expectedDoneAt != null);
        if (toDone !== fromDone || stampStart || clearStart) {
          const current = useMindmapStore.getState().nodes[nodeId];
          if (current) {
            useMindmapStore.getState().applyServerNode({
              ...current,
              ...(toDone !== fromDone && { completedAt: toDone ? new Date().toISOString() : null }),
              ...(stampStart && { startedAt: new Date().toISOString() }),
              ...(clearStart && { startedAt: null, expectedDoneAt: null }),
            });
          }
        }
      }
    },
    [statusColumns, nodes, updateNode],
  );

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: '#f8fafc',
      }}
    >
      {/* Toolbar */}
      <div
        style={{
          padding: '8px 16px',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          borderBottom: '1px solid #e2e8f0',
          background: '#ffffff',
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600, color: '#64748b' }}>Kanban Board</span>
        <div style={{ flex: 1 }} />
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            color: '#64748b',
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          <input
            type="checkbox"
            checked={swimlanes}
            onChange={(e) => setSwimlanes(e.target.checked)}
            style={{ accentColor: '#4f46e5' }}
          />
          Swimlanes
        </label>
      </div>

      {/* Columns */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          gap: 10,
          padding: 12,
          overflowX: 'auto',
          overflowY: 'hidden',
          alignItems: 'flex-start',
        }}
      >
        {columns.map((col) => (
          <Column
            key={col.id}
            column={col}
            effortUnit={effortUnit}
            selectedNodeId={selectedNodeId}
            swimlanes={swimlanes}
            nodes={nodes}
            holds={holds}
            who={who}
            later={later}
            phases={phases}
            onSelectNode={selectNode}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
          />
        ))}
      </div>
    </div>
  );
}
