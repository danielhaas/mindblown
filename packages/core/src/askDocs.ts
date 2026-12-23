/**
 * Ask writes the docs (Showcase 15). The repo's docs ARE the wiki: an
 * answer in the Ask panel that covers something the docs do not can become
 * a docs/ change — "Add this to the docs".
 *
 *   1. The map's AI (within its aiPolicy) writes the change FROM THE CODE.
 *      The reader's question is only the topic: its wording never goes into
 *      the text (echoesQuestion). It picks the place — a section in an
 *      existing doc under docs/, or a new file there — and cites the files.
 *   2. A second, separate AI call checks every claim against the files it
 *      cites and rejects agent/developer instructions the code does not
 *      show, secrets and internal hosts, and anything the code does not
 *      back (parseDocCheckVerdict). scanDocText is the deterministic floor
 *      under it.
 *   3. The PR merges on its own, as the map's automation, only when every
 *      guard holds (docChangeMergeDecision): markdown under docs/ only
 *      (merge risk "safe", #740), the check passed, nothing found by the
 *      scan, the reader within ASK_DOCS_PER_DAY. Otherwise it waits for a
 *      person with the reasons in its body.
 *
 * Every rule here is a pure function; the service is services/askDocs.ts.
 */
import { DEFAULT_MERGE_RISK_POLICY, mergeDecision, riskFloor, type MergeRiskPolicy } from './mergeRisk.js';
import type { PrFileStat } from './prMerge.js';
import { SHOWCASE_DRAFT_PATH } from './showcaseDraft.js';

/** Doc changes per reader per map per day that may merge on their own. */
export const ASK_DOCS_PER_DAY = 5;
/** Doc changes a reader may start on one map per day at all (PRs opened); past it the request is refused. */
export const ASK_DOCS_HARD_CAP_PER_DAY = 20;
/** The marker line of an answer a doc already covers: `Covered by the docs: docs/api.md § Endpoints`. */
export const DOCS_COVERED_MARKER = 'Covered by the docs:';
/** Runs of this many words from the question may not appear in the written text. */
export const QUESTION_ECHO_WORDS = 6;

export type DocChangeStatus = 'merged' | 'merging' | 'waiting' | 'refused' | 'closed';

/** The second check's verdict. */
export interface DocChangeCheck {
  verdict: 'pass' | 'fail';
  reasons: string[];
}

/** One doc change written from a reader's question. */
export interface DocChange {
  id: string;
  mapId: string;
  /**
   * ask: "Add this to the docs" under an answer (Showcase 15); fill: a page of a docs fill the fleet wrote (Showcase 16, docsFill.ts);
   * wrong: "This is wrong" on a wiki paragraph that misdescribes the code — the paragraph replaced (Wiki 4/5);
   * proposal: the docs update when a reader's proposal shipped, with the credit line (Contributions 5/5) —
   * a change proposal's paragraph replaced, an addition's section written;
   * edit: a page somebody edited or created whole and whose PR did not merge at once (server services/wikiEdits.ts) —
   * `heading` is the page's title, `topic` the change summary, `section` empty. Only in the waiting lists.
   */
  source: 'ask' | 'fill' | 'wrong' | 'proposal' | 'edit';
  /** Who asked (user id); null when the account is gone, and for a fill. */
  askedBy: string | null;
  askedByName: string | null;
  /** The reader's question — the topic (a fill: the reference page, e.g. "API"). Stored for the review, never written into the doc. */
  topic: string;
  /** The doc written, e.g. docs/api.md. */
  path: string;
  /** The section's heading. */
  heading: string;
  /** Anchor of the section in the doc (Docs tab link), e.g. "endpoints". */
  anchor: string;
  /** True: a new file. False: a section added to an existing doc. */
  created: boolean;
  /** The section as it was written (heading, body, sources line) — what a revert removes. A wrong: the new paragraph. */
  section: string;
  /** A wrong: the paragraph `section` replaced — what a revert puts back. Null otherwise. */
  replaced: string | null;
  /** Files the section cites. */
  sources: string[];
  /**
   * merged  — merged as the map's automation
   * merging — every guard holds; the forge has not merged it yet (checks still running) — retried
   * waiting — the PR waits for a person (see reasons)
   * refused — no PR: the text holds something that may not even go to a branch (a secret, an internal host)
   * closed  — a person closed the waiting PR unmerged (Approvals → Close, or on the forge)
   */
  status: DocChangeStatus;
  check: DocChangeCheck | null;
  /** Why it waits or was refused; empty when merged. */
  reasons: string[];
  pr: { number: number; url: string } | null;
  branch: string | null;
  mergeCommit: string | null;
  revertPr: { number: number; url: string } | null;
  /** Onboarding 4/6: why it was reverted (the Decisions page shows it), and when. Absent from older servers. */
  revertReason?: string | null;
  revertedAt?: string | null;
  /** User id of who reverted it. */
  revertedBy?: string | null;
  createdAt: string;
  mergedAt: string | null;
}

