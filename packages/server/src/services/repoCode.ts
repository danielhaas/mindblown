/**
 * Repo code: read-only access to the map's connected repo for AI tools
 * (read_repo_file, search_repo) — in-app chat and MCP alike.
 *
 * Built on the Docs tab's snapshot (services/repoDocs): the same default
 * branch, the same briefly cached tree (dropped on a push) and the same
 * blob cache by sha. Search results are cached per tree sha, so a repeat
 * within `SEARCH_TTL_MS` on an unchanged branch costs nothing.
 *
 * What comes out is map content: every call passes the map's AI policy
 * first (`assertMapContentMayReach`) — `none` refuses, `local` refuses any
 * consumer but the local model.
 *
 * With a `viewer` below edit on the map, files hidden from readers
 * (services/readerVisibility) do not exist: a read is the same 404 as a
 * path not in the repo, a search drops their lines.
 */

import type { ReadRepoFileOptions, RepoFilePage, RepoSearchMatch, RepoSearchResult } from '@mindblown/tool-kit';
import type { RepoTreeFile } from '@mindblown/integrations';
import { assertMapContentMayReach, type AiConsumer } from '../ai/policy.js';
import { blob, gateFor, hiddenReasons, RepoDocsError, snapshot, webUrl, type Snapshot } from './repoDocs.js';

/** Larger files are refused outright — generated bundles, data dumps. */
export const FILE_MAX_BYTES = 1024 * 1024;
/** One read_repo_file page stops here, whatever `limit` says. */
export const READ_MAX_BYTES = 64 * 1024;
const READ_DEFAULT_LINES = 400;
const READ_MAX_LINES = 2000;

const SEARCH_MAX_MATCHES = 100;
const SEARCH_MAX_FILES = 200;
const SEARCH_MAX_BYTES = 8 * 1024 * 1024;
/** Files above this are skipped by the search (still readable one by one). */
const SEARCH_FILE_MAX_BYTES = 256 * 1024;
const SEARCH_CONCURRENCY = 8;
const SEARCH_TTL_MS = 60_000;
const SEARCH_CACHE_MAX = 100;
const MATCH_TEXT_MAX = 300;

/** Never worth a blob read in a search — binary by name. */
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|o|a|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|ogg|wav|flac|sqlite|db|psd)$/i;

const searches = new Map<string, { at: number; result: RepoSearchResult }>();

/** Test seam. */
export function _resetRepoCodeCacheForTests(): void {
  searches.clear();
}

/**
 * A repo-relative path, or a 400. Absolute paths, backslashes, `.` / `..`
 * and empty segments never name a file of the tree — refuse them before
 * anything is looked up.
 */
export function checkRepoPath(path: string): string {
  const p = path.trim();
  const bad =
    !p ||
    p.startsWith('/') ||
    p.includes('\\') ||
    p.includes('\0') ||
    p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
  if (bad) throw new RepoDocsError(400, 'BAD_PATH', `'${path}' is not a path inside the repo — give it relative to the repo root, without '..'`);
  return p;
}

/** `*` within a segment, `**` across, `?` one char; a glob without `/` matches the file name. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function pathMatcher(glob: string | undefined): (path: string) => boolean {
  if (!glob) return () => true;
  const re = globToRegExp(glob.replace(/^\.\//, ''));
  return glob.includes('/') ? (p) => re.test(p) : (p) => re.test(p.slice(p.lastIndexOf('/') + 1));
}

/** Text, or null for a binary file: a NUL in the first 8 KB, or not UTF-8. */
function textOf(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const repoOf = (snap: Snapshot) => ({ owner: snap.owner, name: snap.repo, branch: snap.branch });

export async function readRepoFile(
  mapId: string,
  rawPath: string,
  opts: ReadRepoFileOptions,
  consumer: AiConsumer,
  viewer?: string | null,
): Promise<RepoFilePage> {
  await assertMapContentMayReach(mapId, consumer);
  const path = checkRepoPath(rawPath);
  const snap = await snapshot(mapId);
  const file = snap.files.get(path);
  const gate = file ? await gateFor(mapId, viewer, snap) : null;
  const hidden = gate?.reader ? await gate.hiddenReason(path) : null;
  if (!file || hidden) throw new RepoDocsError(404, 'NOT_FOUND', `No file '${path}' in ${snap.owner}/${snap.repo} on ${snap.branch}`);
  if (file.size > FILE_MAX_BYTES) throw new RepoDocsError(413, 'TOO_LARGE', `'${path}' is larger than ${FILE_MAX_BYTES / 1024 / 1024} MB`);
  const text = textOf(await blob(snap, file));
  if (text === null) throw new RepoDocsError(415, 'BINARY', `'${path}' is a binary file — only text files can be read`);

  const lines = splitLines(text);
  const startLine = Math.max(1, Math.floor(opts.offset ?? 1));
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? READ_DEFAULT_LINES)), READ_MAX_LINES);
  const out: string[] = [];
  let bytes = 0;
  for (let i = startLine - 1; i < lines.length && out.length < limit; i++) {
    const line = lines[i];
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > READ_MAX_BYTES) {
      // One giant line (minified code) still yields a page, cut short.
      if (out.length === 0) out.push(line.slice(0, READ_MAX_BYTES / 4));
      break;
    }
    out.push(line);
    bytes += size;
  }
  return {
    repo: repoOf(snap),
    path,
    sha: file.sha,
    size: file.size,
    webUrl: webUrl(snap, path),
    startLine,
    endLine: startLine + out.length - 1,
    totalLines: lines.length,
    text: out.join('\n'),
  };
}

