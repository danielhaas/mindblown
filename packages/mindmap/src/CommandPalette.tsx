/**
 * Ctrl/Cmd+K, `/` and the header's Search button: the map-wide search
 * (MapSearch.tsx) with the palette's commands below the results.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMindmapStore } from './store.js';
import type { ActiveView } from './store.js';
import type { LayoutType } from './layout.js';
import * as api from './api.js';
import { useAiCapabilities } from './aiCapabilities.js';
import { MapSearch, type SearchRow } from './MapSearch.js';
import { openAttachment } from './mediaDownload.js';
import { useCanEditMap } from './useCanEditMap.js';

// ── Fuzzy match ──────────────────────────────────────────────

function highlightMatch(label: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return label;
  const lower = label.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < label.length) {
    const idx = lower.indexOf(needle, i);
    if (idx === -1) {
      parts.push(label.slice(i));
      break;
    }
    if (idx > i) parts.push(label.slice(i, idx));
    parts.push(
      <strong key={key++} style={{ fontWeight: 700, color: '#4f46e5' }}>
        {label.slice(idx, idx + needle.length)}
      </strong>,
    );
    i = idx + needle.length;
  }
  return parts;
}

function fuzzyMatch(query: string, text: string): boolean {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (q.length === 0) return true;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

// ── Command definition ──────────────────────────────────────

interface Command {
  id: string;
  label: string;
  shortcut?: string;
  section: string;
  action: () => void;
  /** Only show when a node is selected */
  requiresSelection?: boolean;
}

// ── Component ───────────────────────────────────────────────

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onFitToScreen: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  /** Opens ticket intake (#387); absent when the map has no chat-capable AI. */
  onNewTicket?: () => void;
}