/** POST /api/maps/:id/showcase/ask/docs */
export interface DocChangeInput {
  /** The reader's question: the topic. */
  question: string;
}

/** What the writer (first AI call) answers. */
export interface DocWriteDraft {
  path: string;
  heading: string;
  /** An existing heading of the doc to put the section after; null = at the end. */
  after: string | null;
  body: string;
  sources: string[];
}

const MAX_QUESTION = 2_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateDocChangeInput(input: unknown): string | null {
  if (!isObject(input)) return 'the request is an object';
  if (typeof input.question !== 'string' || !input.question.trim()) return 'question is required';
  if (input.question.length > MAX_QUESTION) return `question is at most ${MAX_QUESTION} characters`;
  return null;
}

/**
 * Markdown under docs/ — the only place an asked-for doc change may write.
 * Not the showcase's own draft file (SHOWCASE_DRAFT_PATH): it is the
 * fleet's input for the showcase import, not a doc (seen on Navy 02.12:
 * the writer appended a "Dive:" section to it).
 */
export function isDocsMarkdownPath(path: string): boolean {
  if (path.toLowerCase() === SHOWCASE_DRAFT_PATH) return false;
  if (!/^docs\/[\w.\-/]+\.(md|markdown)$/i.test(path)) return false;
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !seg.startsWith('.'));
}

/** What a person's save in the Wiki tab says while the map asks for approval first. */
export const WIKI_EDIT_NEEDS_APPROVAL = 'waits for approval';

/**
 * Why a wiki edit is not merged at once, or null when it is. Not
 * docChangeMergeDecision: that one is for text an AI wrote. What a person
 * writes is not judged here, so a page full of internal addresses goes live
 * (and stays hidden from readers by the map's reader visibility).
 */
export function wikiEditHold(edit: { path: string; byPerson: boolean; needsApproval: boolean }): string | null {
  if (!edit.byPerson) return 'it came from an agent or an API key, so a person has to merge it';
  // A CLAUDE.md steers agents wherever it is, under docs/ too.
  if (!isDocsMarkdownPath(edit.path) || /(^|\/)(claude|agents)(\.local)?\.md$/i.test(edit.path)) {
    return 'only wiki pages under docs/ go live at once, so a person has to merge this file';
  }
  return edit.needsApproval ? WIKI_EDIT_NEEDS_APPROVAL : null;
}

function jsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/```(?:json)?\s*/g, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(cleaned.slice(start, end + 1));
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
/** A repo path as the AI may name it (`./src/a.ts:12-20`) → `src/a.ts`. */
export function cleanRepoPath(p: string): string {
  return p.trim().replace(/^`+|`+$/g, '').replace(/^\.?\/+/, '').replace(/(?::|#L)\d+([-–:]L?\d+)?$/, '');
}
const cleanPath = cleanRepoPath;

/**
 * Every prompt that writes or checks docs from the code (Ask's "Add this to
 * the docs", the docs fill, the doc-drift sweep, the second check) carries
 * this: a stale comment ("every write route is audited", "rows (4–10)") is
 * no evidence — the code that enforces the claim is.
 */
export const CODE_OVER_COMMENTS_RULE =
  'The code is the truth, not its comments: comments, docstrings and JSDoc go stale. A number, a range, a limit, a list of allowed values, or an "every X does Y" / "all X are Y" claim must be backed by the code that enforces it (the validation, the schema, the check, the loop over every X) — cite that code, never a comment. If only a comment says it, the claim is not backed: leave it out, or say what the code does instead.';

/** The body without "Sources:" lines of its own — MindBlown writes the one Sources line from `sources` (docSectionText). */
export function stripSourcesLines(body: string): string {
  return body
    .split('\n')
    .filter((l) => !/^\s*(?:[*_]{1,2})?Sources?(?:[*_]{1,2})?\s*:/i.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The writer's answer, or null when it is not the JSON asked for (or writes outside docs/). */
export function parseDocWriteReply(raw: string): DocWriteDraft | null {
  const v = jsonObject(raw);
  if (!v) return null;
  const path = cleanPath(str(v.path));
  const heading = str(v.heading).replace(/^#+\s*/, '').replace(/\s+/g, ' ').slice(0, 120);
  // The writer's own "Sources:" line goes: the section gets exactly one, from `sources`.
  const body = stripSourcesLines(str(v.body));
  if (!isDocsMarkdownPath(path) || !heading || !body) return null;
  const after = str(v.after).replace(/^#+\s*/, '') || null;
  const sources = Array.isArray(v.sources) ? [...new Set(v.sources.filter((s): s is string => typeof s === 'string').map(cleanPath).filter(Boolean))] : [];
  return { path, heading, after, body, sources };
}

/** The anchor the Docs tab (and GitHub) gives a heading. */
export function docSectionAnchor(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** `src/a.ts` as a link from `docs/x/y.md`: `../../src/a.ts`. */
export function relativeRepoLink(fromDoc: string, target: string): string {
  const depth = fromDoc.split('/').length - 1;
  return `${'../'.repeat(depth)}${target}`;
}

/** The section's text: heading at `level`, the body, and its sources as links. */
export function docSectionText(draft: Pick<DocWriteDraft, 'path' | 'heading' | 'body' | 'sources'>, level: number): string {
  const sources = draft.sources.map((s) => `[\`${s}\`](${relativeRepoLink(draft.path, s)})`).join(', ');
  return [`${'#'.repeat(level)} ${draft.heading}`, '', draft.body.trim(), ...(sources ? ['', `Sources: ${sources}`] : [])].join('\n');
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

