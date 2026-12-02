/**
 * Repo code — read-only access to the map's connected repo for AI: any
 * text file, and a search over them, on the default branch as the forge
 * has it now. Live answers ("how does a push reach a phone") need the
 * code, not only the docs (list_docs / read_doc) and the map.
 *
 * Gated like read_doc by view on the map, and in addition by the map's AI
 * policy: `none` turns both tools off, `local` lets the content reach only
 * the local model (so never an MCP caller).
 */

import { z } from 'zod';
import { defineTool } from '../spec.js';
import { formatBytes } from './attachments.js';

const READ_MAX_LINES = 2000;

export const readRepoFileTool = defineTool({
  name: 'read_repo_file',
  description:
    "Read a text file of the map's connected GitHub/Gitea repo (default branch, read-only), by repo-relative path, e.g. 'packages/server/src/index.ts'. Returns numbered lines; long files are paged — the result says the offset to continue from. Find files with search_repo. Binary files, paths with '..' and paths not in the repo are refused; the map's AI policy may refuse the repo altogether.",
  schema: {
    mapId: z.string().describe('The map ID'),
    path: z.string().min(1).describe('Repo-relative path, e.g. src/index.ts'),
    offset: z.number().int().min(1).optional().describe('First line to return, 1-based (default 1)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(READ_MAX_LINES)
      .optional()
      .describe(`Lines to return (default 400, max ${READ_MAX_LINES}; a page also stops at 64 KB)`),
  },
  handler: async (backend, args) => {
    const page = await backend.readRepoFile(args.mapId, args.path, { offset: args.offset, limit: args.limit });
    const head = `# ${page.path} (${formatBytes(page.size)}, ${page.totalLines} lines) — ${page.repo.owner}/${page.repo.name} @ ${page.repo.branch}\nsha ${page.sha} · ${page.webUrl}`;
    if (page.endLine < page.startLine) return `${head}\n\n[No lines from ${page.startLine} — the file has ${page.totalLines}.]`;
    const width = String(page.endLine).length;
    const body = page.text
      .split('\n')
      .map((line, i) => `${String(page.startLine + i).padStart(width)}  ${line}`)
      .join('\n');
    const tail =
      page.endLine < page.totalLines
        ? `\n\n[Lines ${page.startLine}–${page.endLine} of ${page.totalLines} — call read_repo_file again with offset ${page.endLine + 1} for more.]`
        : '';
    return `${head}\n\n${body}${tail}`;
  },
});

export const searchRepoTool = defineTool({
  name: 'search_repo',
  description:
    "Search the code of the map's connected GitHub/Gitea repo (default branch, read-only) for a literal text, case-insensitive. Returns matching lines as path:line. Narrow with pathGlob ('packages/server/**', '*.ts'). Results are capped; the answer says when they may be incomplete. Read a hit in full with read_repo_file.",
  schema: {
    mapId: z.string().describe('The map ID'),
    query: z.string().min(2).max(200).describe('Literal text to find (not a regex), e.g. "sendPush"'),
    pathGlob: z
      .string()
      .optional()
      .describe("Only files whose path matches: * within a directory, ** across directories; a glob without '/' matches the file name (e.g. *.ts)"),
  },
  handler: async (backend, args) => {
    const res = await backend.searchRepo(args.mapId, args.query, args.pathGlob);
    const scope = `${res.repo.owner}/${res.repo.name} @ ${res.repo.branch}${res.pathGlob ? `, files ${res.pathGlob}` : ''}`;
    const head = `${res.matches.length} match${res.matches.length === 1 ? '' : 'es'} for "${res.query}" in ${scope} (${res.filesScanned} file${res.filesScanned === 1 ? '' : 's'} read, ${res.method === 'forge' ? 'forge code search' : 'tree walk'})`;
    const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
    const note = res.incomplete ? `\n\nNOTE: may be incomplete — ${res.incomplete}` : '';
    return `${head}${lines.length ? `\n\n${lines.join('\n')}` : ''}${note}`;
  },
});

export const repoCodeTools = [readRepoFileTool, searchRepoTool];