export function CommandPalette({ open, onClose, onFitToScreen, onZoomIn, onZoomOut, onNewTicket }: CommandPaletteProps) {
  const [query, setQuery] = useState('');

  const nodes = useMindmapStore((s) => s.nodes);
  const currentMapId = useMindmapStore((s) => s.currentMapId);
  const selectedNodeId = useMindmapStore((s) => s.selectedNodeId);

  const canEdit = useCanEditMap();
  const wikiAtStart = useMindmapStore((s) => s.wikiPage === null && s.wikiTour === null && s.wikiProposal === null);
  const requestFromSearch = useMindmapStore((s) => s.requestFromSearch);
  const ai = useAiCapabilities(currentMapId);
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  // Semantic search: for queries ≥ 3 chars, a debounced call to
  // /api/ai/search names tickets that mean the same in other words. They get
  // their own group below the results, and never count as "found".
  const [related, setRelated] = useState<string[]>([]);
  useEffect(() => {
    setRelated((prev) => (prev.length === 0 ? prev : []));
    if (!open || !ai.embeddings || !currentMapId || query.trim().length < 3) return;
    let cancelled = false;
    const handle = setTimeout(async () => {
      try {
        const res = await api.aiSearch(currentMapId, query, 8);
        if (!cancelled) setRelated(res.matches.map((m) => m.nodeId));
      } catch {
        // Silent — semantic search is best-effort enrichment
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [open, query, currentMapId, ai.embeddings]);

  const addNode = useMindmapStore((s) => s.addNode);
  const deleteNode = useMindmapStore((s) => s.deleteNode);
  const updateNode = useMindmapStore((s) => s.updateNode);
  const toggleCollapse = useMindmapStore((s) => s.toggleCollapse);
  const expandAll = useMindmapStore((s) => s.expandAll);
  const collapseAll = useMindmapStore((s) => s.collapseAll);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const setFocusNode = useMindmapStore((s) => s.setFocusNode);
  const rootNodeId = useMindmapStore((s) => s.rootNodeId);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const setLayoutType = useMindmapStore((s) => s.setLayoutType);

  // Build commands list
  const commands = useMemo((): Command[] => {
    const cmds: Command[] = [];

    // Ticket intake — first in the list: "add a ticket" is the most common
    // reason to open the palette on a planning map.
    if (onNewTicket) {
      cmds.push({
        id: 'new-ticket',
        label: 'New ticket (AI intake)',
        section: 'Nodes',
        action: () => onNewTicket(),
      });
    }

    // Node operations
    cmds.push({
      id: 'create-child',
      label: 'Create child node',
      shortcut: 'Tab',
      section: 'Nodes',
      requiresSelection: true,
      action: () => { if (selectedNodeId) addNode(selectedNodeId); },
    });
    cmds.push({
      id: 'create-sibling',
      label: 'Create sibling node',
      shortcut: 'Enter',
      section: 'Nodes',
      requiresSelection: true,
      action: () => { if (selectedNodeId) addNode(selectedNodeId, 'New node', true); },
    });
    cmds.push({
      id: 'delete-node',
      label: 'Delete node',
      shortcut: 'Del',
      section: 'Nodes',
      requiresSelection: true,
      action: () => { if (selectedNodeId) deleteNode(selectedNodeId); },
    });

    // Status
    for (const status of ['Todo', 'In Progress', 'Done'] as const) {
      cmds.push({
        id: `status-${status}`,
        label: `Set status: ${status}`,
        section: 'Status',
        requiresSelection: true,
        action: () => { if (selectedNodeId) updateNode(selectedNodeId, { status }); },
      });
    }

    // Priority
    for (const priority of ['P0', 'P1', 'P2', 'P3'] as const) {
      cmds.push({
        id: `priority-${priority}`,
        label: `Set priority: ${priority}`,
        section: 'Priority',
        requiresSelection: true,
        action: () => { if (selectedNodeId) updateNode(selectedNodeId, { priority }); },
      });
    }

    // Collapse / expand
    cmds.push({
      id: 'toggle-collapse',
      label: 'Toggle collapse',
      shortcut: 'Space',
      section: 'View',
      requiresSelection: true,
      action: () => { if (selectedNodeId) toggleCollapse(selectedNodeId); },
    });
    cmds.push({
      id: 'expand-all',
      label: 'Expand all',
      section: 'View',
      action: () => expandAll(),
    });
    cmds.push({
      id: 'collapse-all',
      label: 'Collapse all',
      section: 'View',
      action: () => collapseAll(),
    });

    // View switching
    const views: Array<{ id: ActiveView; label: string }> = [
      { id: 'kanban', label: 'Kanban' },
      { id: 'gantt', label: 'Gantt' },
      { id: 'list', label: 'List' },
      { id: 'mindmap', label: 'Mindmap' },
    ];
    for (const v of views) {
      cmds.push({
        id: `view-${v.id}`,
        label: `Switch to ${v.label} view`,
        section: 'View',
        action: () => setActiveView(v.id),
      });
    }

    // Layout switching
    const layouts: Array<{ id: LayoutType; label: string }> = [
      { id: 'tree-lr', label: 'Tree (LR)' },
      { id: 'tree-tb', label: 'Tree (TB)' },
      { id: 'radial', label: 'Radial' },
      { id: 'org-chart', label: 'Org Chart' },
    ];
    for (const l of layouts) {
      cmds.push({
        id: `layout-${l.id}`,
        label: `Layout: ${l.label}`,
        section: 'Layout',
        action: () => setLayoutType(l.id),
      });
    }

    // Zoom / fit
    cmds.push({
      id: 'fit-to-screen',
      label: 'Fit to screen',
      shortcut: '\u2318/Ctrl+0',
      section: 'Navigation',
      action: () => onFitToScreen(),
    });
    cmds.push({
      id: 'zoom-in',
      label: 'Zoom in',
      shortcut: '\u2318/Ctrl++',
      section: 'Navigation',
      action: () => onZoomIn(),
    });
    cmds.push({
      id: 'zoom-out',
      label: 'Zoom out',
      shortcut: '\u2318/Ctrl+-',
      section: 'Navigation',
      action: () => onZoomOut(),
    });

    return cmds;
  }, [
    selectedNodeId, addNode, deleteNode, updateNode, toggleCollapse,
    expandAll, collapseAll, setActiveView, setLayoutType,
    onFitToScreen, onZoomIn, onZoomOut, onNewTicket,
  ]);

  // A command shows when the typed letters are in it, in that order.
  const q = query.trim();
  const commandRows = useMemo(
    (): SearchRow[] =>
      commands
        // Without a selection these do nothing; typed for, they still show.
        .filter((c) => (q ? fuzzyMatch(q, c.label) : selectedNodeId || !c.requiresSelection))
        .map((c) => ({ key: c.id, section: c.section, label: highlightMatch(c.label, q), shortcut: c.shortcut, run: c.action, strong: q !== '' && c.label.toLowerCase().includes(q.toLowerCase()) })),
    [commands, q, selectedNodeId],
  );

  /** A ticket on the mindmap: selected, drilled to its parent, and no scope filter hides it. */
  const openTicket = (nodeId: string) => {
    const node = nodes[nodeId];
    if (!node) return;
    showInScope([nodeId]);
    setActiveView('mindmap');
    selectNode(nodeId);
    setFocusNode(node.parentId && node.parentId !== rootNodeId ? node.parentId : null);
    // After the render: from another tab the canvas is not there yet.
    requestAnimationFrame(() => (window as unknown as { __mindmapPanToNode?: (id: string) => void }).__mindmapPanToNode?.(nodeId));
  };

  const relatedRows = related.flatMap((id): SearchRow[] =>
    nodes[id] ? [{ key: `ticket-${id}`, section: 'Related tickets', label: nodes[id].text, run: () => openTicket(id) }] : [],
  );

  return (
    <MapSearch
      open={open}
      onClose={onClose}
      mapId={currentMapId}
      nodes={nodes}
      rootNodeId={rootNodeId}
      onQueryChange={setQuery}
      onOpenPage={(path, hash) => requestFromSearch({ view: 'wiki', action: 'page', path, hash })}
      onOpenFile={(row) => openAttachment(row.attachment.url)}
      onOpenTicket={openTicket}
      onShowAll={(kind, text, ids) => {
        if (kind === 'pages') return requestFromSearch({ view: 'wiki', action: 'filter', query: text });
        if (kind === 'files') return requestFromSearch({ view: 'files', action: 'filter', query: text, ids });
        showInScope(ids);
        setFocusNode(null);
        requestFromSearch({ view: 'list', action: 'filter', query: text, ids });
      }}
      allPagesHere={wikiAtStart}
      onCreatePage={canEdit ? (title) => requestFromSearch({ view: 'wiki', action: 'new-page', title }) : undefined}
      onOpenWaitingPage={(id) => requestFromSearch({ view: 'wiki', action: 'waiting-page', id })}
      onAsk={ai.chat ? (text) => requestFromSearch({ view: 'wiki', action: 'ask', text }) : undefined}
      moreRows={[...relatedRows, ...commandRows]}
    />
  );
}

/** Clear the version, sprint and phase filters when they would hide one of these nodes. */
function showInScope(nodeIds: string[]) {
  const s = useMindmapStore.getState();
  if (!s.activeVersionFilter && !s.activeCycleFilter && !s.activePhaseFilter) return;
  const visible = new Set(s.getVisibleNodes({ respectFocus: false, respectCollapsed: false }).map((v) => v.node.id));
  if (nodeIds.every((id) => visible.has(id))) return;
  s.setActiveVersionFilter(null);
  s.setActiveCycleFilter(null);
  s.setActivePhaseFilter(null);
}
