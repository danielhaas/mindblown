/**
 * "New page" in the Wiki tab: it asks for a title and, on a map with
 * topics, which one it belongs to (optional, set to the topic being
 * viewed). Where the page is
 * saved follows from the title (core suggestDocPath) and hides under
 * "Advanced". The editor and the pull request are DocsView's own.
 */
import { useState, type ReactNode } from 'react';
import { canHaveWikiTopic, docPathForTitle, findDocPath, newDocPathProblem, suggestDocPath, type WikiTopic } from '@mindblown/core';
import { TopicSelect } from './WikiTopics.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

/** Why the page can't be saved at `path`: a bad path, or a page that is already there (offered to open). */
export function NewPagePathProblem({ path, docPaths, onOpen }: { path: string; docPaths: Iterable<string>; onOpen: (path: string) => void }) {
  const existing = findDocPath(docPaths, path);
  const problem = existing ? `There is already a page at ${existing}.` : newDocPathProblem(path);
  if (!problem) return null;
  return (
    <div role="alert" style={{ fontSize: 12, color: DANGER, marginTop: 4 }}>
      {problem}{' '}
      {existing && (
        <button type="button" onClick={() => onOpen(existing)} style={linkStyle}>
          Open the existing page
        </button>
      )}
    </div>
  );
}

/** Where the page is saved, folded away: most people never need it. */
export function NewPagePath({ path, onChange, disabled }: { path: string; onChange: (path: string) => void; disabled?: boolean }) {
  return (
    <details style={{ marginTop: 6, fontSize: 12, color: MUTED }}>
      <summary style={{ cursor: 'pointer' }}>Advanced</summary>
      <label style={{ display: 'block', marginTop: 4 }}>
        Saved as
        <input value={path} disabled={disabled} onChange={(e) => onChange(e.target.value)} spellCheck={false} style={{ ...inputStyle, fontFamily: 'Menlo, Monaco, monospace' }} />
      </label>
    </details>
  );
}

export function NewPageForm({
  docPaths,
  initialTitle = '',
  topics,
  initialTopicId,
  onCreate,
  onOpen,
  onCancel,
  children,
}: {
  /** What is asked first: in the product wiki, which map. */
  children?: ReactNode;
  docPaths: ReadonlySet<string>;
  /** Typed already, in the map-wide search. */
  initialTitle?: string;
  /** The map's wiki topics; none = not asked. */
  topics: readonly WikiTopic[];
  /** The topic being viewed. */
  initialTopicId: string | null;
  onCreate: (title: string, path: string, topicId: string | null) => void;
  onOpen: (path: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  /** Picked here; undefined = the topic being viewed. */
  const [topicId, setTopicId] = useState<string | null | undefined>(undefined);
  const topic = topicId === undefined ? initialTopicId : topicId;
  /** Typed under Advanced; null = follows the title. */
  const [ownPath, setOwnPath] = useState<string | null>(null);
  const named = title.trim() !== '';
  const path = ownPath ?? (named ? suggestDocPath(title, docPaths) : '');
  const sameName = named && ownPath === null ? findDocPath(docPaths, docPathForTitle(title)) : null;
  const ready = named && !findDocPath(docPaths, path) && !newDocPathProblem(path);
  return (
    <form
      aria-label="New page"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onCreate(title, path, topic);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
      style={{ marginTop: 8, padding: 10, border: `1px solid ${HAIRLINE}`, borderRadius: 8 }}
    >
      {children}
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: INK }}>
        Title of the new page
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Our servers" autoFocus style={inputStyle} />
      </label>
      {sameName && (
        <div role="note" style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
          A page with this name already exists.{' '}
          <button type="button" onClick={() => onOpen(sameName)} style={linkStyle}>
            Open the existing page
          </button>
        </div>
      )}
      {topics.length > 0 && (path === '' || canHaveWikiTopic(path)) && (
        <div style={{ marginTop: 8 }}>
          <TopicSelect topics={topics} value={topic} onChange={setTopicId} />
        </div>
      )}
      <NewPagePath path={path} onChange={setOwnPath} />
      {named && <NewPagePathProblem path={path} docPaths={docPaths} onOpen={onOpen} />}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button type="submit" disabled={!ready} style={{ ...buttonStyle, background: ACCENT, borderColor: ACCENT, color: '#fff', opacity: ready ? 1 : 0.5 }}>
          Start writing
        </button>
        <button type="button" onClick={onCancel} style={buttonStyle}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const inputStyle: React.CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 4,
  padding: '5px 8px',
  fontSize: 12,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: '#ffffff',
  color: INK,
};

const buttonStyle: React.CSSProperties = {
  padding: '4px 10px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: '#ffffff',
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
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
