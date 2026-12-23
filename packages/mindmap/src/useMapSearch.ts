import { useDeferredValue, useEffect, useMemo, useState, type RefObject } from 'react';
import { indexWiki, type Node, type WaitingDocChange, type WikiPageLink } from '@mindblown/core';
import * as api from './api.js';
import { collectFileRows, type FileRow } from './files.js';
import { indexFiles, indexTickets, searchGroups, type SearchGroup, type SearchKind } from './mapSearch.js';
import { pendingPageHits, type PendingEdit } from './WikiWaiting.js';
import { readPageTexts, searchablePages, topicNames, wikiOf, type PageTexts } from './wikiTexts.js';

/** 'none': no repository is connected, so the map has no wiki. */
type WikiStatus = 'loading' | 'ready' | 'none' | 'error';

/** The texts read so far, kept by the caller from one opening to the next. */
export type KeptTexts = { mapId: string; texts: PageTexts } | null;

interface WikiPages {
  mapId: string;
  status: WikiStatus;
  pages: Array<WikiPageLink & { text: string | null }>;
  topics: Map<string, string>;
  /** Editors only: what is saved but not live yet. */
  waiting: WaitingDocChange[];
}

export interface MapSearch {
  groups: SearchGroup[];
  /** What the groups were searched for: follows the typed text a moment later. */
  query: string;
  wiki: WikiStatus;
  /** New wiki pages that match but are not live yet. */
  waitingPages: PendingEdit[];
  pageText: (path: string) => string | null;
  /** Its wiki topic's name; undefined when it has none. */
  pageTopic: (path: string) => string | undefined;
  file: (attachmentId: string) => FileRow | undefined;
  /** Every match of one kind, best first. */
  allIds: (kind: SearchKind) => string[];
}

/**
 * The map-wide search over what this person can open: the store's nodes and
 * attachments, and the wiki pages the server lists for them. Mounted per
 * opening of the search: the wiki is listed again each time, from the first
 * letter typed on, and only texts whose blob sha moved are read again.
 */
export function useMapSearch({
  mapId,
  nodes,
  rootNodeId,
  typed,
  all,
  kept,
}: {
  mapId: string | null;
  nodes: Record<string, Node>;
  rootNodeId: string | null;
  typed: string;
  /** Groups listed in full. */
  all: ReadonlySet<SearchKind>;
  kept: RefObject<KeptTexts>;
}): MapSearch {
  const query = useDeferredValue(typed.trim());
  const typing = typed.trim() !== '';
  /** Stays on: clearing the box doesn't list the wiki again. */
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (typing) setStarted(true);
  }, [typing]);

  const [loaded, setLoaded] = useState<WikiPages | null>(null);
  useEffect(() => {
    if (!started || !mapId) return;
    let cancelled = false;
    setLoaded(null);
    void (async () => {
      try {
        const [list, waiting] = await Promise.all([api.listRepoDocs(mapId), api.listWaitingDocChanges(mapId).catch(() => [])]);
        const texts = await readPageTexts(mapId, list.docs, kept.current?.mapId === mapId ? kept.current.texts : new Map(), () => cancelled);
        if (!texts) return;
        kept.current = { mapId, texts };
        const found = wikiOf(list, texts);
        setLoaded({ mapId, status: 'ready', pages: searchablePages(found, texts), topics: topicNames(found), waiting });
      } catch (err) {
        if (!cancelled) setLoaded({ mapId, status: err instanceof api.ApiError && err.code === 'NO_REPO' ? 'none' : 'error', pages: [], topics: new Map(), waiting: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [started, mapId, kept]);
  const wiki = started && loaded?.mapId === mapId ? loaded : null;

  const files = useMemo(() => (started ? collectFileRows(nodes, rootNodeId) : []), [started, nodes, rootNodeId]);
  const pageIndex = useMemo(() => (wiki && wiki.pages.length > 0 ? indexWiki(wiki.pages) : null), [wiki]);
  const fileIndex = useMemo(() => (started ? indexFiles(files) : null), [started, files]);
  const ticketIndex = useMemo(() => (started ? indexTickets(Object.values(nodes)) : null), [started, nodes]);
  const indexes = useMemo(() => ({ pages: pageIndex, files: fileIndex, tickets: ticketIndex }), [pageIndex, fileIndex, ticketIndex]);
  const groups = useMemo(() => (query ? searchGroups(indexes, query, all) : []), [indexes, query, all]);

  const waitingPages = useMemo(() => pendingPageHits(wiki?.waiting ?? [], query), [wiki, query]);

  return {
    groups,
    waitingPages,
    query: started ? query : '',
    wiki: wiki?.status ?? 'loading',
    pageText: (path) => wiki?.pages.find((p) => p.path === path)?.text ?? null,
    pageTopic: (path) => wiki?.topics.get(path),
    file: (id) => files.find((r) => r.attachment.id === id),
    allIds: (kind) => searchGroups({ [kind]: indexes[kind] }, query, new Set([kind])).flatMap((g) => g.hits.map((h) => h.path)),
  };
}
