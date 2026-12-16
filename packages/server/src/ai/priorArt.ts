/**
 * Prior art (epic "Prior art", 1/3) — before a node is built, Claude
 * searches the web for projects that already do what the node describes
 * and writes a sourced markdown report, attached to the node.
 *
 * Claude only, on purpose: the report is only worth having with live web
 * search, which the local model does not have. So the refusals below are
 * final — no key, Claude in an outage window, a map whose AI policy keeps
 * its content off Claude — and nothing goes through `withProviderFallback`.
 *
 * A run takes minutes, so it runs in the background. The registry is in
 * memory, one entry per node (the latest run); a server restart forgets
 * running runs and the status then reads "not running".
 *
 * Every link in the report must be among the URLs the run's web searches
 * returned. A link that is not is removed and its line marked, so a source
 * the model made up never reaches the reader as a working link.
 */

import { randomUUID } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import * as nodeDb from '../db/nodes.js';
import { broadcast } from '../ws.js';
import { discardStoredMedia, mediaDir, storeMediaBytes } from '../lib/media.js';
import { extractProseMirrorText } from './embeddings.js';
import { getMapAiPolicy } from './policy.js';
import { anthropicAvailable, anthropicClient, anthropicProvider } from './providers/anthropic.js';
import { claudeOutage } from './providers/fallback.js';

export interface PriorArtRun {
  runId: string;
  nodeId: string;
  mapId: string;
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  attachmentId?: string;
  error?: string;
}

export interface PriorArtStartError {
  status: number;
  code: 'AI_UNAVAILABLE' | 'AI_POLICY' | 'ALREADY_RUNNING' | 'NOT_FOUND';
  message: string;
  run?: PriorArtRun;
}

const runs = new Map<string, PriorArtRun>();

/** The latest run on a node, or null when none since the server started. */
export function priorArtStatus(nodeId: string): PriorArtRun | null {
  return runs.get(nodeId) ?? null;
}

/** Tests only. */
export function __resetPriorArtRuns(): void {
  runs.clear();
}

const MAX_SEARCHES = 10;
/** pause_turn continuations before the run gives up. */
const MAX_CONTINUATIONS = 6;
const NOT_FOUND_MARK = '(source not found in search results)';

/**
 * Why Claude cannot be asked right now for this map, or null. Checked
 * before a run starts; the policy is read again so a map switched to
 * `local` mid-session refuses at once.
 */
async function refusal(mapId: string): Promise<PriorArtStartError | null> {
  const policy = await getMapAiPolicy(mapId);
  if (policy === 'local' || policy === 'none') {
    return {
      status: 403,
      code: 'AI_POLICY',
      message:
        policy === 'local'
          ? "This map allows only local AI; prior-art search needs Claude's web search"
          : "This map allows no AI; prior-art search needs Claude's web search",
    };
  }
  if (!anthropicAvailable) {
    return {
      status: 503,
      code: 'AI_UNAVAILABLE',
      message: 'Prior-art search needs Claude, which is unavailable right now (no Anthropic API key is configured on this server)',
    };
  }
  const outage = claudeOutage();
  if (outage) {
    return {
      status: 503,
      code: 'AI_UNAVAILABLE',
      message: `Prior-art search needs Claude, which is unavailable right now (${outage.reason}, until ${outage.until.toISOString().slice(11, 16)} UTC)`,
    };
  }
  return null;
}

/** Start a run on a node: 202-shaped run, or a refusal with its status. */
export async function startPriorArtRun(input: {
  mapId: string;
  nodeId: string;
  hint?: string;
  userId: string | null;
}): Promise<PriorArtRun | PriorArtStartError> {
  const { mapId, nodeId } = input;
  const node = await nodeDb.getNode(nodeId);
  if (!node || node.mapId !== mapId) return { status: 404, code: 'NOT_FOUND', message: `Node ${nodeId} not found on map ${mapId}` };

  const running = runs.get(nodeId);
  if (running?.state === 'running') {
    return { status: 409, code: 'ALREADY_RUNNING', message: 'A prior-art search is already running on this node', run: running };
  }
  const refused = await refusal(mapId);
  if (refused) return refused;

  const run: PriorArtRun = { runId: randomUUID(), nodeId, mapId, state: 'running', startedAt: new Date().toISOString() };
  runs.set(nodeId, run);
  void execute(run, input.hint, input.userId).catch(() => {});
  return run;
}

