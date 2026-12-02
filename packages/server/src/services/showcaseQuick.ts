/**
 * The quick version of a showcase (Showcase 13; core showcaseQuick.ts has
 * the rules): a map with no showcase gets one in seconds, when an admin
 * opens the empty Showcase tab (POST /api/maps/:id/showcase/quick, the
 * build_quick_showcase tool). Never on a schedule, never for readers — it is
 * a draft, so only the map's admins see it until they publish it.
 *
 *   gather → the README and the docs list of the map's repo (the Docs tab's
 *            read, services/repoDocs.ts; no repo or unreadable → map only),
 *            and the map's top two levels
 *   write  → AI policy `none`: assembled without a model. `any` / `local`:
 *            ONE call to the map's AI (normal priority, bounded tokens and
 *            time) answering in the showcase draft format; on failure, or
 *            an answer with no chapter, the assembled version
 *   store  → the map's draft showcase with `quick: true` — only when the map
 *            still has none. The fleet's draft (services/showcaseDraft.ts)
 *            replaces it on import, as it replaces any draft.
 */
import {
  assembleQuickShowcase,
  parseShowcaseDraft,
  pickReadme,
  quickDocSummary,
  quickShowcaseAnswer,
  quickShowcaseBranches,
  quickShowcasePrompt,
  QUICK_SHOWCASE_MAX_TOKENS,
  QUICK_SHOWCASE_SYSTEM_PROMPT,
  type ParsedShowcaseDraft,
  type QuickShowcaseDoc,
  type QuickShowcaseInput,
  type Showcase,
} from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as showcaseDb from '../db/showcase.js';
import { getMapAiPolicy, resolveProviderForPolicy } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { broadcast } from '../ws.js';
import { listRepoDocs, readRepoDoc } from './repoDocs.js';

export class ShowcaseQuickError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly code: 'NOT_FOUND' | 'CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

/** How many docs are opened for their title and first line (the rest are listed by path). */
const DOCS_READ = 20;
/** The AI call's budget: past it, the assembled version. */
export const QUICK_SHOWCASE_TIMEOUT_MS = 45_000;
const MAX_CHAPTERS = 6;

export interface QuickShowcaseResult {
  showcase: Showcase;
  chapters: number;
  /** ai — the map's AI wrote it; assembled — no model (policy none, or the AI failed). */
  via: 'ai' | 'assembled';
  /** Why the AI was not used, when it was allowed. */
  fallback: string | null;
}

/** The repo's README and docs; null = no repo, or it could not be read. */
async function readRepo(mapId: string): Promise<{ readme: QuickShowcaseInput['readme']; docs: QuickShowcaseDoc[] } | null> {
  let list;
  try {
    list = await listRepoDocs(mapId);
  } catch (err) {
    console.warn(`[showcase] quick version of ${mapId}: the repo's docs could not be read —`, err instanceof Error ? err.message : err);
    return null;
  }
  const paths = list.docs.map((d) => d.path);
  const readmePath = pickReadme(paths);
  const read = async (path: string) => {
    try {
      return (await readRepoDoc(mapId, path)).text;
    } catch {
      return null;
    }
  };
  const readmeText = readmePath ? await read(readmePath) : null;
  const url = (path: string) => (list.repo.fileWebUrlBase ? `${list.repo.fileWebUrlBase}${path.split('/').map(encodeURIComponent).join('/')}` : null);
  const docs = await Promise.all(
    paths.map(async (path, i) => {
      const text = path === readmePath ? readmeText : i < DOCS_READ ? await read(path) : null;
      const { title, firstLine } = text != null ? quickDocSummary(path, text) : quickDocSummary(path, '');
      return { path, title, firstLine, url: url(path) };
    }),
  );
  return { readme: readmePath && readmeText != null ? { path: readmePath, text: readmeText } : null, docs };
}

/** The one AI call; throws when it gave nothing usable (no answer in time, no chapter). */
async function writeWithAi(provider: ChatProvider, input: QuickShowcaseInput, timeoutMs: number): Promise<ParsedShowcaseDraft> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const text = await provider.complete({
      systemPrompt: QUICK_SHOWCASE_SYSTEM_PROMPT,
      parts: [{ text: quickShowcasePrompt(input) }],
      format: 'text',
      maxTokens: QUICK_SHOWCASE_MAX_TOKENS,
      signal: abort.signal,
    });
    const parsed = parseShowcaseDraft(quickShowcaseAnswer(text));
    return { ...parsed, audience: null, openQuestions: [], chapters: parsed.chapters.slice(0, MAX_CHAPTERS) };
  } catch (err) {
    if (abort.signal.aborted) throw new Error(`The map's AI did not answer within ${Math.round(timeoutMs / 1000)} s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build and store the quick version of the map's showcase. 409 when the map
 * already has a showcase (the quick version never replaces one).
 */
export async function buildQuickShowcase(
  mapId: string,
  opts: { provider?: ChatProvider; timeoutMs?: number } = {},
): Promise<QuickShowcaseResult> {
  const data = await mapDb.getMap(mapId);
  if (!data) throw new ShowcaseQuickError(404, 'NOT_FOUND', `Map ${mapId} not found`);
  if (await showcaseDb.getShowcase(mapId)) throw new ShowcaseQuickError(409, 'CONFLICT', 'The map already has a showcase');
  const { map, nodes } = data;

  const repo = map.githubRepoOwner && map.githubRepoName ? await readRepo(mapId) : null;
  const input: QuickShowcaseInput = {
    mapName: map.name,
    mapDescription: map.description,
    readme: repo?.readme ?? null,
    docs: repo?.docs ?? null,
    branches: quickShowcaseBranches(nodes, map.rootNodeId, map.githubInboxNodeId ?? null),
  };

  let draft: ParsedShowcaseDraft | null = null;
  let fallback: string | null = null;
  const policy = await getMapAiPolicy(mapId);
  if (policy !== 'none') {
    try {
      const provider = opts.provider ?? (await resolveProviderForPolicy(policy));
      draft = await writeWithAi(provider, input, opts.timeoutMs ?? QUICK_SHOWCASE_TIMEOUT_MS);
    } catch (err) {
      fallback = err instanceof Error ? err.message : String(err);
      console.warn(`[showcase] quick version of ${mapId}: the AI's version failed, assembling it — ${fallback}`);
    }
  }
  const via = draft ? 'ai' : 'assembled';
  const chapters = (draft ?? assembleQuickShowcase(input)).chapters;

  const showcase = await showcaseDb.replaceWithDraft(mapId, { audiences: [], sourceCommit: null, openQuestions: [], quick: true }, chapters, {
    ifAbsent: true,
  });
  if (!showcase) throw new ShowcaseQuickError(409, 'CONFLICT', 'The map already has a showcase');
  broadcast(mapId, { type: 'showcase:updated' });
  return { showcase, chapters: chapters.length, via, fallback };
}
