/**
 * Wiki 5/5 (epic 99c56387): what the doc-drift sweep (server
 * services/docDrift.ts) last said about each wiki page, read from its
 * stored runs — no sweep logic of its own.
 *
 *   flagged  the page's last check found contradictions (`stale`), or its
 *            sweep ticket is still open (`open`), and the page is still the
 *            text that was checked → "May be out of date: <reason>"
 *   checked  the page's last check was clean → "Checked against the code <date>"
 *   edited   the page was flagged, but its text changed since that check
 *            (a new blob sha) — not flagged until the next run says so
 *
 * A page the sweep never checked (or only skipped / failed on) is absent:
 * the Wiki tab says "Never checked against the code" there. `commit` is the
 * default branch's commit the check read (null for runs from before it was
 * recorded, or when the forge did not say).
 */
import type { DocDriftDocResult, DocDriftRun } from './docDrift.js';

export type WikiFreshness =
  | { status: 'flagged'; checkedAt: string; commit: string | null; reason: string; nodeId: string | null }
  | { status: 'checked'; checkedAt: string; commit: string | null }
  | { status: 'edited'; checkedAt: string; commit: string | null };

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/**
 * The short reason: the sweep ticket's title without its "Docs: <path>"
 * prefix (the model's one-line summary), else the first contradiction.
 */
export function wikiDriftReason(path: string, result: DocDriftDocResult, ticketTitle?: string | null): string {
  const prefix = `Docs: ${path} `;
  if (ticketTitle && ticketTitle.startsWith(prefix)) {
    const rest = ticketTitle.slice(prefix.length).trim();
    if (rest) return clip(rest, 200);
  }
  const first = result.contradictions[0];
  if (!first) return 'the doc-drift sweep found it contradicts the code';
  const more = result.contradictions.length - 1;
  const text = first.actual ? `says ${first.claim}; the code: ${first.actual}` : `says ${first.claim}`;
  return clip(text, 200) + (more > 0 ? ` (+${more} more)` : '');
}

/**
 * Each page's freshness from the sweep's runs (any order) and the pages as
 * they are on the branch now (path + blob sha). `ticketTitle` looks up a
 * sweep ticket's title on the map, for the reason.
 */
export function wikiFreshness(
  runs: readonly DocDriftRun[],
  pages: ReadonlyArray<{ path: string; sha: string }>,
  ticketTitle: (nodeId: string) => string | null | undefined = () => null,
): Map<string, WikiFreshness> {
  const newestFirst = [...runs].sort((a, b) => (a.ranAt < b.ranAt ? 1 : a.ranAt > b.ranAt ? -1 : 0));
  /** Per path, its results newest first, with the run's time. */
  const byPath = new Map<string, Array<{ ranAt: string; r: DocDriftDocResult }>>();
  for (const run of newestFirst) {
    for (const r of run.docs) {
      const list = byPath.get(r.path) ?? [];
      list.push({ ranAt: run.ranAt, r });
      byPath.set(r.path, list);
    }
  }

  const out = new Map<string, WikiFreshness>();
  for (const page of pages) {
    const results = byPath.get(page.path);
    if (!results) continue;
    // The newest result that says something: clean, stale, or still-open ticket.
    const last = results.find((x) => x.r.outcome === 'clean' || x.r.outcome === 'stale' || x.r.outcome === 'open');
    if (!last) continue;
    if (last.r.outcome === 'clean') {
      out.set(page.path, { status: 'checked', checkedAt: last.ranAt, commit: last.r.commit ?? null });
      continue;
    }
    // `open` was not checked again: the finding is the run that filed the ticket.
    const finding =
      last.r.outcome === 'stale'
        ? last
        : results.find((x) => x.r.outcome === 'stale' && (!last.r.nodeId || x.r.nodeId === last.r.nodeId)) ??
          results.find((x) => x.r.outcome === 'stale');
    if (!finding) continue;
    if (finding.r.sha && finding.r.sha !== page.sha) {
      out.set(page.path, { status: 'edited', checkedAt: finding.ranAt, commit: finding.r.commit ?? null });
      continue;
    }
    const nodeId = last.r.nodeId ?? finding.r.nodeId;
    out.set(page.path, {
      status: 'flagged',
      checkedAt: finding.ranAt,
      commit: finding.r.commit ?? null,
      reason: wikiDriftReason(page.path, finding.r, nodeId ? ticketTitle(nodeId) : null),
      nodeId,
    });
  }
  return out;
}

/** "Checked against the code 3 Dec 2026 at a1b2c3d" — the page's foot; "Never checked against the code" for a page with no check. */
export function wikiCheckedLine(f: WikiFreshness | undefined, formatDay: (iso: string) => string): string {
  if (!f) return 'Never checked against the code';
  const at = `${formatDay(f.checkedAt)}${f.commit ? ` at ${f.commit.slice(0, 7)}` : ''}`;
  return f.status === 'edited' ? `Edited since the doc-drift check of ${at} — the next check looks at the new text` : `Checked against the code ${at}`;
}