async function execute(run: PriorArtRun, hint: string | undefined, userId: string | null): Promise<void> {
  try {
    run.attachmentId = await research(run, hint, userId);
    run.state = 'done';
  } catch (err) {
    run.state = 'failed';
    run.error = err instanceof Error ? err.message : String(err);
    console.warn(`[prior-art] run ${run.runId} on node ${run.nodeId} failed: ${run.error}`);
  }
  run.finishedAt = new Date().toISOString();
  broadcast(run.mapId, { type: 'prior-art:updated', nodeId: run.nodeId, run: { ...run } });
}

const SYSTEM_PROMPT = `You research prior art for a planned piece of work: existing projects, products, libraries or services that already do what it describes, fully or in part. Use web search. Prefer primary sources (the project's own site or repository) over listicles.

Answer with the report only, in markdown, in this shape:

# Prior art: <the work, in a few words>

## Findings
- **<Project name>** — what it is, how close it comes to the planned work, and what it lacks. [<source title>](<url>)
(one bullet per project, 3 to 8 of them, the closest first; every bullet carries at least one link)

## Verdict
One of **Use existing**, **Adapt existing** or **Build** — then two or three sentences why, naming the projects that decide it.

Rules:
- Link only to URLs that your web searches returned. Never write a URL from memory.
- No preamble, no closing remarks, no footer — the footer is added for you.
- If you find nothing close, say so under Findings and give the verdict **Build**.`;

