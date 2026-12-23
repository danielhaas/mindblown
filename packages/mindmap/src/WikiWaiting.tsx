/**
 * What became of a save in the Wiki tab: "Saved." when it is live, "Saved,
 * not live yet: <reason>" while its change waits (server
 * services/wikiEdits.ts). The waiting ones come from the server, so they are
 * still there after a reload, for every editor of the map.
 */
import { indexWiki, searchWiki, type WaitingDocChange } from '@mindblown/core';

const INK = '#1e293b';
const MUTED = '#64748b';
const ACCENT = '#4f46e5';

/** A saved page that is not live yet. */
export type PendingEdit = WaitingDocChange & { edit: NonNullable<WaitingDocChange['edit']> };

export const pendingEdits = (waiting: readonly WaitingDocChange[]): PendingEdit[] => waiting.filter((c): c is PendingEdit => !!c.edit);

/** New pages that wait and whose title or path has all the words: the search shows them instead of offering to create them again. */
export function pendingPageHits(waiting: readonly WaitingDocChange[], query: string): PendingEdit[] {
  const pages = pendingEdits(waiting).filter((c) => c.edit.created);
  if (pages.length === 0 || !query.trim()) return [];
  const index = indexWiki(pages.map((c) => ({ path: c.id, matchPath: c.path, title: c.edit.title, text: null })));
  const ids = searchWiki(index, query)
    .filter((h) => !h.close)
    .map((h) => h.path);
  return ids.map((id) => pages.find((c) => c.id === id)!);
}

/** The save just made is live. */
export function SavedBanner({ url, onDismiss }: { url: string; onDismiss: () => void }) {
  return (
    <div role="status" style={{ ...bannerStyle, background: '#f0fdf4', borderColor: '#bbf7d0' }}>
      <span>Saved. Everyone who can read this page sees it now.</span>
      <ViewChange url={url} />
      <Dismiss onClick={onDismiss} />
    </div>
  );
}

export function NotLiveBanner({
  reason,
  by,
  created,
  url,
  onRead,
  onDismiss,
}: {
  reason: string;
  /** Who saved it; null = not known. */
  by?: string | null;
  created: boolean;
  url: string;
  /** Opens the waiting text; absent where it is on screen. */
  onRead?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div role="status" aria-label="Not live yet" data-testid="wiki-not-live" style={{ ...bannerStyle, background: '#fffbeb', borderColor: '#fde68a' }}>
      <span style={{ overflowWrap: 'anywhere' }}>
        <strong>Saved, not live yet:</strong> {reason}.{' '}
        <span style={{ color: MUTED }}>
          {by ? `Written by ${by}. ` : ''}
          {created ? 'The page is not in the wiki until then.' : 'Until then the page shows the old text.'}
        </span>
      </span>
      {onRead && (
        <button type="button" onClick={onRead} style={linkStyle}>
          Read the waiting text
        </button>
      )}
      <ViewChange url={url} />
      {onDismiss && <Dismiss onClick={onDismiss} />}
    </div>
  );
}

function ViewChange({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: ACCENT, fontWeight: 600, textDecoration: 'none' }}>
      View change ↗
    </a>
  );
}

function Dismiss({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" aria-label="Dismiss" onClick={onClick} style={linkStyle}>
      ×
    </button>
  );
}

const bannerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: 12,
  padding: '8px 12px',
  marginBottom: 14,
  maxWidth: 860,
  boxSizing: 'border-box',
  fontSize: 13,
  color: INK,
  border: '1px solid',
  borderRadius: 8,
};

const linkStyle: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  fontSize: 12,
  fontWeight: 600,
  color: ACCENT,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
