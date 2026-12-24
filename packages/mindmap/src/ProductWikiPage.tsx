/**
 * The Wiki of a product (`/?product=<id>&tab=wiki`): the map wiki's start
 * page over all maps of the product, beside the product wiki's sidebar
 * (ProductWiki.tsx). A page opens in its own map's Wiki tab.
 *
 * The product's owner also keeps the topic list here: one for all maps, or
 * each map its own (the server asks for the owner too).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { parseProductPageKey, productPageKey, productWikiStructure, type ProductWiki, type WikiBookmark, type WikiStructure } from '@mindblown/core';
import * as api from './api.js';
import { docsCss } from './DocsView.js';
import { productPageHref } from './mapOrder.js';
import { go, MissingMaps, ProductWikiFound, ProductWikiRail, useProductWiki } from './ProductWiki.js';
import { ProductAskPanel } from './ProductAskPanel.js';
import { WikiOverlapsSection } from './WikiOverlaps.js';
import { WikiStart } from './WikiStart.js';
import { productTopicStore, WikiTopicsPane } from './WikiTopics.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

/** The maps' "Start here" lists in the shape the start page draws: `docPath` is the page's key. */
const startLinks = (wiki: ProductWiki): WikiBookmark[] =>
  wiki.startHere.map((b, position) => ({ id: b.id, mapId: b.mapId, scope: 'team', docPath: productPageKey(b.mapId, b.path), headingId: b.headingId, label: b.label, position, createdBy: null, createdAt: '' }));