async function research(run: PriorArtRun, hint: string | undefined, userId: string | null): Promise<string> {
  const node = await nodeDb.getNode(run.nodeId);
  if (!node || node.mapId !== run.mapId) throw new Error('The node is gone');
  const path: string[] = [];
  const seen = new Set<string>([node.id]);
  let parentId = node.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = await nodeDb.getNode(parentId);
    if (!parent) break;
    path.unshift(parent.text);
    parentId = parent.parentId;
  }
  const description = node.description ? extractProseMirrorText(node.description) : '';
  const prompt = [
    `Planned work: ${node.text}`,
    path.length ? `Where it sits in the plan: ${path.join(' › ')}` : '',
    description ? `Description:\n${description}` : '',
    hint?.trim() ? `Hint from the person asking: ${hint.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const outcome = await askClaude(prompt);
  const checked = checkLinks(outcome.report, outcome.results);
  const now = new Date();
  const markdown = `${checked.markdown.trim()}\n\n${footer({
    date: now,
    model: anthropicProvider.model,
    searches: outcome.searches,
    sources: checked.sources.map((url) => ({ url, title: outcome.results.get(normalizeUrl(url)) ?? null })),
  })}`;

  const title = `Prior art — ${trimTo(node.text, 60)} — ${ddmmyyyy(now)}.md`;
  const root = mediaDir();
  const stored = await storeMediaBytes(root, title, 'text/markdown', Buffer.from(markdown, 'utf8'));
  try {
    const updated = await nodeDb.addAttachment(
      run.nodeId,
      { kind: 'file', url: stored.url, title, mimeType: stored.contentType, sizeBytes: stored.size },
      userId,
    );
    broadcast(run.mapId, { type: 'node:updated', nodeId: run.nodeId, fields: ['attachments'], node: updated });
    const att = (updated.attachments ?? []).find((a) => a.url === stored.url);
    if (!att) throw new Error('The report was stored but is not on the node');
    return att.id;
  } catch (err) {
    await discardStoredMedia(root, stored.id);
    throw err;
  }
}

interface ClaudeOutcome {
  report: string;
  /** Normalized URL → title, every `web_search_result` of the run. */
  results: Map<string, string>;
  searches: number;
}

async function askClaude(prompt: string): Promise<ClaudeOutcome> {
  const client = anthropicClient();
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }];
  const results = new Map<string, string>();
  let searches = 0;
  const text: string[] = [];

  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    const stream = client.messages.stream(
      {
        model: anthropicProvider.model,
        max_tokens: 16000,
        ...({ output_config: { effort: 'high' } } as Record<string, unknown>),
        system: SYSTEM_PROMPT,
        // The SDK's types predate this tool version; the API takes it.
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES } as unknown as Anthropic.ToolUnion],
        messages,
      },
      { timeout: 10 * 60_000 },
    );
    const msg = await stream.finalMessage();

    for (const block of msg.content) {
      const failure = searchError(block);
      if (failure) throw new Error(`Web search failed (${failure})`);
      collectResults(block, results);
      if (block.type === 'text') text.push(block.text);
    }
    searches += msg.usage?.server_tool_use?.web_search_requests ?? 0;

    if (msg.stop_reason === 'refusal') throw new Error('Claude declined to research this node');
    if (msg.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: msg.content as unknown as Anthropic.ContentBlockParam[] });
      continue;
    }
    if (msg.stop_reason === 'max_tokens') throw new Error('The report ran past the output limit');
    const report = text.join('').trim();
    // The model talks between searches; the report starts at its heading.
    const start = report.search(/^# /m);
    const body = start >= 0 ? report.slice(start) : report;
    if (!body) throw new Error('Claude returned no report');
    return { report: body, results, searches };
  }
  throw new Error('The search did not finish (too many pauses)');
}

/**
 * The error code of a failed web search, or null. Search errors arrive as
 * a result block whose content is an error object, not as a thrown error.
 * `max_uses_exceeded` is not a failure: the search budget is spent and the
 * model writes the report from what it found.
 */
export function searchError(block: unknown): string | null {
  const b = block as { type?: string; content?: unknown };
  if (b?.type !== 'web_search_tool_result') return null;
  if (Array.isArray(b.content)) return null;
  const code = (b.content as { error_code?: string } | null)?.error_code ?? 'unknown error';
  return code === 'max_uses_exceeded' ? null : code;
}

/** Every `web_search_result` URL anywhere in a block (dynamic filtering nests them). */
function collectResults(value: unknown, into: Map<string, string>, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 8) return;
  if (Array.isArray(value)) {
    for (const v of value) collectResults(v, into, depth + 1);
    return;
  }
  const v = value as Record<string, unknown>;
  if (v.type === 'web_search_result' && typeof v.url === 'string') {
    into.set(normalizeUrl(v.url), typeof v.title === 'string' ? v.title : v.url);
  }
  for (const child of Object.values(v)) if (child && typeof child === 'object') collectResults(child, into, depth + 1);
}

/** The form two URLs are compared in: no fragment, no trailing slash, lower-case host. */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    return u.toString().replace(/\/$/, '');
  } catch {
    return url.trim().replace(/#.*$/, '').replace(/\/$/, '');
  }
}

const MD_LINK = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;
/** A URL outside a markdown link's target — bare or `<autolinked>`. */
const BARE_URL = /(?<!\]\()<?\bhttps?:\/\/[^\s)<>\]]+>?/g;

/**
 * The link check: a URL the searches did not return is removed — a
 * markdown link keeps its text, a bare URL goes — and its line is marked
 * "(source not found in search results)". Answers the checked markdown and
 * the URLs that stayed, in order of first appearance.
 */
export function checkLinks(markdown: string, results: Map<string, unknown> | Set<string>): { markdown: string; sources: string[]; removed: string[] } {
  const known = (url: string) => results.has(normalizeUrl(url));
  const sources: string[] = [];
  const removed: string[] = [];
  const keep = (url: string) => {
    if (!sources.includes(url)) sources.push(url);
  };
  const lines = markdown.split('\n').map((line) => {
    let lost = false;
    let out = line.replace(MD_LINK, (_m, label: string, url: string) => {
      if (known(url)) {
        keep(url);
        return `[${label}](${url})`;
      }
      lost = true;
      removed.push(url);
      return label;
    });
    out = out.replace(BARE_URL, (raw) => {
      const trimmed = raw.replace(/[.,;:!?]+$/, '');
      const tail = raw.slice(trimmed.length);
      const url = trimmed.replace(/^</, '').replace(/>$/, '');
      if (known(url)) {
        keep(url);
        return raw;
      }
      lost = true;
      removed.push(url);
      return tail;
    });
    if (!lost) return line;
    return `${out.replace(/\s+$/, '')} ${NOT_FOUND_MARK}`;
  });
  return { markdown: lines.join('\n'), sources, removed };
}

export function footer(f: { date: Date; model: string; searches: number; sources: { url: string; title: string | null }[] }): string {
  const lines = [
    '---',
    '',
    `Researched ${ddmmyyyy(f.date)} by ${f.model} with ${f.searches} web search${f.searches === 1 ? '' : 'es'}. Every link above was returned by those searches.`,
    '',
    '**Sources**',
    '',
  ];
  if (f.sources.length === 0) lines.push('- none');
  for (const s of f.sources) lines.push(`- ${s.title && s.title !== s.url ? `${s.title} — ` : ''}${s.url}`);
  return lines.join('\n');
}

function ddmmyyyy(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

function trimTo(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}
