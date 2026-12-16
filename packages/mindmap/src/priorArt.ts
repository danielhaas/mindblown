/**
 * Prior art in the setup wizard (epic "Prior art", 3/3): the describe step
 * starts a run on the root, later steps show how it goes, and the plan
 * draft passes the finished report to the brain dump.
 *
 * The state lives here, outside the wizard: the wizard mounts anew when
 * the new map opens, and every step reads the same run. One entry per
 * node, fed by the start call, a GET on first read (after a reload), and
 * the map socket's `prior-art:updated` (forwarded by the store as
 * `ws:prior-art`). A finished run's report — the markdown attachment the
 * server put on the node — is fetched once and summarised for the status
 * line.
 */
import { useEffect, useSyncExternalStore } from 'react';
import * as api from './api.js';
import { useMindmapStore } from './store.js';

export type PriorArtView =
  | { phase: 'running' }
  | { phase: 'failed'; error: string }
  | {
      phase: 'done';
      /** The report attachment; null when it is not on the node (anymore). */
      url: string | null;
      /** The report markdown; null when it could not be read. */
      report: string | null;
      summary: PriorArtSummary | null;
    };

export interface PriorArtSummary {
  /** Projects under Findings. */
  count: number;
  /** "Use existing" / "Adapt existing" / "Build", or whatever the report bolds first under Verdict. */
  verdict: string | null;
  /** The first finding the verdict names. */
  project: string | null;
}

const views = new Map<string, PriorArtView>();
const asked = new Set<string>();
const listeners = new Set<() => void>();

function set(nodeId: string, view: PriorArtView): void {
  views.set(nodeId, view);
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  ensureSocketListener();
  return () => listeners.delete(fn);
}

let listening = false;
function ensureSocketListener(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('ws:prior-art', (e) => {
    const run = (e as CustomEvent<{ nodeId?: string; run?: api.PriorArtRun }>).detail?.run;
    if (run && (views.has(run.nodeId) || asked.has(run.nodeId))) void apply(run);
  });
}

async function apply(run: api.PriorArtRun): Promise<void> {
  if (run.state === 'running') return set(run.nodeId, { phase: 'running' });
  if (run.state === 'failed') return set(run.nodeId, { phase: 'failed', error: run.error ?? 'The search failed.' });
  const node = useMindmapStore.getState().nodes[run.nodeId];
  const url = node?.attachments?.find((a) => a.id === run.attachmentId)?.url ?? null;
  let report: string | null = null;
  if (url) {
    try {
      report = await api.fetchMediaText(url);
    } catch {
      report = null;
    }
  }
  set(run.nodeId, { phase: 'done', url, report, summary: report ? summarizePriorArt(report) : null });
}

/** Start a run on `nodeId` with `hint` as context; the result arrives over the socket. */
export async function startPriorArtSearch(mapId: string, nodeId: string, hint: string): Promise<void> {
  asked.add(nodeId);
  set(nodeId, { phase: 'running' });
  try {
    const { run } = await api.startPriorArt(mapId, nodeId, hint.slice(0, 2000));
    // The socket may have answered first.
    if (views.get(nodeId)?.phase === 'running') await apply(run);
  } catch (e) {
    if (e instanceof api.ApiError && e.status === 409) return refreshPriorArt(mapId, nodeId);
    set(nodeId, { phase: 'failed', error: e instanceof Error ? e.message : 'The search could not start.' });
  }
}

/** Read the node's latest run from the server (after a reload, or a missed event). */
export async function refreshPriorArt(mapId: string, nodeId: string): Promise<void> {
  asked.add(nodeId);
  try {
    const { run } = await api.getPriorArt(mapId, nodeId);
    if (run) await apply(run);
  } catch {
    /* no status: the line stays hidden */
  }
}

/** The run on a node as the wizard shows it; undefined when there is none. */
export function usePriorArt(mapId: string | null | undefined, nodeId: string | null | undefined): PriorArtView | undefined {
  const view = useSyncExternalStore(subscribe, () => (nodeId ? views.get(nodeId) : undefined));
  useEffect(() => {
    if (mapId && nodeId && !asked.has(nodeId)) void refreshPriorArt(mapId, nodeId);
  }, [mapId, nodeId]);
  return view;
}

/** Test seam. */
export function resetPriorArt(): void {
  views.clear();
  asked.clear();
  listeners.forEach((fn) => fn());
}

/** A report's section body: from its `## Heading` to the next heading or the footer rule. */
function section(markdown: string, heading: string): string {
  const m = new RegExp(`^##\\s+${heading}\\s*$`, 'im').exec(markdown);
  if (!m) return '';
  const rest = markdown.slice(m.index + m[0].length);
  const end = rest.search(/^(?:#{1,2}\s|---\s*$)/m);
  return end >= 0 ? rest.slice(0, end) : rest;
}

/** How many projects the report found, its verdict, and the project the verdict names. */
export function summarizePriorArt(markdown: string): PriorArtSummary {
  const names = [...section(markdown, 'Findings').matchAll(/^\s*[-*]\s+\*\*(.+?)\*\*/gm)].map((m) => m[1].trim());
  const verdictText = section(markdown, 'Verdict');
  const verdict =
    /\*\*\s*(Use existing|Adapt existing|Build)\s*\*\*/i.exec(verdictText)?.[1] ?? /\*\*(.+?)\*\*/.exec(verdictText)?.[1]?.trim() ?? null;
  // The project the verdict mentions first (it names the deciding ones).
  const lower = verdictText.toLowerCase();
  const project =
    names
      .map((n) => ({ n, at: lower.indexOf(n.toLowerCase()) }))
      .filter((x) => x.at >= 0)
      .sort((a, b) => a.at - b.at)[0]?.n ?? null;
  return { count: names.length, verdict, project };
}

/** The status line's text for a finished run. */
export function priorArtDoneText(summary: PriorArtSummary | null): string {
  if (!summary) return 'Search finished — the report is attached to the project';
  const found = summary.count === 0 ? 'Found no close projects' : `Found ${summary.count} project${summary.count === 1 ? '' : 's'}`;
  if (!summary.verdict) return found;
  const named = summary.project && !/^build$/i.test(summary.verdict) ? ` (${summary.project})` : '';
  return `${found} — verdict: ${summary.verdict}${named}`;
}

/**
 * Why a prior-art search can't run, or null when it can: it needs Claude
 * (web search), which a local / no-AI map keeps out, and which the server
 * may not have or may be in an outage window for.
 */
export function priorArtUnavailable(
  cfg: Pick<api.AiConfigResponse, 'available' | 'claudeOutage'> | null,
  policy: 'any' | 'local' | 'none' | undefined,
): string | null {
  if (policy === 'local') return 'Searching for existing projects needs Claude; this project allows only the local model.';
  if (policy === 'none') return 'Searching for existing projects needs Claude; this project allows no AI.';
  if (!cfg) return 'Searching for existing projects needs Claude, which is not reachable right now.';
  if (!cfg.available?.anthropic) return 'Searching for existing projects needs Claude, which this server has no key for.';
  if (cfg.claudeOutage) return `Searching for existing projects needs Claude, which is unavailable right now (${cfg.claudeOutage.reason}).`;
  return null;
}