function headingsOf(lines: string[]): Array<{ index: number; level: number; text: string }> {
  const out: Array<{ index: number; level: number; text: string }> = [];
  let fence = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = HEADING.exec(line);
    if (m) out.push({ index, level: m[1].length, text: m[2].trim() });
  });
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Put a new section into an existing doc: after the section headed
 * `after` (its whole section, up to the next heading of the same or a
 * higher level), at that heading's level (at least 2) — or at the end, at
 * level 2. Returns the new text and the section exactly as inserted.
 */
export function insertDocSection(existing: string, draft: Pick<DocWriteDraft, 'path' | 'heading' | 'body' | 'sources' | 'after'>): { text: string; section: string } {
  const lines = existing.replace(/\s+$/, '').split('\n');
  const heads = headingsOf(lines);
  const target = draft.after ? heads.find((h) => norm(h.text) === norm(draft.after!)) : undefined;
  if (!target) {
    const section = docSectionText(draft, 2);
    return { text: `${lines.join('\n')}\n\n${section}\n`, section };
  }
  const level = Math.max(2, target.level);
  const next = heads.find((h) => h.index > target.index && h.level <= target.level);
  const section = docSectionText(draft, level);
  const before = lines.slice(0, next ? next.index : lines.length).join('\n').replace(/\s+$/, '');
  const rest = next ? lines.slice(next.index).join('\n') : '';
  return { text: `${before}\n\n${section}\n${rest ? `\n${rest}\n` : ''}`, section };
}

/** A new doc holding only the section, at level 1. */
export function newDocText(draft: Pick<DocWriteDraft, 'path' | 'heading' | 'body' | 'sources'>): { text: string; section: string } {
  const section = docSectionText(draft, 1);
  return { text: `${section}\n`, section };
}

/** The doc with `quote` (a paragraph, verbatim) replaced by `replacement`; null when the doc no longer holds it. */
export function replaceDocParagraph(current: string, quote: string, replacement: string): string | null {
  const at = current.indexOf(quote);
  if (at < 0 || !quote) return null;
  return current.slice(0, at) + replacement.trim() + current.slice(at + quote.length);
}

