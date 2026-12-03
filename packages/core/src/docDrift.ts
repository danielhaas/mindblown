/**
 * Doc-drift sweep (map setting `docDriftSweep`, server services/docDrift.ts):
 * once a week the map's AI reads each markdown doc of the repo and checks
 * its factual claims against the code. A stale doc gets ONE "Docs: …"
 * ticket with the contradictions and their file evidence as the brief; a
 * doc that is fine produces nothing. Each run is kept so the owner can see
 * what was checked.
 *
 * Pure: the shapes of a run and the ticket text.
 */

/** Tag on every ticket the sweep files — how the next run finds it again. */
export const DOC_DRIFT_TAG = 'doc-drift';

/** Days between two scheduled runs of a map. */
export const DOC_DRIFT_INTERVAL_DAYS = 7;

/** Where the code shows a doc's claim is wrong. */
export interface DocDriftEvidence {
  /** Repo-relative path — always a file of the repo (the server drops any other). */
  path: string;
  line: number | null;
  /** What the code at that place says. */
  detail: string;
}

export interface DocDriftContradiction {
  /** What the doc claims, short (quoted or paraphrased). */
  claim: string;
  /** What the code does instead. */
  actual: string;
  evidence: DocDriftEvidence[];
}

/**
 * One doc of a run:
 *   clean    checked, no contradiction with evidence
 *   stale    checked, contradictions found → a ticket (`nodeId`)
 *   open     not checked: a sweep ticket for it is still open (`nodeId`)
 *   skipped  not checked: the run's doc or token cap was reached
 *   error    the check failed (`note` says why)
 */
export type DocDriftOutcome = 'clean' | 'stale' | 'open' | 'skipped' | 'error';

export interface DocDriftDocResult {
  path: string;
  /** Blob sha of the doc as checked; null when not read. */
  sha: string | null;
  /** The default branch's commit the doc was checked against (the run's head); null/absent when the forge did not say or older runs. */
  commit?: string | null;
  outcome: DocDriftOutcome;
  contradictions: DocDriftContradiction[];
  /** The sweep ticket: created by this run (stale) or still open (open). */
  nodeId: string | null;
  note: string | null;
}

/**
 * One showcase section (a chapter or published dive) of a run (Showcase 14),
 * checked against the code like a doc — same outcomes as the re-check on a
 * merge (server services/showcaseFreshness.ts):
 *   current  still true; its confirmed commit moved to the default branch head
 *   rewrite  out of date; a rewrite suggestion waits in the owner's review (`suggestionId`)
 *   owner    out of date (or not checkable) and no rewrite: flagged for the owner to check by hand
 *   flagged  not checked: it is already flagged "may be out of date" and waits for the owner
 *   skipped  not checked: the run's section or token cap was reached
 *   error    the check failed (`note` says why)
 */
export type DocDriftShowcaseOutcome = 'current' | 'rewrite' | 'owner' | 'flagged' | 'skipped' | 'error';

export interface DocDriftShowcaseResult {
  kind: 'chapter' | 'dive';
  /** The chapter's or dive's id. */
  id: string;
  title: string;
  /** A dive's chapter; null for a chapter. */
  chapterTitle: string | null;
  outcome: DocDriftShowcaseOutcome;
  /** The rewrite suggestion it left for the owner (rewrite). */
  suggestionId: string | null;
  /** Why — and for a section that names no files, that it cannot be checked on merge. */
  note: string | null;
}

export interface DocDriftRun {
  id: string;
  mapId: string;
  mapName?: string;
  ranAt: string;
  trigger: 'schedule' | 'manual';
  /** The model the docs went to (provider name); null when none was reached. */
  provider: string | null;
  /** Markdown docs in the repo, of which `docs` lists the ones this run looked at. */
  docsTotal: number;
  docs: DocDriftDocResult[];
  /** The published showcase's sections this run looked at (Showcase 14); empty when the map has none. */
  showcase: DocDriftShowcaseResult[];
  /** Rough token count the run used (prompt + answers, chars / 4). */
  tokensUsed: number;
  /** Set when the run failed as a whole (no repo, AI policy, …). */
  error: string | null;
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/**
 * The ticket's title: "Docs: README.md describes Clerk and Stripe; the code
 * uses Keycloak …" from the model's one-line summary, or a plain fallback.
 */
export function docDriftTicketTitle(path: string, summary: string | null, count: number): string {
  let s = (summary ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  // The model may repeat the path ("README.md describes …") or not ("describes …").
  if (s.toLowerCase().startsWith(path.toLowerCase())) s = s.slice(path.length).trim();
  const rest = s ? s : `is out of date with the code (${count} contradiction${count === 1 ? '' : 's'})`;
  return clip(`Docs: ${path} ${rest}`, 160);
}

/** The ticket's brief: the contradictions with their evidence, and when it is done. */
export function docDriftTicketBrief(
  path: string,
  contradictions: DocDriftContradiction[],
  /** `pageUrl`: the doc's page in the map's Wiki tab (`?view=wiki&page=…`), where the reader sees the finding. */
  ctx: { repo: string; branch: string; pageUrl?: string | null },
): string {
  const lines: string[] = [
    `\`${path}\` in ${ctx.repo} (branch ${ctx.branch}) contradicts the code. The weekly doc-drift sweep found:`,
    '',
  ];
  contradictions.forEach((c, i) => {
    lines.push(`${i + 1}. The doc says: ${clip(c.claim, 400)}`);
    lines.push(`   The code: ${clip(c.actual, 400)}`);
    for (const e of c.evidence) lines.push(`   - \`${e.path}${e.line ? `:${e.line}` : ''}\` — ${clip(e.detail, 300)}`);
  });
  lines.push(
    '',
    `Done when: \`${path}\` describes what the code does for each point above — corrected, or removed when it no longer applies. Change only these statements; check each against the files named.`,
  );
  if (ctx.pageUrl) lines.push('', `Wiki page: ${ctx.pageUrl}`);
  return lines.join('\n');
}
