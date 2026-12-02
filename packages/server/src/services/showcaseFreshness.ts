/**
 * Keep the showcase true (Showcase 10/12). Every chapter and published dive
 * knows its sources (repo paths, optionally a test name) and the commit it
 * was last confirmed against. Nothing is rewritten on a schedule:
 *
 *   merge    → a PR merged to the default branch (forge webhook or merge_pr,
 *              sync/prMerged.ts): its changed files are compared with every
 *              section's sources on each map bound to the repo. A hit flags
 *              that section `may be out of date` — only that one.
 *   re-check → ONE job per merge and map: the map's AI (within its aiPolicy)
 *              reads the flagged sections next to the merge's diff of the
 *              files they hit, with the read-only repo tools for more, and
 *              answers per section:
 *                still true   → the flag goes silently, the section's commit
 *                               moves to the merge;
 *                out of date  → a rewrite suggestion for the owner (the
 *                               Review list, Showcase 9/12); approving or
 *                               rejecting it clears the flag.
 *              A section whose source names a test that is gone from its
 *              file is never cleared silently. No AI on the map, a failed
 *              model, or no rewrite → the owner checks it (state `owner`).
 *
 * A webhook replay of the same merge changes nothing (claimFreshnessMerge).
 */
import type {
  ShowcaseChapter,
  ShowcaseDive,
  ShowcaseSource,
  ShowcaseStaleFlag,
} from '@mindblown/core';
import { showcaseSourceHits, showcaseTestNamed } from '@mindblown/core';
import type { ForgePullRequestFile } from '@mindblown/integrations';
import * as mapDb from '../db/maps.js';
import * as showcaseDb from '../db/showcase.js';
import { getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import type { ForgeMapContext } from '../lib/githubContext.js';
import { broadcast } from '../ws.js';
import { repoToolIo, runRepoToolTurns, type DocCheckIo } from './docDrift.js';
import { blob, forgetRepoTree, snapshot } from './repoDocs.js';

/** Sections one re-check reads; more are left to the owner. */
export const RECHECK_MAX_SECTIONS = 12;
/** Rough tokens one re-check may use before the model must answer. */
export const RECHECK_TOKEN_BUDGET = 80_000;
/** Section text handed to the model, per section. */
const SECTION_TEXT_MAX = 12_000;
/** Diff handed to the model, per file and in all. */
const PATCH_MAX = 8_000;
const DIFF_MAX = 40_000;

export const RECHECK_SYSTEM_PROMPT = `You keep a software project's showcase true. A showcase is a guided read-through of what was built, written from the code: chapters and deeper "dive" topics, each anchored to the repository files it was written from.

A pull request just merged and changed files some sections are anchored to. You get those sections and the merge's diff of the anchored files. Decide for EACH section whether what it says is still true after the merge. Use the tools (read_repo_file, search_repo — they read the default branch, after the merge) when the diff is cut or missing.

- "current": everything the section claims still holds. Most merges change details a reader-level text does not mention — then it is current.
- "outdated": the section now says something the code no longer does (a name, a rule, a flow, an example, a test it cites). Give a short reason and the section's full new text in "rewrite": the same markdown, the same length and tone, only what is no longer true changed. Keep ":::live" marker lines and \`\`\`mermaid blocks as they are unless they are wrong.

Never invent: only what the diff or the code shows.

Answer with ONLY this JSON object, no markdown fences:
{"sections": [{"id": "<the section id, e.g. S1>", "verdict": "current" | "outdated", "reason": "<one line; empty when current>", "rewrite": "<full new markdown; empty when current>"}]}`;

export type ShowcaseSectionRef =
  | { kind: 'chapter'; section: ShowcaseChapter }
  | { kind: 'dive'; section: ShowcaseDive; chapterTitle: string };

export interface RecheckVerdict {
  id: string;
  verdict: 'current' | 'outdated';
  reason: string;
  rewrite: string;
}

/** The model's answer, or null when it is not the JSON asked for. */
export function parseRecheckReply(raw: string): RecheckVerdict[] | null {
  // From the first { to the last }: a ```json fence around it falls away, fences inside a rewrite stay.
  const cleaned = raw.trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let v: { sections?: unknown };
  try {
    v = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(v.sections)) return null;
  const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
  const out: RecheckVerdict[] = [];
  for (const s of v.sections as Array<Record<string, unknown>>) {
    if (!s || typeof s !== 'object' || !str(s.id)) continue;
    if (s.verdict !== 'current' && s.verdict !== 'outdated') continue;
    out.push({ id: str(s.id), verdict: s.verdict, reason: str(s.reason), rewrite: typeof s.rewrite === 'string' ? s.rewrite.trim() : '' });
  }
  return out;
}

const cut = (text: string, max: number, what: string) => (text.length > max ? `${text.slice(0, max)}\n[… the rest of the ${what} is cut]` : text);

/** The re-check's one message: the sections, then the diff of the files they hit. */
export function recheckMessage(
  sections: Array<{ id: string; ref: ShowcaseSectionRef; files: string[]; missingTests: string[] }>,
  diff: ForgePullRequestFile[],
  pr: { number: number },
): string {
  const parts: string[] = [`Pull request #${pr.number} merged. Sections anchored to the files it changed:`];
  for (const { id, ref, files, missingTests } of sections) {
    const s = ref.section;
    const head = ref.kind === 'chapter' ? `## ${id} — chapter "${s.title}"` : `## ${id} — dive "${s.title}" (in the chapter "${ref.chapterTitle}")`;
    const sources = s.sources.map((src) => `${src.path}${src.test ? ` (test "${src.test}")` : ''}`).join(', ');
    parts.push(
      [
        head,
        `Sources: ${sources}`,
        `Changed files it is anchored to: ${files.join(', ')}`,
        ...missingTests.map((t) => `NOTE: the test it cites, ${t}, is no longer in its file — the section cannot be current as written.`),
        '',
        cut(s.body, SECTION_TEXT_MAX, 'section'),
        ...(ref.kind === 'chapter' && ref.section.example ? ['', `Example (kept apart from the text): ${cut(ref.section.example, 2_000, 'example')}`] : []),
      ].join('\n'),
    );
  }
  parts.push('# The merge\'s diff of these files');
  let left = DIFF_MAX;
  for (const f of diff) {
    const patch = f.patch ? cut(f.patch, Math.min(PATCH_MAX, Math.max(0, left)), 'diff') : '(no diff from the forge — read the file with read_repo_file)';
    left -= patch.length;
    parts.push(`### ${f.path}${f.previousPath ? ` (renamed from ${f.previousPath})` : ''}\n${patch}`);
  }
  return parts.join('\n\n');
}

export interface FreshnessOptions {
  resolveForge: () => Promise<ForgeMapContext | null>;
  now?: Date;
  /** Test seam: the model; otherwise the one the map's AI policy allows. */
  provider?: ChatProvider;
  /** Test seam: the repo tools for the model. */
  io?: DocCheckIo;
}

export interface FreshnessResult {
  mapId: string;
  flagged: number;
  cleared: number;
  rewrites: number;
  owner: number;
}

/**
 * A PR merged to the default branch of `repoFullName`: flag and re-check the
 * sections it touched on every map bound to the repo that has a showcase.
 * Best effort and logged — never fails the merge flow.
 */
export async function checkShowcaseFreshnessForMerge(
  repoFullName: string,
  pr: { number: number; mergeCommitSha: string | null },
  opts: FreshnessOptions,
): Promise<FreshnessResult[]> {
  const [owner, name] = repoFullName.split('/');
  if (!owner || !name) return [];
  const mapIds = await mapDb.listMapIdsBoundToRepo(owner, name);
  const targets: Array<{ mapId: string; showcaseId: string; sourceCommit: string | null }> = [];
  for (const mapId of mapIds) {
    const showcase = await showcaseDb.getShowcase(mapId);
    if (showcase) targets.push({ mapId, showcaseId: showcase.id, sourceCommit: showcase.sourceCommit });
  }
  if (targets.length === 0) return [];

  let files: ForgePullRequestFile[];
  try {
    const ctx = await opts.resolveForge();
    if (!ctx) return [];
    files = await ctx.forge.listPullRequestFileStats(ctx.owner, ctx.repo, pr.number);
  } catch (err) {
    console.warn(`[showcase] reading the files of PR #${pr.number} on ${repoFullName} failed — no freshness check:`, err instanceof Error ? err.message : err);
    return [];
  }

  const results: FreshnessResult[] = [];
  for (const t of targets) {
    try {
      // A replay of this merge (or merge_pr and the webhook both reporting it) runs once.
      if (!(await showcaseDb.claimFreshnessMerge(t.showcaseId, pr.mergeCommitSha ?? `pr-${pr.number}`))) continue;
      // A draft written from this very merge (Showcase 4/12) is current by definition.
      if (pr.mergeCommitSha && t.sourceCommit === pr.mergeCommitSha) {
        await showcaseDb.markFreshnessChecked(t.showcaseId, opts.now ?? new Date());
        continue;
      }
      const result = await flagAndRecheck(t.mapId, t.showcaseId, pr, files, opts);
      results.push(result);
      console.log(
        `[showcase] PR #${pr.number} on ${repoFullName} → map ${t.mapId}: ${result.flagged} flagged, ${result.cleared} still true, ${result.rewrites} rewrites, ${result.owner} for the owner`,
      );
    } catch (err) {
      console.warn(`[showcase] freshness check of map ${t.mapId} after PR #${pr.number} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return results;
}

type Flagged = { id: string; ref: ShowcaseSectionRef; files: string[]; missingTests: string[] };

async function flagAndRecheck(
  mapId: string,
  showcaseId: string,
  pr: { number: number; mergeCommitSha: string | null },
  files: ForgePullRequestFile[],
  opts: FreshnessOptions,
): Promise<FreshnessResult> {
  const now = opts.now ?? new Date();
  const result: FreshnessResult = { mapId, flagged: 0, cleared: 0, rewrites: 0, owner: 0 };
  const chapters = await showcaseDb.listChapters(showcaseId);
  const dives = (await showcaseDb.listDives(chapters.map((c) => c.id))).filter((d) => d.state === 'published');
  const titleOf = new Map(chapters.map((c) => [c.id, c.title]));
  const refs: ShowcaseSectionRef[] = [
    ...chapters.map((section) => ({ kind: 'chapter' as const, section })),
    ...dives.map((section) => ({ kind: 'dive' as const, section, chapterTitle: titleOf.get(section.chapterId) ?? '' })),
  ];

  // 1. Flag — only the sections whose sources the merge touched.
  const toCheck: Flagged[] = [];
  for (const ref of refs) {
    const hits = showcaseSourceHits(ref.section.sources, files);
    if (hits.length === 0) continue;
    result.flagged++;
    const prev = ref.section.stale;
    const allFiles = [...new Set([...(prev?.files ?? []), ...hits])];
    if (prev?.state === 'rewrite') {
      // A rewrite already waits for the owner: they see this merge's files on it; no second suggestion.
      await showcaseDb.setSectionStale(ref.kind, ref.section.id, { ...prev, files: allFiles });
      continue;
    }
    const flag: ShowcaseStaleFlag = {
      state: 'checking',
      flaggedAt: now.toISOString(),
      prNumber: pr.number,
      mergeCommit: pr.mergeCommitSha,
      files: allFiles,
      suggestionId: null,
      note: null,
    };
    await showcaseDb.setSectionStale(ref.kind, ref.section.id, flag);
    ref.section.stale = flag;
    toCheck.push({ id: `S${toCheck.length + 1}`, ref, files: hits, missingTests: [] });
  }
  if (result.flagged > 0) broadcast(mapId, { type: 'showcase:updated' });
  if (toCheck.length === 0) {
    await showcaseDb.markFreshnessChecked(showcaseId, now);
    return result;
  }

  // 2. A test a section cites, gone from its (changed) file: never cleared silently.
  await findMissingTests(mapId, toCheck);

  // 3. Re-check — one job for the merge.
  const toOwner = async (f: Flagged, note: string) => {
    await showcaseDb.setSectionStale(f.ref.kind, f.ref.section.id, { ...f.ref.section.stale!, state: 'owner', note });
    result.owner++;
  };
  const checked = toCheck.slice(0, RECHECK_MAX_SECTIONS);
  for (const f of toCheck.slice(RECHECK_MAX_SECTIONS)) {
    await toOwner(f, `The merge touched more sections than one re-check reads (${RECHECK_MAX_SECTIONS}) — check it by hand.`);
  }

  let verdicts: RecheckVerdict[] | null = null;
  let failure: string | null = null;
  try {
    if ((await getMapAiPolicy(mapId)) === 'none') throw new Error("The map's AI policy is No AI");
    const provider = opts.provider ?? (await resolveProviderForMap(mapId));
    const io = opts.io ?? repoToolIo(mapId, provider);
    const diffFiles = files.filter((f) => checked.some((c) => c.files.includes(f.path)));
    const { answer } = await runRepoToolTurns(provider, RECHECK_SYSTEM_PROMPT, recheckMessage(checked, diffFiles, pr), io, RECHECK_TOKEN_BUDGET);
    verdicts = parseRecheckReply(answer);
    if (!verdicts) failure = 'The re-check did not answer as asked';
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }

  for (const f of checked) {
    if (failure) {
      await toOwner(f, `${failure} — check it by hand.`);
      continue;
    }
    const v = verdicts!.find((x) => x.id === f.id);
    if (!v) {
      await toOwner(f, 'The re-check gave no answer for it — check it by hand.');
      continue;
    }
    if (v.verdict === 'current' && f.missingTests.length === 0) {
      await showcaseDb.setSectionStale(f.ref.kind, f.ref.section.id, null, pr.mergeCommitSha ?? f.ref.section.sourceCommit);
      result.cleared++;
      continue;
    }
    const reason = v.verdict === 'current'
      ? `The test it cites (${f.missingTests.join(', ')}) is gone.`
      : v.reason || 'The re-check found it out of date.';
    if (!v.rewrite || v.rewrite === f.ref.section.body) {
      await toOwner(f, `${reason} No rewrite came with it — check it by hand.`);
      continue;
    }
    const chapterId = f.ref.kind === 'chapter' ? f.ref.section.id : f.ref.section.chapterId;
    const suggestion = await showcaseDb.insertSuggestion({
      showcaseId,
      kind: 'text-fix',
      chapterId,
      paragraph: null,
      diveId: f.ref.kind === 'dive' ? f.ref.section.id : null,
      text: v.rewrite,
      suggestedBy: null,
    });
    await showcaseDb.setSectionStale(f.ref.kind, f.ref.section.id, { ...f.ref.section.stale!, state: 'rewrite', suggestionId: suggestion.id, note: reason });
    result.rewrites++;
  }
  await showcaseDb.markFreshnessChecked(showcaseId, now);
  broadcast(mapId, { type: 'showcase:updated' });
  return result;
}

/** Fills `missingTests`: each source naming a test whose (changed) file no longer has it, or is gone. Best effort. */
async function findMissingTests(mapId: string, flagged: Flagged[]): Promise<void> {
  const named = flagged.flatMap((f) => f.ref.section.sources.filter((s): s is ShowcaseSource & { test: string } => !!s.test?.trim() && f.files.some((p) => p === s.path.replace(/^\.?\//, ''))).map((s) => ({ f, s })));
  if (named.length === 0) return;
  try {
    forgetRepoTree(mapId); // the merge just landed
    const snap = await snapshot(mapId);
    const texts = new Map<string, string | null>();
    for (const { f, s } of named) {
      const path = s.path.replace(/^\.?\//, '');
      if (!texts.has(path)) {
        const file = snap.files.get(path);
        texts.set(path, file ? new TextDecoder().decode(await blob(snap, file)) : null);
      }
      const text = texts.get(path);
      if (text == null || !showcaseTestNamed(text, s.test)) f.missingTests.push(`"${s.test}" in ${path}`);
    }
  } catch (err) {
    console.warn(`[showcase] reading cited tests on map ${mapId} failed:`, err instanceof Error ? err.message : err);
  }
}