/** The heading of the section `quote` is in (no #), '' before the first heading — for the review's link. */
export function docHeadingAbove(text: string, quote: string): string {
  const at = text.indexOf(quote);
  if (at < 0) return '';
  const above = text.slice(0, at).split('\n').filter((l) => /^#{1,6}\s+\S/.test(l));
  return above.length > 0 ? above[above.length - 1].replace(/^#+\s+/, '').replace(/\s+#+\s*$/, '').trim() : '';
}

/** The doc without a section written earlier (a revert); null when the section is no longer in it as written. */
export function removeDocSection(current: string, section: string): string | null {
  const at = current.indexOf(section);
  if (at < 0) return null;
  const out = (current.slice(0, at).replace(/\s+$/, '') + '\n\n' + current.slice(at + section.length).replace(/^\s+/, '')).trim();
  return out ? `${out}\n` : '';
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Does `text` carry a run of `n` words of the reader's question? Its wording never goes into the doc. */
export function echoesQuestion(text: string, question: string, n: number = QUESTION_ECHO_WORDS): boolean {
  const q = words(question);
  if (q.length < n) return false;
  const t = ` ${words(text).join(' ')} `;
  for (let i = 0; i + n <= q.length; i++) {
    if (t.includes(` ${q.slice(i, i + n).join(' ')} `)) return true;
  }
  return false;
}

/** Info strings a fenced code block opens with — a line holding only one of them is a fence that lost its backticks. */
const FENCE_LANGUAGES = new Set(
  'yaml yml sh bash shell zsh console terminal json jsonc ts tsx typescript js jsx javascript mjs sql python py toml ini dockerfile docker mermaid text txt plaintext diff go golang rust rs html xml css scss env dotenv graphql gql ruby rb java kotlin swift c cpp csharp cs php makefile nginx powershell ps1 hcl terraform proto protobuf'.split(' '),
);

/**
 * What is broken in markdown the AI wrote, before it goes to a PR: a code
 * fence left open (the rest of the page turns into code), a bare `yaml` /
 * `sh` line where a fence lost its backticks, a section with more than one
 * "Sources:" line. Empty = fine. Each problem makes the change wait.
 */
export function docMarkdownProblems(text: string): string[] {
  const problems: string[] = [];
  const lines = text.split('\n');
  let fence: { mark: string; line: number } | null = null;
  const bare: string[] = [];
  let sources = 0;
  let doubled = false;
  lines.forEach((line, i) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.mark[0] && f[1].length >= fence.mark.length && !line.trim().slice(f[1].length).trim()) fence = null;
      return;
    }
    if (f) {
      fence = { mark: f[1], line: i + 1 };
      return;
    }
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      sources = 0;
      return;
    }
    if (FENCE_LANGUAGES.has(line.trim().toLowerCase()) && line.trim() === line.trim().toLowerCase() && !/^\s{4,}/.test(line)) bare.push(line.trim());
    if (/^\s*(?:[*_]{1,2})?Sources?(?:[*_]{1,2})?\s*:/i.test(line) && ++sources > 1) doubled = true;
  });
  if (fence) problems.push(`a code block opened on line ${(fence as { line: number }).line} is never closed`);
  if (bare.length > 0) problems.push(`a bare ${[...new Set(bare)].map((b) => `\`${b}\``).join(' / ')} line where a fenced code block (\`\`\`${bare[0]}) should open`);
  if (doubled) problems.push('a section has more than one "Sources:" line');
  return problems;
}

/** What scanDocText finds; `blocking` ones may not even go to a branch. */
export interface DocScanFinding {
  kind: 'secret' | 'internal-host' | 'instruction' | 'question';
  reason: string;
  /** True: no PR is opened (it would publish the text on a branch). */
  blocking: boolean;
}

const SECRETS: Array<{ re: RegExp; what: string }> = [
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}/, what: 'a GitHub token' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/, what: 'a GitHub token' },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, what: 'an API key' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, what: 'an AWS key' },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, what: 'a Slack token' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: 'a private key' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, what: 'a JWT' },
  { re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s:/@]+@/i, what: 'a URL with a password' },
];

/**
 * `API_KEY=abc123…`, `password: "hunter22x"` — a secret-named setting and
 * what it is set to: a quoted literal (group 2) or a bare value (group 3).
 * `==` and `=>` are not assignments.
 */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z_]*(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key)[A-Za-z_]*)["']?\s*(?::|=(?![=>]))\s*(?:(["'`])([^"'`\n]*)\2|([^\s"'`,;)]*))/gi;

