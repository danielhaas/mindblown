/**
 * Wiki topics in the Wiki tab, for people who can edit the map (the server
 * asks too): the "Edit topics" pane — add, rename, reorder, delete, and the
 * first pages of a topic — and
 * "Suggest topics", where the map's AI proposes a topic per page and a
 * person reviews all of it at once. The review also shows the "Start here"
 * pages of "Propose a structure" (WikiSetupCard), and pages that would leave
 * the topic they have (the structure check): before and after, and why. Nothing in the sidebar
 * moves before "Approve". `TopicSelect` is the picker on a page and on a new page.
 *
 * The topics and the pages come from the caller's list; every change goes to
 * the server (`store`: the map's topics, or a product's) and `onChanged`
 * reads that list again.
 */
import { useEffect, useRef, useState } from 'react';
import { cleanWikiTopicName, parseProductPageKey, wikiTopicKey, wikiTopicSharingText, WIKI_FIRST_PAGES_MAX, WIKI_START_TOPICS, WIKI_TOPIC_NAME_MAX, WIKI_UNSORTED, type WikiPageLink, type WikiTopic, type WikiTopicSuggestion } from '@mindblown/core';
import * as api from './api.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';
const WARN = '#b45309';

const pagesText = (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function TopicSelect({
  topics,
  value,
  onChange,
  disabled,
  label = 'Topic',
}: {
  topics: readonly WikiTopic[];
  value: string | null;
  onChange: (topicId: string | null) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <label style={{ fontSize: 12, color: MUTED, whiteSpace: 'nowrap' }}>
      {label}{' '}
      <select value={topics.some((t) => t.id === value) ? value! : ''} disabled={disabled} onChange={(e) => onChange(e.target.value || null)} style={selectStyle}>
        <option value="">{WIKI_UNSORTED}</option>
        {topics.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The suggestion as the person changes it: a topic keeps its proposed name as `key` while it is renamed. */
interface Review {
  id: string;
  topics: Array<{ key: string; name: string }>;
  /** Path → the topic's key; null = leave it as it is: unsorted, or in the topic it has. */
  pages: Map<string, string | null>;
  /** The "Start here" pages that are ticked. */
  pins: Set<string>;
}

const reviewOf = (s: WikiTopicSuggestion): Review => ({
  id: s.id,
  topics: s.topics.map((name) => ({ key: name, name })),
  pages: new Map(s.pages.map((p) => [p.path, p.topic])),
  pins: new Set(s.startHere.map((p) => p.path)),
});

/** Where the pane reads and writes. */
export interface TopicStore {
  add(names: string[]): Promise<unknown>;
  update(topicId: string, patch: api.WikiTopicPatch): Promise<unknown>;
  remove(topicId: string): Promise<unknown>;
  /** The pages that come first in the topic, in order, by `path`. */
  setFirst(topicId: string, paths: string[]): Promise<unknown>;
  suggest(): Promise<WikiTopicSuggestion | null>;
  suggestion(): Promise<WikiTopicSuggestion | null>;
  /** `startHere`: the paths to pin; a product-wide suggestion has none. */
  approve(id: string, reviewed: Pick<WikiTopicSuggestion, 'topics' | 'pages'> & { startHere: string[] }): Promise<unknown>;
  drop(id: string): Promise<void>;
}

/** The topics of a map: its own, or its product's when the maps share one list. */
export const mapTopicStore = (mapId: string): TopicStore => ({
  add: (names) => api.addWikiTopics(mapId, names),
  update: (id, patch) => api.updateWikiTopic(mapId, id, patch),
  remove: (id) => api.deleteWikiTopic(mapId, id),
  setFirst: (id, paths) => api.setWikiFirstPages(mapId, id, paths),
  suggest: () => api.suggestWikiTopics(mapId),
  suggestion: () => api.getWikiTopicSuggestion(mapId),
  approve: (id, reviewed) => api.approveWikiTopicSuggestion(mapId, id, reviewed),
  drop: (id) => api.dropWikiTopicSuggestion(mapId, id),
});

/** The one list of all maps of a product; a page's path is its key (core productPageKey). */
export const productTopicStore = (productId: string): TopicStore => ({
  add: (names) => api.addProductWikiTopics(productId, names),
  update: (id, patch) => api.updateProductWikiTopic(productId, id, patch),
  remove: (id) => api.deleteProductWikiTopic(productId, id),
  setFirst: (id, paths) => api.setProductFirstPages(productId, id, paths.map((key) => parseProductPageKey(key)!)),
  suggest: () => api.suggestProductWikiTopics(productId),
  suggestion: () => api.getProductWikiTopicSuggestion(productId),
  approve: (id, { topics, pages }) => api.approveProductWikiTopicSuggestion(productId, id, { topics, pages }),
  drop: (id) => api.dropProductWikiTopicSuggestion(productId, id),
});

export function WikiTopicsPane({
  store,
  shared,
  topics,
  pageCount,
  pagesOf,
  canPick = () => true,
  pageTitle,
  canSuggest,
  onChanged,
  onPinned,
}: {
  /** The same object from render to render: a new one reads the suggestion again. */
  store: TopicStore;
  /** On a map: the list is the product's. Only its owner changes it; the map's editors sort pages into it. */
  shared?: { productName: string; canEdit: boolean };
  topics: readonly WikiTopic[];
  /** How many pages a topic has. */
  pageCount: (topicId: string) => number;
  /** Its pages as the sidebar lists them. */
  pagesOf: (topicId: string) => WikiPageLink[];
  /** Whether this person may make the page a first one: in a product, not those of maps they can only view. */
  canPick?: (path: string) => boolean;
  pageTitle: (path: string) => string;
  /** The map's AI policy lets a model answer. */
  canSuggest: boolean;
  onChanged: () => Promise<void> | void;
  /** Pages were pinned under "Start here". */
  onPinned?: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [suggestion, setSuggestion] = useState<WikiTopicSuggestion | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const reviewRef = useRef<HTMLElement>(null);

  /** Another suggestion starts a new review; the same one keeps what the person changed. */
  const show = (s: WikiTopicSuggestion | null) => {
    setSuggestion(s);
    setReview((cur) => (s === null ? null : cur?.id === s.id ? cur : reviewOf(s)));
  };

  useEffect(() => {
    let live = true;
    const load = () =>
      void store.suggestion().then(
        (s) => live && show(s),
        () => {
          // Not readable right now: the topic list still works.
        },
      );
    load();
    // Every change comes with this push: another editor's, and a suggestion whose request was cut off meanwhile.
    window.addEventListener('ws:docs', load);
    return () => {
      live = false;
      window.removeEventListener('ws:docs', load);
    };
  }, [store]);

  const run = async (change: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await change();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      // After a refusal too: someone else's change may be the reason.
      await onChanged();
      setBusy(false);
    }
  };

  const suggest = async () => {
    setAsking(true);
    await run(async () => show(await store.suggest()));
    setAsking(false);
    // It is above the button.
    reviewRef.current?.scrollIntoView?.({ block: 'start' });
  };

  const canEditList = shared?.canEdit ?? true;
  const own = new Set(topics.map((t) => wikiTopicKey(t.name)));
  const reviewRows = suggestion && review ? suggestion.pages.filter((p) => review.pages.has(p.path)) : [];
  const startHere = suggestion?.startHere ?? [];
  const moves = reviewRows.some((p) => p.from);
  /** What the topics of the list become: pages now and after "Approve", those that change only. */
  const changes = !moves || !review ? [] : review.topics.flatMap((t) => {
    const id = topics.find((x) => wikiTopicKey(x.name) === wikiTopicKey(t.key))?.id;
    const before = id === undefined ? 0 : pageCount(id);
    const comes = reviewRows.filter((p) => review.pages.get(p.path) === t.key).length;
    const goes = id === undefined ? 0 : reviewRows.filter((p) => p.from?.topicId === id && review.pages.get(p.path)).length;
    return comes + goes === 0 ? [] : [{ key: t.key, name: t.name, isNew: id === undefined, before, after: before + comes - goes }];
  });
  const names = review?.topics.map((t) => wikiTopicKey(t.name)) ?? [];
  const namesOk = names.every(Boolean) && new Set(names).size === names.length;

  const approve = () => {
    if (!review) return;
    const nameOf = new Map(review.topics.map((t) => [t.key, cleanWikiTopicName(t.name)]));
    void run(async () => {
      await store.approve(review.id, {
        topics: [...nameOf.values()],
        pages: reviewRows.map(({ path }) => {
          const key = review.pages.get(path);
          return { path, topic: key ? nameOf.get(key)! : null };
        }),
        startHere: startHere.map((p) => p.path).filter((path) => review.pins.has(path)),
      });
      show(null);
      if (review.pins.size > 0) await onPinned?.();
    });
  };

  return (
    <section aria-label="Edit topics" style={{ maxWidth: 760 }}>
      {error && (
        <div role="alert" style={{ color: DANGER, fontSize: 13, margin: '6px 0' }}>
          {error}
        </div>
      )}

      {review && (reviewRows.length > 0 || startHere.length > 0) && (
        <section
          ref={reviewRef}
          aria-label={startHere.length > 0 ? 'Proposed structure' : 'Suggested topics'}
          style={{ margin: '0 0 24px', padding: '14px 16px', border: `1px solid ${HAIRLINE}`, borderRadius: 10 }}
        >
          <h2 style={{ fontSize: 18, color: INK, margin: '0 0 4px' }}>{startHere.length > 0 ? 'Proposed structure to review' : 'Suggested topics to review'}</h2>
          <p style={{ fontSize: 13, color: MUTED, margin: '0 0 12px' }}>The AI proposes this. Change what you like; nothing changes in the wiki until you approve.</p>
          {suggestion?.reason && <p style={{ fontSize: 13, color: INK, margin: '0 0 12px', overflowWrap: 'anywhere' }}>Why: {suggestion.reason}</p>}
          {changes.length > 0 && (
            <ul aria-label="Topics before and after" style={{ margin: '0 0 12px', paddingLeft: 18, fontSize: 13, color: INK }}>
              {changes.map((c) => (
                <li key={c.key}>{c.isNew ? `${c.name} (new): ${pagesText(c.after)}` : `${c.name}: ${pagesText(c.before)} now, ${c.after} after`}</li>
              ))}
            </ul>
          )}
          {startHere.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <h3 style={headingStyle}>Start here</h3>
              <ul aria-label="Proposed Start here pages" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {startHere.map(({ path, reason, readerHidden }) => (
                  <li key={path} style={{ padding: '6px 0', borderBottom: `1px solid ${HAIRLINE}`, fontSize: 13, color: INK }}>
                    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={review.pins.has(path)}
                        disabled={busy}
                        onChange={(e) => {
                          const pins = new Set(review.pins);
                          if (e.target.checked) pins.add(path);
                          else pins.delete(path);
                          setReview({ ...review, pins });
                        }}
                      />
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }} title={path}>
                        <strong style={{ fontWeight: 600 }}>{pageTitle(path)}</strong>
                        {reason && <span style={{ display: 'block', color: MUTED }}>{reason}</span>}
                        {readerHidden && <span style={{ display: 'block', fontSize: 12, color: WARN }}>People who can only view the map don't see this page: {readerHidden}.</span>}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {reviewRows.length > 0 && (
            <>
              <h3 style={headingStyle}>Topics</h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                {review.topics.map((t) =>
                  own.has(wikiTopicKey(t.key)) ? (
                    <span key={t.key} style={{ ...inputStyle, background: '#f8fafc' }}>
                      {t.name}
                    </span>
                  ) : (
                    <span key={t.key} style={{ display: 'inline-flex', gap: 4 }}>
                      <input
                        value={t.name}
                        maxLength={WIKI_TOPIC_NAME_MAX}
                        disabled={busy}
                        aria-label={`New topic ${t.key}`}
                        onChange={(e) => setReview({ ...review, topics: review.topics.map((x) => (x.key === t.key ? { ...x, name: e.target.value } : x)) })}
                        style={{ ...inputStyle, width: 150 }}
                      />
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Leave out ${t.key}`}
                        title="Leave this topic out; its pages stay where they are"
                        onClick={() =>
                          setReview({
                            ...review,
                            topics: review.topics.filter((x) => x.key !== t.key),
                            pages: new Map([...review.pages].map(([path, key]) => [path, key === t.key ? null : key])),
                          })
                        }
                        style={buttonStyle}
                      >
                        ×
                      </button>
                    </span>
                  ),
                )}
              </div>
              <ul aria-label="Suggested topic per page" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {reviewRows.map(({ path, from }) => (
                  <li key={path} style={rowStyle}>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }} title={path}>
                      {pageTitle(path)}
                      {from && (
                        <span style={{ display: 'block', fontSize: 12, color: MUTED }}>
                          Now in {from.name ?? 'another topic'}
                          {from.byPerson && <span style={{ color: WARN }}> · put there by a person</span>}
                        </span>
                      )}
                    </span>
                    {from && <span aria-hidden="true">→</span>}
                    <select
                      aria-label={`Topic of ${pageTitle(path)}`}
                      value={review.pages.get(path) ?? ''}
                      disabled={busy}
                      onChange={(e) => setReview({ ...review, pages: new Map(review.pages).set(path, e.target.value || null) })}
                      style={selectStyle}
                    >
                      <option value="">{from ? `Stays in ${from.name ?? 'its topic'}` : WIKI_UNSORTED}</option>
                      {review.topics.filter((t) => !from?.name || wikiTopicKey(t.key) !== wikiTopicKey(from.name)).map((t) => (
                        <option key={t.key} value={t.key}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>
            </>
          )}
          {!namesOk && (
            <div role="alert" style={{ color: DANGER, fontSize: 12, marginTop: 8 }}>
              Every topic needs a name of its own.
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button type="button" disabled={busy || !namesOk || (reviewRows.length === 0 && review.pins.size === 0)} onClick={approve} style={primaryStyle}>
              Approve
            </button>
            <button type="button" disabled={busy} onClick={() => void run(() => store.drop(review.id).then(() => show(null)))} style={buttonStyle}>
              Drop the suggestion
            </button>
          </div>
        </section>
      )}

      <h2 style={{ fontSize: 18, margin: '0 0 4px', color: INK }}>Topics</h2>
      <p style={{ fontSize: 13, color: MUTED, margin: '0 0 12px' }}>
        The pages in the sidebar are grouped by these topics, in this order. A page has one topic or none: open the page to change it. Up to {WIKI_FIRST_PAGES_MAX} first pages lead a topic, on the start page and in the sidebar; the others follow by title. No file in the repository is moved.
      </p>
      {shared && (
        <p role="note" style={{ fontSize: 13, color: INK, margin: '0 0 12px' }}>
          All maps of {shared.productName} share this list; the page counts are this map's.{' '}
          {shared.canEdit ? 'A change here shows on every one of them.' : "Only the product's owner can change it. You see the topics that are for the whole product or have a page you may see, and can sort this map's pages into them."}
        </p>
      )}
      {topics.some((t) => t.sharing && !t.sharing.forProduct) && (
        <p style={{ fontSize: 13, color: INK, margin: '0 0 12px' }}>
          A topic that came from a map is not for the whole product until you tick it. Before that, others see its name only when they may see a page in it, and an AI gets it only when every map it came from allows that AI.
        </p>
      )}

      {topics.length > 0 && (
        <ul aria-label="Topics" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {topics.map((t, i) => (
            <li key={t.id} style={{ ...rowStyle, flexWrap: 'wrap' }}>
              <TopicName key={t.name} name={t.name} disabled={busy || !canEditList} onRename={(name) => void run(() => store.update(t.id, { name }))} />
              <span style={{ fontSize: 12, color: MUTED, minWidth: 60 }}>
                {pagesText(pageCount(t.id))}
              </span>
              {canEditList && (
                <>
                  <button type="button" aria-label={`Move ${t.name} up`} disabled={busy || i === 0} onClick={() => void run(() => store.update(t.id, { position: i }))} style={buttonStyle}>
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${t.name} down`}
                    disabled={busy || i === topics.length - 1}
                    onClick={() => void run(() => store.update(t.id, { position: i + 2 }))}
                    style={buttonStyle}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${t.name}`}
                    disabled={busy}
                    onClick={() => {
                      // Shared: pages of other maps may be in it, which this map's count doesn't say.
                      if ((shared || pageCount(t.id) > 0) && !window.confirm(`Delete the topic "${t.name}"? Its pages stay and move to "${WIKI_UNSORTED}".`)) return;
                      void run(() => store.remove(t.id));
                    }}
                    style={buttonStyle}
                  >
                    Delete
                  </button>
                </>
              )}
              {canEditList && t.sharing && (
                <div style={{ flexBasis: '100%', fontSize: 12, color: MUTED }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: INK, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      aria-label={`${t.name} is for the whole product`}
                      checked={t.sharing.forProduct}
                      disabled={busy}
                      onChange={(e) => {
                        const forProduct = e.target.checked;
                        void run(() => store.update(t.id, { forProduct }));
                      }}
                    />
                    For the whole product
                  </label>
                  {!t.sharing.forProduct && <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{wikiTopicSharingText(t.sharing)}</span>}
                </div>
              )}
              <FirstPages topic={t.name} pages={pagesOf(t.id)} canPick={canPick} disabled={busy} onChange={(paths) => void run(() => store.setFirst(t.id, paths))} />
            </li>
          ))}
        </ul>
      )}

      {canEditList && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const name = cleanWikiTopicName(newName);
            if (name) void run(() => store.add([name])).then((ok) => ok && setNewName(''));
          }}
          style={{ display: 'flex', gap: 8, marginTop: 10 }}
        >
          <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={WIKI_TOPIC_NAME_MAX} placeholder="New topic" aria-label="Name of the new topic" style={{ ...inputStyle, flex: 1 }} />
          <button type="submit" disabled={busy || !newName.trim()} style={buttonStyle}>
            Add topic
          </button>
        </form>
      )}

      {canEditList && topics.length === 0 && !review && (
        <button type="button" disabled={busy} onClick={() => void run(() => store.add([...WIKI_START_TOPICS]))} style={{ ...buttonStyle, marginTop: 10 }}>
          Start with {WIKI_START_TOPICS.join(', ')}
        </button>
      )}

      <div style={{ marginTop: 20, paddingTop: 14, borderTop: `1px solid ${HAIRLINE}` }}>
        {canSuggest ? (
          <>
            <button type="button" disabled={busy} onClick={() => void suggest()} style={primaryStyle}>
              {asking ? 'Reading the pages…' : 'Suggest topics'}
            </button>
            <p style={{ fontSize: 12, color: MUTED, margin: '6px 0 0' }}>
              The AI reads the title and start of every page without a topic and proposes one. You review it first; nothing changes until you approve.
            </p>
          </>
        ) : (
          <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>AI is not available here, so topics can't be suggested. Everything above works without it.</p>
        )}
      </div>

    </section>
  );
}

/** The picked first pages of one topic: add, reorder, take away. Each change is saved at once. */
function FirstPages({ topic, pages, canPick, disabled, onChange }: { topic: string; pages: readonly WikiPageLink[]; canPick: (path: string) => boolean; disabled: boolean; onChange: (paths: string[]) => void }) {
  const picked = pages.filter((p) => p.topicFirst !== undefined);
  const free = pages.filter((p) => p.topicFirst === undefined && canPick(p.path));
  if (!pages.some((p) => canPick(p.path))) return null;
  const paths = picked.map((p) => p.path);
  const nameOf = (p: WikiPageLink) => (p.label ? `${p.title} (${p.label})` : p.title);
  const swapped = (i: number) => paths.map((path, n) => (n === i ? paths[i + 1] : n === i + 1 ? paths[i] : path));
  /** Two pages of maps this person can't edit keep their order. */
  const canSwap = (i: number) => i >= 0 && i + 1 < paths.length && (canPick(paths[i]) || canPick(paths[i + 1]));
  return (
    <details style={{ flexBasis: '100%', fontSize: 12, color: MUTED }}>
      <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}>First pages: {picked.length > 0 ? picked.map(nameOf).join(', ') : 'none picked, all by title'}</summary>
      {picked.length > 0 && (
        <ol aria-label={`First pages of ${topic}`} style={{ margin: '6px 0', paddingLeft: 20, color: INK }}>
          {picked.map((p, i) => (
            <li key={p.path} title={p.path} style={{ padding: '2px 0' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{nameOf(p)}</span>
                <button type="button" aria-label={`Move ${nameOf(p)} up in ${topic}`} disabled={disabled || !canSwap(i - 1)} onClick={() => onChange(swapped(i - 1))} style={buttonStyle}>
                  ↑
                </button>
                <button type="button" aria-label={`Move ${nameOf(p)} down in ${topic}`} disabled={disabled || !canSwap(i)} onClick={() => onChange(swapped(i))} style={buttonStyle}>
                  ↓
                </button>
                <button
                  type="button"
                  aria-label={`${nameOf(p)} is no first page of ${topic}`}
                  title="Not a first page any more; it stays in the topic"
                  disabled={disabled || !canPick(p.path)}
                  onClick={() => onChange(paths.filter((path) => path !== p.path))}
                  style={buttonStyle}
                >
                  ×
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
      {picked.length < WIKI_FIRST_PAGES_MAX && free.length > 0 && (
        <select aria-label={`Add a first page to ${topic}`} value="" disabled={disabled} onChange={(e) => e.target.value && onChange([...paths, e.target.value])} style={{ ...selectStyle, marginTop: 6 }}>
          <option value="">Add a first page…</option>
          {free.map((p) => (
            <option key={p.path} value={p.path}>
              {nameOf(p)}
            </option>
          ))}
        </select>
      )}
    </details>
  );
}

/** Saved on Enter or on leaving the field; Escape puts the name back. */
function TopicName({ name, disabled, onRename }: { name: string; disabled: boolean; onRename: (name: string) => void }) {
  const [value, setValue] = useState(name);
  return (
    <input
      value={value}
      maxLength={WIKI_TOPIC_NAME_MAX}
      disabled={disabled}
      aria-label={`Name of ${name}`}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setValue(name);
      }}
      onBlur={() => {
        const next = cleanWikiTopicName(value);
        if (!next || next === name) setValue(name);
        else onRename(next);
      }}
      style={{ ...inputStyle, flex: 1, minWidth: 0 }}
    />
  );
}

const headingStyle: React.CSSProperties = { fontSize: 14, color: INK, margin: '0 0 6px' };
const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', borderBottom: `1px solid ${HAIRLINE}`, fontSize: 13, color: INK };
const inputStyle: React.CSSProperties = { fontSize: 13, padding: '4px 8px', border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, fontFamily: 'inherit' };
const selectStyle: React.CSSProperties = { ...inputStyle, fontSize: 12, padding: '3px 6px', maxWidth: 220 };
const buttonStyle: React.CSSProperties = { padding: '4px 10px', fontSize: 12, fontWeight: 600, border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, cursor: 'pointer', fontFamily: 'inherit' };
const primaryStyle: React.CSSProperties = { ...buttonStyle, background: ACCENT, borderColor: ACCENT, color: '#ffffff' };
