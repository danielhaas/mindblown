/**
 * Repo docs (#550) — the markdown files of the map's connected repo, as
 * the Docs tab shows them. An agent that plans against a repo can read
 * its README, ADRs and specs without a checkout, on the default branch as
 * the forge has it right now. Edits (#552) go through a pull request.
 *
 * What readers may see (Onboarding 2/6): for a caller below edit on the
 * map, docs hidden from readers are not listed and not readable — the
 * server decides. Edit and admin callers see them marked; admins change
 * the rule with get_reader_visibility / set_reader_visibility.
 */

import { z } from 'zod';
import { defineTool } from '../spec.js';
import { formatBytes } from './attachments.js';
import type { ReaderVisibilityView } from '../backend.js';

const DOC_DEFAULT_CHARS = 20_000;
const DOC_MAX_CHARS = 200_000;

export const listDocsTool = defineTool({
  name: 'list_docs',
  description:
    "List the markdown documents (*.md, *.markdown) on the default branch of the map's connected GitHub/Gitea repo — the same files the Wiki tab shows. Wiki pages (under docs/, and Markdown at the top of the repo) show their title. Read one with read_doc. Docs the map hides from readers are left out for a caller below edit, and marked \"hidden from readers\" for edit and admin callers. On a map with wiki topics each page shows its topic (list_wiki_topics lists them by topic). Fails when the map has no repo connected.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, args) => {
    const res = await backend.listRepoDocs(args.mapId);
    const head = `${res.docs.length} doc${res.docs.length === 1 ? '' : 's'} in ${res.repo.owner}/${res.repo.name} @ ${res.repo.branch}`;
    const topics = new Map((res.topics ?? []).map((t) => [t.id, t.name]));
    const lines = res.docs.map((d) => `- ${d.path} (${formatBytes(d.size)})${d.title ? ` — "${d.title}"` : ''}${d.topicId && topics.has(d.topicId) ? ` — topic: ${topics.get(d.topicId)}${d.topicByAi ? ' (sorted by AI)' : ''}` : ''}${d.mainPage ? ` — main page: ${d.mainPage.path} (${d.mainPage.mapName ? `map ${d.mainPage.mapName}, mapId: ${d.mainPage.mapId}` : 'this map'})` : ''}${d.readerHidden ? ` — hidden from readers: ${d.readerHidden}` : ''}`);
    const note = res.truncated ? '\n\nNOTE: the repo tree is too large for one listing — some docs are missing.' : '';
    return `${head}\n\n${lines.join('\n')}${note}`;
  },
});

export const readDocTool = defineTool({
  name: 'read_doc',
  description:
    "Read one markdown document of the map's connected repo (default branch), by its repo path from list_docs, e.g. 'docs/product-vision.md'. Long documents are paged: the result says the offset to continue from.",
  schema: {
    mapId: z.string().describe('The map ID'),
    path: z.string().describe('Repo-relative path, as list_docs prints it'),
    offset: z.number().int().min(0).optional().describe('Character offset to start from (default 0)'),
    maxChars: z
      .number()
      .int()
      .min(1)
      .max(DOC_MAX_CHARS)
      .optional()
      .describe(`Characters per page (default ${DOC_DEFAULT_CHARS}, max ${DOC_MAX_CHARS})`),
  },
  handler: async (backend, args) => {
    const doc = await backend.readRepoDoc(args.mapId, args.path);
    const total = doc.text.length;
    const offset = Math.min(args.offset ?? 0, total);
    const end = Math.min(offset + (args.maxChars ?? DOC_DEFAULT_CHARS), total);
    const range = total === 0 ? 'empty file' : offset === total ? `end of file (${total} chars in total)` : `chars ${offset}–${end - 1} of ${total}`;
    const header =
      `# ${doc.path} (${formatBytes(doc.size)}) — ${range}\nsha ${doc.sha} · ${doc.webUrl}` +
      (doc.readerHidden ? `\n[Hidden from readers (${doc.readerHidden}) — do not quote it to users below edit on this map.]` : '') +
      (doc.utf8 === false ? '\n[Not UTF-8 text — shown with U+FFFD; propose_doc_edit refuses it. Edit it in the repo instead.]' : '');
    const tail =
      end < total
        ? `\n\n[${total - end} characters remain — call read_doc again with offset ${end}. To edit, propose_doc_edit needs the complete text, not this page.]`
        : '';
    return `${header}\n\n${doc.text.slice(offset, end)}${tail}`;
  },
});