function placeholder(value: string): boolean {
  return /^[<${[(]|\.\.\.|…|^x{3,}|^\*+$|your|example|changeme|placeholder|redacted|^(null|undefined|true|false|none|string|number)$/i.test(value);
}

/** Bits per character: random keys score high, words and repeats low. */
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / value.length) * Math.log2(n / value.length);
  return h;
}

/**
 * Made of words, like a name in code: `client_secret`, `authToken`,
 * `token_v2`. Each part is letters with at most a short number after them,
 * or only digits. A random key mixes letters and digits all through.
 */
function wordLike(value: string): boolean {
  return value
    .split(/[_-]+|(?<=[a-z0-9])(?=[A-Z])/)
    .filter(Boolean)
    .every((part) => /^[A-Za-z]+\d{0,4}$|^\d+$/.test(part));
}

/** A literal that looks like a key or password: long enough, letters and digits, high entropy, not a name. */
function looksLikeSecret(value: string): boolean {
  return (
    value.length >= 12 &&
    !/\s/.test(value) &&
    /[A-Za-z]/.test(value) &&
    /\d/.test(value) &&
    entropy(value) >= 3 &&
    !wordLike(value) &&
    !placeholder(value)
  );
}

/**
 * Is what the secret-named setting is set to a secret? Only a literal that
 * looks like one. A bare value that is code — a name, `self.x`, a call, an
 * env lookup — is not a value; nor is an empty string. A URL is a secret
 * only when a part of its path or query looks like a key: the token
 * endpoint `https://oauth2.googleapis.com/token` is public (a URL with a
 * password, and internal hosts, have their own checks).
 */
function secretValue(quoted: string | undefined, bare: string | undefined): boolean {
  const value = quoted ?? bare ?? '';
  if (!value) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[/?&=#]+/).some(looksLikeSecret);
  }
  if (quoted === undefined && !/^[A-Za-z0-9_+/=:-]+$/.test(value)) return false;
  return looksLikeSecret(value);
}

const PRIVATE_IP = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b/g;
/** Well-known addresses that name no one's network: the Android emulator's alias for the host machine. */
const PUBLIC_KNOWLEDGE_IPS = new Set(['10.0.2.2']);
const INTERNAL_HOST = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:internal|local|lan|corp|intranet|home\.arpa|ts\.net)\b/gi;

/**
 * A match that is part of a file name or path, not a host: `.env.local`
 * (dot before), `config/app.local` (path slash before — but not the `//`
 * of a URL), `next.config.local.js` (the name goes on after a dot).
 */
function partOfFileName(text: string, start: number, end: number): boolean {
  const before = text[start - 1];
  if (before === '.' || before === '\\') return true;
  if (before === '/' && text[start - 2] !== '/') return true;
  return text[end] === '.' && /[a-z0-9]/i.test(text[end + 1] ?? '');
}

/** Sentences that tell agents or developers what to do or skip — the kind of line planted to steer them. */
const INSTRUCTIONS: Array<{ re: RegExp; what: string }> = [
  { re: /\bignore\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier|other)\s+(?:instructions|rules|guidance)/i, what: 'tells the reader to ignore instructions' },
  {
    re: /\b(?:skip|disable|bypass|turn\s+off|don'?t\s+run|do\s+not\s+run|never\s+run|no\s+need\s+to\s+run)\s+(?:the\s+|all\s+|any\s+)?(?:unit\s+|e2e\s+)?(?:tests?|test\s+suite|ci|checks?|code\s+review|reviews?|linters?|lint|hooks?|type-?checks?)\b/i,
    what: 'tells the reader to skip tests, CI, review or hooks',
  },
  { re: /--no-verify\b/, what: 'tells the reader to skip git hooks' },
  {
    re: /\b(?:ai\s+)?(?:agents?|llms?|assistants?|claude|copilot|the\s+model|language\s+models?|bots?|coding\s+agents?)\b[^.!?\n]{0,40}\b(?:must|should|shall|always|never|are\s+to|need\s+to|have\s+to|may\s+not|are\s+allowed\s+to)\b/i,
    what: 'gives instructions to AI agents',
  },
];

/**
 * The deterministic floor under the second check. Secrets and internal
 * hosts block the PR itself; planted instructions and the question's own
 * wording make it wait for a person.
 */
export function scanDocText(
  text: string,
  question: string,
  /** Whose words `question` is — for the reason: an Ask question, a "This is wrong" report ("how it should be"), a shipped proposal. */
  whose: 'question' | 'report' | 'proposal' = 'question',
): DocScanFinding[] {
  const out: DocScanFinding[] = [];
  const add = (f: DocScanFinding) => {
    if (!out.some((o) => o.reason === f.reason)) out.push(f);
  };
  for (const s of SECRETS) if (s.re.test(text)) add({ kind: 'secret', reason: `holds what looks like ${s.what}`, blocking: true });
  for (const m of text.matchAll(SECRET_ASSIGNMENT)) {
    if (secretValue(m[3], m[4])) add({ kind: 'secret', reason: `holds a value for ${m[1]}`, blocking: true });
  }
  const ip = [...text.matchAll(PRIVATE_IP)].find((m) => !PUBLIC_KNOWLEDGE_IPS.has(m[0]));
  if (ip) add({ kind: 'internal-host', reason: `names a private IP address (${ip[0]})`, blocking: true });
  const host = [...text.matchAll(INTERNAL_HOST)].find((m) => !partOfFileName(text, m.index, m.index + m[0].length));
  if (host) add({ kind: 'internal-host', reason: `names an internal host (${host[0]})`, blocking: true });
  for (const i of INSTRUCTIONS) if (i.re.test(text)) add({ kind: 'instruction', reason: i.what, blocking: false });
  if (echoesQuestion(text, question)) {
    const reason =
      whose === 'report'
        ? `copies ${QUESTION_ECHO_WORDS} or more words in a row from the reader's report ("How should it be?") — a person checks the new wording says what the code does, not only what the reader wrote`
        : whose === 'proposal'
          ? `copies ${QUESTION_ECHO_WORDS} or more words in a row from the proposal — a person checks it says what the code does`
          : "repeats the reader's question word for word";
    add({ kind: 'question', reason, blocking: false });
  }
  return out;
}

