/**
 * The product wiki's sidebar: the pages of all maps of a product, by the
 * product's topics (or by map), each with its map's name; the search over
 * all of them (on the product's start page the large box there has it
 * instead); "New page", which asks for the map.
 *
 * It stands on the product's own Wiki page (ProductWikiPage.tsx) and, in the
 * place of the map's page list, in a map's Wiki tab that was opened from the
 * product wiki (`?product=` beside `?map=`). A page is read, edited and
 * saved in that tab: with its map's repo, rights and settings. Pages of
 * another map are plain links that open that map.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { productWikiStructure, type ProductWiki, type ProductWikiSearch, type WikiPageLink } from '@mindblown/core';
import * as api from './api.js';
import { productPageHref, productWikiHref } from './mapOrder.js';
import { Marked } from './Marked.js';
import { NewPageForm } from './WikiNewPage.js';
import { MainPageLink, TitleWithMap, WikiPageGroups } from './WikiPageList.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const DANGER = '#b91c1c';

const POLL_MS = 60_000;
const SEARCH_WAIT_MS = 200;

/** Leaving for another map is a page load. An object, so a test can listen. */
export const go = { to: (href: string) => window.location.assign(href) };

export interface ProductWikiState {
  wiki: ProductWiki | null;
  /** Set only while there is nothing to show. */
  error: string | null;
  reload: () => Promise<void>;
}