export function ProductWikiPage({ productId }: { productId: string }) {
  const state = useProductWiki(productId);
  const { wiki, error } = state;
  const [topic, setTopic] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [asking, setAsking] = useState(false);
  const [editTopics, setEditTopics] = useState(false);
  /** The one search box on screen: the start page's, or the sidebar's while the topics are edited. */
  const search = useRef<HTMLInputElement>(null);
  const topicsOpen = editTopics && !!wiki?.sharedTopics && wiki.product.isOwner;
  const showTopics = (on: boolean) => {
    setQuery('');
    setEditTopics(on);
  };
  const structure = useMemo(() => (wiki ? productWikiStructure(wiki) : null), [wiki]);
  const mapName = useMemo(() => new Map((wiki?.maps ?? []).map((m) => [m.id, m.name])), [wiki]);

  useEffect(() => {
    if (wiki) document.title = `MB: ${wiki.product.name} wiki`;
  }, [wiki]);

  // The keys that open the map-wide search on a map (App.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement;
      const typing = at.tagName === 'INPUT' || at.tagName === 'TEXTAREA' || at.isContentEditable;
      if (!((e.metaKey || e.ctrlKey) && e.key === 'k') && (typing || e.key !== '/')) return;
      if (!search.current) return;
      e.preventDefault();
      search.current.focus();
      search.current.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The link a shortened page carries names only the decision (`&main=<id>`): its text is also read by people without access to the main page.
  const [wantedMain] = useState(() => new URLSearchParams(window.location.search).get('main'));
  const wantedPage = wantedMain ? wiki?.mainPages.find((m) => m.id === wantedMain)?.main : undefined;
  const wantedHref = wantedPage && productPageHref(productId, wantedPage.mapId, wantedPage.path);
  useEffect(() => {
    if (wantedHref) go.to(wantedHref);
  }, [wantedHref]);

  const open = (key: string, headingId: string | null = null) => {
    const at = parseProductPageKey(key);
    if (at) go.to(productPageHref(productId, at.mapId, at.path, headingId));
  };

  return (
    <div style={{ height: '100%', background: '#f8fafc', overflow: 'hidden' }}>
      <style>{docsCss}</style>
      <div className="mb-docs-grid mb-docs-at-start">
        <aside className="mb-docs-rail">
          <ProductWikiRail productId={productId} state={state} current={null} query={topicsOpen ? query : ''} onQuery={topicsOpen ? setQuery : undefined} asking={asking} onAsking={setAsking} searchRef={search} />
        </aside>
        <main className="mb-docs-body">
          {!wiki || !structure ? (
            <p style={{ fontSize: 14, color: error ? DANGER : MUTED }}>{error ? `The wiki could not be read: ${error}` : 'Loading the wiki…'}</p>
          ) : topicsOpen ? (
            <ProductTopics wiki={wiki} structure={structure} onChanged={state.reload} onBack={() => showTopics(false)} />
          ) : (
            <>
              {wantedMain && !wantedPage && (
                <p role="note" style={{ maxWidth: 830, margin: '0 0 16px', fontSize: 13, color: INK }}>
                  The main page you followed a link to can't be opened: you may not have access to its map, or the link is out of date.
                </p>
              )}
              <ProductAskPanel key={productId} productId={productId} onDocsChanged={() => void state.reload()} />
              <WikiStart
                name={wiki.product.name}
                description={null}
                wiki={structure}
                openTopic={topic}
                onOpenTopic={setTopic}
                bookmarks={startLinks(wiki)}
                bookmarkMap={(b) => mapName.get(b.mapId) ?? ''}
                docExists={() => true}
                search={{
                  placeholder: 'Search the pages of all maps…',
                  label: 'Search the product wiki',
                  query,
                  onQuery: setQuery,
                  inputRef: search,
                  results: <ProductWikiFound productId={productId} wiki={wiki} query={query} current={null} />,
                }}
                onOpenPage={open}
                onOpenBookmark={(b) => open(b.docPath, b.headingId)}
                onNewPage={wiki.maps.some((m) => m.canEdit) && !asking ? () => setAsking(true) : undefined}
              />
              <div style={{ maxWidth: 860, margin: '0 -14px' }}>
                <MissingMaps missing={wiki.missing} />
              </div>
              {(wiki.product.isOwner || wiki.maps.some((m) => m.canEdit)) && <WikiOverlapsSection wiki={wiki} onChanged={state.reload} />}
              {wiki.product.isOwner && <TopicListSwitch wiki={wiki} onChanged={state.reload} onEdit={() => showTopics(true)} />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

/** The owner's choice: one topic list for all maps, or one per map. */
function TopicListSwitch({ wiki, onChanged, onEdit }: { wiki: ProductWiki; onChanged: () => Promise<void>; onEdit: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (on: boolean) => {
    if (
      !on &&
      !window.confirm("Give each map its own topics again? Every map gets its own list back as it was before. The product's list is deleted, together with everything sorted into it since.")
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.setProductSharedTopics(wiki.product.id, on);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await onChanged();
    setBusy(false);
  };
  return (
    <section aria-label="Topic list" style={{ maxWidth: 830, marginBottom: 40, padding: '12px 14px', border: `1px solid ${HAIRLINE}`, borderRadius: 8, background: '#fff', fontSize: 13, color: INK }}>
      <p style={{ margin: '0 0 10px', lineHeight: 1.5 }}>
        {wiki.sharedTopics
          ? "All maps of this product share one topic list. You keep it; whoever can edit a map sorts that map's pages into it."
          : 'Each map has its own topics, so the pages are listed by map. With one list for the product, the pages of all maps are grouped by the same topics. It starts with the topics the maps have now, and topics with the same name become one.'}
      </p>
      <ul aria-label="What sharing means" style={{ margin: '0 0 10px', paddingLeft: 18, lineHeight: 1.5 }}>
        <li>
          <strong>Who sees the names:</strong> you see all of them. Others see a topic only when they may see a page in it. A topic you mark "For the whole product" is seen by everyone who can edit one of the maps.
        </li>
        <li>
          <strong>Which AI gets them:</strong> each map's pages are sorted by that map's own AI. It gets a topic's name only when every map the name came from allows that AI, or when you marked the topic.
        </li>
        <li>Topics that come from a map start without the mark, topics you add start with it. Change it under "Edit topics".</li>
      </ul>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {wiki.sharedTopics ? (
          <>
            <button type="button" disabled={busy} onClick={onEdit} style={primary}>
              Edit topics
            </button>
            <button type="button" disabled={busy} onClick={() => void change(false)} style={plain}>
              Give each map its own topics again
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => void change(true)} style={primary}>
            Use one topic list for all maps
          </button>
        )}
      </div>
      {error && (
        <div role="alert" style={{ marginTop: 8, color: DANGER }}>
          {error}
        </div>
      )}
    </section>
  );
}

function ProductTopics({ wiki, structure, onChanged, onBack }: { wiki: ProductWiki; structure: WikiStructure; onChanged: () => Promise<void>; onBack: () => void }) {
  // Whether this server has a model at all; what each map allows, the server asks per map.
  const [canSuggest, setCanSuggest] = useState(false);
  useEffect(() => {
    let live = true;
    api.aiConfig().then(
      (cfg) => live && setCanSuggest(cfg.capabilities.structured),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const store = useMemo(() => productTopicStore(wiki.product.id), [wiki.product.id]);
  const names = new Map(wiki.maps.map((m) => [m.id, m.name]));
  const editable = new Set(wiki.maps.filter((m) => m.canEdit).map((m) => m.id));
  const titles = new Map(wiki.pages.map((p) => [productPageKey(p.mapId, p.path), `${p.title} (${names.get(p.mapId)})`]));
  return (
    <div style={{ maxWidth: 860 }}>
      <button type="button" onClick={onBack} style={{ padding: 0, marginBottom: 12, border: 'none', background: 'none', fontSize: 12, fontWeight: 600, color: ACCENT, cursor: 'pointer', fontFamily: 'inherit' }}>
        ← Back to the start page
      </button>
      <WikiTopicsPane
        store={store}
        topics={wiki.topics}
        pageCount={(id) => wiki.pages.filter((p) => p.topicId === id).length}
        pagesOf={(id) => structure.topics.find((t) => t.topic?.id === id)?.pages ?? []}
        canPick={(key) => editable.has(parseProductPageKey(key)?.mapId ?? '')}
        pageTitle={(key) => titles.get(key) ?? key}
        canSuggest={canSuggest}
        onChanged={onChanged}
      />
    </div>
  );
}

const plain: React.CSSProperties = { padding: '6px 12px', fontSize: 12, fontWeight: 600, border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, cursor: 'pointer', fontFamily: 'inherit' };
const primary: React.CSSProperties = { ...plain, background: ACCENT, borderColor: ACCENT, color: '#ffffff' };