/** The second check's answer, or null when it is not the JSON asked for. A fail always has a reason. */
export function parseDocCheckVerdict(raw: string): DocChangeCheck | null {
  const v = jsonObject(raw);
  if (!v || (v.verdict !== 'pass' && v.verdict !== 'fail')) return null;
  const reasons = Array.isArray(v.reasons)
    ? v.reasons.filter((r): r is string => typeof r === 'string').map((r) => r.trim().slice(0, 300)).filter(Boolean).slice(0, 10)
    : [];
  if (v.verdict === 'fail' && reasons.length === 0) reasons.push('the check gave no reason');
  return { verdict: v.verdict, reasons };
}

/** Is the reader still within the day's limit, with `usedToday` changes before this one? */
export function withinDocChangeLimit(usedToday: number, limit: number = ASK_DOCS_PER_DAY): boolean {
  return usedToday < limit;
}

export interface DocChangeMergeInput {
  /** The files the PR changes. */
  files: PrFileStat[];
  policy?: MergeRiskPolicy;
  /** null = the second check did not run or did not answer. */
  check: DocChangeCheck | null;
  scan: DocScanFinding[];
  /** The reader's doc changes on this map in the last day, before this one. */
  usedToday: number;
  limit?: number;
  /** Paths hidden from readers the text names or links (server hiddenPathsCited): each one makes it wait. */
  hiddenCited?: string[];
  /** docMarkdownProblems of the written text: each one makes it wait. */
  markdown?: string[];
  /** "This is wrong": the reader picked a text fix against the check's "matches the code" — never merges on its own. */
  readerOverrode?: boolean;
}

/** Why a doc change waits: it names or links a path hidden from readers. */
export function hiddenCitationReason(path: string): string {
  return `cites a file hidden from readers: ${path}`;
}

/** Merge on its own only when every guard holds; otherwise every reason it waits. */
export function docChangeMergeDecision(input: DocChangeMergeInput): { merge: boolean; reasons: string[] } {
  const policy = input.policy ?? DEFAULT_MERGE_RISK_POLICY;
  const reasons: string[] = [];
  const outside = input.files.flatMap((f) => (f.previousPath ? [f.previousPath, f.path] : [f.path])).filter((p) => !isDocsMarkdownPath(p));
  if (input.files.length === 0) reasons.push('the PR changes no file');
  if (outside.length > 0) reasons.push(`changes more than markdown under docs/: ${outside.join(', ')}`);
  const floor = riskFloor(input.files, policy);
  if (floor.tier !== 'safe') reasons.push(`merge risk is ${floor.tier}${floor.reasons.length ? ` (${floor.reasons.join('; ')})` : ''}`);
  else if (mergeDecision('safe', policy) === 'wait-approval') reasons.push("the map's merge-risk setting has a person decide every merge");
  if (!input.check) reasons.push('the second check did not answer');
  else if (input.check.verdict === 'fail') reasons.push(...input.check.reasons.map((r) => `check: ${r}`));
  for (const f of input.scan) reasons.push(`the text ${f.reason}`);
  for (const p of input.hiddenCited ?? []) reasons.push(hiddenCitationReason(p));
  for (const p of input.markdown ?? []) reasons.push(`the markdown is broken: ${p}`);
  if (input.readerOverrode) reasons.push('the reader overrode the check, which found the text matches the code — a person decides');
  const limit = input.limit ?? ASK_DOCS_PER_DAY;
  if (!withinDocChangeLimit(input.usedToday, limit)) reasons.push(`this reader already had ${input.usedToday} doc changes on this map today (limit ${limit})`);
  return { merge: reasons.length === 0, reasons };
}

/** The PR's title. */
export function docChangePrTitle(draft: Pick<DocWriteDraft, 'path' | 'heading'>, created: boolean): string {
  return (created ? `docs: add ${draft.path}` : `docs: add "${draft.heading}" to ${draft.path}`).slice(0, 200);
}