export const proposeDocEditTool = defineTool({
  name: 'propose_doc_edit',
  description:
    "Propose a change to one markdown document of the map's connected repo, or a new one (#552). Opens a pull request: MindBlown creates a fresh branch off the default branch, commits the new text and opens a PR back — the default branch itself is never written. The PR is NOT merged by this call: an agent's edit waits until a person merges it (Approvals page or the forge), and the result says so. To EDIT, pass the WHOLE new file text and the `sha` read_doc printed for the version you edited; if the doc changed since, nothing is created and you get a conflict — read it again and redo the edit. To CREATE a page that does not exist yet, pass baseSha: null and a new path; if a page is already there (upper/lower case does not count), nothing is created — read that one and edit it instead. A new page shows in the wiki once its PR is merged. Needs edit permission on the map.",
  schema: {
    mapId: z.string().describe('The map ID'),
    path: z
      .string()
      .describe('Repo-relative path of an existing doc, as list_docs prints it; for a new page a path that is free, ending in .md — under docs/ to show as a wiki page, e.g. docs/servers.md'),
    text: z.string().describe('The complete new file content (not a diff). Start a new page with "# <title>"'),
    baseSha: z.string().min(1).nullable().describe('The sha read_doc printed for the version you edited; null to create a new page'),
    message: z
      .string()
      .optional()
      .describe('Commit message; its first line is the PR title (default "docs: update <path>", for a new page "docs: add <path>")'),
    topicId: z.string().optional().describe('New pages only: id of the wiki topic (from list_wiki_topics) the page gets once it is merged. For an existing page use set_page_topic'),
    allowLargeDeletion: z
      .boolean()
      .optional()
      .describe('Set true only when you deliberately remove more than half of the document'),
  },
  handler: async (backend, args) => {
    // read_doc pages long docs; one page passed back as `text` would delete
    // the rest of the file in the PR. Refuse a drastic shrink unless meant.
    // A new page has nothing to shrink.
    if (args.baseSha !== null && !args.allowLargeDeletion) {
      const current = await backend.readRepoDoc(args.mapId, args.path);
      if (args.text.length < current.text.length / 2) {
        return (
          `Refused: the new text (${args.text.length} chars) is less than half of ${args.path} (${current.text.length} chars). ` +
          'propose_doc_edit replaces the WHOLE file — if you read it in pages, read every page and send the complete text. ' +
          'If you really mean to delete most of it, call again with allowLargeDeletion: true.'
        );
      }
    }
    const res = await backend.proposeRepoDocEdit(args.mapId, { path: args.path, text: args.text, baseSha: args.baseSha, message: args.message, topicId: args.topicId });
    return (
      `Opened PR #${res.pullRequest.number} for ${args.baseSha === null ? 'the new page ' : ''}${res.path}: ${res.pullRequest.url}\nbranch ${res.branch} · commit ${res.commitSha.slice(0, 7)}` +
      (res.live
        ? '\nMerged: it is live now.'
        : `\nNot live yet${res.reason ? `: ${res.reason}` : ' — the PR waits for a merge'}.` + (args.baseSha === null ? ' The page appears in the wiki once the PR is merged.' : ''))
    );
  },
});

function visibilityText(v: ReaderVisibilityView): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `  - ${x}`).join('\n') : '  (none)');
  const docs = v.hiddenDocs.length ? v.hiddenDocs.map((d) => `  - ${d.path} — ${d.reason}`).join('\n') : '  (none)';
  return [
    `What readers (users below edit) may see${v.isDefault ? ' — the defaults, never changed on this map' : ''}:`,
    `hidden:\n${list(v.setting.hidden)}`,
    `shown (unhidden although a rule matches):\n${list(v.setting.shown)}`,
    `hideFlagged: ${v.setting.hideFlagged} (hide docs whose text holds what looks like a secret or an internal host)`,
    `Docs hidden from readers now:\n${docs}`,
  ].join('\n');
}

export const getReaderVisibilityTool = defineTool({
  name: 'get_reader_visibility',
  description:
    "What readers may see: the map's rule for which repo files users below edit cannot see (wiki, Ask, read_doc, read_repo_file, search_repo, tours), and the docs it hides now with the reason. Admin on the map.",
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, args) => visibilityText(await backend.getReaderVisibility(args.mapId)),
});

export const setReaderVisibilityTool = defineTool({
  name: 'set_reader_visibility',
  description:
    "Change which repo files are hidden from readers (users below edit) on this map. Pass the whole setting: `hidden` paths/globs (`deploy/**`, `NEXT_STEPS.md`; a folder glob hides what is under it), `shown` paths to unhide although a rule matches, `hideFlagged` to hide docs whose text looks like it holds a secret or internal host. `reset: true` goes back to the defaults. Admin on the map.",
  schema: {
    mapId: z.string().describe('The map ID'),
    hidden: z.array(z.string()).optional().describe('Paths and globs hidden from readers (default: the current setting)'),
    shown: z.array(z.string()).optional().describe('Paths shown although a rule hides them (default: the current setting)'),
    hideFlagged: z.boolean().optional().describe('Hide docs the secret / internal-host scan flags (default: the current setting)'),
    reset: z.boolean().optional().describe('true = back to the defaults; the other fields are ignored'),
  },
  handler: async (backend, args) => {
    if (args.reset) return visibilityText(await backend.setReaderVisibility(args.mapId, null));
    const { setting } = await backend.getReaderVisibility(args.mapId);
    const next = {
      hidden: args.hidden ?? setting.hidden,
      shown: args.shown ?? setting.shown,
      hideFlagged: args.hideFlagged ?? setting.hideFlagged,
    };
    return visibilityText(await backend.setReaderVisibility(args.mapId, next));
  },
});

export const docsTools = [listDocsTool, readDocTool, proposeDocEditTool, getReaderVisibilityTool, setReaderVisibilityTool];
