import { useCallback, useEffect, useMemo, useState } from 'react';
import { useClock } from './useClock.js';
import { useMindmapStore } from './store.js';
import { collectScopeMatches, hasActiveScopeFilter } from './scopeFilter.js';
import type { Node, NodeId, StatusDef, HealthSignal, Priority, BlockedBy } from '@mindblown/core';
import { computeTree, isForgeLink } from '@mindblown/core';
import { ForgeIcon } from './icons/ForgeIcon.js';
import { useTicketPhases, useTicketPhasesForMaps, type CardPhase } from './useTicketPhases.js';
import { useProductBoard } from './useProductBoard.js';
import * as api from './api.js';
import {
  boardWorkflow,
  breadcrumbIn,
  bucketProductCards,
  mapChipColor,
  PRODUCT_CATEGORIES,
  productCategory,
  statusForCategory,
  type ProductBoardMap,
  type StatusCategory,
} from './productBoard.js';
import { StopTicketButton } from './StopTicketButton.js';
import { NoteToAgentButton } from './NoteToAgent.js';
import { groupDone, groupByPriority, cardBlockState, hiddenFromBoard, kanbanColumnId, needsBriefOnBoard, startedLabel, etaLabel, dueLabel, durationLabels, outsideGate, sameFilesWaits, personHolds, holdPersonName, needsLabel, type CardBlock } from './kanban.js';

// ── Constants ────────────────────────────────────────────────────

const WIP_LIMIT = 8;
const NO_STATUS_COLUMN_ID = '__unset__';
/** Whole-product board: one column per status category. */
const CATEGORY_COLUMN_PREFIX = '__category_';

/** A card's map on the whole-product board: the chip it shows. */
interface MapChip {
  mapId: string;
  name: string;
  background: string;
  color: string;
}

function MapChipLabel({ chip, testId }: { chip: MapChip; testId?: string }) {
  return (
    <span
      data-testid={testId}
      title={`Map: ${chip.name}`}
      style={{
        fontSize: 10,
        fontWeight: 600,
        background: chip.background,
        color: chip.color,
        padding: '1px 6px',
        borderRadius: 4,
        maxWidth: 140,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }}
    >
      {chip.name}
    </span>
  );
}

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

// ── Card Component ───────────────────────────────────────────────