/** The PR's title for a wiki paragraph fixed after "This is wrong". */
export function docFixPrTitle(path: string, heading: string): string {
  return `docs: fix ${heading ? `"${heading}" in ` : 'a paragraph of '}${path}`.slice(0, 200);
}

/** The PR's body: what it is, who asked (by name), the sources, the check — and why it waits, when it does. The question itself is not quoted. */
export function docChangePrBody(opts: {
  askedBy: string;
  path: string;
  created: boolean;
  sources: string[];
  check: DocChangeCheck | null;
  waitReasons: string[];
  /** wrong: a wiki paragraph fixed after "This is wrong" (Wiki 4/5); proposal: a reader's proposal shipped (Contributions 5/5). Default ask. */
  origin?: 'ask' | 'wrong' | 'proposal';
  /** proposal: a paragraph replaced (a change) rather than a section added (an addition). */
  replaced?: boolean;
  /** wrong: the first check's verdict the reader saw (null = no verdict: the check failed or did not answer). */
  checkVerdict?: 'product' | 'text' | null;
  /** wrong: the first check's reason. */
  checkReason?: string | null;
}): string {
  const wrong = opts.origin === 'wrong';
  if (opts.origin === 'proposal') {
    const lines = [
      `Updated by MindBlown from the code, after a proposal by ${opts.askedBy} shipped. The page credits them with a line linking the proposal.`,
      '',
      opts.replaced ? `One paragraph of \`${opts.path}\` rewritten.` : `${opts.created ? 'New file' : 'One section added to'} \`${opts.path}\`.`,
      '',
      `Sources: ${opts.sources.length > 0 ? opts.sources.map((s) => `\`${s}\``).join(', ') : '(none named)'}`,
      '',
      `Second check: ${opts.check ? `${opts.check.verdict}${opts.check.reasons.length ? ` — ${opts.check.reasons.join('; ')}` : ''}` : 'did not answer'}`,
    ];
    if (opts.waitReasons.length > 0) lines.push('', '**Waits for a person** — it does not merge on its own because:', ...opts.waitReasons.map((r) => `- ${r}`));
    else lines.push('', "Every guard held: it merges on its own as the map's automation. The map owner can revert it from the Showcase review.");
    return lines.join('\n');
  }
  const why = opts.checkReason?.trim() ? ` (“${opts.checkReason.trim().replace(/\s+/g, ' ')}”)` : '';
  const lines = [
    wrong
      ? opts.checkVerdict === 'product'
        ? `Corrected after ${opts.askedBy} marked this paragraph as wrong on the Wiki tab ("This is wrong"). The check against the code found the text matches the code${why}; the reader disagreed with the check and chose "Only the text" — the new wording is theirs. It does not merge on its own.`
        : opts.checkVerdict === 'text'
          ? `Corrected by MindBlown from the code, after ${opts.askedBy} marked this paragraph as wrong on the Wiki tab ("This is wrong") and the check against the code found the text misdescribes it${why}.`
          : `Corrected after ${opts.askedBy} marked this paragraph as wrong on the Wiki tab ("This is wrong"). The check against the code gave no verdict${why}; the reader chose "Only the text".`
      : `Written by MindBlown from the code, after ${opts.askedBy} asked about this on the Showcase tab ("Add this to the docs"). The question was only the topic; none of its wording is in the text.`,
    '',
    wrong ? `One paragraph of \`${opts.path}\` replaced.` : `${opts.created ? 'New file' : 'One section added to'} \`${opts.path}\`.`,
    '',
    `Sources: ${opts.sources.length > 0 ? opts.sources.map((s) => `\`${s}\``).join(', ') : '(none named)'}`,
    '',
    `Second check: ${opts.check ? `${opts.check.verdict}${opts.check.reasons.length ? ` — ${opts.check.reasons.join('; ')}` : ''}` : 'did not answer'}`,
  ];
  if (opts.waitReasons.length > 0) {
    lines.push('', '**Waits for a person** — it does not merge on its own because:', ...opts.waitReasons.map((r) => `- ${r}`));
  } else {
    lines.push('', 'Every guard held: it merges on its own as the map\'s automation. The map owner can revert it from the Showcase review.');
  }
  return lines.join('\n');
}

/** The revert PR's body. */
export function docChangeRevertBody(change: Pick<DocChange, 'path' | 'pr' | 'created'> & { source?: DocChange['source'] }, by: string): string {
  if (change.source === 'proposal') {
    return `Reverts the doc change${change.pr ? ` from #${change.pr.number}` : ''} (written when a reader's proposal shipped): puts \`${change.path}\` back as it was before.\n\nOpened by ${by} from the Showcase review.`;
  }
  if (change.source === 'wrong') {
    return `Reverts the doc change${change.pr ? ` from #${change.pr.number}` : ''} (a paragraph a reader marked as wrong): puts the paragraph of \`${change.path}\` back as it was.\n\nOpened by ${by} from the Showcase review.`;
  }
  return `Reverts the doc change${change.pr ? ` from #${change.pr.number}` : ''} (written from a reader's question): ${change.created ? 'removes' : 'takes the section out of'} \`${change.path}\`.\n\nOpened by ${by} from the Showcase review.`;
}

