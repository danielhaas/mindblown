/**
 * The Wiki's start page: what the tab opens on when no page is named.
 * Generated from what the wiki already knows, so nobody maintains it: the
 * map's name and one sentence, the map-wide search, "Start here", the topics
 * as cards (or the pages as the sidebar groups them) and "New page". An open
 * topic's pages, or what a search found, come before "Start here". A block
 * with nothing to show is left out. It is given only the pages the server
 * listed for this person, so a page hidden from readers is in no card and no
 * count of theirs.
 *
 * Its search box is the only one on the screen: the sidebar shows its own
 * once a page is open. The product wiki searches in the box itself (`search`).
 */
import type { ReactNode, Ref } from 'react';
import { markdownToPlain, wikiSidebarPages, WIKI_UNSORTED, type WikiBookmark, type WikiPageLink, type WikiStructure } from '@mindblown/core';
import { StartHereLinks } from './WikiBookmarks.js';
import { MapLabel, TitleWithMap } from './WikiPageList.js';

/** `openTopic` for the pages without a topic. */
export const START_UNSORTED = 'unsorted';
const CARD_PAGES = 3;
const SENTENCE_MAX = 240;

/** A search the large box does itself. */
export interface StartSearch {
  placeholder: string;
  /** For screen readers. */
  label: string;
  query: string;
  onQuery: (query: string) => void;
  inputRef: Ref<HTMLInputElement>;
  /** In the place of the topics while something is typed. */
  results: ReactNode;
}

