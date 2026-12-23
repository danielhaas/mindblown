/**
 * "More" at the foot of the Wiki sidebar: everything that is not a page to
 * read — tours, help, proposals, decisions, people, your input, the repo's
 * other files, the admins' tools — behind one line, closed at first.
 *
 *   - The line stays on screen under the page list and, while closed, shows
 *     how much waits inside.
 *   - It opens by itself while what is on screen sits inside it (`inside`),
 *     and goes back to the person's own choice after.
 *   - That choice is kept per person in this browser.
 *
 * The content stays mounted while closed: "Can you help?" counts its own
 * items, and a half-written answer is not lost.
 */
import { useEffect, useState } from 'react';

const storageKey = (userId: string | null) => `mb-wiki-more:${userId ?? ''}`;

function readOpen(userId: string | null): boolean {
  try {
    return localStorage.getItem(storageKey(userId)) === '1';
  } catch {
    return false;
  }
}

function writeOpen(userId: string | null, open: boolean) {
  try {
    localStorage.setItem(storageKey(userId), open ? '1' : '0');
  } catch {
    // Storage blocked: this visit only.
  }
}

export function WikiMore({
  userId,
  inside,
  waiting,
  children,
}: {
  userId: string | null;
  /** Names the open page or pane when its entry is in here; null when it is not. */
  inside: string | null;
  /** The badges and counts of the entries, added up. */
  waiting: number;
  children: React.ReactNode;
}) {
  const [chosen, setChosen] = useState(() => readOpen(userId));
  useEffect(() => setChosen(readOpen(userId)), [userId]);
  /** Closed by hand while this was on screen: stays closed until something else in here opens. */
  const [closedOn, setClosedOn] = useState<string | null>(null);
  /** Opened by itself, then used: it doesn't fold away under a person's answer or idea. */
  const [used, setUsed] = useState(false);
  // Reset while rendering, not in an effect: the effect of the first render
  // could run after a quick click and undo it.
  const [shownFor, setShownFor] = useState(inside);
  if (inside !== shownFor) {
    setShownFor(inside);
    setClosedOn(null);
  }
  const open = chosen || used || (inside !== null && inside !== closedOn);

  return (
    <details className="mb-docs-more" data-testid="wiki-more" open={open}>
      <summary
        onClick={(e) => {
          // React holds the state; the browser's own toggle would run beside it.
          e.preventDefault();
          setChosen(!open);
          writeOpen(userId, !open);
          setUsed(false);
          setClosedOn(open ? inside : null);
        }}
      >
        More
        {!open && waiting > 0 && (
          <span aria-label={`${waiting} waiting`} className="mb-docs-more-count">
            {waiting}
          </span>
        )}
      </summary>
      <div onClickCapture={() => setUsed(true)}>{children}</div>
    </details>
  );
}

export const WIKI_MORE_CSS = `
  .mb-docs-more { flex: 0 1 auto; min-height: 33px; max-height: 60%; overflow: auto; border-top: 1px solid #e2e8f0; }
  .mb-docs-more:not([open]) { flex-shrink: 0; }
  .mb-docs-more > summary { position: sticky; top: 0; z-index: 1; padding: 8px 14px; font-size: 12.5px; font-weight: 600; color: #1e293b; background: #fff; cursor: pointer; }
  .mb-docs-more > summary:hover { background: #f8fafc; }
  .mb-docs-more-count { margin-left: 6px; padding: 0 6px; border-radius: 8px; background: #4f46e5; color: #fff; font-size: 10.5px; font-weight: 600; }
`;
