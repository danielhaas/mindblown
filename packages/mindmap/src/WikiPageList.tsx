/**
 * The groups of pages in a wiki sidebar: by topic, or on a wiki without
 * topics the reference pages and then the groups by folder (in a product's
 * wiki: by map). The map's Wiki tab and the product wiki both draw theirs
 * with it; `page` draws one entry.
 */
import type { ReactNode } from 'react';
import { WIKI_UNSORTED, type WikiPageLink, type WikiStructure } from '@mindblown/core';

const headStyle: React.CSSProperties = { padding: '8px 14px 2px', fontSize: 11, fontWeight: 600, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

/** `except`: a page listed elsewhere already (the overview). */
export function WikiPageGroups({ wiki, page, except }: { wiki: WikiStructure; page: (p: WikiPageLink, indent: number) => ReactNode; except?: WikiPageLink }) {
  return (
    <>
      {wiki.topics
        .map(({ topic, pages }) => ({ topic, pages: pages.filter((p) => p !== except) }))
        .filter(({ pages }) => pages.length > 0)
        .map(({ topic, pages }) => (
          <div key={topic?.id ?? 'unsorted'} role="group" aria-label={topic?.name ?? WIKI_UNSORTED}>
            <div style={headStyle}>{topic?.name ?? WIKI_UNSORTED}</div>
            {pages.map((p) => page(p, 24))}
          </div>
        ))}
      {wiki.reference.map((p) => page(p, 14))}
      {wiki.groups.map((g) => (
        <div key={g.dir} role="group" aria-label={g.dir || 'docs'}>
          {g.dir ? <div style={headStyle}>{g.dir}</div> : wiki.reference.length > 0 && <div style={{ ...headStyle, paddingTop: 10 }}>More pages</div>}
          {g.pages.map((p) => page(p, g.dir ? 24 : 14))}
        </div>
      ))}
    </>
  );
}

/** Under a page another one covers: the page that explains the subject in full. `onOpen` opens it without a page load. */
export function MainPageLink({ title, href, indent, onOpen }: { title: string; href: string; indent: number; onOpen?: () => void }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        if (!onOpen || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onOpen();
      }}
      style={{ display: 'block', boxSizing: 'border-box', padding: `0 14px 4px ${indent}px`, fontSize: 11, color: '#4f46e5', textDecoration: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
    >
      Main page: {title}
    </a>
  );
}

/** One line: a long title is cut, never the map's name after it. */
export function TitleWithMap({ title, map }: { title: string; map: string }) {
  return (
    <span style={{ display: 'flex', alignItems: 'center' }}>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
      <MapLabel name={map} />
    </span>
  );
}

/** Which map a page belongs to, beside its title. */
export function MapLabel({ name }: { name: string }) {
  return (
    <span
      className="mb-wiki-map"
      title={`From the map ${name}`}
      style={{ display: 'inline-block', flexShrink: 0, maxWidth: 120, marginLeft: 6, padding: '0 6px', borderRadius: 8, background: '#f1f5f9', color: '#475569', fontSize: 10.5, fontWeight: 500, lineHeight: '16px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'middle' }}
    >
      {name}
    </span>
  );
}