/** The first sentence of a description's first paragraph; '' when it has none. */
export function firstSentence(description: string | null | undefined): string {
  const paragraph = (description ?? '')
    .replace(/^ {0,3}#{1,6}\s.*$/gm, '\n')
    .split(/\n\s*\n/)
    .map((p) => markdownToPlain(p).replace(/\s+/g, ' ').trim())
    .find((p) => p !== '');
  if (!paragraph) return '';
  // An end mark counts only before a capital: "e.g. boats" goes on.
  const sentence = /^.*?[.!?](?=\s+[\p{Lu}\p{N}]|$)/u.exec(paragraph)?.[0] ?? paragraph;
  return sentence.length > SENTENCE_MAX ? `${sentence.slice(0, SENTENCE_MAX - 1).trimEnd()}…` : sentence;
}

export function WikiStart({
  name,
  description,
  wiki,
  openTopic,
  onOpenTopic,
  bookmarks,
  bookmarkMap,
  docExists,
  search,
  onSearch,
  onOpenPage,
  onOpenBookmark,
  onNewPage,
}: {
  name: string;
  description: string | null | undefined;
  wiki: WikiStructure;
  /** The topic whose pages are listed in place of the cards. */
  openTopic: string | null;
  onOpenTopic: (id: string | null) => void;
  /** Null while loading: the cards wait for it, so "Start here" can't push them down. */
  bookmarks: WikiBookmark[] | null;
  /** The product wiki: the name of the map a bookmark belongs to. */
  bookmarkMap?: (b: WikiBookmark) => string;
  docExists: (path: string) => boolean;
  search?: StartSearch;
  /** Without `search`, the large box is a button: it opens the map-wide search. */
  onSearch?: () => void;
  onOpenPage: (path: string) => void;
  onOpenBookmark: (b: WikiBookmark) => void;
  /** Absent: no edit permission, or the form is open already. */
  onNewPage?: () => void;
}) {
  const sentence = firstSentence(description);
  const topics = wiki.topics.map(({ topic, pages }) => ({ id: topic?.id ?? START_UNSORTED, name: topic?.name ?? WIKI_UNSORTED, pages }));
  const open = topics.find((t) => t.id === openTopic);
  const pageList = (pages: WikiPageLink[]) => (
    <ul>
      {pages.map((p) => (
        <li key={p.path}>
          <button type="button" className="mb-start-link" title={p.path} onClick={() => onOpenPage(p.path)}>
            {p.title}
          </button>
          {p.label && <MapLabel name={p.label} />}
        </li>
      ))}
    </ul>
  );
  const head = (
    <header>
      <h1>{name || 'Wiki'}</h1>
      {sentence && <p>{sentence}</p>}
    </header>
  );
  const newPage = onNewPage && (
    <button type="button" className="mb-start-new" onClick={onNewPage}>
      New page
    </button>
  );

  const searching = !!search?.query.trim();
  // What the person asked for stands right under the search, above "Start here".
  const asked = searching || !!open;
  // The bookmarks are a request of their own; what stands above them needs no wait.
  const loading = !asked && bookmarks === null;
  const startHere = <StartHereLinks bookmarks={bookmarks} docExists={docExists} onOpen={onOpenBookmark} mapOf={bookmarkMap} />;

  if (wikiSidebarPages(wiki).length === 0) {
    return (
      <div className="mb-start" data-testid="wiki-start">
        {head}
        <p className="mb-start-note">
          This wiki has no pages yet. Its pages are the Markdown files in the repository's docs folder
          {newPage ? '; write the first one here.' : '.'}
        </p>
        {newPage}
      </div>
    );
  }

  return (
    <div className="mb-start" data-testid="wiki-start">
      {head}
      {search ? (
        <label className="mb-start-search">
          {magnifier}
          <input ref={search.inputRef} type="search" value={search.query} onChange={(e) => search.onQuery(e.target.value)} placeholder={search.placeholder} aria-label={search.label} />
        </label>
      ) : (
        <button type="button" className="mb-start-search" aria-haspopup="dialog" onClick={onSearch}>
          {magnifier}
          Search pages, files and tickets…
        </button>
      )}
      {!asked && startHere}
      {searching ? (
        <section aria-label="Search results" className="mb-start-found">
          {search?.results}
        </section>
      ) : open ? (
        <section aria-label={open.name}>
          <button type="button" className="mb-start-back" onClick={() => onOpenTopic(null)}>
            ← All topics
          </button>
          <h2>{open.name}</h2>
          {pageList(open.pages)}
        </section>
      ) : loading ? (
        <p className="mb-start-note">Loading…</p>
      ) : topics.length > 0 ? (
        <section aria-label="Topics" className="mb-start-grid">
          {topics.map((t) => (
            <button key={t.id} type="button" className="mb-start-card" onClick={() => onOpenTopic(t.id)}>
              <strong>{t.name}</strong>
              <span className="mb-start-count">
                {t.pages.length} {t.pages.length === 1 ? 'page' : 'pages'}
              </span>
              {t.pages.slice(0, CARD_PAGES).map((p) => (
                <span key={p.path} className="mb-start-title">
                  {p.label ? <TitleWithMap title={p.title} map={p.label} /> : p.title}
                </span>
              ))}
            </button>
          ))}
        </section>
      ) : (
        <section aria-label="Pages" className="mb-start-grid">
          {wiki.reference.length > 0 && <div>{pageList(wiki.reference)}</div>}
          {wiki.groups.map((g) => (
            <div key={g.dir}>
              {(g.dir || wiki.reference.length > 0) && <h2>{g.dir || 'More pages'}</h2>}
              {pageList(g.pages)}
            </div>
          ))}
        </section>
      )}
      {asked && startHere}
      {!loading && newPage}
    </div>
  );
}

const magnifier = (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden>
    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
    <path d="M10.5 10.5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const WIKI_START_CSS = `
  .mb-start { max-width: 860px; margin-bottom: 40px; color: #1e293b; }
  .mb-start h1 { margin: 0; font-size: 26px; line-height: 1.25; overflow-wrap: anywhere; }
  .mb-start header p { margin: 6px 0 0; font-size: 15px; line-height: 1.5; color: #64748b; overflow-wrap: anywhere; }
  .mb-start h2 { margin: 0 0 6px; font-size: 14px; overflow-wrap: anywhere; }
  .mb-start ul { list-style: none; margin: 0; padding: 0; }
  .mb-start ol { font-size: 14px; }
  .mb-start button { font-family: inherit; cursor: pointer; }
  .mb-start-search { display: flex; align-items: center; gap: 10px; width: 100%; box-sizing: border-box; margin: 20px 0 24px; padding: 14px 16px; font-size: 16px; text-align: left; color: #64748b; background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; }
  .mb-start-search input { flex: 1; min-width: 0; padding: 0; border: none; outline: none; background: none; font: inherit; color: #1e293b; }
  .mb-start-found .mb-docs-item { padding-top: 8px; padding-bottom: 8px; font-size: 14px; }
  .mb-start-search:hover, .mb-start-search:focus-within, .mb-start-card:hover { border-color: #4f46e5; }
  .mb-start-search svg { flex-shrink: 0; }
  .mb-start-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .mb-start-card { display: flex; flex-direction: column; justify-content: flex-start; min-width: 0; padding: 14px 16px; text-align: left; color: #1e293b; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; }
  .mb-start-card strong { font-size: 15px; overflow-wrap: anywhere; }
  .mb-start-count { margin: 2px 0 8px; font-size: 12px; color: #64748b; }
  .mb-start-title { font-size: 13px; line-height: 1.6; color: #475569; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mb-start-link { padding: 4px 0; border: none; background: none; font-size: 14px; text-align: left; color: #4f46e5; overflow-wrap: anywhere; }
  .mb-start-link:hover { text-decoration: underline; }
  .mb-start-back { padding: 0; margin-bottom: 10px; border: none; background: none; font-size: 13px; font-weight: 600; color: #4f46e5; }
  .mb-start section { margin-bottom: 24px; }
  .mb-start-note { margin: 20px 0; font-size: 14px; line-height: 1.6; color: #64748b; }
  .mb-start-new { padding: 8px 16px; font-size: 13px; font-weight: 600; color: #fff; background: #4f46e5; border: 1px solid #4f46e5; border-radius: 6px; }
  @media (max-width: 760px) {
    .mb-start h1 { font-size: 22px; }
    .mb-start-search { margin: 16px 0; }
    .mb-start-link { padding: 8px 0; }
  }
`;
