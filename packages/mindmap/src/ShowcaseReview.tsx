/**
 * The Showcase tab's Review mode, for the map's admins (ShowcaseView.tsx):
 *
 *   - Publish / unpublish the showcase.
 *   - Suggestions waiting (GET …/showcase/review): each next to what it
 *     changes — a text fix beside the paragraph it replaces, a kept dive
 *     with its body — with Approve / Edit and approve / Reject. Deciding is
 *     a person's act in this UI; there is no MCP tool for it.
 *   - Docs written from questions (Showcase 15): every "Add this to the
 *     docs" — merged on its own, waiting for a person (and why) or refused —
 *     with who asked, the PR, and Revert (opens a revert PR) on a merged one.
 *   - Readers' private dive topics, most opened first: Add to showcase.
 *   - Kept dives (Wiki 3/5): a "Go deeper" the owner kept can become a
 *     wiki page through "Add this to the docs" (Showcase 15) — offered,
 *     never done on its own.
 *   - Chapters: inline edit of title, body, example, sources, reading time,
 *     status; ↑ / ↓ for the order.
 *   - Audiences and their suggested chapter paths.
 *
 * Every write reloads the review and asks the parent to reload the
 * showcase, so what readers see is what the server holds.
 */
import { useCallback, useEffect, useState } from 'react';
import type {
  DocChange,
  ReaderAsk,
  Showcase,
  ShowcaseAudience,
  ShowcaseChapterView,
  ShowcaseReview as ReviewData,
  ShowcaseReviewItem,
} from '@mindblown/core';
import { SHOWCASE_QUICK_NOTE, quickShowcaseReplaceNote, showcaseSuggestionLabel } from '@mindblown/core';
import * as api from './api.js';
import { useMindmapStore } from './store.js';
import { Markdown } from './Markdown.js';
import { audienceIdFor, diveDocsQuestion, moveChapter, sourcesToText, textToSources } from './showcase.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const RAISED = '#ffffff';
const ACCENT = '#4f46e5';
const BAD = '#b91c1c';
const OLD_SOFT = '#fef2f2';
const NEW_SOFT = '#f0fdf4';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ShowcaseReview({
  mapId,
  showcase,
  chapters,
  nameOf,
  onChanged,
}: {
  mapId: string;
  showcase: Showcase;
  /** Every chapter, drafts included, in reading order. */
  chapters: ShowcaseChapterView[];
  nameOf: (userId: string) => string | null;
  /** Reload the showcase after a write. */
  onChanged: () => Promise<void> | void;
}) {
  const setShowcasePending = useMindmapStore((s) => s.setShowcasePending);
  const [review, setReview] = useState<ReviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Bumped after a kept dive went to the docs: "Docs written from questions" reads its list again. */
  const [docsVersion, setDocsVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      const next = await api.getShowcaseReview(mapId);
      setReview(next);
      setShowcasePending(next.pending.length);
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, [mapId, setShowcasePending]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run a write; reload both on success; the error shows at the top. */
  const act = async (write: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await write();
      await Promise.all([load(), onChanged()]);
      return true;
    } catch (err) {
      // Reload first (someone may have decided meanwhile), then say why it failed.
      await load();
      setError(message(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const published = showcase.status === 'published';

  return (
    <div style={{ maxWidth: 900 }}>
      <section style={sectionStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, fontSize: 13, color: INK }}>
            {published ? 'Published — every reader of this map sees it.' : 'Draft — only the map’s admins see it.'}
            {showcase.quick && (
              <span style={{ display: 'block', marginTop: 4, color: '#64748b', fontSize: 12 }}>
                {SHOWCASE_QUICK_NOTE}. {quickShowcaseReplaceNote(showcase, chapters)}
              </span>
            )}
          </span>
          <button
            type="button"
            disabled={busy}
            style={published ? secondaryButtonStyle : primaryButtonStyle}
            onClick={() => act(() => api.setShowcaseStatus(mapId, published ? 'draft' : 'published'))}
          >
            {published ? 'Unpublish' : 'Publish'}
          </button>
        </div>
        {error && (
          <div role="alert" style={{ color: BAD, fontSize: 12, marginTop: 8 }}>
            {error}
          </div>
        )}
      </section>

      <section style={sectionStyle} aria-label="Suggestions">
        <h2 style={h2Style}>Suggestions{review ? ` (${review.pending.length})` : ''}</h2>
        {!review && <div style={noteStyle}>Loading…</div>}
        {review && review.pending.length === 0 && <div style={noteStyle}>Nothing waits for you.</div>}
        {review?.pending.map((item) => (
          <SuggestionCard key={item.suggestion.id} item={item} nameOf={nameOf} busy={busy} act={act} mapId={mapId} />
        ))}
      </section>

      <DocChangesSection key={docsVersion} mapId={mapId} />

      <KeptDivesSection mapId={mapId} chapters={chapters} onDocsChanged={() => setDocsVersion((n) => n + 1)} />

      <section style={sectionStyle} aria-label="Readers' dive topics">
        <h2 style={h2Style}>Readers&rsquo; dive topics</h2>
        <div style={{ ...noteStyle, marginBottom: 8 }}>Topics readers asked to keep, and ones you rejected before, most opened first. Readers&rsquo; private topics stay private.</div>
        {review && review.dives.length === 0 && <div style={noteStyle}>None yet.</div>}
        {review && review.dives.length > 0 && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ color: MUTED, textAlign: 'left' }}>
                <th style={thStyle}>Topic</th>
                <th style={thStyle}>Chapter</th>
                <th style={thStyle}>By</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Opened</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {review.dives.map((d) => (
                <tr key={d.id} style={{ borderTop: `1px solid ${HAIRLINE}` }}>
                  <td style={tdStyle}>{d.title}</td>
                  <td style={{ ...tdStyle, color: MUTED }}>{d.chapterTitle}</td>
                  <td style={{ ...tdStyle, color: MUTED }}>{(d.createdBy && nameOf(d.createdBy)) || '—'}</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>{d.opens}×</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>
                    {d.state === 'suggested' ? (
                      <span style={{ color: FAINT }}>asked to keep — see above</span>
                    ) : (
                      <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => act(() => api.publishShowcaseDive(mapId, d.id))}>
                        Add to showcase
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section style={sectionStyle} aria-label="Chapters">
        <h2 style={h2Style}>Chapters</h2>
        {chapters.length === 0 && <div style={noteStyle}>No chapters yet.</div>}
        {chapters.map((c, i) => (
          <ChapterEditor
            key={c.id}
            chapter={c}
            index={i}
            last={i === chapters.length - 1}
            busy={busy}
            onSave={(patch) => act(() => api.updateShowcaseChapter(mapId, c.id, patch))}
            onMove={(dir) =>
              act(async () => {
                for (const w of moveChapter(chapters, c.id, dir)) await api.updateShowcaseChapter(mapId, w.id, { position: w.position });
              })
            }
          />
        ))}
      </section>

      <section style={sectionStyle} aria-label="Audiences">
        <h2 style={h2Style}>Audiences</h2>
        <AudienceEditor
          key={JSON.stringify(showcase.audiences)}
          audiences={showcase.audiences}
          chapters={chapters}
          busy={busy}
          onSave={(audiences) => act(() => api.setShowcaseAudiences(mapId, audiences))}
        />
      </section>
    </div>
  );
}

function SuggestionCard({
  item,
  nameOf,
  busy,
  act,
  mapId,
}: {
  item: ShowcaseReviewItem;
  nameOf: (userId: string) => string | null;
  busy: boolean;
  act: (write: () => Promise<unknown>) => Promise<boolean>;
  mapId: string;
}) {
  const { suggestion: s, dive } = item;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(s.text ?? '');
  const [title, setTitle] = useState(dive?.title ?? '');
  const [body, setBody] = useState(dive?.body ?? '');
  const who = s.suggestedBy ? nameOf(s.suggestedBy) : null;
  const decide = async (decision: 'approve' | 'reject', edits: { text?: string; title?: string; body?: string } = {}) => {
    if (await act(() => api.decideShowcaseSuggestion(mapId, s.id, { decision, ...edits }))) setEditing(false);
  };

  return (
    <article style={cardStyle} aria-label={showcaseSuggestionLabel(s, item.chapterTitle, dive?.title ?? null)}>
      <div style={{ fontSize: 13, fontWeight: 600, color: INK }}>{showcaseSuggestionLabel(s, item.chapterTitle, dive?.title ?? null)}</div>
      <div style={{ fontSize: 11.5, color: FAINT, marginTop: 2 }}>
        {who ? `from ${who} · ` : item.stale ? (item.stale.prNumber == null ? 'from the weekly check · ' : `from the re-check after PR #${item.stale.prNumber} · `) : ''}
        {new Date(s.createdAt).toLocaleDateString()}
        {dive && s.kind === 'keep-dive' ? ` · opened ${dive.opens}×` : ''}
      </div>
      {item.stale?.note && (
        <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
          {item.stale.note}
          {item.stale.files.length > 0 ? ` ${item.stale.prNumber == null ? 'Sources' : 'Changed'}: ${item.stale.files.join(', ')}.` : ''}
        </div>
      )}

      {s.kind === 'text-fix' && !editing && (
        <div className="mb-showcase-diff" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 8, marginTop: 8 }}>
          <div style={{ ...diffStyle, background: OLD_SOFT }} aria-label="Now">
            <div style={diffLabelStyle}>Now</div>
            {item.current ?? <em style={{ color: FAINT }}>That paragraph is gone.</em>}
          </div>
          <div style={{ ...diffStyle, background: NEW_SOFT }} aria-label="Proposed">
            <div style={diffLabelStyle}>Proposed</div>
            {s.text}
          </div>
        </div>
      )}
      {s.kind === 'keep-dive' && dive && !editing && (
        <div style={{ ...diffStyle, background: NEW_SOFT, marginTop: 8 }}>
          <div style={diffLabelStyle}>{dive.title}</div>
          <div className="mb-md">
            <Markdown>{dive.body}</Markdown>
          </div>
        </div>
      )}

      {editing && (
        <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
          {s.kind === 'keep-dive' ? (
            <>
              <input aria-label="Dive title" value={title} onChange={(e) => setTitle(e.target.value)} style={inputStyle} />
              <textarea aria-label="Dive body" value={body} onChange={(e) => setBody(e.target.value)} rows={8} style={inputStyle} />
            </>
          ) : (
            <>
              {item.current && <div style={{ ...diffStyle, background: OLD_SOFT }}>{item.current}</div>}
              <textarea aria-label="Text to approve" value={text} onChange={(e) => setText(e.target.value)} rows={6} style={inputStyle} />
            </>
          )}
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
        {editing ? (
          <>
            <button
              type="button"
              disabled={busy}
              style={primaryButtonStyle}
              onClick={() => decide('approve', s.kind === 'keep-dive' ? { title, body } : { text })}
            >
              Approve edited
            </button>
            <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy || (s.kind === 'text-fix' && item.current === null)} style={primaryButtonStyle} onClick={() => decide('approve')}>
              Approve
            </button>
            <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => setEditing(true)}>
              Edit and approve
            </button>
            <button type="button" disabled={busy} style={{ ...secondaryButtonStyle, color: BAD }} onClick={() => decide('reject')}>
              Reject
            </button>
          </>
        )}
      </div>
    </article>
  );
}

function ChapterEditor({
  chapter,
  index,
  last,
  busy,
  onSave,
  onMove,
}: {
  chapter: ShowcaseChapterView;
  index: number;
  last: boolean;
  busy: boolean;
  onSave: (patch: Parameters<typeof api.updateShowcaseChapter>[2]) => Promise<boolean>;
  onMove: (dir: -1 | 1) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(chapter.title);
  const [body, setBody] = useState(chapter.body);
  const [example, setExample] = useState(chapter.example ?? '');
  const [sources, setSources] = useState(sourcesToText(chapter.sources));
  const [minutes, setMinutes] = useState(String(chapter.readingMinutes));
  const [status, setStatus] = useState(chapter.status);

  const startEdit = () => {
    setTitle(chapter.title);
    setBody(chapter.body);
    setExample(chapter.example ?? '');
    setSources(sourcesToText(chapter.sources));
    setMinutes(String(chapter.readingMinutes));
    setStatus(chapter.status);
    setOpen(true);
  };

  const save = async () => {
    const ok = await onSave({
      title,
      body,
      example: example.trim() ? example : null,
      sources: textToSources(sources),
      readingMinutes: Number(minutes) || 0,
      status,
    });
    if (ok) setOpen(false);
  };

  return (
    <div style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ flex: 1, fontSize: 13, color: INK }}>
          {index + 1}. {chapter.title}
          {chapter.status === 'draft' && <span style={{ color: FAINT }}> (draft)</span>}
        </span>
        <button type="button" aria-label={`Move ${chapter.title} up`} disabled={busy || index === 0} style={iconButtonStyle} onClick={() => onMove(-1)}>
          ↑
        </button>
        <button type="button" aria-label={`Move ${chapter.title} down`} disabled={busy || last} style={iconButtonStyle} onClick={() => onMove(1)}>
          ↓
        </button>
        {!open && (
          <button type="button" aria-label={`Edit ${chapter.title}`} style={secondaryButtonStyle} onClick={startEdit}>
            Edit
          </button>
        )}
      </div>
      {open && (
        <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
          <label style={labelStyle}>
            Title
            <input aria-label="Chapter title" value={title} onChange={(e) => setTitle(e.target.value)} style={inputStyle} />
          </label>
          <label style={labelStyle}>
            Body (markdown)
            <textarea aria-label="Chapter body" value={body} onChange={(e) => setBody(e.target.value)} rows={10} style={inputStyle} />
          </label>
          <label style={labelStyle}>
            Example from the code
            <textarea aria-label="Chapter example" value={example} onChange={(e) => setExample(e.target.value)} rows={4} style={inputStyle} />
          </label>
          <label style={labelStyle}>
            Where this lives — one per line: <code>path</code>, <code>path § section</code> or <code>path (test: name)</code>
            <textarea aria-label="Chapter sources" value={sources} onChange={(e) => setSources(e.target.value)} rows={3} style={inputStyle} />
          </label>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ ...labelStyle, flexDirection: 'row', alignItems: 'center' }}>
              Reading minutes
              <input
                aria-label="Reading minutes"
                type="number"
                min={0}
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
                style={{ ...inputStyle, width: 70 }}
              />
            </label>
            <label style={{ ...labelStyle, flexDirection: 'row', alignItems: 'center' }}>
              Status
              <select aria-label="Chapter status" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} style={inputStyle}>
                <option value="published">published</option>
                <option value="draft">draft (admins only)</option>
              </select>
            </label>
            <span style={{ flex: 1 }} />
            <button type="button" disabled={busy || !title.trim()} style={primaryButtonStyle} onClick={save}>
              Save chapter
            </button>
            <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function AudienceEditor({
  audiences,
  chapters,
  busy,
  onSave,
}: {
  audiences: ShowcaseAudience[];
  chapters: ShowcaseChapterView[];
  busy: boolean;
  onSave: (audiences: ShowcaseAudience[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<ShowcaseAudience[]>(audiences);
  const [newLabel, setNewLabel] = useState('');
  const dirty = JSON.stringify(draft) !== JSON.stringify(audiences);

  const update = (id: string, change: (a: ShowcaseAudience) => ShowcaseAudience) =>
    setDraft((list) => list.map((a) => (a.id === id ? change(a) : a)));

  const togglePosition = (a: ShowcaseAudience, position: number) => {
    const has = a.suggestedPath.includes(position);
    const path = has ? a.suggestedPath.filter((p) => p !== position) : [...a.suggestedPath, position].sort((x, y) => x - y);
    update(a.id, (x) => ({ ...x, suggestedPath: path }));
  };

  const add = () => {
    const label = newLabel.trim();
    if (!label) return;
    setDraft((list) => [...list, { id: audienceIdFor(label, new Set(list.map((a) => a.id))), label, suggestedPath: [] }]);
    setNewLabel('');
  };

  return (
    <div>
      {draft.length === 0 && <div style={noteStyle}>No audiences: every reader gets the chapters in order.</div>}
      {draft.map((a) => (
        <div key={a.id} style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0' }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              aria-label={`Audience ${a.id} label`}
              value={a.label}
              onChange={(e) => update(a.id, (x) => ({ ...x, label: e.target.value }))}
              style={{ ...inputStyle, flex: 1 }}
            />
            <button
              type="button"
              aria-label={`Remove audience ${a.label}`}
              style={iconButtonStyle}
              onClick={() => setDraft((list) => list.filter((x) => x.id !== a.id))}
            >
              ×
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 12px', marginTop: 6, fontSize: 12, color: MUTED }}>
            <span>Suggested path:</span>
            {chapters.map((c, i) => (
              <label key={c.id} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  aria-label={`${a.label}: ${c.title}`}
                  checked={a.suggestedPath.includes(c.position)}
                  onChange={() => togglePosition(a, c.position)}
                />
                {i + 1}. {c.title}
              </label>
            ))}
          </div>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
        <input
          aria-label="New audience"
          placeholder="New audience, e.g. Product manager"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          style={{ ...inputStyle, flex: 1, minWidth: 180 }}
        />
        <button type="button" style={secondaryButtonStyle} disabled={!newLabel.trim()} onClick={add}>
          Add
        </button>
        <button
          type="button"
          style={primaryButtonStyle}
          disabled={busy || !dirty || draft.some((a) => !a.label.trim())}
          onClick={() => void onSave(draft.map((a) => ({ ...a, label: a.label.trim() })))}
        >
          Save audiences
        </button>
      </div>
    </div>
  );
}

// ── Styles ───────────────────────────────────────────────────────

const sectionStyle: React.CSSProperties = {
  background: RAISED,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
  padding: '12px 14px',
  marginBottom: 14,
};
const h2Style: React.CSSProperties = { fontSize: 14, fontWeight: 700, color: INK, margin: '0 0 8px' };
const noteStyle: React.CSSProperties = { fontSize: 12, color: MUTED };
const cardStyle: React.CSSProperties = { borderTop: `1px solid ${HAIRLINE}`, padding: '10px 0' };
const diffStyle: React.CSSProperties = {
  fontSize: 12.5,
  lineHeight: 1.6,
  color: INK,
  padding: '8px 10px',
  borderRadius: 6,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
};
const diffLabelStyle: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: MUTED, marginBottom: 4 };
const thStyle: React.CSSProperties = { padding: '4px 6px', fontWeight: 600 };
const tdStyle: React.CSSProperties = { padding: '6px', verticalAlign: 'middle' };
const labelStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, color: MUTED };
const inputStyle: React.CSSProperties = {
  padding: '5px 7px',
  fontSize: 12.5,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  fontFamily: 'inherit',
  boxSizing: 'border-box',
};
const secondaryButtonStyle: React.CSSProperties = {
  padding: '5px 11px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
const primaryButtonStyle: React.CSSProperties = { ...secondaryButtonStyle, border: `1px solid ${ACCENT}`, background: ACCENT, color: '#fff' };
const iconButtonStyle: React.CSSProperties = { ...secondaryButtonStyle, padding: '3px 8px' };

/**
 * Kept dives (Wiki 3/5): the "Go deeper" sections the owner approved, each
 * with "Add this to the docs" — the Showcase 15 path writes a docs/ section
 * on its topic from the code, checks it, and merges it on its own when every
 * guard holds (else a PR waits). The owner's act, one dive at a time.
 */
function KeptDivesSection({
  mapId,
  chapters,
  onDocsChanged,
}: {
  mapId: string;
  chapters: ShowcaseChapterView[];
  onDocsChanged: () => void;
}) {
  const kept = chapters.flatMap((c) => c.dives.filter((d) => d.state === 'published').map((d) => ({ dive: d, chapter: c })));
  const [state, setState] = useState<Record<string, { sending: true } | { change: DocChange } | { error: string }>>({});
  if (kept.length === 0) return null;

  const add = async (diveId: string, question: string) => {
    setState((s) => ({ ...s, [diveId]: { sending: true } }));
    try {
      const change = await api.addAnswerToDocs(mapId, question);
      setState((s) => ({ ...s, [diveId]: { change } }));
      onDocsChanged();
    } catch (err) {
      setState((s) => ({ ...s, [diveId]: { error: message(err) } }));
    }
  };

  return (
    <section style={sectionStyle} aria-label="Kept dives">
      <h2 style={h2Style}>Kept dives ({kept.length})</h2>
      <div style={{ ...noteStyle, marginBottom: 8 }}>
        The &ldquo;Go deeper&rdquo; sections you kept. One worth a page of its own can go to the wiki: written from the code, checked, and merged on its own when every guard holds.
      </div>
      {kept.map(({ dive, chapter }) => {
        const st = state[dive.id];
        return (
          <div key={dive.id} style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0', fontSize: 12.5, color: INK }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 200 }}>
                <strong>{dive.title}</strong>
                <span style={{ color: MUTED }}> · {chapter.title}</span>
              </span>
              {(!st || 'error' in st) && (
                <button
                  type="button"
                  style={secondaryButtonStyle}
                  onClick={() => void add(dive.id, diveDocsQuestion(dive.title, chapter.title))}
                  aria-label={`Add “${dive.title}” to the docs`}
                >
                  Add this to the docs
                </button>
              )}
            </div>
            {st && 'sending' in st && (
              <div role="status" style={{ color: MUTED, fontSize: 12, marginTop: 2 }}>
                Writing it from the code and checking it against the code — this takes a minute…
              </div>
            )}
            {st && 'change' in st && (
              <div role="status" style={{ color: MUTED, fontSize: 12, marginTop: 2 }}>
                {st.change.created ? st.change.path : `“${st.change.heading}” in ${st.change.path}`} · {DOC_STATUS[st.change.status]}
                {st.change.pr && (
                  <>
                    {' · '}
                    <a href={st.change.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT }}>
                      PR #{st.change.pr.number}
                    </a>
                  </>
                )}
              </div>
            )}
            {st && 'error' in st && (
              <div role="alert" style={{ color: BAD, fontSize: 12, marginTop: 2 }}>
                {st.error}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

const DOC_STATUS: Record<DocChange['status'], string> = {
  merged: 'Merged on its own',
  merging: 'Merging when the checks finish',
  waiting: 'Waits for a person',
  refused: 'Refused — no PR',
  closed: 'Closed without merging',
};

/**
 * "Docs written from questions" (Showcase 15): every "Add this to the docs"
 * and docs-fill page — merged on its own, waiting for a person (and why) or
 * refused — with who asked, the PR, and Revert (opens a revert PR) on a
 * merged one. For the map's admins: in the showcase review and in the Wiki
 * tab (Wiki 2/5). The server holds the list and the revert to admins.
 */
export function DocChangesSection({ mapId }: { mapId: string }) {
  const [docChanges, setDocChanges] = useState<DocChange[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDocChanges(await api.listDocChanges(mapId));
    } catch {
      setDocChanges([]);
    }
  }, [mapId]);

  useEffect(() => {
    void load();
  }, [load]);

  const revert = async (id: string, reason: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.revertDocChange(mapId, id, reason);
    } catch (err) {
      setError(message(err));
    } finally {
      await load();
      setBusy(false);
    }
  };

  return (
    <section style={sectionStyle} aria-label="Docs written from questions">
      <h2 style={h2Style}>Docs written from questions{docChanges ? ` (${docChanges.length})` : ''}</h2>
      <div style={{ ...noteStyle, marginBottom: 8 }}>
        Readers&rsquo; &ldquo;Add this to the docs&rdquo; and the pages of the docs fill: written from the code, checked a second time, and merged on their own when every guard held.
      </div>
      {error && (
        <div role="alert" style={{ color: BAD, fontSize: 12, marginBottom: 8 }}>
          {error}
        </div>
      )}
      {!docChanges && <div style={noteStyle}>Loading…</div>}
      {docChanges && docChanges.length === 0 && <div style={noteStyle}>None yet.</div>}
      {docChanges?.map((c) => (
        <DocChangeRow key={c.id} change={c} busy={busy} onRevert={(reason) => void revert(c.id, reason)} />
      ))}
    </section>
  );
}

const ASK_OUTCOME: Record<ReaderAsk['outcome'], string> = {
  answered: 'answered',
  covered: 'answered from the docs',
  unanswered: "couldn't answer",
  step_limit: 'ran out of lookups',
  error: 'failed',
  stopped: 'stopped',
};

/**
 * "Readers' questions" (#811): every "Ask about this project" on the map —
 * the question, how it ended, how long it took, the tools it used, and
 * whether its answer went into the wiki (#814). For the map's admins, next
 * to "Docs written from questions"; the server lists only the person's own
 * to anyone else.
 */
export function ReaderAsksSection({ mapId }: { mapId: string }) {
  const [asks, setAsks] = useState<ReaderAsk[] | null>(null);
  useEffect(() => {
    let live = true;
    api
      .listReaderAsks(mapId)
      .then((a) => live && setAsks(a))
      .catch(() => live && setAsks([]));
    return () => {
      live = false;
    };
  }, [mapId]);
  return (
    <section style={sectionStyle} aria-label="Readers' questions">
      <h2 style={h2Style}>Readers&rsquo; questions{asks ? ` (${asks.length})` : ''}</h2>
      <div style={{ ...noteStyle, marginBottom: 8 }}>What readers asked on the wiki and how it went. Only you (as an admin) and each asker see these.</div>
      {!asks && <div style={noteStyle}>Loading…</div>}
      {asks && asks.length === 0 && <div style={noteStyle}>None yet.</div>}
      {asks?.map((a) => (
        <details key={a.id} style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0', fontSize: 12.5, color: INK }}>
          <summary style={{ cursor: 'pointer' }}>
            <strong>{a.question.length > 140 ? `${a.question.slice(0, 140)}…` : a.question}</strong>
            <span style={{ color: a.outcome === 'answered' || a.outcome === 'covered' ? MUTED : BAD }}>
              {' '}
              · {ASK_OUTCOME[a.outcome]}
            </span>
            <span style={{ color: MUTED }}>
              {' '}
              · {a.userName ?? 'someone'} · {new Date(a.createdAt).toLocaleString()} · {Math.round(a.durationMs / 1000)} s, {a.steps} step(s)
              {a.docs ? ` · wiki: ${a.docs}${a.docsNote ? ` (${a.docsNote})` : ''}` : ''}
              {a.rating === 'up' ? ' · 👍' : a.rating === 'down' ? ` · 👎${a.ratingNote ? ` “${a.ratingNote}”` : ''}` : ''}
            </span>
          </summary>
          <div style={{ margin: '6px 0 0 14px', color: MUTED, fontSize: 12 }}>
            {a.page && <div>Asked on {a.page}</div>}
            {a.toolCalls.length > 0 && <div>Looked at: {a.toolCalls.map((t) => (typeof t.args.path === 'string' ? `${t.name} ${t.args.path}` : typeof t.args.query === 'string' ? `${t.name} “${t.args.query}”` : t.name)).join(' · ')}</div>}
            {a.error && <div style={{ color: BAD }}>Error: {a.error}</div>}
            {a.provider && <div>Model: {a.provider}{a.model ? ` / ${a.model}` : ''}</div>}
            <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', color: INK, margin: '6px 0 0' }}>{a.answer.trim() || '(no answer)'}</pre>
          </div>
        </details>
      ))}
    </section>
  );
}

function DocChangeRow({ change: c, busy, onRevert }: { change: DocChange; busy: boolean; onRevert: (reason: string) => void }) {
  // Revert asks why first (optional): the reason is listed on the wiki's Decisions page (Onboarding 4/6).
  const [why, setWhy] = useState<string | null>(null);
  return (
    <div style={{ borderTop: `1px solid ${HAIRLINE}`, padding: '8px 0', fontSize: 12.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ flex: 1, minWidth: 200 }}>
          <strong>{c.source === 'wrong' ? `A paragraph fixed in ${c.path}` : c.created ? `${c.path} (new)` : `“${c.heading}” in ${c.path}`}</strong>
          <span style={{ color: MUTED }}>
            {' '}
            · {DOC_STATUS[c.status]}
            {c.source === 'fill' ? ' · docs fill' : c.askedByName ? ` · ${c.source === 'wrong' ? 'marked wrong' : c.source === 'proposal' ? 'after a suggestion' : 'asked'} by ${c.askedByName}` : ''} · {new Date(c.createdAt).toLocaleDateString()}
          </span>
        </span>
        {c.pr && (
          <a href={c.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, fontSize: 12 }}>
            PR #{c.pr.number}
          </a>
        )}
        {c.status === 'merged' &&
          (c.revertPr ? (
            <a href={c.revertPr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, fontSize: 12 }}>
              Revert PR #{c.revertPr.number}
            </a>
          ) : (
            why === null && (
              <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => setWhy('')} aria-label={`Revert ${c.path}`}>
                Revert
              </button>
            )
          ))}
      </div>
      {c.status === 'merged' && !c.revertPr && why !== null && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
          <input
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            placeholder="Why? Shown on the wiki's Decisions page (optional)"
            aria-label={`Why revert ${c.path}`}
            maxLength={2000}
            disabled={busy}
            style={{ flex: 1, minWidth: 220, padding: '4px 8px', fontSize: 12.5, border: `1px solid ${HAIRLINE}`, borderRadius: 6 }}
          />
          <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => onRevert(why)}>
            Open the revert PR
          </button>
          <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => setWhy(null)}>
            Cancel
          </button>
        </div>
      )}
      <div style={{ color: FAINT, fontSize: 12, marginTop: 2 }}>{c.source === 'fill' ? `Reference page: ${c.topic}` : c.source === 'wrong' ? `“This is wrong”: ${c.topic}` : c.source === 'proposal' ? `Proposal shipped: ${c.topic}` : `Asked: ${c.topic}`}</div>
      {c.reasons.length > 0 && (
        <ul style={{ margin: '4px 0 0 16px', padding: 0, color: MUTED, fontSize: 12 }}>
          {c.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