/** The forge's code search when it has one and finds something, else null (walk the tree). */
async function forgeCandidates(snap: Snapshot, query: string, inScope: (f: RepoTreeFile) => boolean): Promise<RepoTreeFile[] | null> {
  let paths: string[] | null;
  try {
    paths = await snap.forge.searchCode(snap.owner, snap.repo, query, { limit: 100 });
  } catch (err) {
    // Rate limit, a repo the index has not reached: the walk still answers.
    console.warn(`[repo-code] forge code search failed for ${snap.owner}/${snap.repo}, walking the tree:`, err instanceof Error ? err.message : err);
    return null;
  }
  // An empty answer may be an index that lags or skips the repo — walk instead.
  if (!paths?.length) return null;
  const files = paths.map((p) => snap.files.get(p)).filter((f): f is RepoTreeFile => !!f && inScope(f));
  return files.length ? files : null;
}

export async function searchRepo(
  mapId: string,
  rawQuery: string,
  pathGlob: string | undefined,
  consumer: AiConsumer,
  viewer?: string | null,
): Promise<RepoSearchResult> {
  const result = await searchAll(mapId, rawQuery, pathGlob, consumer);
  if (viewer === undefined || result.matches.length === 0) return result;
  const snap = await snapshot(mapId);
  const gate = await gateFor(mapId, viewer, snap);
  if (!gate?.reader) return result;
  const paths = [...new Set(result.matches.map((m) => m.path))];
  const reasons = await hiddenReasons(gate, paths);
  const hidden = new Set(paths.filter((_, i) => reasons[i]));
  return hidden.size ? { ...result, matches: result.matches.filter((m) => !hidden.has(m.path)) } : result;
}

/** Every match, hidden files included — cached per tree; searchRepo filters for a reader. */
async function searchAll(mapId: string, rawQuery: string, pathGlob: string | undefined, consumer: AiConsumer): Promise<RepoSearchResult> {
  await assertMapContentMayReach(mapId, consumer);
  const query = rawQuery.trim();
  if (query.length < 2 || query.length > 200) {
    throw new RepoDocsError(400, 'VALIDATION_ERROR', 'query must be 2 to 200 characters');
  }
  const glob = pathGlob?.trim() || null;
  const snap = await snapshot(mapId);

  const key = `${snap.forge.endpoint.apiBaseUrl}/${snap.owner}/${snap.repo}@${snap.treeSha}|${glob ?? ''}|${query.toLowerCase()}`.toLowerCase();
  const now = Date.now();
  for (const [k, v] of searches) if (now - v.at >= SEARCH_TTL_MS) searches.delete(k);
  const hit = searches.get(key);
  if (hit) return hit.result;

  const matchesGlob = pathMatcher(glob ?? undefined);
  const inScope = (f: RepoTreeFile) => matchesGlob(f.path) && !BINARY_EXT.test(f.path) && f.size <= SEARCH_FILE_MAX_BYTES;
  const fromForge = await forgeCandidates(snap, query, inScope);
  const candidates = fromForge ?? [...snap.files.values()].filter(inScope).sort((a, b) => a.path.localeCompare(b.path));

  const needle = query.toLowerCase();
  const perFile: RepoSearchMatch[][] = [];
  let scanned = 0;
  let bytes = 0;
  let next = 0;
  let stop: string | null = null;
  let found = 0;
  const tooMany = `stopped at ${SEARCH_MAX_MATCHES} matches — narrow the query or pathGlob`;
  while (next < candidates.length) {
    if (found >= SEARCH_MAX_MATCHES) stop = tooMany;
    else if (scanned >= SEARCH_MAX_FILES) stop = `read the first ${SEARCH_MAX_FILES} of ${candidates.length} candidate files — narrow with pathGlob`;
    else if (bytes >= SEARCH_MAX_BYTES) stop = `read ${SEARCH_MAX_BYTES / 1024 / 1024} MB of ${candidates.length} candidate files — narrow with pathGlob`;
    if (stop) break;
    const batch = candidates.slice(next, next + Math.min(SEARCH_CONCURRENCY, SEARCH_MAX_FILES - scanned));
    next += batch.length;
    scanned += batch.length;
    bytes += batch.reduce((n, f) => n + f.size, 0);
    const results = await Promise.all(
      batch.map(async (f) => {
        const text = textOf(await blob(snap, f));
        if (text === null) return [];
        if (!text.toLowerCase().includes(needle)) return [];
        const hits: RepoSearchMatch[] = [];
        splitLines(text).forEach((line, i) => {
          if (line.toLowerCase().includes(needle)) hits.push({ path: f.path, line: i + 1, text: line.trim().slice(0, MATCH_TEXT_MAX) });
        });
        return hits;
      }),
    );
    for (const r of results) {
      perFile.push(r);
      found += r.length;
    }
  }
  let matches = perFile.flat();
  if (matches.length > SEARCH_MAX_MATCHES) {
    matches = matches.slice(0, SEARCH_MAX_MATCHES);
    stop ??= tooMany;
  }
  if (!stop && snap.truncated && !fromForge) stop = 'the repo tree is too large for one listing — some files were not searched';

  const result: RepoSearchResult = {
    repo: repoOf(snap),
    query,
    pathGlob: glob,
    method: fromForge ? 'forge' : 'tree',
    matches,
    filesScanned: scanned,
    incomplete: stop,
  };
  searches.set(key, { at: now, result });
  while (searches.size > SEARCH_CACHE_MAX) searches.delete(searches.keys().next().value!);
  return result;
}