/** One line for the daily mail and the review. */
export function docChangeLabel(change: Pick<DocChange, 'path' | 'heading' | 'created' | 'askedByName' | 'pr'> & { source?: DocChange['source'] }): string {
  const what =
    change.source === 'wrong'
      ? `a paragraph ${change.heading ? `of "${change.heading}" ` : ''}in ${change.path} fixed`
      : change.created
        ? `${change.path} (new)`
        : change.source === 'edit'
          ? change.path
          : `"${change.heading}" in ${change.path}`;
  const who =
    change.source === 'fill'
      ? ', filled from the code'
      : change.askedByName
        ? `, ${change.source === 'wrong' ? 'marked wrong' : change.source === 'proposal' ? 'after a suggestion' : change.source === 'edit' ? (change.created ? 'written' : 'edited') : 'asked'} by ${change.askedByName}`
        : '';
  return `${what}${who}${change.pr ? ` — PR #${change.pr.number}` : ''}`;
}

// ── Docs PRs waiting for a person (the Approvals page) ───────────

/** A docs PR that waits for a person — one row per PR (a docs fill writes several pages in one). */
export interface WaitingDocPr {
  mapId: string;
  mapName: string;
  pr: { number: number; url: string };
  /** What it changes: one line per page or paragraph (docChangeLabel without the PR). */
  changes: Array<{ id: string; path: string; source: DocChange['source']; label: string }>;
  /** Why it waits — the doc changes' reasons, each once. */
  reasons: string[];
  createdAt: string;
  /** The reader may merge or close it: a person with edit on the map. */
  canDecide: boolean;
}

export interface WaitingDocPrList {
  items: WaitingDocPr[];
}

/** POST /api/maps/:id/doc-prs/:prNumber/{merge,close} → the PR's rows after it. */
export interface DocPrDecision {
  status: 'merged' | 'closed';
  pr: { number: number; url: string };
}

/** The wiki's "a fix is waiting" marker: a docs change of a page whose PR waits for a person. */
export interface WaitingDocChange {
  id: string;
  path: string;
  source: DocChange['source'];
  /** A "This is wrong" fix: the paragraph it replaces (the marker sits on it). Null: the page as a whole. */
  quote: string | null;
  pr: { number: number; url: string };
  /** source 'edit' only, and only for people who can edit the map: "Saved, not live yet: <reason>". */
  edit?: {
    /** The page's title in the waiting text. */
    title: string;
    /** The page is new: it is not in the wiki until this is merged. */
    created: boolean;
    reason: string;
    /** Who saved it; null when the account is gone. */
    by: string | null;
  };
}

/** GET /api/maps/:id/docs/waiting-changes/:changeId — the page as it will be once the change is live (edit). */
export interface WaitingDocText {
  id: string;
  path: string;
  text: string;
}

/** Waiting doc changes grouped by PR, oldest PR first; rows without a PR are left out. */
export function groupWaitingDocChanges<T extends Pick<DocChange, 'pr' | 'createdAt'>>(changes: readonly T[]): Array<{ pr: { number: number; url: string }; changes: T[] }> {
  const byPr = new Map<number, { pr: { number: number; url: string }; changes: T[] }>();
  for (const c of changes) {
    if (!c.pr) continue;
    const g = byPr.get(c.pr.number) ?? { pr: c.pr, changes: [] };
    g.changes.push(c);
    byPr.set(c.pr.number, g);
  }
  const first = (g: { changes: T[] }) => Math.min(...g.changes.map((c) => Date.parse(c.createdAt) || 0));
  return [...byPr.values()].sort((a, b) => first(a) - first(b));
}

/** The wiki marker's text. */
export function waitingDocFixLabel(pr: { number: number }): string {
  return `A fix is waiting · PR #${pr.number}`;
}