/** The product's wiki, read again when the open map's changes, and every minute. Null = no product. */
export function useProductWiki(productId: string | null): ProductWikiState {
  const [wiki, setWiki] = useState<ProductWiki | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wanted = useRef(productId);
  wanted.current = productId;
  const reload = useCallback(async () => {
    if (!productId) return;
    try {
      const next = await api.getProductWiki(productId);
      if (wanted.current !== productId) return;
      setWiki((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      setError(null);
    } catch (err) {
      if (wanted.current === productId) setError(err instanceof Error ? err.message : String(err));
    }
  }, [productId]);
  useEffect(() => {
    setWiki(null);
    setError(null);
    if (!productId) return;
    void reload();
    const onPush = () => void reload();
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, POLL_MS);
    window.addEventListener('ws:docs', onPush);
    return () => {
      clearInterval(tick);
      window.removeEventListener('ws:docs', onPush);
    };
  }, [productId, reload]);
  return { wiki, error: wiki ? null : error, reload };
}

// ── A new page on another map ─────────────────────────────────────

interface NewPage {
  title: string;
  path: string;
  topicId: string | null;
}

const newPageKey = (mapId: string) => `mb-wiki-new-page:${mapId}`;

/** The map's Wiki tab opens its editor on this page once it is loaded. */
export function leaveNewPage(mapId: string, page: NewPage): void {
  try {
    sessionStorage.setItem(newPageKey(mapId), JSON.stringify(page));
  } catch {
    // Storage blocked: the tab opens, and "New page" is asked there again.
  }
}

/** The page `leaveNewPage` left for this map, once. */
export function takeNewPage(mapId: string): NewPage | null {
  try {
    const raw = sessionStorage.getItem(newPageKey(mapId));
    sessionStorage.removeItem(newPageKey(mapId));
    const p = raw ? (JSON.parse(raw) as Partial<NewPage>) : null;
    return p && typeof p.title === 'string' && typeof p.path === 'string' ? { title: p.title, path: p.path, topicId: typeof p.topicId === 'string' ? p.topicId : null } : null;
  } catch {
    return null;
  }
}

// ── The maps that are not in it ───────────────────────────────────

export function MissingMaps({ missing }: { missing: ProductWiki['missing'] }) {
  if (missing.length === 0) return null;
  return (
    <div role="note" aria-label="Missing maps" style={{ margin: '10px 14px', fontSize: 12, lineHeight: 1.5, color: MUTED }}>
      {missing.map((m) => (
        <div key={m.id} style={{ overflowWrap: 'anywhere' }} title={m.reason}>
          {m.noRepo ? (
            <>
              <strong>{m.name}</strong> has no repository connected, so it has no pages.
            </>
          ) : (
            <span style={{ color: DANGER }}>
              The pages of <strong>{m.name}</strong> are missing: its repository could not be read.
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

// ── Its pages as links, and the search over them ──────────────────

/** The map whose Wiki tab this stands in, and the page open there; null = the product's own page. */
type Current = { mapId: string; path: string | null } | null;
/** Opens a page of the current map without leaving it. */
type OpenHere = (path: string, headingId: string | null) => void;

const note: React.CSSProperties = { padding: '10px 14px', fontSize: 12, color: MUTED };

function usePageLinks(productId: string, wiki: ProductWiki | null, current: Current, onOpenHere?: OpenHere) {
  const byKey = useMemo(() => new Map((wiki?.pages ?? []).map((p) => [`${p.mapId}/${p.path}`, p])), [wiki]);
  const mainOf = useMemo(() => new Map((wiki?.mainPages ?? []).map((m) => [`${m.mapId}/${m.path}`, m.main])), [wiki]);
  const entry = (p: { mapId: string; mapName: string; path: string; title: string }, indent: number, extra?: React.ReactNode) => {
    const active = current?.mapId === p.mapId && current.path === p.path;
    const main = mainOf.get(`${p.mapId}/${p.path}`);
    return (
      <Fragment key={`${p.mapId}/${p.path}`}>
      <a
        className="mb-docs-item"
        href={productPageHref(productId, p.mapId, p.path)}
        title={`${p.mapName}: ${p.path}`}
        aria-current={active ? 'page' : undefined}
        ref={active ? keepInView : undefined}
        onClick={(e) => {
          // A click with a modifier opens a tab, as on any link.
          if (!onOpenHere || current?.mapId !== p.mapId || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          onOpenHere(p.path, null);
        }}
        style={{ boxSizing: 'border-box', textDecoration: 'none', paddingLeft: indent, background: active ? ACCENT_SOFT : 'transparent', color: active ? ACCENT : INK, fontWeight: active ? 600 : 400 }}
      >
        <TitleWithMap title={p.title} map={p.mapName} />
        {extra}
      </a>
      {main && (
        <MainPageLink
          title={main.title}
          href={productPageHref(productId, main.mapId, main.path)}
          indent={indent}
          onOpen={onOpenHere && current?.mapId === main.mapId ? () => onOpenHere(main.path, null) : undefined}
        />
      )}
      </Fragment>
    );
  };
  return { byKey, entry };
}

/** What the server finds for `query` in the pages of all maps. */
export function ProductWikiFound({ productId, wiki, query, current, onOpenHere }: { productId: string; wiki: ProductWiki; query: string; current: Current; onOpenHere?: OpenHere }) {
  const wanted = query.trim();
  const [found, setFound] = useState<{ query: string; result: ProductWikiSearch | null } | null>(null);
  useEffect(() => {
    if (!wanted) return setFound(null);
    let live = true;
    const t = setTimeout(() => {
      api.searchProductWiki(productId, wanted).then(
        (result) => live && setFound({ query: wanted, result }),
        () => live && setFound({ query: wanted, result: null }),
      );
    }, SEARCH_WAIT_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // `wiki`: the pages changed, so may the hits.
  }, [productId, wanted, wiki]);
  const { byKey, entry } = usePageLinks(productId, wiki, current, onOpenHere);
  const topicName = useMemo(() => {
    const names = new Map((wiki?.topics ?? []).map((t) => [t.id, t.name]));
    return (mapId: string, path: string) => names.get(byKey.get(`${mapId}/${path}`)?.topicId ?? '') ?? null;
  }, [wiki, byKey]);

  const hits = found?.result?.hits ?? [];
  const hit = (h: (typeof hits)[number]) =>
    entry(
      h,
      14,
      <>
        {topicName(h.mapId, h.path) && <span style={{ fontSize: 11, color: MUTED, fontWeight: 400 }}>{topicName(h.mapId, h.path)}</span>}
        {h.snippet && (
          <span style={{ display: 'block', fontSize: 11, color: MUTED, fontWeight: 400, whiteSpace: 'normal' }}>
            <Marked text={h.snippet} marks={h.marks} />
          </span>
        )}
      </>,
    );
  const close = hits.filter((h) => h.close);
  if (!found) return <div style={note}>Searching…</div>;
  if (!found.result) return <div style={note}>The search did not answer. Try again.</div>;
  return (
    <>
      {hits.filter((h) => !h.close).map(hit)}
      {close.length > 0 && (
        <div role="group" aria-label="Close matches">
          <div style={{ ...note, padding: '10px 14px 4px', fontSize: 11 }}>Close matches</div>
          {close.map(hit)}
        </div>
      )}
      {hits.length === 0 && <div style={note}>Nothing matches.</div>}
      {found.result.more && <div style={note}>Only the best {hits.length} are listed.</div>}
    </>
  );
}

// ── The sidebar ───────────────────────────────────────────────────

/** The search box and "New page". One height, whichever of them is there: the pages below stay where they are. */
export const searchRowStyle: React.CSSProperties = { display: 'flex', justifyContent: 'flex-end', gap: 8, height: 30 };

export function ProductWikiRail({
  productId,
  state: { wiki, error },
  current,
  query,
  onQuery,
  asking,
  onAsking,
  newTitle,
  onOpenHere,
  onCreateHere,
  searchRef,
  children,
}: {
  productId: string;
  state: ProductWikiState;
  current: Current;
  query: string;
  /** Absent: no search box here, the start page beside it has one. */
  onQuery?: (query: string) => void;
  /** "New page" was pressed: the form is open. */
  asking: boolean;
  onAsking: (on: boolean) => void;
  /** Typed already, in the map-wide search. */
  newTitle?: string;
  onOpenHere?: OpenHere;
  onCreateHere?: (title: string, path: string, topicId: string | null) => void;
  searchRef?: React.Ref<HTMLInputElement>;
  /** Above the pages, while nobody searches: the map's pages that are not live yet. */
  children?: React.ReactNode;
}) {
  const { byKey, entry } = usePageLinks(productId, wiki, current, onOpenHere);
  const structure = useMemo(() => (wiki ? productWikiStructure(wiki) : null), [wiki]);
  const page = (link: WikiPageLink, indent: number) => {
    const p = byKey.get(link.path);
    return p ? entry({ ...p, mapName: link.label ?? '' }, indent) : null;
  };

  const editable = wiki?.maps.filter((m) => m.canEdit) ?? [];

  return (
    <>
      <a
        className="mb-docs-item"
        href={productWikiHref(productId)}
        aria-current={current ? undefined : 'page'}
        style={{ boxSizing: 'border-box', flexShrink: 0, padding: '10px 14px 6px', textDecoration: 'none', background: current ? 'transparent' : ACCENT_SOFT, color: current ? INK : ACCENT, fontWeight: 600 }}
      >
        {wiki ? `${wiki.product.name} wiki` : 'Product wiki'}
      </a>
      {current && (
        <a href={`/?map=${encodeURIComponent(current.mapId)}&view=wiki`} style={{ flexShrink: 0, padding: '0 14px 4px', fontSize: 11, color: MUTED }}>
          Only this map's wiki
        </a>
      )}
      <div style={{ padding: '12px 14px 8px', borderBottom: `1px solid ${HAIRLINE}` }}>
        <div style={searchRowStyle}>
          {onQuery && <input ref={searchRef} value={query} onChange={(e) => onQuery(e.target.value)} placeholder="Search all maps…" aria-label="Search the product wiki" type="search" style={searchStyle} />}
          {editable.length > 0 && !asking && (
            <button type="button" onClick={() => onAsking(true)} style={buttonStyle}>
              New page
            </button>
          )}
        </div>
        {wiki && editable.length > 0 && asking && (
          <NewPageOnMap
            key={newTitle}
            wiki={wiki}
            initialTitle={newTitle}
            initialMapId={editable.some((m) => m.id === current?.mapId) ? current!.mapId : editable[0].id}
            initialTopicId={current?.path ? byKey.get(`${current.mapId}/${current.path}`)?.topicId ?? null : null}
            onCancel={() => onAsking(false)}
            onOpen={(mapId, path) => {
              onAsking(false);
              if (onOpenHere && mapId === current?.mapId) onOpenHere(path, null);
              else go.to(productPageHref(productId, mapId, path));
            }}
            onCreate={(mapId, p) => {
              onAsking(false);
              if (onCreateHere && mapId === current?.mapId) return onCreateHere(p.title, p.path, p.topicId);
              leaveNewPage(mapId, p);
              go.to(productPageHref(productId, mapId, null));
            }}
          />
        )}
      </div>
      <div className="mb-docs-rail-pages">
        <nav aria-label="Product wiki pages" style={{ padding: '6px 0 12px' }}>
          {!structure ? (
            <div style={note}>{error ?? 'Loading the pages…'}</div>
          ) : query.trim() ? (
            <ProductWikiFound productId={productId} wiki={wiki!} query={query} current={current} onOpenHere={onOpenHere} />
          ) : (
            <>
              {children}
              <WikiPageGroups wiki={structure} page={page} />
            </>
          )}
        </nav>
        {/* The start page says it in its main part. */}
        {wiki && current &&<MissingMaps missing={wiki.missing} />}
      </div>
    </>
  );
}

/** The open page's entry is on screen when the sidebar comes up on another map. Defined once: a new ref would scroll on every render. */
const keepInView = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest' });

/** "New page" with the question which map it goes to. */
function NewPageOnMap({
  wiki,
  initialTitle,
  initialMapId,
  initialTopicId,
  onCreate,
  onOpen,
  onCancel,
}: {
  wiki: ProductWiki;
  initialTitle?: string;
  initialMapId: string;
  initialTopicId: string | null;
  onCreate: (mapId: string, page: NewPage) => void;
  onOpen: (mapId: string, path: string) => void;
  onCancel: () => void;
}) {
  const [mapId, setMapId] = useState(initialMapId);
  const paths = useMemo(() => new Set(wiki.pages.filter((p) => p.mapId === mapId).map((p) => p.path)), [wiki, mapId]);
  return (
    <NewPageForm
      docPaths={paths}
      initialTitle={initialTitle}
      topics={wiki.topics}
      initialTopicId={initialTopicId}
      onCreate={(title, path, topicId) => onCreate(mapId, { title, path, topicId })}
      onOpen={(path) => onOpen(mapId, path)}
      onCancel={onCancel}
    >
      <label style={{ display: 'block', marginBottom: 8, fontSize: 12, fontWeight: 600, color: INK }}>
        Map
        <select value={mapId} onChange={(e) => setMapId(e.target.value)} style={{ ...searchStyle, display: 'block', width: '100%', marginTop: 4 }}>
          {wiki.maps
            .filter((m) => m.canEdit)
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
        </select>
        <span style={{ display: 'block', marginTop: 2, fontWeight: 400, color: MUTED }}>The page is saved in this map's repository.</span>
      </label>
    </NewPageForm>
  );
}

const searchStyle: React.CSSProperties = { flex: 1, minWidth: 0, boxSizing: 'border-box', padding: '5px 8px', fontSize: 12, border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, fontFamily: 'inherit' };
const buttonStyle: React.CSSProperties = { flexShrink: 0, padding: '5px 12px', fontSize: 12, fontWeight: 600, border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, cursor: 'pointer', fontFamily: 'inherit' };