/** Card + badge colours per block kind: grey in the way, amber yours (a brief is too), indigo a later version. */
function blockLook(block: CardBlock, who = 'Needs a person') {
  if (!block) return null;
  if (block.kind === 'human' || block.kind === 'brief') {
    return { label: block.kind === 'brief' ? 'Needs brief' : who, card: '#fffbeb', border: '#f59e0b', badge: '#fde68a', text: '#92400e' };
  }
  if (block.kind === 'later') return { label: 'Later', card: '#eef2ff', border: '#a5b4fc', badge: '#e0e7ff', text: '#3730a3' };
  if (block.kind === 'files') return { label: 'Same files', card: '#eef2ff', border: '#a5b4fc', badge: '#e0e7ff', text: '#3730a3' };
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
  mapChip,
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
  /** Whole-product board: the card's map. */
  mapChip?: MapChip;
  onClick: () => void;
  onDragStart: (e: React.DragEvent) => void;
}) {
  const { node, breadcrumb, healthSignal, computedProgress } = card;
  const effort = formatEffort(node.effortEstimate, effortUnit);
  const due = dueLabel(node.dueDate);
  const borderColor = HEALTH_BORDER[healthSignal];
  const progress = node.percentComplete ?? computedProgress;
  const githubLink = node.externalLinks.find((l) => isForgeLink(l));
  const started = showStarted ? startedLabel(node.startedAt) : null;
  const eta = showStarted ? etaLabel(node.expectedDoneAt) : null;
  const { took, planned, over } = durationLabels(node);
  const human = block?.kind === 'human' || block?.kind === 'brief';
  const later = block?.kind === 'later' || block?.kind === 'files';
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
      {/* Map chip (whole-product board) and breadcrumb */}
      {(breadcrumb || mapChip) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4, minWidth: 0 }}>
          {mapChip && <MapChipLabel chip={mapChip} testId="kanban-card-map" />}
          {breadcrumb && (
            <div
              style={{
                fontSize: 10,
                color: '#94a3b8',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                minWidth: 0,
              }}
            >
              {breadcrumb}
            </div>
          )}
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
      {((block?.kind === 'blocked' && block.detail !== 'Blocked') || block?.kind === 'files') && (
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
        {due && (
          <span
            data-testid="kanban-card-due"
            title={due.full}
            style={{
              fontSize: 10,
              fontWeight: 500,
              color: due.overdue ? '#dc2626' : '#64748b',
            }}
          >
            {due.short}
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
  sameFiles,
  phases,
  mapChips,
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
  /** Tickets waiting for work in flight on the same files (`sameFilesWaits`) → the reason. */
  sameFiles: Map<string, string>;
  /** Fleet tickets' phases (`useTicketPhases`), shown in in-progress columns. */
  phases: Map<string, CardPhase>;
  /** Whole-product board: each card's map. */
  mapChips?: Map<string, MapChip>;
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
  // Another map's card on the whole-product board comes from the slim payload
  // (no description): it cannot tell a missing brief, so it doesn't claim one.
  const blocks = new Map(
    column.cards.map((c) => [
      c.node.id,
      cardBlockState(c.node, c.blockedBy, isDone, (id) => nodes[id]?.text ?? id, holds.get(c.node.id) ?? null, later.get(c.node.id) ?? null, c.node.description !== undefined && needsBriefOnBoard(c.node, column.category), sameFiles.get(c.node.id) ?? null),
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
      mapChip={mapChips?.get(card.node.id)}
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
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const computed = useMindmapStore((s) => s.computed);
  const selectedNodeId = useMindmapStore((s) => s.selectedNodeId);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const loadMap = useMindmapStore((s) => s.loadMap);
  const updateNode = useMindmapStore((s) => s.updateNode);
  const getLeafNodes = useMindmapStore((s) => s.getLeafNodes);
  const getNodeBreadcrumb = useMindmapStore((s) => s.getNodeBreadcrumb);
  const activeCycleFilter = useMindmapStore((s) => s.activeCycleFilter);
  const activeVersionFilter = useMindmapStore((s) => s.activeVersionFilter);
  const activePhaseFilter = useMindmapStore((s) => s.activePhaseFilter);
  const rootNodeId = useMindmapStore((s) => s.rootNodeId);

  const [swimlanes, setSwimlanes] = useState(false);
  const [dragNodeId, setDragNodeId] = useState<string | null>(null);

  // Whole product (Products 4/7): only on a map that belongs to one.
  const productId = currentMap?.productId ?? null;
  const [scope, setScope] = useState<'map' | 'product'>('map');
  const productMode = scope === 'product' && productId !== null;
  const [mapFilter, setMapFilter] = useState<string | null>(null);
  const board = useProductBoard(productId, currentMapId, productMode);

  // Build status columns from map's statusWorkflow
  const statusColumns: StatusDef[] = useMemo(() => boardWorkflow(currentMap?.statusWorkflow), [currentMap]);

  const effortUnit = currentMap?.effortUnit ?? 'days';

  const workflow = currentMap?.statusWorkflow;
  // The clock too: a step whose start date passes turns from Later to "Needs you" on an open board.
  const now = useClock();
  const foreign = useMindmapStore((s) => s.foreignPredecessors);
  const holds = useMemo(() => personHolds(Object.values(nodes), workflow ?? [], new Date(now), foreign), [nodes, workflow, now, foreign]);
  // Who each hold waits on (PM round, 03.12.2026): a needs-<name> tag names
  // them; otherwise the map owner — the map's one admin, when there is just one.
  const viewer = useMindmapStore((s) => s.user);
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
  const holdSameFiles = currentMap?.holdSameFiles !== false;
  const sameFiles = useMemo(
    () => sameFilesWaits(Object.values(nodes), workflow ?? [], holdSameFiles, new Date(now)),
    [nodes, workflow, holdSameFiles, now],
  );

  // Kanban shows ALL leaves regardless of the mindmap's collapse state or
  // depth limit — those are mindmap-only concerns. We still respect the
  // explicit version/sprint/phase filters via ancestor inheritance
  // (shared walk in scopeFilter.ts, same semantics as getVisibleNodes).
  // Versions, sprints and phases are the open map's own: the other maps of
  // the whole-product board are not narrowed by them.
  const leafNodes = useMemo(() => {
    const leaves = getLeafNodes();
    const scopeFilters = {
      versionId: activeVersionFilter,
      cycleId: activeCycleFilter,
      phaseId: activePhaseFilter,
    };
    if (!hasActiveScopeFilter(scopeFilters) || !rootNodeId) return leaves;
    const inScope = collectScopeMatches(nodes, rootNodeId, scopeFilters);
    return leaves.filter((n) => inScope.has(n.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getLeafNodes, activeCycleFilter, activeVersionFilter, activePhaseFilter, nodes, rootNodeId]);

  const cardFor = useCallback(
    (node: Node): KanbanCard => {
      const cv = computed.get(node.id as NodeId);
      return {
        node,
        breadcrumb: getNodeBreadcrumb(node.id as NodeId),
        healthSignal: cv?.healthSignal ?? 'on_track',
        computedProgress: cv?.computedProgress ?? 0,
        blockedBy: cv?.blockedBy ?? null,
      };
    },
    [computed, getNodeBreadcrumb],
  );

  // Build columns with cards
  const columns: KanbanColumn[] = useMemo(() => {
    // Bucket leaves by status
    const buckets: Record<string, KanbanCard[]> = {};
    const unset: KanbanCard[] = [];

    // Initialize buckets
    for (const s of statusColumns) {
      buckets[s.id] = [];
    }

    for (const node of leafNodes) {
      if (hiddenFromBoard(node, statusColumns)) continue;
      const card = cardFor(node);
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
  }, [statusColumns, leafNodes, cardFor]);

  // ── Whole product ──
  // The other maps, each read on its own terms: its workflow, its computed
  // tree (blocked / waiting, health), its holds and its dispatch gate.
  const others = useMemo(
    () =>
      Object.values(board.others).map(({ map, nodes: list }) => {
        const nodeRec: Record<string, Node> = Object.fromEntries(list.map((n) => [n.id, n]));
        const wf = boardWorkflow(map.statusWorkflow);
        return { map, list, nodeRec, workflow: wf, computed: computeTree(list, map.healthThreshold) };
      }),
    [board.others],
  );
  const otherHolds = useMemo(() => {
    const holdsOut = new Map<string, string>();
    const whoOut = new Map<string, string>();
    for (const o of others) {
      const nodeMap = new Map(o.list.map((n) => [n.id, n]));
      for (const [id, text] of personHolds(o.list, o.workflow, new Date(now))) {
        holdsOut.set(id, text);
        // The other map's members are not loaded: a hold names its person by tag, or says "Needs a person".
        whoOut.set(id, needsLabel(holdPersonName(o.nodeRec[id], nodeMap), viewer, null));
      }
    }
    return { holds: holdsOut, who: whoOut };
  }, [others, now, viewer]);
  const otherLater = useMemo(() => {
    const out = new Map<string, string>();
    for (const o of others) for (const [id, text] of outsideGate(o.list, o.map.dispatchGate ?? [], o.workflow)) out.set(id, text);
    return out;
  }, [others]);
  const otherSameFiles = useMemo(() => {
    const out = new Map<string, string>();
    for (const o of others) for (const [id, text] of sameFilesWaits(o.list, o.map.statusWorkflow ?? [], o.map.holdSameFiles !== false, new Date(now))) out.set(id, text);
    return out;
  }, [others, now]);
  const otherPhases = useTicketPhasesForMaps(useMemo(() => others.map((o) => ({ mapId: o.map.id, fleetId: o.map.fleetId ?? null })), [others]));

  /** The product's maps on the board, in the product's order, each with its chip. */
  const productMaps: MapChip[] = useMemo(() => {
    if (!productMode || !currentMapId) return [];
    const ids = board.mapIds.length > 0 ? board.mapIds : [currentMapId];
    return ids.map((id) => ({
      mapId: id,
      name: id === currentMapId ? (currentMap?.name ?? 'This map') : (board.others[id]?.map.name ?? id),
      ...mapChipColor(id),
    }));
  }, [productMode, currentMapId, currentMap, board.mapIds, board.others]);
  const activeMapFilter = mapFilter && productMaps.some((m) => m.mapId === mapFilter) ? mapFilter : null;

  const product = useMemo(() => {
    if (!productMode || !currentMapId) return null;
    const boardMaps: ProductBoardMap[] = [
      { mapId: currentMapId, name: currentMap?.name ?? '', workflow: statusColumns, nodes: leafNodes },
      ...others.map((o) => ({ mapId: o.map.id, name: o.map.name, workflow: o.workflow, nodes: o.list })),
    ];
    const buckets = bucketProductCards(boardMaps, activeMapFilter);
    const otherById = new Map(others.map((o) => [o.map.id, o]));
    const chipById = new Map(productMaps.map((m) => [m.mapId, m]));
    const mapOf = new Map<string, string>();
    const chips = new Map<string, MapChip>();
    const toCard = ({ node, mapId }: { node: Node; mapId: string }): KanbanCard => {
      mapOf.set(node.id, mapId);
      const chip = chipById.get(mapId);
      if (chip) chips.set(node.id, chip);
      if (mapId === currentMapId) return cardFor(node);
      const o = otherById.get(mapId)!;
      const cv = o.computed.get(node.id as NodeId);
      return {
        node,
        breadcrumb: breadcrumbIn(node.id, o.nodeRec),
        healthSignal: cv?.healthSignal ?? 'on_track',
        computedProgress: cv?.computedProgress ?? 0,
        blockedBy: cv?.blockedBy ?? null,
      };
    };
    const cols: KanbanColumn[] = [];
    if (buckets.none.length > 0) {
      cols.push({ id: NO_STATUS_COLUMN_ID, name: 'No status', color: '#cbd5e1', category: null, cards: buckets.none.map(toCard) });
    }
    for (const c of PRODUCT_CATEGORIES) {
      cols.push({ id: CATEGORY_COLUMN_PREFIX + c.category, name: c.name, color: c.color, category: c.category, cards: buckets[c.category].map(toCard) });
    }
    // Lookups across every map: node ids are unique, so they merge.
    const allNodes: Record<string, Node> = { ...nodes };
    for (const o of others) Object.assign(allNodes, o.nodeRec);
    return {
      columns: cols,
      mapOf,
      chips,
      nodes: allNodes,
      holds: new Map([...holds, ...otherHolds.holds]),
      who: new Map([...who, ...otherHolds.who]),
      later: new Map([...later, ...otherLater]),
      sameFiles: new Map([...sameFiles, ...otherSameFiles]),
      phases: new Map([...phases, ...otherPhases]),
    };
  }, [productMode, currentMapId, currentMap, statusColumns, leafNodes, others, activeMapFilter, productMaps, cardFor, nodes, holds, who, later, sameFiles, phases, otherHolds, otherLater, otherSameFiles, otherPhases]);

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

  /** Write a status on a node of the open map (through the store), mirroring the server's stamps. */
  const setStatusHere = useCallback(
    (nodeId: string, newStatus: string | null) => {
      const node = nodes[nodeId];
      if (!node || node.status === newStatus) return;
      updateNode(nodeId, { status: newStatus });
      // The server stamps completedAt and broadcasts it a moment later;
      // mirror it locally now so a card dropped on Done lands under
      // "Today" instead of vanishing into the collapsed "Earlier" group
      // (and leaves the done groups when dragged back out). Same for
      // startedAt: a card dropped on In Progress reads "started just now".
      const stamps = statusStamps(node, newStatus, statusColumns);
      if (stamps) {
        const current = useMindmapStore.getState().nodes[nodeId];
        if (current) useMindmapStore.getState().applyServerNode({ ...current, ...stamps });
      }
    },
    [statusColumns, nodes, updateNode],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent, columnId: string) => {
      e.preventDefault();
      const nodeId = e.dataTransfer.getData('text/plain');
      if (!nodeId) return;

      setDragNodeId(null);

      if (!product) {
        // Determine the new status value
        const newStatus = columnId === NO_STATUS_COLUMN_ID ? null : (statusColumns.find((s) => s.id === columnId)?.name ?? null);
        setStatusHere(nodeId, newStatus);
        return;
      }

      // Whole product: the category's first status in the card's own map.
      const category = columnId === NO_STATUS_COLUMN_ID ? null : (columnId.slice(CATEGORY_COLUMN_PREFIX.length) as StatusCategory);
      const mapId = product.mapOf.get(nodeId);
      const node = product.nodes[nodeId];
      if (!mapId || !node) return;
      const mapWorkflow = mapId === currentMapId ? statusColumns : (board.others[mapId] ? boardWorkflow(board.others[mapId].map.statusWorkflow) : null);
      if (!mapWorkflow) return;
      // Within its category already (e.g. "Review" dropped on In progress): keep its own status.
      if (productCategory(node, mapWorkflow) === category) return;
      const newStatus = statusForCategory(mapWorkflow, category);
      if (category && !newStatus) return;
      if (mapId === currentMapId) {
        setStatusHere(nodeId, newStatus);
        return;
      }
      board.patchNode(mapId, { ...node, status: newStatus, ...statusStamps(node, newStatus, mapWorkflow) });
      api
        .updateNode(mapId, nodeId, { status: newStatus })
        .catch(() => {})
        .finally(() => board.reload(mapId));
    },
    [product, statusColumns, setStatusHere, currentMapId, board],
  );

  /** Open a card in its own map: another map's card loads that map first. */
  const openCard = useCallback(
    (nodeId: string) => {
      const mapId = product?.mapOf.get(nodeId);
      if (!mapId || mapId === currentMapId) {
        selectNode(nodeId);
        return;
      }
      void loadMap(mapId).then(() => {
        if (useMindmapStore.getState().currentMapId === mapId) selectNode(nodeId);
      });
    },
    [product, currentMapId, selectNode, loadMap],
  );

  const shown = product ?? { columns, nodes, holds, who, later, sameFiles, phases, chips: undefined };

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
        {productId && (
          <div
            role="group"
            aria-label="Board scope"
            title={currentMap?.productName ? `Product: ${currentMap.productName}` : undefined}
            style={{ display: 'flex', border: '1px solid #cbd5e1', borderRadius: 6, overflow: 'hidden' }}
          >
            {(['map', 'product'] as const).map((s) => (
              <button
                key={s}
                type="button"
                data-testid={`kanban-scope-${s}`}
                aria-pressed={scope === s}
                onClick={() => setScope(s)}
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '3px 10px',
                  border: 'none',
                  cursor: 'pointer',
                  background: scope === s ? '#4f46e5' : '#ffffff',
                  color: scope === s ? '#ffffff' : '#475569',
                }}
              >
                {s === 'map' ? 'This map' : 'Whole product'}
              </button>
            ))}
          </div>
        )}
        {productMode && board.loading && <span style={{ fontSize: 11, color: '#94a3b8' }}>Loading the product's maps…</span>}
        {productMode && board.error && <span style={{ fontSize: 11, color: '#dc2626' }}>{board.error}</span>}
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

      {/* Whole product: one chip per map — click one to see only its cards. */}
      {product && productMaps.length > 0 && (
        <div
          data-testid="kanban-map-filter"
          style={{ padding: '6px 16px', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', borderBottom: '1px solid #e2e8f0', background: '#ffffff' }}
        >
          <span style={{ fontSize: 11, color: '#64748b' }}>Maps:</span>
          <button
            type="button"
            data-testid="kanban-map-filter-all"
            aria-pressed={activeMapFilter === null}
            onClick={() => setMapFilter(null)}
            style={filterChipStyle(activeMapFilter === null, { background: '#f1f5f9', color: '#334155' })}
          >
            All
          </button>
          {productMaps.map((m) => (
            <button
              key={m.mapId}
              type="button"
              data-testid={`kanban-map-filter-${m.mapId}`}
              aria-pressed={activeMapFilter === m.mapId}
              onClick={() => setMapFilter(activeMapFilter === m.mapId ? null : m.mapId)}
              style={filterChipStyle(activeMapFilter === m.mapId, m)}
            >
              {m.name}
            </button>
          ))}
          <span style={{ fontSize: 10, color: '#94a3b8', marginLeft: 4 }}>
            Columns by status category; a drop writes the first status of that category in the card's own map.
          </span>
        </div>
      )}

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
        {shown.columns.map((col) => (
          <Column
            key={col.id}
            column={col}
            effortUnit={effortUnit}
            selectedNodeId={selectedNodeId}
            swimlanes={swimlanes}
            nodes={shown.nodes}
            holds={shown.holds}
            who={shown.who}
            later={shown.later}
            sameFiles={shown.sameFiles}
            phases={shown.phases}
            mapChips={shown.chips}
            onSelectNode={openCard}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
          />
        ))}
      </div>
    </div>
  );
}

function filterChipStyle(active: boolean, look: { background: string; color: string }): React.CSSProperties {
  return {
    fontSize: 11,
    fontWeight: 600,
    padding: '2px 8px',
    borderRadius: 10,
    cursor: 'pointer',
    background: look.background,
    color: look.color,
    border: active ? `2px solid ${look.color}` : '2px solid transparent',
    opacity: active ? 1 : 0.8,
  };
}

/**
 * The stamps the server writes on a status change, mirrored locally so the
 * card lands right before the broadcast: completedAt in and out of done,
 * startedAt on the way into in-progress, both cleared back in todo. null
 * when nothing changes.
 */
function statusStamps(
  node: Node,
  newStatus: string | null,
  workflow: readonly StatusDef[],
): Partial<Pick<Node, 'completedAt' | 'startedAt' | 'expectedDoneAt'>> | null {
  const categoryOf = (status: string | null) =>
    status ? workflow.find((s) => s.id === status || s.name.toLowerCase() === status.toLowerCase())?.category : undefined;
  const toCategory = categoryOf(newStatus);
  const toDone = toCategory === 'done';
  const fromDone = categoryOf(node.status) === 'done';
  const stampStart = toCategory === 'in_progress' && !node.startedAt;
  const clearStart = toCategory === 'todo' && (node.startedAt != null || node.expectedDoneAt != null);
  if (toDone === fromDone && !stampStart && !clearStart) return null;
  return {
    ...(toDone !== fromDone && { completedAt: toDone ? new Date().toISOString() : null }),
    ...(stampStart && { startedAt: new Date().toISOString() }),
    ...(clearStart && { startedAt: null, expectedDoneAt: null }),
  };
}
