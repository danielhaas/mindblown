/**
 * The Wiki tab (#550, epic 99c56387) — the connected repo's `docs/` folder
 * read as a wiki, its other markdown one click further.
 *
 * The plan lives in the map, but its specs, ADRs and READMEs live in the
 * repo; reading one meant leaving for the forge. The tab opens on a
 * generated start page (WikiStart.tsx) unless a page is named. The sidebar,
 * top to bottom: "Home", back to the start page; search (not beside the start
 * page, which has its own large box) and "New page"; "Start
 * here" and "My bookmarks"; the pages — by the map's topics (WikiTopics.tsx),
 * or on a map without topics the reference pages in the docs fill's order,
 * then the other `docs/` pages by subfolder (core wiki.ts holds those
 * rules); and one collapsed "More" (WikiMore.tsx) for all the
 * rest, the markdown outside `docs/` and the admins' tools included. The
 * page list carries the titles, so all of that is drawn from the list
 * alone. Search runs over the titles and text of the pages; the texts are
 * read after it, once per blob sha (core wikiSearch.ts).
 * Links between docs stay inside the view, images come through the server
 * (an <img src> carries no token). The open page is `?page=` in the URL;
 * without it the start page shows.
 *
 * In sync without a copy: the server re-reads the branch tree at most
 * every 15 s; this view re-lists on a `docs:updated` push broadcast and,
 * as a fallback for repos whose webhook lacks `push`, every minute while
 * the page is visible. The open doc reloads only when its blob sha moved.
 *
 * Ask (Wiki 2/5): "Ask about this project" — the Showcase tab's Ask panel,
 * the same component — sits at the top of every page, the start page too,
 * when the map's AI policy lets the chat run. The open page goes along as context; sources
 * that are wiki pages open here, code files on the forge. An "Add this to
 * the docs" that merges lands in the sidebar through the `docs:updated`
 * push (and a re-list right away for the asker). The map's admins reach
 * "Docs written from questions" (with Revert) from the sidebar.
 *
 * Editing (#552): "Save" sends the whole new text with the blob sha it was
 * based on; the server makes a branch and a pull request of it and merges
 * that at once, so the page shows the new text right away. When it can't be
 * merged yet (or the map wants approval first) the page says "Saved, not
 * live yet" with the reason, for every editor and after a reload, and the
 * waiting text can be opened (WikiWaiting.tsx). A doc that moved on
 * meanwhile is a conflict, and the draft stays in the editor. Lines typed
 * under each other stay lines: a save writes the hard breaks Markdown needs,
 * the editor hides them (lineBreaks.ts).
 *
 * "New page" (edit permission; WikiNewPage.tsx) asks for a title and opens
 * the same editor on a page that isn't there yet: `baseSha` is null, the
 * pull request adds the file. Offered in the sidebar, on a search that
 * finds nothing and on an empty wiki. One that waits is listed in the
 * sidebar as not live yet, and the search finds it there.
 *
 * Tours (Wiki 3/5): the map's showcase, listed under "More" — one
 * tour, or one per audience — and read here (ShowcaseView, `?tour=`); the
 * Showcase tab is gone and `?view=showcase` lands on the tour. A draft is
 * held back from all but the admins by the server, as before. No showcase:
 * an admin gets "Draft a tour", which opens the tour and builds the quick
 * version there (Showcase 13). A chapter's `docs/` sources open here.
 *
 * "This is wrong" (Wiki 4/5) sits under every paragraph, table and code block of the page read
 * (not the editor's preview), as on a showcase chapter: the target is the
 * paragraph's source text, cut from the page by its position. Open change
 * tickets on a paragraph show as "Change requested · #N" until done.
 *
 * Contributions 2/5: "Suggest a change" beside "This is wrong" on every
 * paragraph (the product should work differently — a proposal anchored to
 * the paragraph), and "Suggest an idea" in the page header, the sidebar and
 * under every tour chapter (SuggestProposal.tsx).
 *
 * Contributions 3/5: "Proposals" in the sidebar — the map's proposals,
 * read, +1'd, discussed and (with edit) merged in the main pane — and a
 * paragraph with open change proposals shows "2 proposals" in its badge
 * row (WikiProposals.tsx).
 *
 * Onboarding 6/6: "People" in the sidebar — who is on the project, their
 * role, what they know about, what they contributed; the fleet apart under
 * "Agents" (WikiPeople.tsx).
 *
 * Onboarding 4/6: "Decisions" in the sidebar — decided proposals, answered
 * asks and reverted doc changes, newest first, searchable — and "Decisions
 * about this page" at the foot of a page (WikiDecisions.tsx).
 *
 * A question under "To confirm" says who was asked and since when; editors
 * get the answers, approve what each changes on its page
 * (WikiAnswerChange.tsx), and have "Questions on pages" under More
 * (WikiQuestions.tsx).
 *
 * Freshness (Wiki 5/5): the doc-drift sweep's stored runs say which pages
 * contradict the code (core wikiFreshness.ts) — a flagged page shows "May
 * be out of date" with the reason and its ticket, and a dot in the sidebar;
 * a clean one "Checked against the code <date> at <commit>" at its foot, a
 * page no run checked yet "Never checked against the code".
 */

import { Fragment, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useMindmapStore } from './store.js';
import { useAiCapabilities } from './aiCapabilities.js';
import * as api from './api.js';
import { forgetShowcase, readShowcase } from './openingShowcase.js';
import { wikiShown } from './wikiStart.js';
import {
  findDocPath,
  newDocPathProblem,
  suggestDocPath,
  indexWiki,
  mainHitsFirst,
  searchWiki,
  wikiFreshness,
  wikiCheckedLine,
  paragraphProposals,
  isWaitingProposal,
  pageDecisions,
  openDecisions,
  buildIsDonePredicate,
  WIKI_UNSORTED,
  type DecisionEntry,
  type DocDriftRun,
  type Proposal,
  type ShowcaseChangeRequest,
  type WaitingDocChange,
  type ShowcaseView as ShowcaseData,
  type WikiFreshness,
  type WikiPageLink,
  type WikiSearchHit,
  type WikiBookmark,
  type WikiTopic,
  canHaveWikiTopic,
  wikiSidebarPages,
  wikiEditHold,
} from '@mindblown/core';
import {
  clearQueuedDoc,
  queuedDoc,
  remarkHeadingIds,
  resolveRepoLink,
  restoreLineEndings,
  siblingWebUrl,
} from './docs.js';
import { hideLineBreaks, withLineBreaks } from './lineBreaks.js';
import { MARKDOWN_CSS, Markdown, MarkdownPre } from './Markdown.js';
import { Marked } from './Marked.js';
import { mainPageOf, readPageTexts, searchablePages, topicNames, wikiOf, type PageTexts } from './wikiTexts.js';
import { formatSize } from './AttachmentsSection.js';
import { useCanEditMap } from './useCanEditMap.js';
import { ShowcaseView } from './ShowcaseView.js';
import { isOpenTour, pickAudience, readStoredAudience, tourEntries } from './showcase.js';
import { TOUR_DEFAULT, serializeUrlState } from './urlState.js';
import { readStoreUrlState } from './useUrlState.js';
import { showToast } from './toast.js';
import { BookmarkStar, MyBookmarks, PinButton, StartHere, useWikiBookmarks, WikiBookmarksContext, WIKI_BOOKMARKS_CSS } from './WikiBookmarks.js';
import { DocsFillButton } from './DocsFillButton.js';
import { NewPageForm, NewPagePath, NewPagePathProblem } from './WikiNewPage.js';
import { NotLiveBanner, pendingEdits, pendingPageHits, SavedBanner, type PendingEdit } from './WikiWaiting.js';
import { WikiSetupCard } from './WikiSetupCard.js';
import { ChangeRequestBadge, SHOWCASE_WRONG_CSS, ThisIsWrong, WaitingFixBadge } from './ShowcaseWrong.js';
import { SuggestChangeLink, SuggestIdeaButton } from './SuggestProposal.js';
import { SHOWCASE_ASK_CSS, ShowcaseAskPanel } from './ShowcaseAskPanel.js';
import { DocChangesSection, ReaderAsksSection } from './ShowcaseReview.js';
import { useIsMapAdmin } from './SetupView.js';
import { ReaderVisibilityPanel } from './ReaderVisibilityPanel.js';
import { ProposalMarker, ProposalsPane, WIKI_PROPOSALS_CSS, YourInput, useDecidedSinceLastVisit, type ProposalsPaneState } from './WikiProposals.js';
import { CanYouHelp } from './CanYouHelp.js';
import { needsEditor, QuestionNote, questionOfItem, useWikiQuestions, WikiQuestionsPane } from './WikiQuestions.js';
import { DecisionsPane, PageDecisions, type DecisionLinks } from './WikiDecisions.js';
import { PeoplePane } from './WikiPeople.js';
import { mapTopicStore, TopicSelect, WikiTopicsPane } from './WikiTopics.js';
import { MainPageLink, MapLabel, WikiPageGroups } from './WikiPageList.js';
import { ProductWikiRail, searchRowStyle, takeNewPage, useProductWiki } from './ProductWiki.js';
import { productPageHref, productWikiHref } from './mapOrder.js';
import { WikiMore, WIKI_MORE_CSS } from './WikiMore.js';
import { START_UNSORTED, WikiStart, WIKI_START_CSS } from './WikiStart.js';
import { landsOnTour } from './InviteWelcome.js';

// ── Palette (same slate + indigo every view carries) ────────────────

const PAPER = '#f8fafc';
const RAISED = '#ffffff';
const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const ACCENT_SOFT = '#eef2ff';
const DANGER = '#b91c1c';
const WARN = '#b45309';

const POLL_MS = 60_000;
const TEXTS_AFTER_MS = 300;
const NO_TOPICS: WikiTopic[] = [];
/** The wiki's Ask panel names no showcase chapters (an open tour's does). */
const NO_CHAPTERS: [] = [];

interface EditState {
  mapId: string;
  path: string;
  /** The blob the draft started from — the server refuses the proposal if the doc moved on. Null = a new page. */
  baseSha: string | null;
  /** Text as loaded, line endings normalised to LF (a textarea only ever yields LF), without hard-break marks (`hideLineBreaks`). */
  original: string;
  /** The same text with its hard-break marks, kept only when it has some: saving puts them back (`withLineBreaks`). */
  marked?: string;
  draft: string;
  /** The doc as loaded, kept only when it has CRLF endings: the proposal puts them back (`restoreLineEndings`). */
  raw?: string;
  message: string;
  preview: boolean;
  /** A new page's topic; none = not sorted. */
  topicId?: string | null;
}

/**
 * An unsaved draft outlives the view: switching tabs or maps unmounts it.
 * One draft per map, per browser tab (sessionStorage); try/catch because
 * storage can be full or blocked.
 */
const draftKey = (mapId: string) => `mb-docs-draft:${mapId}`;

function readDraft(mapId: string): EditState | null {
  try {
    const raw = sessionStorage.getItem(draftKey(mapId));
    const d = raw ? (JSON.parse(raw) as EditState & { crlf?: boolean }) : null;
    if (!d || d.mapId !== mapId || typeof d.draft !== 'string') return null;
    // A draft stored before `raw` existed said only "the doc was CRLF".
    if (d.crlf && d.raw === undefined) d.raw = d.original.replace(/\n/g, '\r\n');
    return { ...d, preview: false };
  } catch {
    return null;
  }
}

function writeDraft(mapId: string, edit: EditState | null) {
  try {
    if (edit) sessionStorage.setItem(draftKey(mapId), JSON.stringify(edit));
    else sessionStorage.removeItem(draftKey(mapId));
  } catch {
    // Not persisted (quota) — and an older stored draft must not come back
    // later as "your unsaved edit". The in-memory draft still works.
    try {
      sessionStorage.removeItem(draftKey(mapId));
    } catch {
      // Storage blocked altogether.
    }
  }
}

/** What changes in a list without a commit: the topics and whose list they are, which page has which, who chose it and which come first, and a title the server could not read before. */
const topicsKey = (list: api.RepoDocsList) =>
  JSON.stringify([list.topics ?? [], list.sharedTopics ?? null, list.docs.map((d) => [d.topicId ?? null, d.topicByAi ?? null, d.topicWeakFit ?? null, d.topicFirst ?? null, d.title ?? null]), list.topicSuggestionWaits ?? null]);

/** The text a save writes (LF endings), and the preview shows: the lines the person typed stay lines. */
const savedText = (edit: EditState) => withLineBreaks(edit.marked ?? edit.original, edit.draft);

const MARKDOWN_PLUGINS = [remarkGfm, remarkHeadingIds];

interface Proposed {
  path: string;
  /** The version the edit was made against — tells the proposed edit apart from a later one of the same doc. Null = a new page. */
  baseSha: string | null;
  number: number;
  url: string;
  /** Null = live. Else why it is not, yet. */
  waits: string | null;
}

/**
 * A proposal outlives the view, like the draft: leaving the tab while the
 * PR is being opened must neither lose its link nor let the restored draft
 * open a second one. Per map — the view that is mounted when it settles
 * shows it; if none is, the next one does.
 */
const pendingProposals = new Map<string, Promise<Proposed>>();
const unseenProposals = new Map<string, Proposed>();
/** Maps whose first visit already opened the tour (this page load): once, not on every return to the Wiki tab. */
const landedOnTour = new Set<string>();

function startProposal(mapId: string, input: Parameters<typeof api.proposeRepoDocEdit>[1]): Promise<Proposed> {
  const p = api.proposeRepoDocEdit(mapId, input).then((res) => {
    // Even with the view gone: the draft is a PR now — unless the stored
    // draft is already a different edit, begun while this one was in flight.
    const stored = readDraft(mapId);
    if (!stored || (stored.path === input.path && stored.baseSha === input.baseSha)) writeDraft(mapId, null);
    const done = { path: res.path, baseSha: input.baseSha, ...res.pullRequest, waits: res.live ? null : (res.reason ?? 'the change has to be merged first') };
    unseenProposals.set(mapId, done);
    return done;
  });
  pendingProposals.set(mapId, p);
  const clear = () => {
    if (pendingProposals.get(mapId) === p) pendingProposals.delete(mapId);
  };
  p.then(clear, clear);
  return p;
}

export function DocsView() {
  const mapId = useMindmapStore((s) => s.currentMapId);
  // The server decides in the end (the propose route needs edit).
  const canEdit = useCanEditMap();
  const isAdmin = useIsMapAdmin();
  // "Ask about this project" and "Suggest topics": only where the map's AI policy lets them run.
  const { chat: askOn, structured: canSuggestTopics } = useAiCapabilities(mapId);
  /** The main pane shows "Docs written from questions" instead of the page (admins). */
  const [showChanges, setShowChanges] = useState(false);
  /** The main pane shows "What readers may see" (admins, Team onboarding 2/6). */
  const [showVisibility, setShowVisibility] = useState(false);
  /**
   * The main pane shows the proposals (Contributions 3/5): the list, one
   * paragraph's, or one. The open one is `?proposal=<nodeId>` (store
   * wikiProposal, urlState.ts) — the link the proposer's message, the
   * credit line and a reader sharing it in chat carry.
   */
  const linkedProposal = useMindmapStore((s) => s.wikiProposal);
  const setWikiProposal = useMindmapStore((s) => s.setWikiProposal);
  const [proposalPane, setProposalPane] = useState<ProposalsPaneState | null>(() => (linkedProposal ? { nodeId: linkedProposal, paragraph: null } : null));
  /** The proposal this view last wrote to the store — a different one came from outside (Back, a link). */
  const wroteProposal = useRef<string | null>(linkedProposal);
  useEffect(() => {
    if (linkedProposal === wroteProposal.current) return;
    wroteProposal.current = linkedProposal;
    setProposalPane((cur) => (linkedProposal ? { nodeId: linkedProposal, paragraph: null } : cur?.nodeId ? null : cur));
  }, [linkedProposal]);
  const openProposalId = proposalPane?.nodeId ?? null;
  useEffect(() => {
    if (openProposalId === wroteProposal.current) return;
    wroteProposal.current = openProposalId;
    setWikiProposal(openProposalId);
  }, [openProposalId, setWikiProposal]);
  /** The main pane shows the Decisions page (Onboarding 4/6). */
  const [showDecisions, setShowDecisions] = useState(false);
  /** The main pane shows the People page (Onboarding 6/6), "Edit topics" (edit), or the text of a save that is not live yet (its change's id). One state: closing People closes all. */
  const [sidePane, setSidePane] = useState<'people' | 'topics' | 'questions' | { waiting: string } | null>(null);
  const showPeople = sidePane === 'people';
  const showTopics = sidePane === 'topics' && canEdit;
  const showQuestions = sidePane === 'questions' && canEdit;
  const setShowPeople = (on: boolean) => setSidePane(on ? 'people' : null);
  const [edit, setEdit] = useState<EditState | null>(null);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<{ code?: string; message: string } | null>(null);
  const [proposed, setProposed] = useState<Proposed | null>(null);
  const [restored, setRestored] = useState(false);
  const dirty = !!edit && edit.draft !== edit.original;
  /** The editor holds a page that isn't in the repo yet. */
  const creating = edit?.baseSha === null;
  /** "New page" was pressed: the sidebar asks for the title. */
  const [askTitle, setAskTitle] = useState(false);
  /** What the map-wide search asked for (store.ts SearchRequest); taken once the list is in (below). */
  const searchRequest = useMindmapStore((s) => s.searchRequest);
  const clearSearchRequest = useMindmapStore((s) => s.clearSearchRequest);
  /** The text typed there, for the New page form and the Ask box. */
  const [newTitle, setNewTitle] = useState('');
  const [askPrefill, setAskPrefill] = useState<{ id: number; text: string } | null>(null);
  /** Set synchronously: two submits before a re-render (Ctrl+Enter repeat) must not open two PRs. */
  const inFlight = useRef(false);
  const [list, setList] = useState<api.RepoDocsList | null>(null);
  const [listError, setListError] = useState<{ code?: string; message: string } | null>(null);
  /** The page open or being opened; null = the start page. */
  const [selected, setSelected] = useState<string | null>(null);
  /** The topic whose pages the start page lists. */
  const [startTopic, setStartTopic] = useState<string | null>(null);
  /** The link names a section but no page: one copied when the wiki opened on the overview. Opened once that is known. */
  const [overviewSection, setOverviewSection] = useState<string | null>(null);
  // Wiki bookmarks: the reader's own "My bookmarks" (2/3) and the team's "Start here" (3/3).
  const bookmarks = useWikiBookmarks(mapId);
  const [doc, setDoc] = useState<api.RepoDocText | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  /** The start page's large box is on screen; set below, where that is known. */
  const startSearch = useRef(false);
  // The sidebar has no box then: a search left in it would hide pages for no visible reason.
  useLayoutEffect(() => {
    if (startSearch.current && filter) setFilter('');
  });
  /** The doc-drift sweep's runs on this map — the pages' freshness. Empty when the sweep never ran. */
  const [driftRuns, setDriftRuns] = useState<DocDriftRun[]>([]);
  const nodes = useMindmapStore((s) => s.nodes);
  const selectNode = useMindmapStore((s) => s.selectNode);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  /** Texts of the wiki pages (search), by blob sha. */
  const [texts, setTexts] = useState<PageTexts>(new Map());
  /** The first full read of the texts is in. */
  const [textsLoaded, setTextsLoaded] = useState(false);
  const textsRef = useRef(texts);
  textsRef.current = texts;
  const storePage = useMindmapStore((s) => s.wikiPage);
  const setWikiPage = useMindmapStore((s) => s.setWikiPage);
  const setWikiAt = useMindmapStore((s) => s.setWikiAt);
  /** The open tour (`?tour=`); null = a page shows. */
  const tour = useMindmapStore((s) => s.wikiTour);
  const setWikiTour = useMindmapStore((s) => s.setWikiTour);
  const mapName = useMindmapStore((s) => s.currentMap?.name ?? s.maps.find((m) => m.id === s.currentMapId)?.name ?? '');
  const mapDescription = useMindmapStore((s) => s.currentMap?.description);
  const mapProductId = useMindmapStore((s) => s.currentMap?.productId ?? null);
  const mapProductName = useMindmapStore((s) => s.currentMap?.productName ?? 'Product');
  /** Opened from the product wiki (`?product=`): its sidebar has the place of the map's page list. */
  const inProduct = mapProductId !== null && new URLSearchParams(window.location.search).get('product') === mapProductId ? mapProductId : null;
  const productWiki = useProductWiki(inProduct);
  const setMapSearchOpen = useMindmapStore((s) => s.setMapSearchOpen);
  const showcasePending = useMindmapStore((s) => s.showcasePending);
  const access = useMindmapStore((s) => s.mapAccess);
  /** The Wiki was opened on a named page, doc or tour (a link): the first visit doesn't redirect to the tour. */
  const deepLinked = useRef(false);
  /** The map's showcase, for the Tours list; null until read (or unreadable). */
  const [showcase, setShowcase] = useState<ShowcaseData | null>(null);
  /** The page this view last wrote to the store — a different one came from outside (Back, a link). */
  const wrotePage = useRef<string | null | undefined>(undefined);
  /** Open asks "Can you help?" lists, for the closed "More" line. */
  const [helpCount, setHelpCount] = useState(0);
  /** Bumped to read the open doc again after a failed read. */
  const [retry, setRetry] = useState(0);
  const pendingHash = useRef<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** On a phone the start page scrolls together with the sidebar below it. */
  const gridRef = useRef<HTMLDivElement>(null);
  const scrollStartToTop = () => {
    bodyRef.current?.scrollTo({ top: 0 });
    gridRef.current?.scrollTo({ top: 0 });
  };
  const mapRef = useRef(mapId);
  mapRef.current = mapId;
  const listRef = useRef(list);
  listRef.current = list;
  const mounted = useRef(false);
  useEffect(() => {
    // Set here, not in useRef: StrictMode runs this cleanup and re-mounts.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadList = useCallback(async () => {
    if (!mapId) return;
    try {
      const next = await api.listRepoDocs(mapId);
      // The map changed while this was in flight — not this view's list.
      if (mapRef.current !== mapId) return;
      // Same tree and same topics = nothing changed; keeping the object keeps the open doc mounted.
      setList((prev) => (prev && prev.treeSha === next.treeSha && prev.repo.branch === next.repo.branch && topicsKey(prev) === topicsKey(next) ? prev : next));
      setListError(null);
    } catch (err) {
      if (mapRef.current !== mapId) return;
      // A failed re-list keeps what is on screen; only a first load shows the error.
      if (!listRef.current) setListError(err instanceof api.ApiError ? { code: err.code, message: err.message } : { message: String(err) });
    }
  }, [mapId]);

  /** Leaving the editor with changes asks first. */
  const dropEdit = () => {
    if (edit) writeDraft(edit.mapId, null);
    setEdit(null);
    setEditError(null);
    setRestored(false);
  };

  const leaveEdit = (): boolean => {
    if (dirty && !window.confirm('Discard your unsaved edit?')) return false;
    dropEdit();
    return true;
  };

  const leaveRef = useRef(leaveEdit);
  leaveRef.current = leaveEdit;

  /** Opens a page, or the start page (null). False when the reader stayed with an unsaved edit. */
  const select = (path: string | null): boolean => {
    if (edit && !leaveEdit()) return false;
    setWikiTour(null);
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
    setProposalPane(null);
    setDocError(null);
    if (path === selected) setRetry((n) => n + 1);
    else setSelected(path);
    return true;
  };

  const goHome = () => {
    if (!select(null)) return;
    setStartTopic(null);
    setAskPrefill(null);
    scrollStartToTop();
  };

  // A closed tab or a reload loses even the stored draft's context — ask.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ''; // older Chrome / Safari need it to show the prompt
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Keep a changed draft across tab and map switches. Removal is explicit
  // (dropEdit) — a null `edit` also means "just mounted, not restored yet".
  // Debounced: a large doc serialised on every keystroke would lag typing.
  // An unmount within the window flushes, so a quick tab switch keeps it.
  const latestDraft = useRef<{ edit: EditState | null; dirty: boolean }>({ edit, dirty });
  latestDraft.current = { edit, dirty };
  // After a save the editor stays open until the lists are read again: its
  // text is saved by then and must not come back as "your unsaved edit".
  const keepDraft = useCallback(() => {
    const { edit: last, dirty: lastDirty } = latestDraft.current;
    if (!last) return;
    const done = unseenProposals.get(last.mapId);
    const saved = done?.path === last.path && done.baseSha === last.baseSha;
    writeDraft(last.mapId, lastDirty && !saved ? last : null);
  }, []);
  useEffect(() => {
    if (!edit) return;
    const t = setTimeout(keepDraft, 400);
    return () => clearTimeout(t);
  }, [edit, dirty, keepDraft]);
  useEffect(() => {
    return keepDraft;
  }, [keepDraft]);

  const startEdit = () => {
    if (!doc || !mapId) return;
    const text = doc.text.replace(/\r\n/g, '\n');
    const original = hideLineBreaks(text);
    const marked = original === text ? undefined : text;
    const raw = doc.text.includes('\r\n') ? doc.text : undefined;
    setEdit({ mapId, path: doc.path, baseSha: doc.sha, original, marked, draft: original, raw, message: '', preview: false });
    setEditError(null);
    setProposed(null);
    setRestored(false);
  };

  /** "Edit page" from somewhere else: the editor opens once the page is read. */
  const editWanted = useRef<string | null>(null);
  const editPage = (path: string) => {
    if (edit && !leaveEdit()) return;
    if (doc?.path === path) {
      // Read already: only what covers it closes.
      void openFromAsk(path, null);
      startEdit();
      return;
    }
    editWanted.current = path;
    select(path);
  };
  useEffect(() => {
    if (!doc || editWanted.current === null) return;
    const wanted = editWanted.current === doc.path;
    editWanted.current = null;
    if (wanted && canEdit && doc.utf8 !== false) startEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);

  /** The editor on a page that isn't there yet. The page read before stays selected: Cancel goes back to it. */
  const startNewPage = (title: string, path: string, topicId: string | null) => {
    if (!mapId || (edit && !leaveEdit())) return;
    setWikiTour(null);
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
    setProposalPane(null);
    setAskTitle(false);
    setNewTitle('');
    setFilter('');
    const text = `# ${title.trim().replace(/\s+/g, ' ')}\n\n`;
    setEdit({ mapId, path, baseSha: null, original: text, draft: text, message: '', preview: false, topicId });
    setEditError(null);
    setProposed(null);
    setRestored(false);
    bodyRef.current?.scrollTo({ top: 0 });
  };

  /** Follow a proposal of `forMap` — one started here, or one still in flight from before a remount. */
  const awaitProposal = async (forMap: string, p: Promise<Proposed>) => {
    inFlight.current = true;
    setSaving(true);
    setEditError(null);
    try {
      const done = await p;
      // The new text, or the change that waits, is on screen when the editor closes.
      const [, pending] = await Promise.all([done.waits === null ? loadList() : undefined, loadWaitingChanges()]);
      // Gone, or showing another map: the view showing this map next picks it up.
      if (!mounted.current || mapRef.current !== forMap) return;
      unseenProposals.delete(forMap);
      setProposed(done);
      // Close the editor only on the edit that was proposed — not on one
      // of another doc started while the PR was being opened.
      const current = latestDraft.current.edit;
      if (!current || (current.path === done.path && current.baseSha === done.baseSha)) {
        latestDraft.current = { edit: null, dirty: false }; // a draft timer may fire before the next render
        setEdit(null);
        setRestored(false);
        if (done.baseSha === null) {
          const waiting = pending?.find((c) => c.edit && c.pr.number === done.number);
          if (done.waits === null) setSelected(done.path);
          else if (waiting) setSidePane({ waiting: waiting.id });
        }
      }
    } catch (err) {
      if (!mounted.current || mapRef.current !== forMap) return;
      setEditError(err instanceof api.ApiError ? { code: err.code, message: err.message } : { message: String(err) });
      // The server just re-read the branch; re-list so "Discard and reload" gets the new version.
      // A new page's path was taken meanwhile: the fresh list offers to open that page.
      if (err instanceof api.ApiError && (err.code === 'CONFLICT' || err.code === 'EXISTS')) void loadList();
    } finally {
      if (mapRef.current === forMap) {
        inFlight.current = false;
        setSaving(false);
      }
    }
  };

  // Docs PRs waiting for a person: "A fix is waiting" on the paragraph a fix replaces, a banner for the rest of the page.
  // For editors also the pages saved but not live yet.
  const [waitingChanges, setWaitingChanges] = useState<WaitingDocChange[]>([]);
  const loadWaitingChanges = useCallback(async () => {
    if (!mapId) return null;
    const next = await api.listWaitingDocChanges(mapId).catch(() => null);
    if (next && mapRef.current === mapId) setWaitingChanges(next);
    return next;
  }, [mapId]);
  useEffect(() => {
    setWaitingChanges([]);
    void loadWaitingChanges();
    const onPush = () => void loadWaitingChanges();
    // One merged by hand on the forge, without a push webhook.
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') void loadWaitingChanges();
    }, POLL_MS);
    window.addEventListener('ws:docs', onPush);
    return () => {
      clearInterval(tick);
      window.removeEventListener('ws:docs', onPush);
    };
  }, [loadWaitingChanges]);
  const pending = useMemo(() => pendingEdits(waitingChanges), [waitingChanges]);
  // From here on the page's own "not live yet" says it, and goes away with the change.
  useEffect(() => {
    if (proposed && proposed.waits !== null && pending.some((c) => c.pr.number === proposed.number)) setProposed(null);
  }, [proposed, pending]);
  /** The waiting change whose text is on screen; gone from the list = live or closed, and the page behind it shows. */
  const openPending = sidePane !== null && typeof sidePane === 'object' ? pending.find((c) => c.id === sidePane.waiting) : undefined;
  const openPendingId = openPending?.id ?? null;
  const [pendingText, setPendingText] = useState<{ id: string; path: string; text: string } | { id: string; error: string } | null>(null);
  useEffect(() => {
    setPendingText(null);
    if (!mapId || !openPendingId) return;
    let cancelled = false;
    api.readWaitingDocText(mapId, openPendingId).then(
      (t) => {
        if (!cancelled) setPendingText(t);
      },
      (err) => {
        if (!cancelled) setPendingText({ id: openPendingId, error: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mapId, openPendingId]);
  const showPending = (id: string) => {
    if (edit && !leaveEdit()) return;
    setWikiTour(null);
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setProposalPane(null);
    setAskTitle(false);
    setNewTitle('');
    setSidePane({ waiting: id });
    bodyRef.current?.scrollTo({ top: 0 });
  };
  /** Where no new page can go: the pages there are, and the new ones that wait. */
  const takenPaths = useMemo(
    () => new Set([...(list?.docs.map((d) => d.path) ?? []), ...pending.filter((c) => c.edit.created).map((c) => c.path)]),
    [list, pending],
  );
  const openTaken = (path: string) => {
    const waiting = list?.docs.some((d) => d.path === path) ? undefined : pending.find((c) => c.edit.created && c.path === path);
    if (waiting) showPending(waiting.id);
    else select(path);
  };

  /** Something was written, and a new page has a free, valid path. */
  const canPropose = !!edit && dirty && (!creating || (!newDocPathProblem(edit.path) && !findDocPath(takenPaths, edit.path)));

  const propose = () => {
    if (!mapId || !edit || !canPropose || inFlight.current || pendingProposals.has(mapId)) return;
    const p = startProposal(mapId, {
      path: edit.path,
      text: edit.raw === undefined ? savedText(edit) : restoreLineEndings(edit.raw, savedText(edit)),
      baseSha: edit.baseSha,
      message: edit.message.trim() || undefined,
      // A topic deleted since the draft was begun is left out, as is one for a file outside the wiki.
      topicId: creating && canHaveWikiTopic(edit.path) ? topics.find((t) => t.id === edit.topicId)?.id : undefined,
    });
    void awaitProposal(mapId, p);
  };

  // A different map is a different repo: start over — with that map's
  // stored draft, if one was left there.
  useEffect(() => {
    const saved = mapId ? readDraft(mapId) : null;
    // A PR opened after the view was left (its draft is gone by then).
    // Dropped from `unseenProposals` once shown (below), not here — StrictMode runs this twice.
    const done = mapId ? unseenProposals.get(mapId) : undefined;
    const pending = mapId ? pendingProposals.get(mapId) : undefined;
    setList(null);
    listRef.current = null;
    setListError(null);
    // A link from another tab (Showcase "Where this lives") names the doc to open.
    const queued = mapId ? queuedDoc(mapId) : null;
    // A deep link (`?page=`) names the page too, and maybe its section (`?at=`).
    const linked = useMindmapStore.getState().wikiPage;
    pendingHash.current = queued ? queued.hash : useMindmapStore.getState().wikiAt;
    deepLinked.current = !!(queued || linked || useMindmapStore.getState().searchRequest?.view === 'wiki' || useMindmapStore.getState().wikiTour !== null || useMindmapStore.getState().wikiAt);
    wrotePage.current = linked;
    const start = queued?.path ?? linked ?? saved?.path ?? done?.path ?? null;
    setSelected(start);
    setOverviewSection(start || useMindmapStore.getState().wikiTour !== null ? null : useMindmapStore.getState().wikiAt);
    setStartTopic(null);
    setTexts(new Map());
    textsRef.current = new Map();
    setTextsLoaded(false);
    setDoc(null);
    setDocError(null);
    setEdit(saved);
    setAskTitle(false);
    setNewTitle('');
    setAskPrefill(null);
    setRestored(!!saved && !pending);
    setEditError(null);
    setProposed(done ?? null);
    inFlight.current = false;
    setSaving(false);
    if (mapId && pending) void awaitProposal(mapId, pending);
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadList]);

  // The sweep runs weekly: its runs are read once per map.
  useEffect(() => {
    setDriftRuns([]);
    if (!mapId) return;
    let cancelled = false;
    api.listDocDriftRuns(mapId).then(
      (r) => {
        if (!cancelled) setDriftRuns(r.runs);
      },
      () => {
        // No runs to show (no access, server down) — the pages just carry no freshness.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mapId]);

  // The Tours list: the server holds a draft back from all but the admins. The open tour reports its own
  // reloads (publish, quick build) through onLoaded.
  useEffect(() => {
    setShowcase(null);
    if (!mapId) return;
    let cancelled = false;
    readShowcase(mapId).then(
      (r) => {
        if (!cancelled) setShowcase(r);
      },
      () => {},
    );
    return () => {
      cancelled = true;
      forgetShowcase();
    };
  }, [mapId]);

  // First visit of an invited person (their welcome still up) to a map with
  // a published tour: the tour, not the README (pnpm, Keycloak, SQL).
  useEffect(() => {
    if (!mapId || landedOnTour.has(mapId) || !access || access.mapId !== mapId || !showcase) return;
    if (!landsOnTour({ welcome: access.welcome, published: showcase.showcase?.mapId === mapId && showcase.showcase.status === 'published', deepLinked: deepLinked.current })) return;
    landedOnTour.add(mapId);
    if (tour === null && !edit) setWikiTour(TOUR_DEFAULT);
  }, [mapId, access, showcase, tour, edit, setWikiTour]);

  useEffect(() => {
    if (proposed && mapId) unseenProposals.delete(mapId);
  }, [proposed, mapId]);

  useEffect(() => {
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
  }, [mapId]);

  useEffect(() => {
    const onPush = () => void loadList();
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') void loadList();
    }, POLL_MS);
    window.addEventListener('ws:docs', onPush);
    return () => {
      clearInterval(tick);
      window.removeEventListener('ws:docs', onPush);
    };
  }, [loadList]);

  // Read the texts of the wiki pages, for the search — again only for a blob whose sha moved,
  // and a moment after the list, so that what is on screen loads first.
  useEffect(() => {
    if (!mapId || !list) return;
    let cancelled = false;
    const start = setTimeout(() => {
      void readPageTexts(mapId, list.docs, textsRef.current, () => cancelled || mapRef.current !== mapId).then((next) => {
        if (!next) return;
        setTexts(next);
        setTextsLoaded(true);
      });
    }, TEXTS_AFTER_MS);
    return () => {
      cancelled = true;
      clearTimeout(start);
    };
  }, [mapId, list]);

  const wiki = useMemo(
    () => (list ? wikiOf(list, texts) : null),
    [list, texts],
  );
  const topics = list?.topics ?? NO_TOPICS;
  const topicStore = useMemo(() => mapTopicStore(mapId ?? ''), [mapId]);
  const topicOf = useMemo(() => (wiki ? topicNames(wiki) : new Map<string, string>()), [wiki]);
  /** Pages whose topic the AI chose and nobody confirmed; the server tells editors only. */
  const sortedByAi = useMemo(() => new Set(list?.docs.filter((d) => d.topicByAi).map((d) => d.path)), [list]);
  /** Of those, the ones it found no good topic for. */
  const weakFit = useMemo(() => new Set(list?.docs.filter((d) => d.topicWeakFit).map((d) => d.path)), [list]);
  /** The topic a new page starts with:the one of the page on screen, or the one open on the start page. */
  const viewedTopic = selected ? list?.docs.find((d) => d.path === selected)?.topicId ?? null : startTopic === START_UNSORTED ? null : startTopic;
  // Deferred: the letter shows in the box before the list is worked out.
  const query = useDeferredValue(filter);
  // Converted once per set of texts, and only while somebody searches; each keystroke then only compares.
  const searching = query.trim() !== '';
  const searchIndex = useMemo(
    () =>
      searching && wiki ? indexWiki(searchablePages(wiki, texts)) : null,
    [searching, wiki, texts],
  );
  const hits = useMemo(() => (searchIndex && list ? mainHitsFirst(searchWiki(searchIndex, query), mainPageOf(list)) : null), [searchIndex, query, list]);
  const freshness = useMemo(
    () => (list && driftRuns.length > 0 ? wikiFreshness(driftRuns, list.docs, (id) => nodes[id]?.text) : new Map<string, WikiFreshness>()),
    [driftRuns, list, nodes],
  );

  // A page that isn't there, or was deleted upstream → the start page. Not
  // while a draft is open: it stays on screen (see `editGone`).
  useEffect(() => {
    if (!list || edit || !selected) return;
    if (!list.docs.some((d) => d.path === selected)) setSelected(null);
  }, [list, selected, edit]);

  useEffect(() => {
    if (!overviewSection || !wiki || (!selected && !wiki.overview && !textsLoaded)) return;
    setOverviewSection(null);
    if (selected || !wiki.overview) return;
    pendingHash.current = overviewSection;
    wrotePage.current = wiki.overview;
    setWikiPage(wiki.overview);
    // A page change clears the section.
    setWikiAt(overviewSection);
    setSelected(wiki.overview);
  }, [overviewSection, selected, textsLoaded, wiki, setWikiPage, setWikiAt]);

  // The open page goes to the URL (`?page=`); the start page is the bare `?view=wiki`.
  useEffect(() => {
    // A section link without a page: the effect above is about to open the overview.
    if (!list || overviewSection || (selected && !list.docs.some((d) => d.path === selected))) return;
    const live = useMindmapStore.getState().wikiPage;
    // Back or a link came in since the last render: don't write over it, the effect below follows it.
    if (live !== wrotePage.current) return;
    wrotePage.current = selected;
    if (live !== selected) setWikiPage(selected);
  }, [selected, list, overviewSection, setWikiPage]);

  // …and back: Back / Forward, or a link, changed the page.
  useEffect(() => {
    // The store as it is now, not as rendered: the effect above may just have
    // written, and its previous value would look like a link — the two would
    // then undo each other without end.
    const live = useMindmapStore.getState().wikiPage;
    if (live === wrotePage.current) return;
    wrotePage.current = live;
    if (live !== selected && leaveRef.current()) {
      setDocError(null);
      pendingHash.current = useMindmapStore.getState().wikiAt;
      setSelected(live);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storePage]);

  /** The doc being edited was deleted or renamed on the branch. */
  const editGone = !!edit && !creating && !!list && !list.docs.some((d) => d.path === edit.path);

  const selectedSha = list?.docs.find((d) => d.path === selected)?.sha ?? null;

  // Load when the pick changes or its content does (sha moved).
  useEffect(() => {
    if (!selected) {
      // Opened again from the start page, a doc counts as new: it scrolls to its section.
      setDoc(null);
      setDocError(null);
      scrollStartToTop();
    }
    if (!mapId || !selected || !selectedSha) return;
    if (doc?.path === selected && doc.sha === selectedSha) return;
    let cancelled = false;
    api.readRepoDoc(mapId, selected).then(
      (d) => {
        if (cancelled) return;
        const isNewDoc = doc?.path !== d.path;
        setDoc(d);
        setDocError(null);
        if (isNewDoc && !pendingHash.current) bodyRef.current?.scrollTo({ top: 0 });
      },
      (err) => {
        if (!cancelled) setDocError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
    // `doc` is read only to skip a redundant fetch; it must not retrigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapId, selected, selectedSha, retry]);

  // What the reader came for is on screen, or can't be: now the calls that waited for it (wikiStart.ts).
  const pageShows = listError !== null || (list !== null && (!selectedSha || doc?.path === selected || docError !== null));
  useEffect(() => {
    if (pageShows) wikiShown();
  }, [pageShows]);

  // A link to `other.md#section` lands on the section once the doc is in.
  useEffect(() => {
    // The queued doc (if any) is open now — not read in the mount effect,
    // which StrictMode runs twice.
    if (doc) clearQueuedDoc();
    const hash = pendingHash.current;
    if (!doc || !hash) return;
    pendingHash.current = null;
    requestAnimationFrame(() => scrollToAnchor(bodyRef.current, hash));
  }, [doc]);

  const docPaths = useMemo(() => new Set(list?.docs.map((d) => d.path) ?? []), [list]);
  const askRepo = useMemo(() => (list ? { docPaths, fileWebUrlBase: list.repo.fileWebUrlBase } : null), [list, docPaths]);

  /** A wiki page an answer names (a source, the page an "Add this to the docs" wrote). */
  const openFromAsk = async (path: string, hash: string | null) => {
    const forMap = mapId;
    // Just merged: not in the list on screen yet — re-list first.
    if (!listRef.current?.docs.some((d) => d.path === path)) await loadList();
    if (mapRef.current !== forMap) return;
    // A new page's editor covers the selected page: leave it to get there.
    if (creating && !leaveRef.current()) return;
    setWikiTour(null);
    if (path === selected) {
      setShowChanges(false);
      setShowVisibility(false);
      setShowDecisions(false);
      setShowPeople(false);
      setProposalPane(null);
      // After the render: coming from a tour, the page is not mounted yet.
      // Not read yet: the doc scrolls there itself once it is in.
      if (hash && doc?.path !== path) pendingHash.current = hash;
      else if (hash) requestAnimationFrame(() => scrollToAnchor(bodyRef.current, hash));
      return;
    }
    if (edit && !creating && !leaveEdit()) return;
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
    setProposalPane(null);
    setDocError(null);
    pendingHash.current = hash;
    setSelected(path);
  };

  // "New page" in the product wiki, for this map.
  useEffect(() => {
    if (!list || !mapId) return;
    const page = takeNewPage(mapId);
    if (page) startNewPage(page.title, page.path, page.topicId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, mapId]);

  // The map-wide search (MapSearch.tsx) sent the reader here.
  useEffect(() => {
    if (!list || searchRequest?.view !== 'wiki') return;
    clearSearchRequest();
    switch (searchRequest.action) {
      case 'page':
        if (!searchRequest.hash) bodyRef.current?.scrollTo({ top: 0 });
        void openFromAsk(searchRequest.path, searchRequest.hash);
        break;
      case 'filter':
        setFilter(searchRequest.query);
        break;
      case 'new-page':
        setNewTitle(searchRequest.title);
        setAskTitle(true);
        break;
      case 'waiting-page':
        showPending(searchRequest.id);
        break;
      case 'ask':
        // A tour has the page's place, and its own Ask box.
        setWikiTour(null);
        setAskPrefill({ id: Date.now(), text: searchRequest.text });
        break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchRequest, list]);

  // "Wiki edits need approval first" (map admins).
  const approvalFirst = useMindmapStore((s) => s.currentMap?.wikiEditsNeedApproval === true);
  const updateMapSettings = useMindmapStore((s) => s.updateMapSettings);
  const changeApprovalFirst = async (on: boolean) => {
    if (!(await updateMapSettings({ wikiEditsNeedApproval: on }))) showToast('The setting could not be saved', undefined, { warn: true });
  };

  // "This is wrong" (Wiki 4/5): the open tickets on wiki paragraphs, for the badges.
  const noAi = useMindmapStore((s) => s.currentMap?.aiPolicy === 'none');

  // "Sort new pages with AI" (map admins); on unless switched off.
  const aiSorts = useMindmapStore((s) => s.currentMap?.aiSortWikiPages !== false) && !noAi;
  const changeAiSorts = async (on: boolean) => {
    if (!(await updateMapSettings({ aiSortWikiPages: on }))) showToast('The setting could not be saved', undefined, { warn: true });
  };
  // "Ask people the open questions on wiki pages" (map admins).
  const asksQuestions = useMindmapStore((s) => s.currentMap?.askWikiQuestions === true);
  const changeAsksQuestions = async (on: boolean) => {
    if (!(await updateMapSettings({ askWikiQuestions: on }))) showToast('The setting could not be saved', undefined, { warn: true });
  };
  const { list: questionList, reload: reloadQuestions } = useWikiQuestions(mapId, asksQuestions);
  const [changeRequests, setChangeRequests] = useState<ShowcaseChangeRequest[]>([]);
  const loadChangeRequests = useCallback(async () => {
    if (!mapId) return;
    const next = await api.listWikiChangeRequests(mapId).catch(() => null);
    if (next && mapRef.current === mapId) setChangeRequests(next);
  }, [mapId]);
  useEffect(() => {
    setChangeRequests([]);
    void loadChangeRequests();
    const onPush = () => void loadChangeRequests();
    window.addEventListener('ws:docs', onPush);
    return () => window.removeEventListener('ws:docs', onPush);
  }, [loadChangeRequests]);
  // Proposals (Contributions 3/5): the sidebar list and the paragraph markers.
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const loadProposals = useCallback(async () => {
    if (!mapId) return;
    const next = await api.listMapProposals(mapId).catch(() => null);
    if (next && mapRef.current === mapId) setProposals(next.items);
  }, [mapId]);
  const proposalsMap = useRef(mapId);
  useEffect(() => {
    setProposals(null);
    // Another map: its own proposals (the first mount keeps a linked one open).
    if (proposalsMap.current !== mapId) {
      proposalsMap.current = mapId;
      setProposalPane(null);
    }
    void loadProposals();
    const onPush = () => void loadProposals();
    window.addEventListener('ws:proposals', onPush);
    return () => window.removeEventListener('ws:proposals', onPush);
  }, [loadProposals]);
  const userId = useMindmapStore((s) => s.user?.id ?? null);
  // "New since your last visit": this reader's proposals decided since they last opened the wiki.
  const freshDecided = useDecidedSinceLastVisit(mapId, proposals, userId);
  // Decisions (Onboarding 4/6): the sidebar page and "Decisions about this page".
  const [decisions, setDecisions] = useState<DecisionEntry[] | null>(null);
  const loadDecisions = useCallback(async () => {
    if (!mapId) return;
    const next = await api.listDecisions(mapId).catch(() => null);
    if (next && mapRef.current === mapId) setDecisions(next.items);
  }, [mapId]);
  useEffect(() => {
    setDecisions(null);
    setShowDecisions(false);
    setShowPeople(false);
    void loadDecisions();
    const onPush = () => void loadDecisions();
    window.addEventListener('ws:proposals', onPush);
    window.addEventListener('ws:docs', onPush);
    return () => {
      window.removeEventListener('ws:proposals', onPush);
      window.removeEventListener('ws:docs', onPush);
    };
  }, [loadDecisions]);
  // Decisions still to make (PM round, 03.12.2026): read off the map's tickets, owners by name.
  const workflow = useMindmapStore((s) => s.currentMap?.statusWorkflow);
  const computed = useMindmapStore((s) => s.computed);
  const members = useMindmapStore((s) => (s.membersMapId === mapId ? s.members : null));
  const loadMembers = useMindmapStore((s) => s.loadMembers);
  useEffect(() => {
    if (showDecisions && mapId) void loadMembers();
  }, [showDecisions, mapId, loadMembers]);
  const openDecisionList = useMemo(() => {
    if (!showDecisions) return [];
    const isDone = buildIsDonePredicate(workflow ?? []);
    const nameOf = (id: string) => members?.find((m) => m.userId === id)?.name ?? null;
    return openDecisions(
      Object.values(nodes),
      (n) => isDone(n.status) || (computed.get(n.id)?.computedProgress ?? 0) >= 100,
      nameOf,
    );
  }, [showDecisions, nodes, workflow, computed, members]);
  const decisionLinks: DecisionLinks = {
    onOpenProposal: (nodeId) => {
      if (edit && !leaveEdit()) return;
      setWikiTour(null);
      setShowDecisions(false);
      setShowPeople(false);
      setShowChanges(false);
      setShowVisibility(false);
      setProposalPane({ nodeId, paragraph: null });
      bodyRef.current?.scrollTo({ top: 0 });
    },
    onOpenDoc: (path) => void openFromAsk(path, null),
    onOpenNode: (nodeId) => selectNode(nodeId),
  };
  /** A ticket of the plan (an accepted proposal, a merge target): the map, with it selected — `?view=mindmap&node=`. */
  const openTicketOnMap = (nodeId: string) => {
    if (edit && !leaveEdit()) return;
    selectNode(nodeId);
    setActiveView('mindmap');
  };
  /** A paragraph's marker: one proposal opens straight away, more open as a list. */
  const openParagraphProposals = (paragraph: { docPath: string; quote: string }, ids: string[]) => {
    if (edit && !leaveEdit()) return;
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
    setProposalPane({ nodeId: ids.length === 1 ? ids[0] : null, paragraph });
    bodyRef.current?.scrollTo({ top: 0 });
  };

  const onFiled = useCallback(() => {
    void loadChangeRequests();
    void loadList();
    void loadProposals();
  }, [loadChangeRequests, loadList, loadProposals]);

  // The renderers below read the current doc through this ref, so their
  // identities never change: a new identity makes React remount every
  // heading, link and image of the open doc (images blank and refetch).
  const offBranch = creating ? { path: edit.path, text: edit.draft } : openPending && pendingText && 'text' in pendingText ? { path: pendingText.path, text: pendingText.text } : null;
  const liveNow = {
    // A new page's preview, or a waiting text: its links and images are relative to where it will be, not to the page behind it.
    doc:
      list && offBranch
        ? { ...offBranch, sha: '', size: 0, utf8: true, webUrl: list.repo.fileWebUrlBase + offBranch.path.split('/').map(encodeURIComponent).join('/') }
        : doc,
    docPaths,
    mapId,
    treeSha: list?.treeSha ?? '',
    changeRequests,
    waitingChanges,
    proposals: proposals ?? [],
    noAi,
    onFiled,
    openDoc: (path: string) => void openFromAsk(path, null),
    openProposals: openParagraphProposals,
    questions: questionList?.items ?? [],
    openQuestions: canEdit ? () => openQuestions() : undefined,
    answerActions: mapId
      ? { mapId, noAi, pageTitle: (path: string) => titles.get(path) ?? path, onOpenDoc: (path: string) => void openFromAsk(path, null), onEditPage: editPage, onChanged: reloadQuestions }
      : undefined,
  };
  const live = useRef(liveNow);
  live.current = liveNow;

  // Heading ids come from `remarkHeadingIds` (GitHub's numbering of repeats).
  const components = useMemo<Components>(() => {
    return {
      a: ({ node: _node, href, children, ...props }) => {
        if (href?.startsWith('#')) {
          return (
            <a {...props} href={href} onClick={(e) => { e.preventDefault(); goToSection(bodyRef.current, href.slice(1)); }}>
              {children}
            </a>
          );
        }
        const { doc, docPaths } = live.current;
        const target = doc && href ? resolveRepoLink(doc.path, href) : null;
        if (target && docPaths.has(target.path)) {
          return (
            <a
              {...props}
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (target.path === live.current.doc?.path) {
                  if (target.hash) goToSection(bodyRef.current, target.hash);
                  return;
                }
                // A link clicked in the editor's preview leaves the draft too.
                if (!leaveRef.current()) return;
                pendingHash.current = target.hash;
                setDocError(null);
                setSelected(target.path);
              }}
            >
              {children}
            </a>
          );
        }
        // Anything else leaves the app — a new tab keeps the reader's place.
        // A repo file that is no doc (source, a PDF) opens on the forge.
        const outside = target && doc ? siblingWebUrl(doc.webUrl, doc.path, target) ?? href : href;
        return (
          <a {...props} href={outside} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      },
      img: ({ node: _node, src, alt, ...props }) => {
        const { doc, mapId, treeSha } = live.current;
        const target = doc && typeof src === 'string' ? resolveRepoLink(doc.path, src) : null;
        if (!target || !mapId) return <img {...props} src={typeof src === 'string' ? src : undefined} alt={alt ?? ''} style={{ maxWidth: '100%' }} />;
        // Keyed: the renderer is stable now, so a slot would otherwise keep the previous image's state.
        // `version` re-asks on every new tree: the server answers 304 unless the image changed.
        return <RepoImage key={`${mapId}:${target.path}`} mapId={mapId} path={target.path} version={treeSha} alt={alt ?? ''} />;
      },
    };
  }, []);

  const tours = tourEntries(showcase?.showcase ?? null, mapName);
  const readingAudience = mapId && showcase?.showcase ? pickAudience(showcase.showcase.audiences, readStoredAudience(mapId))?.id ?? null : null;
  const openTour = (id: string) => {
    if (edit && !leaveEdit()) return;
    setAskPrefill(null);
    setShowChanges(false);
    setShowVisibility(false);
    setShowDecisions(false);
    setShowPeople(false);
    setProposalPane(null);
    setWikiTour(id);
  };
  /** A doc a chapter names: the tour closes, the page opens. */
  const openFromTour = (path: string, hash: string | null) => void openFromAsk(path, hash);
  const titles = new Map<string, string>();
  if (wiki) for (const p of [...wikiSidebarPages(wiki), ...wiki.other]) titles.set(p.path, p.title);
  /** No showcase yet: an admin's "Draft a tour" opens the tour, which builds the quick version first. */
  const draftTour = showcase && !showcase.showcase && isAdmin && (
    <div style={{ padding: '2px 14px 8px', fontSize: 12, color: MUTED, lineHeight: 1.5 }}>
      <button type="button" onClick={() => openTour(TOUR_DEFAULT)} style={{ ...secondaryButtonStyle, display: 'block', marginBottom: 4 }}>
        Draft a tour
      </button>
      A guided read-through of what this map built, chapter by chapter.
    </div>
  );
  const toursSection = (tours.length > 0 || draftTour) && (
    <nav aria-label="Tours" style={{ padding: '6px 0 4px', borderBottom: `1px solid ${HAIRLINE}` }}>
      <div style={dirStyle}>Tours</div>
      {tours.map((t) => {
        const active = isOpenTour(t, tour, tours, readingAudience);
        return (
          <button
            key={t.id}
            type="button"
            className="mb-docs-item"
            onClick={() => openTour(t.id)}
            aria-current={active ? 'page' : undefined}
            style={{ background: active ? ACCENT_SOFT : 'transparent', color: active ? ACCENT : INK, fontWeight: active ? 600 : 400 }}
          >
            {t.title}
            {showcase?.showcase?.status === 'draft' && <span style={{ color: FAINT, fontWeight: 400 }}> (draft)</span>}
            {isAdmin && showcasePending > 0 && (
              <span aria-label={`${showcasePending} waiting`} style={pendingBadgeStyle}>
                {showcasePending}
              </span>
            )}
          </button>
        );
      })}
      {draftTour}
    </nav>
  );
  const openCount = (proposals ?? []).filter(isWaitingProposal).length;
  const proposalsSection = mapId && (
    <nav aria-label="Proposals" style={{ padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <button
        type="button"
        className="mb-docs-item"
        onClick={() => {
          if (edit && !leaveEdit()) return;
          setWikiTour(null);
          setShowChanges(false);
          setShowVisibility(false);
          setShowDecisions(false);
          setShowPeople(false);
          setProposalPane({ nodeId: null, paragraph: null });
        }}
        aria-current={proposalPane ? 'page' : undefined}
        style={{ background: proposalPane ? ACCENT_SOFT : 'transparent', color: proposalPane ? ACCENT : INK, fontWeight: 600 }}
      >
        Proposals
        {openCount > 0 && (
          <span aria-label={`${openCount} waiting for a decision`} style={pendingBadgeStyle}>
            {openCount}
          </span>
        )}
      </button>
    </nav>
  );
  const decisionsSection = mapId && (
    <nav aria-label="Decisions" style={{ padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <button
        type="button"
        className="mb-docs-item"
        onClick={() => {
          if (edit && !leaveEdit()) return;
          setWikiTour(null);
          setShowChanges(false);
          setShowVisibility(false);
          setProposalPane(null);
          setShowPeople(false);
          setShowDecisions(true);
          bodyRef.current?.scrollTo({ top: 0 });
        }}
        aria-current={showDecisions ? 'page' : undefined}
        style={{ background: showDecisions ? ACCENT_SOFT : 'transparent', color: showDecisions ? ACCENT : INK, fontWeight: 600 }}
      >
        Decisions
      </button>
    </nav>
  );
  const peopleSection = mapId && (
    <nav aria-label="People" style={{ padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <button
        type="button"
        className="mb-docs-item"
        onClick={() => {
          if (edit && !leaveEdit()) return;
          setWikiTour(null);
          setShowChanges(false);
          setShowVisibility(false);
          setProposalPane(null);
          setShowDecisions(false);
          setShowPeople(true);
          bodyRef.current?.scrollTo({ top: 0 });
        }}
        aria-current={showPeople ? 'page' : undefined}
        style={{ background: showPeople ? ACCENT_SOFT : 'transparent', color: showPeople ? ACCENT : INK, fontWeight: 600 }}
      >
        People
      </button>
    </nav>
  );
  const openTopics = () => {
    if (edit && !leaveEdit()) return;
    setWikiTour(null);
    setShowChanges(false);
    setShowVisibility(false);
    setProposalPane(null);
    setShowDecisions(false);
    setSidePane('topics');
    bodyRef.current?.scrollTo({ top: 0 });
  };
  const openQuestions = () => {
    if (edit && !leaveEdit()) return;
    setWikiTour(null);
    setShowChanges(false);
    setShowVisibility(false);
    setProposalPane(null);
    setShowDecisions(false);
    setSidePane('questions');
    bodyRef.current?.scrollTo({ top: 0 });
  };
  /** What an editor has to do there: send the first ones off, name somebody who knows, or bring an answer into its page. */
  const questionsToSettle = (questionList?.items ?? []).filter((q) => q.state === 'held' || q.needsPerson || needsEditor(q)).length;
  const questionsSection = canEdit && asksQuestions && (
    <nav aria-label="Questions on pages" style={{ padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <button
        type="button"
        className="mb-docs-item"
        onClick={openQuestions}
        aria-current={showQuestions ? 'page' : undefined}
        style={{ background: showQuestions ? ACCENT_SOFT : 'transparent', color: showQuestions ? ACCENT : INK, fontWeight: 600 }}
      >
        Questions on pages
        {questionsToSettle > 0 && (
          <span aria-label={`${questionsToSettle} to look at`} style={pendingBadgeStyle}>
            {questionsToSettle}
          </span>
        )}
      </button>
    </nav>
  );
  const topicsSection = canEdit && (
    <nav aria-label="Topics" style={{ padding: '4px 0', borderBottom: `1px solid ${HAIRLINE}` }}>
      <button
        type="button"
        className="mb-docs-item"
        onClick={openTopics}
        aria-current={showTopics ? 'page' : undefined}
        style={{ background: showTopics ? ACCENT_SOFT : 'transparent', color: showTopics ? ACCENT : INK, fontWeight: 600 }}
      >
        Edit topics
        {list?.topicSuggestionWaits && <span style={{ marginLeft: 6, fontSize: 11, color: WARN, fontWeight: 400 }}>suggestion to review</span>}
      </button>
    </nav>
  );
  /** The open page's topic, changed on the page itself. */
  const changeTopic = (path: string, topicId: string | null) => {
    if (!mapId) return;
    // Shown at once; the list read after it is the truth, also after a refusal.
    setList((prev) => prev && { ...prev, docs: prev.docs.map((d) => (d.path === path ? { ...d, topicId: topicId ?? undefined, topicByAi: undefined, topicWeakFit: undefined, topicFirst: d.topicId === topicId ? d.topicFirst : undefined } : d)) });
    api
      .setWikiPageTopic(mapId, path, topicId)
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), undefined, { warn: true }))
      .finally(() => void loadList());
  };
  // "Your input" (Contributions 5/5): what became of this reader's proposals and +1s; nothing when none.
  const yourInputSection = mapId && (
    <YourInput
      proposals={proposals}
      userId={userId}
      fresh={freshDecided}
      onOpen={(nodeId) => {
        if (edit && !leaveEdit()) return;
        setWikiTour(null);
        setShowChanges(false);
        setShowVisibility(false);
        setShowDecisions(false);
        setShowPeople(false);
        setProposalPane({ nodeId, paragraph: null });
      }}
    />
  );
  // "Can you help?" (Onboarding 3/6): open asks routed to this user or to anyone; renders nothing when none.
  const helpSection = mapId && <CanYouHelp key={mapId} mapId={mapId} onOpenDoc={select} onCount={setHelpCount} />;
  const tourPane = tour !== null && (
    <div className="mb-docs-tour">
      <ShowcaseView
        tour={tour}
        onAudienceChange={(id) => tours.length > 1 && setWikiTour(id)}
        onOpenDoc={openFromTour}
        pageTitle={(path) => titles.get(path) ?? null}
        onLoaded={setShowcase}
        chapterFooter={mapId && <SuggestIdeaButton mapId={mapId} noAi={noAi} onOpenDoc={(path) => openFromTour(path, null)} />}
        onSeeOpen={() => {
          setWikiTour(null);
          setProposalPane({ nodeId: null, paragraph: null });
        }}
        onHome={goHome}
      />
    </div>
  );
  // The page read (not the editor's preview): "This is wrong" under every
  // paragraph, table and code block — a table cell or a code line is reported
  // on its own block, never on the paragraph after it.
  const readComponents = useMemo<Components>(() => {
    const wrongRow = (node: { position?: { start: { offset?: number }; end: { offset?: number } } } | undefined) => {
      const { doc, mapId, changeRequests, waitingChanges, proposals, noAi, onFiled } = live.current;
      const openDoc = (path: string) => live.current.openDoc(path);
      const start = node?.position?.start.offset;
      const end = node?.position?.end.offset;
      const quote = doc && start != null && end != null ? doc.text.slice(start, end) : '';
      if (!doc || !mapId || !quote.trim()) return null;
      const proposed = paragraphProposals(proposals, doc.path, quote);
      return (
        <ThisIsWrong
          mapId={mapId}
          target={{ docPath: doc.path, quote }}
          quote={quote}
          noAi={noAi}
          onFiled={onFiled}
          extra={<SuggestChangeLink mapId={mapId} anchor={{ docPath: doc.path, quote }} noAi={noAi} onOpenDoc={openDoc} />}
          badges={
            <>
              {changeRequests
                .filter((r) => r.docPath === doc.path && r.quote === quote)
                .map((r) => (
                  <ChangeRequestBadge key={r.id} request={r} />
                ))}
              {[...new Map(waitingChanges.filter((c) => c.path === doc.path && c.quote?.trim() === quote.trim()).map((c) => [c.pr.number, c.pr])).values()].map((pr) => (
                <WaitingFixBadge key={pr.number} pr={pr} />
              ))}
              {proposed.length > 0 && (
                <ProposalMarker
                  count={proposed.length}
                  onOpen={() => live.current.openProposals({ docPath: doc.path, quote }, proposed.map((x) => x.nodeId))}
                />
              )}
            </>
          }
        />
      );
    };
    return {
      ...components,
      // Every heading: a link icon that copies a link to its section (Wiki bookmarks 1/3)
      // and a star that bookmarks it (2/3).
      h1: ({ node: _node, children, ...props }) => <h1 {...props}>{children}{props.id && <SectionTools id={props.id} />}</h1>,
      h2: ({ node: _node, children, ...props }) => <h2 {...props}>{children}{props.id && <SectionTools id={props.id} />}</h2>,
      h3: ({ node: _node, children, ...props }) => <h3 {...props}>{children}{props.id && <SectionTools id={props.id} />}</h3>,
      h4: ({ node: _node, children, ...props }) => <h4 {...props}>{children}{props.id && <SectionTools id={props.id} />}</h4>,
      p: ({ node, children, ...props }) => (
        <>
          <p {...props}>{children}</p>
          {wrongRow(node)}
        </>
      ),
      table: ({ node, children, ...props }) => (
        <>
          <table {...props}>{children}</table>
          {wrongRow(node)}
        </>
      ),
      // A question under "To confirm": who was asked, since when.
      li: ({ node, children, ...props }) => {
        const { doc, questions, openQuestions, answerActions } = live.current;
        const question = doc ? questionOfItem(questions, doc.path, node) : null;
        return (
          <li {...props}>
            {children}
            {question && <QuestionNote question={question} onManage={openQuestions} actions={answerActions} />}
          </li>
        );
      },
      // A code block (a Mermaid one draws as a diagram) — then its own link.
      pre: (props) => (
        <>
          <MarkdownPre {...props} />
          {wrongRow(props.node)}
        </>
      ),
    };
  }, [components]);
  const docPathOnScreen = doc?.path ?? null;
  const bookmarksCtx = useMemo(() => ({ ...bookmarks, docPath: docPathOnScreen, canEdit }), [bookmarks, docPathOnScreen, canEdit]);
  const pageLabel = () => (doc ? titles.get(doc.path) ?? doc.path.split('/').pop()!.replace(/\.(md|markdown)$/i, '') : '');
  const openBookmark = (b: WikiBookmark) => {
    // A heading no longer there leaves the page at the top.
    bodyRef.current?.scrollTo({ top: 0 });
    void openFromAsk(b.docPath, b.headingId);
  };

  if (listError) {
    const noRepo = listError.code === 'NO_REPO';
    const why = (
      <>
        <div style={{ maxWidth: 860, padding: '16px 24px 0' }}>
          <WikiSetupCard onOpenTour={() => openTour(TOUR_DEFAULT)} />
        </div>
        <Placeholder
          title={noRepo ? 'No repository connected' : 'Could not read the repository'}
          body={noRepo ? 'Connect a GitHub or Gitea repo to this map (account menu → GitHub integration…) and its docs show up here as a wiki.' : listError.message}
        />
      </>
    );
    // No repo and no tour: only the connect line and "Draft a tour".
    if (!toursSection && !tourPane) return <div style={containerStyle}>{why}</div>;
    return (
      <div style={containerStyle}>
        <style>{docsCss}</style>
        <div className="mb-docs-grid">
          <aside className="mb-docs-rail">
            {helpSection}
            {toursSection}
          </aside>
          {tourPane || <main className="mb-docs-body">{why}</main>}
        </div>
      </div>
    );
  }
  if (!list) {
    return (
      <div style={containerStyle}>
        <Placeholder title="Loading the wiki…" body="" />
      </div>
    );
  }

  const structure = wiki ?? { overview: null, topics: [], reference: [], groups: [], other: [], missing: [] };
  const exactHits = hits?.filter((h) => !h.close) ?? [];
  const closeHits = hits?.filter((h) => h.close) ?? [];
  const otherOpen = structure.other.some((p) => p.path === selected);
  const fresh = doc && doc.path === selected ? freshness.get(doc.path) : undefined;
  // Editors only — a reader's list never holds these docs (Team onboarding 2/6).
  const readerHidden = new Map(list.docs.filter((d) => d.readerHidden).map((d) => [d.path, d.readerHidden!]));
  const hiddenHere = doc && doc.path === selected ? readerHidden.get(doc.path) : undefined;
  // A waiting change that is no paragraph fix (a new section, a filled page): the page says so.
  const waitingHere =
    doc && doc.path === selected
      ? [...new Map(waitingChanges.filter((c) => c.path === doc.path && c.quote === null && !c.edit).map((c) => [c.pr.number, c.pr])).values()]
      : [];
  /** What became of the save just made; nothing once the page's own "not live yet" says it (the effect above clears it only after a paint). */
  const savedBanner = (p: Proposed) =>
    p.waits !== null && pending.some((c) => c.pr.number === p.number) ? null : p.waits === null ? (
      <SavedBanner url={p.url} onDismiss={() => setProposed(null)} />
    ) : (
      <NotLiveBanner reason={p.waits} created={p.baseSha === null} url={p.url} onDismiss={() => setProposed(null)} />
    );
  const newPending = pending.filter((c) => c.edit.created);
  const pendingHits = searching ? pendingPageHits(waitingChanges, query) : [];
  const pendingButton = (c: PendingEdit) => (
    <button
      key={c.id}
      type="button"
      className="mb-docs-item"
      onClick={() => showPending(c.id)}
      title={`${c.path}: ${c.edit.reason}`}
      aria-current={c.id === openPendingId ? 'page' : undefined}
      style={{ paddingLeft: 14, background: c.id === openPendingId ? ACCENT_SOFT : 'transparent', color: c.id === openPendingId ? ACCENT : INK, fontWeight: c.id === openPendingId ? 600 : 400 }}
    >
      {c.edit.title}
      <span style={{ marginLeft: 6, color: WARN, fontSize: 11, fontWeight: 400 }}>not live yet</span>
    </button>
  );
  const notLiveGroup = newPending.length > 0 && (
    <div role="group" aria-label="Not live yet" style={{ paddingBottom: 6 }}>
      <div style={dirStyle}>Not live yet</div>
      {newPending.map(pendingButton)}
    </div>
  );
  /** Why this save will not go live at once; the server decides again. */
  const holds = edit ? wikiEditHold({ path: edit.path, byPerson: true, needsApproval: approvalFirst }) : null;
  /** The page on screen — none while a new one is written, or a waiting text is read. */
  const current = creating || openPending ? null : selected;
  /** With topics the overview sits in one of them; the sidebar lists it first instead. */
  const overview = structure.topics.flatMap((t) => t.pages).find((p) => p.path === structure.overview);
  /** What is on screen, when its sidebar entry sits inside "More". */
  const insideMore =
    tour !== null ? `tour:${tour}`
    : showPeople ? 'people'
    : showTopics ? 'topics'
    : showQuestions ? 'questions'
    : showDecisions ? 'decisions'
    : proposalPane ? 'proposals'
    : showVisibility ? 'visibility'
    : showChanges ? 'changes'
    : !creating && !openPending && otherOpen ?`page:${selected}`
    : null;
  const atStart = insideMore === null && !edit && !selected && !openPending;
  startSearch.current = atStart && !overviewSection && wikiSidebarPages(structure).length > 0;
  /** The badges inside "More", added up. */
  const waitingInMore = helpCount + questionsToSettle + openCount + freshDecided.size + (isAdmin && tours.length > 0 ? showcasePending : 0);
  const mainPages = new Map(list.docs.flatMap((d) => (d.mainPage ? [[d.path, d.mainPage] as const] : [])));
  const mainPageLink = (path: string) => {
    const main = mainPages.get(path);
    if (!main || !mapId) return null;
    const href = mapProductId ? productPageHref(mapProductId, main.mapId, main.path) : `/?${new URLSearchParams({ map: main.mapId, view: 'wiki', page: main.path })}`;
    return { ...main, href, onOpen: main.mapId === mapId ? () => select(main.path) : undefined };
  };
  const mainHere = doc && doc.path === selected ? mainPageLink(doc.path) : null;
  const pageButton = (p: WikiPageLink, indent: number, extra?: React.ReactNode) => {
    const main = mainPageLink(p.path);
    return (
    <Fragment key={p.path}>
    <button
      type="button"
      className="mb-docs-item"
      onClick={() => select(p.path)}
      title={p.path}
      aria-current={p.path === current ? 'page' : undefined}
      style={{
        paddingLeft: indent,
        background: p.path === current ? ACCENT_SOFT : 'transparent',
        color: p.path === current ? ACCENT : INK,
        fontWeight: p.path === current ? 600 : 400,
      }}
    >
      {freshness.get(p.path)?.status === 'flagged' && (
        <span className="mb-docs-drift-dot" role="img" aria-label="May be out of date" title="May be out of date — the doc-drift sweep found it contradicts the code" />
      )}
      {p.title}
      {readerHidden.has(p.path) && (
        <span role="img" aria-label="Readers don't see this" title={`Readers don't see this: ${readerHidden.get(p.path)}`} style={{ marginLeft: 6, color: FAINT, fontSize: 11 }}>
          editors only
        </span>
      )}
      {sortedByAi.has(p.path) && (
        <span
          role="img"
          aria-label={weakFit.has(p.path) ? 'sorted by AI, only half fits' : 'sorted by AI'}
          title={weakFit.has(p.path) ? 'Sorted by AI, but it only half fits this topic: open the page to confirm or change it' : 'Sorted by AI: open the page to confirm or change its topic'}
          style={{ marginLeft: 6, color: weakFit.has(p.path) ? WARN : FAINT, fontSize: 11 }}
        >
          {weakFit.has(p.path) ? 'AI?' : 'AI'}
        </span>
      )}
      {extra}
    </button>
    {main && <MainPageLink title={main.title} href={main.href} indent={indent} onOpen={main.onOpen} />}
    </Fragment>
    );
  };
  const hitButton = (h: WikiSearchHit) =>
    pageButton(
      h,
      14,
      <>
        {topicOf.has(h.path) && <span style={{ marginLeft: 6, fontSize: 11, color: MUTED, fontWeight: 400 }}>{topicOf.get(h.path)}</span>}
        {h.snippet && (
          <span style={{ display: 'block', fontSize: 11, color: MUTED, fontWeight: 400, whiteSpace: 'normal' }}>
            <Marked text={h.snippet} marks={h.marks} />
          </span>
        )}
      </>,
    );
  // The clash itself is told above the editor, with the page to open — once the fresh list has it.
  const shownEditError = editError && !(creating && editError.code === 'EXISTS' && findDocPath(docPaths, edit.path)) ? editError : null;
  /** One editor for both: an existing page, and a new one. */
  const editor = edit && (
    <div className="mb-docs-editor">
      <div className="mb-docs-editor-bar">
        <div role="tablist" style={{ display: 'flex', gap: 4 }}>
          {(['Write', 'Preview'] as const).map((label) => {
            const active = (label === 'Preview') === edit.preview;
            return (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setEdit({ ...edit, preview: label === 'Preview' })}
                style={{ ...tabStyle, background: active ? ACCENT_SOFT : 'transparent', color: active ? ACCENT : MUTED }}
              >
                {label}
              </button>
            );
          })}
        </div>
        <input
          value={edit.message}
          onChange={(e) => setEdit({ ...edit, message: e.target.value })}
          placeholder={creating ? 'What is this page for? (optional)' : `docs: update ${edit.path}`}
          aria-label="Change summary"
          style={messageStyle}
        />
        <button type="button" onClick={() => leaveEdit()} disabled={saving} style={secondaryButtonStyle}>
          Cancel
        </button>
        <button
          type="button"
          onClick={propose}
          disabled={saving || !canPropose}
          title={canPropose ? (holds ? `Not live at once: ${holds}` : 'Everyone who can read this page sees it at once') : creating && dirty ? 'The page needs another place to be saved' : creating ? 'Nothing written yet' : 'Nothing changed yet'}
          style={{ ...primaryButtonStyle, opacity: saving || !canPropose ? 0.5 : 1 }}
        >
          {saving ? 'Saving…' : creating ? 'Save page' : 'Save'}
        </button>
      </div>
      {restored && !shownEditError && (
        <div role="status" style={bannerStyle}>
          <span>{creating ? 'Restored the new page you had not sent yet.' : `Restored your unsaved edit of ${edit.path}.`}</span>
        </div>
      )}
      {shownEditError && (
        <div role="alert" style={{ ...bannerStyle, background: '#fef2f2', borderColor: '#fecaca', color: DANGER }}>
          <span>
            {shownEditError.code === 'CONFLICT' && !creating
              ? `${edit.path} changed on ${list.repo.branch} since you started. Your text is still here — copy it, then discard and reapply it to the latest version.`
              : shownEditError.message}
          </span>
          {shownEditError.code === 'CONFLICT' && !creating && (
            <button
              type="button"
              onClick={() => {
                dropEdit();
                // The new sha reaches the reload effect through a fresh list.
                void loadList();
                setRetry((n) => n + 1);
              }}
              style={linkButtonStyle}
            >
              Discard and reload
            </button>
          )}
        </div>
      )}
      {edit.preview ? (
        <article className="mb-md">
          <Markdown remarkPlugins={MARKDOWN_PLUGINS} components={components}>
            {savedText(edit)}
          </Markdown>
        </article>
      ) : (
        <textarea
          className="mb-docs-textarea"
          value={edit.draft}
          // Text typed while the PR is being opened would be dropped with the draft on success.
          readOnly={saving}
          onChange={(e) => setEdit({ ...edit, draft: e.target.value })}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') propose();
          }}
          // A new page: the cursor goes below the title, ready to write.
          onFocus={(e) => {
            if (creating && !dirty) e.currentTarget.setSelectionRange(edit.draft.length, edit.draft.length);
          }}
          aria-label={`Edit ${edit.path}`}
          spellCheck
          autoFocus
        />
      )}
    </div>
  );

  return (
    <WikiBookmarksContext.Provider value={bookmarksCtx}>
    <div style={containerStyle}>
      <style>{docsCss}</style>
      <div ref={gridRef} className={atStart ? 'mb-docs-grid mb-docs-at-start' : 'mb-docs-grid'}>
        <aside className="mb-docs-rail">
          {inProduct && mapId ? (
            <ProductWikiRail
              productId={inProduct}
              state={productWiki}
              current={{ mapId, path: current }}
              query={filter}
              onQuery={startSearch.current ? undefined : setFilter}
              asking={askTitle}
              onAsking={(on) => {
                setAskTitle(on);
                setNewTitle('');
              }}
              newTitle={newTitle}
              onOpenHere={openTaken}
              onCreateHere={startNewPage}
            >
              {notLiveGroup}
            </ProductWikiRail>
          ) : (
          <>
          <button
            type="button"
            className="mb-docs-item"
            onClick={goHome}
            aria-current={atStart ? 'page' : undefined}
            style={{ flexShrink: 0, padding: '10px 14px 6px', background: atStart ? ACCENT_SOFT : 'transparent', color: atStart ? ACCENT : INK, fontWeight: 600 }}
          >
            Home
          </button>
          <div style={{ padding: '12px 14px 8px', borderBottom: `1px solid ${HAIRLINE}` }}>
            <div style={searchRowStyle}>
              {!startSearch.current && (
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Search the wiki…"
                  aria-label="Search the wiki"
                  type="search"
                  style={searchStyle}
                />
              )}
              {canEdit && !askTitle && (
                <button type="button" onClick={() => setAskTitle(true)} style={{ ...secondaryButtonStyle, flexShrink: 0 }}>
                  New page
                </button>
              )}
            </div>
            {canEdit && askTitle && (
              <NewPageForm
                key={`${mapId}:${newTitle}`}
                docPaths={takenPaths}
                initialTitle={newTitle}
                topics={topics}
                initialTopicId={viewedTopic}
                onCreate={startNewPage}
                onOpen={(path) => {
                  setAskTitle(false);
                  setNewTitle('');
                  openTaken(path);
                }}
                onCancel={() => {
                  setAskTitle(false);
                  setNewTitle('');
                }}
              />
            )}
            <div style={{ marginTop: 6 }}>
              <a href={list.repo.webUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11, color: MUTED, textDecoration: 'none' }}>
                {list.repo.owner}/{list.repo.name}
              </a>
              <span style={{ fontSize: 11, color: FAINT }}> @ {list.repo.branch}</span>
            </div>
            {mapProductId && (
              <a href={productWikiHref(mapProductId)} style={{ display: 'block', marginTop: 6, fontSize: 12, color: ACCENT, textDecoration: 'none' }}>
                Wiki of {mapProductName} ›
              </a>
            )}
          </div>
          <div className="mb-docs-rail-pages">
          <StartHere
            bookmarks={bookmarks.bookmarks}
            docExists={(path) => docPaths.has(path)}
            current={selected}
            canEdit={canEdit}
            onOpen={openBookmark}
            onRemove={bookmarks.remove}
            onUpdate={bookmarks.update}
          />
          <MyBookmarks
            bookmarks={bookmarks.bookmarks}
            docExists={(path) => docPaths.has(path)}
            current={selected}
            onOpen={openBookmark}
            onRemove={bookmarks.remove}
          />
          <nav aria-label="Wiki pages" style={{ padding: '6px 0 12px' }}>
            {list.docs.length === 0 && <div style={{ padding: '10px 14px', fontSize: 12, color: MUTED }}>No markdown files on this branch.</div>}
            {hits ? (
              <>
                {exactHits.map(hitButton)}
                {pendingHits.map(pendingButton)}
                {closeHits.length > 0 && (
                  <div role="group" aria-label="Close matches">
                    <div style={{ padding: '10px 14px 4px', fontSize: 11, color: MUTED }}>Close matches</div>
                    {closeHits.map(hitButton)}
                  </div>
                )}
                {exactHits.length === 0 && pendingHits.length === 0 && (
                  <div style={{ padding: '10px 14px', fontSize: 12, color: MUTED }}>
                    {closeHits.length === 0 && 'Nothing matches.'}
                    {/* Only once the texts are in: before that a match may still turn up. */}
                    {canEdit && textsLoaded && (
                      <button
                        type="button"
                        onClick={() => startNewPage(filter, suggestDocPath(filter, takenPaths), viewedTopic)}
                        style={{ ...linkButtonStyle, display: 'block', marginTop: 6, textAlign: 'left', overflowWrap: 'anywhere' }}
                      >
                        Create a page called '{filter.trim()}'
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                {notLiveGroup}
                {overview && pageButton({ ...overview, title: 'Overview' }, 14)}
                <WikiPageGroups wiki={structure} page={pageButton} except={overview} />
                {/* Nothing under docs/: say where the files are rather than show an empty list. */}
                {wikiSidebarPages(structure).length === 0 && structure.other.length > 0 && (
                  <div style={{ padding: '10px 14px', fontSize: 12, color: MUTED }}>No pages in docs/ yet. The repo's other files are under More.</div>
                )}
              </>
            )}
            {list.truncated && (
              <div style={{ padding: '10px 14px', fontSize: 11, color: DANGER }}>
                The repository is too large to list in full — some docs are missing.
              </div>
            )}
          </nav>
          </div>
          </>
          )}
          {/* Outside "More", which is folded for most people. */}
          {canEdit && list.topicSuggestionWaits && !showTopics && (
            <button type="button" className="mb-docs-item" onClick={openTopics} style={{ flexShrink: 0, padding: '8px 14px', borderTop: `1px solid ${HAIRLINE}`, color: WARN, fontWeight: 600, fontSize: 12 }}>
              Topic suggestion waits: review it
            </button>
          )}
          <WikiMore userId={userId} inside={insideMore} waiting={waitingInMore}>
            {toursSection}
            {helpSection}
            {proposalsSection}
            {decisionsSection}
            {peopleSection}
            {topicsSection}
            {questionsSection}
            {yourInputSection}
            {mapId && <SuggestIdeaButton mapId={mapId} noAi={noAi} onOpenDoc={(path) => void openFromAsk(path, null)} style={{ display: 'block', padding: '10px 14px 6px' }} />}
            {structure.other.length > 0 && (
              // Keyed by the open page: opening one of them unfolds the group.
              <details key={otherOpen ? 'open' : 'closed'} open={otherOpen} style={{ paddingBottom: 8 }}>
                <summary style={{ ...dirStyle, cursor: 'pointer' }}>Other files in the repo ({structure.other.length})</summary>
                {structure.other.map((p) => pageButton(p, 24))}
              </details>
            )}
            {isAdmin && (
              <div role="group" aria-label="Manage" style={{ padding: '4px 14px 12px', borderTop: `1px solid ${HAIRLINE}` }}>
                <div style={{ ...dirStyle, padding: '4px 0 0' }}>Manage</div>
                {/* Fill the docs (Showcase 16): offered when the gap check finds reference pages missing. */}
                {textsLoaded && structure.missing.length > 0 && <DocsFillButton style={{ marginTop: 8 }} />}
                <button
                  type="button"
                  onClick={() => {
                    setShowVisibility(false);
                    setProposalPane(null);
                    setShowDecisions(false);
                    setShowPeople(false);
                    setShowChanges((v) => !v);
                  }}
                  aria-pressed={showChanges}
                  style={{ ...linkButtonStyle, display: 'block', marginTop: 8, fontWeight: showChanges ? 700 : 600 }}
                >
                  Docs written from questions
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowChanges(false);
                    setProposalPane(null);
                    setShowDecisions(false);
                    setShowPeople(false);
                    setShowVisibility((v) => !v);
                  }}
                  aria-pressed={showVisibility}
                  style={{ ...linkButtonStyle, display: 'block', marginTop: 4, fontWeight: showVisibility ? 700 : 600 }}
                >
                  What readers may see
                </button>
                <label style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 8, fontSize: 12, color: INK, cursor: 'pointer' }}>
                  <input type="checkbox" checked={approvalFirst} onChange={(e) => void changeApprovalFirst(e.target.checked)} />
                  <span>
                    Wiki edits need approval first
                    <span style={{ display: 'block', fontSize: 11, color: MUTED }}>
                      {approvalFirst ? 'A saved page waits on the Approvals page.' : 'Off: a saved page is live at once.'}
                    </span>
                  </span>
                </label>
                <label style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 8, fontSize: 12, color: INK, cursor: noAi ? 'default' : 'pointer' }}>
                  <input type="checkbox" checked={aiSorts} disabled={noAi} onChange={(e) => void changeAiSorts(e.target.checked)} />
                  <span>
                    Sort new pages with AI
                    <span style={{ display: 'block', fontSize: 11, color: MUTED }}>
                      {noAi
                        ? 'This map uses no AI.'
                        : aiSorts
                          ? 'A page without a topic gets one of the map’s topics. A new topic waits for your approval.'
                          : `Off: a new page stays under "${WIKI_UNSORTED}".`}
                    </span>
                  </span>
                </label>
                <label style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 8, fontSize: 12, color: INK, cursor: 'pointer' }}>
                  <input type="checkbox" checked={asksQuestions} onChange={(e) => void changeAsksQuestions(e.target.checked)} />
                  <span>
                    Ask people the open questions on pages
                    <span style={{ display: 'block', fontSize: 11, color: MUTED }}>
                      {asksQuestions
                        ? questionList && !questionList.sentAt
                          ? 'Nobody is asked until you send the first ones off under "Questions on pages".'
                          : 'Questions under "To confirm" go to the person who knows, at most 3 at a time.'
                        : 'Off: a question under "To confirm" stays on its page.'}
                    </span>
                  </span>
                </label>
              </div>
            )}
          </WikiMore>
        </aside>

        {tourPane || (
        <main className="mb-docs-body" ref={bodyRef}>
          {/* The Wiki setup card (admins): what is still open before the wiki is ready for readers. Not above the review it opens. */}
          {!atStart && !showTopics && (
            <div style={{ maxWidth: 860 }}>
              <WikiSetupCard onOpenTour={() => openTour(TOUR_DEFAULT)} onReviewStructure={openTopics} />
            </div>
          )}
          {askOn && mapId && (
            <ShowcaseAskPanel
              key={mapId}
              placement="top"
              mapId={mapId}
              page={selected}
              chapters={NO_CHAPTERS}
              currentChapter={null}
              repo={askRepo}
              canSuggest={false}
              onOpenChapter={() => {}}
              onOpenDoc={(path, hash) => void openFromAsk(path, hash)}
              onDocsChanged={() => void loadList()}
              prefill={askPrefill}
            />
          )}
          {/* A new page that is not listed (yet) has no page of its own to say it on. */}
          {proposed && proposed.baseSha === null && !docPaths.has(proposed.path) && savedBanner(proposed)}
          {openPending ? (
            <div style={{ maxWidth: 860 }}>
              <button type="button" onClick={() => setSidePane(null)} style={{ ...linkButtonStyle, marginBottom: 12 }}>
                ← {openPending.edit.created ? 'Back' : 'Back to the page'}
              </button>
              <NotLiveBanner reason={openPending.edit.reason} by={openPending.edit.by} created={openPending.edit.created} url={openPending.pr.url} />
              <div style={docHeaderStyle}>
                <span style={{ fontFamily: 'Menlo, Monaco, monospace', fontSize: 12, color: MUTED }}>{openPending.path}</span>
              </div>
              {pendingText === null ? (
                <Placeholder title="Loading…" body="" />
              ) : 'error' in pendingText ? (
                <Placeholder title="Could not open the waiting text" body={pendingText.error} />
              ) : (
                <article className="mb-md" aria-label="Waiting text">
                  <Markdown remarkPlugins={MARKDOWN_PLUGINS} components={components}>
                    {pendingText.text}
                  </Markdown>
                </article>
              )}
            </div>
          ) : showPeople && mapId ? (
            <PeoplePane mapId={mapId} onBack={() => setShowPeople(false)} links={decisionLinks} />
          ) : showTopics && mapId ? (
            <div style={{ maxWidth: 860 }}>
              <button type="button" onClick={() => setSidePane(null)} style={{ ...linkButtonStyle, marginBottom: 12 }}>
                ← Back to the page
              </button>
              <WikiTopicsPane
                key={mapId}
                store={topicStore}
                shared={list.sharedTopics}
                topics={topics}
                pageCount={(id) => list.docs.filter((d) => d.topicId === id).length}
                pagesOf={(id) => wiki?.topics.find((t) => t.topic?.id === id)?.pages ?? []}
                pageTitle={(path) => titles.get(path) ?? path}
                canSuggest={canSuggestTopics}
                onChanged={loadList}
                onPinned={bookmarks.reload}
              />
            </div>
          ) : showQuestions && mapId ? (
            <WikiQuestionsPane
              key={mapId}
              mapId={mapId}
              list={questionList}
              isAdmin={isAdmin}
              pageTitle={(path) => titles.get(path) ?? path}
              onOpenDoc={(path) => void openFromAsk(path, null)}
              onEditPage={editPage}
              noAi={noAi}
              onChanged={reloadQuestions}
              onBack={() => setSidePane(null)}
            />
          ) : showDecisions && mapId ? (
            <DecisionsPane items={decisions} open={openDecisionList} onBack={() => setShowDecisions(false)} links={decisionLinks} />
          ) : proposalPane && mapId ? (
            <ProposalsPane
              mapId={mapId}
              proposals={proposals}
              state={proposalPane}
              canEdit={canEdit}
              userId={userId}
              onState={setProposalPane}
              onBack={() => setProposalPane(null)}
              onOpenDoc={(path) => void openFromAsk(path, null)}
              onOpenNode={openTicketOnMap}
              onChanged={() => void loadProposals()}
            />
          ) : showVisibility && mapId ? (
            <div style={{ maxWidth: 860 }}>
              <button type="button" onClick={() => setShowVisibility(false)} style={{ ...linkButtonStyle, marginBottom: 12 }}>
                ← Back to the page
              </button>
              <ReaderVisibilityPanel mapId={mapId} onSaved={() => void loadList()} />
            </div>
          ) : showChanges && mapId ? (
            <div style={{ maxWidth: 860 }}>
              <button type="button" onClick={() => setShowChanges(false)} style={{ ...linkButtonStyle, marginBottom: 12 }}>
                ← Back to the page
              </button>
              <DocChangesSection mapId={mapId} />
              <ReaderAsksSection mapId={mapId} />
            </div>
          ) : edit && editGone ? (
            <div className="mb-docs-editor">
              <div role="alert" style={{ ...bannerStyle, background: '#fef2f2', borderColor: '#fecaca', color: DANGER }}>
                <span>
                  {edit.path} no longer exists on {list.repo.branch} — it was deleted or renamed. Copy your text below before you discard it.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (!window.confirm('Discard your unsaved edit?')) return;
                    dropEdit();
                  }}
                  style={linkButtonStyle}
                >
                  Discard
                </button>
              </div>
              <textarea className="mb-docs-textarea" value={edit.draft} readOnly aria-label={`Unsaved text of ${edit.path}`} />
            </div>
          ) : creating ? (
            <>
              <div style={{ ...docHeaderStyle, display: 'block' }}>
                <strong style={{ fontSize: 14, color: INK }}>New page</strong>
                {inProduct && <MapLabel name={mapName} />}
                {topics.length > 0 && canHaveWikiTopic(edit.path) && (
                  <div style={{ marginTop: 6 }}>
                    <TopicSelect topics={topics} value={edit.topicId ?? null} disabled={saving} onChange={(topicId) => setEdit({ ...edit, topicId })} />
                  </div>
                )}
                <NewPagePath
                  path={edit.path}
                  disabled={saving}
                  onChange={(path) => {
                    setEdit({ ...edit, path });
                    setEditError(null);
                  }}
                />
                {/* Our own page landing under the open editor is not a clash to report while it is being sent. */}
                {!saving && <NewPagePathProblem path={edit.path} docPaths={takenPaths} onOpen={openTaken} />}
              </div>
              {editor}
            </>
          ) : doc && doc.path === selected ? (
            <>
              {proposed && proposed.path === doc.path && savedBanner(proposed)}
              {pending
                .filter((c) => c.path === doc.path)
                .map((c) => (
                  <NotLiveBanner key={c.id} reason={c.edit.reason} by={c.edit.by} created={false} url={c.pr.url} onRead={() => showPending(c.id)} />
                ))}
              {mainHere && (
                <div role="note" aria-label="Main page" style={{ ...bannerStyle, background: '#f8fafc', borderColor: HAIRLINE }}>
                  <span>
                    <strong>Main page:</strong>{' '}
                    <a
                      href={mainHere.href}
                      onClick={(e) => {
                        if (!mainHere.onOpen || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                        e.preventDefault();
                        mainHere.onOpen();
                      }}
                      style={{ color: ACCENT }}
                    >
                      {mainHere.title}
                    </a>
                    {mainHere.mapName && <MapLabel name={mainHere.mapName} />} explains this subject in full.
                  </span>
                </div>
              )}
              {hiddenHere && (
                <div role="note" aria-label="Readers don't see this" style={{ ...bannerStyle, background: '#f8fafc', borderColor: HAIRLINE }}>
                  <span>
                    <strong>Readers don't see this page:</strong> {hiddenHere}. People with view access only get the rest of the wiki.
                  </span>
                </div>
              )}
              {waitingHere.length > 0 && (
                <div role="note" aria-label="A docs change waits" data-testid="waiting-doc-change" style={{ ...bannerStyle, background: '#fffbeb', borderColor: '#fde68a' }}>
                  <span>
                    <strong>A change to this page waits for a person:</strong>{' '}
                    {waitingHere.map((pr, i) => (
                      <Fragment key={pr.number}>
                        {i > 0 && ', '}
                        <a href={pr.url} target="_blank" rel="noreferrer">
                          PR #{pr.number}
                        </a>
                      </Fragment>
                    ))}
                    . It is not in the page yet; the Approvals page lists it with Merge / Close.
                  </span>
                </div>
              )}
              {fresh?.status === 'flagged' && (
                <div role="status" aria-label="May be out of date" style={{ ...bannerStyle, background: '#fffbeb', borderColor: '#fde68a' }}>
                  <span>
                    <strong style={{ color: WARN }}>May be out of date:</strong> {fresh.reason}
                  </span>
                  {fresh.nodeId && nodes[fresh.nodeId] && (
                    <button type="button" onClick={() => selectNode(fresh.nodeId)} style={linkButtonStyle} title={nodes[fresh.nodeId].text}>
                      Open the ticket
                    </button>
                  )}
                  <span style={{ fontSize: 12, color: MUTED }}>{wikiCheckedLine(fresh, formatDay)}</span>
                </div>
              )}
              <div style={docHeaderStyle}>
                <BookmarkStar docPath={doc.path} headingId={null} label={pageLabel} />
                <PinButton docPath={doc.path} headingId={null} label={pageLabel} />
                {inProduct && <MapLabel name={mapName} />}
                <span style={{ fontFamily: 'Menlo, Monaco, monospace', fontSize: 12, color: MUTED }}>{doc.path}</span>
                <span style={{ fontSize: 11, color: FAINT }}>{formatSize(doc.size)}</span>
                {canEdit && topics.length > 0 && canHaveWikiTopic(doc.path) && <TopicSelect topics={topics} value={viewedTopic} onChange={(topicId) => changeTopic(doc.path, topicId)} />}
                {canEdit && viewedTopic && sortedByAi.has(doc.path) && (
                  <span style={{ fontSize: 11, color: MUTED, whiteSpace: 'nowrap' }} title="The map's AI chose this topic. Confirm it, or choose another one; after that the AI leaves the page alone.">
                    sorted by AI{weakFit.has(doc.path) && <span style={{ color: WARN }}>, only half fits</span>}{' '}
                    <button type="button" aria-label="Confirm the topic" onClick={() => changeTopic(doc.path, viewedTopic)} style={{ ...linkButtonStyle, fontSize: 11 }}>
                      Confirm
                    </button>
                  </span>
                )}
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 14, alignItems: 'baseline' }}>
                  {mapId && !edit && <SuggestIdeaButton mapId={mapId} noAi={noAi} onOpenDoc={(path) => void openFromAsk(path, null)} />}
                  {canEdit && !edit && doc.utf8 !== false && (
                    <button type="button" onClick={startEdit} style={linkButtonStyle}>
                      Edit
                    </button>
                  )}
                  {canEdit && !edit && doc.utf8 === false && (
                    <span style={{ fontSize: 12, color: FAINT }} title="This file is not UTF-8 text; editing it here would corrupt it">
                      Not UTF-8 — edit in the repo
                    </span>
                  )}
                  <a href={doc.webUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: ACCENT, textDecoration: 'none' }}>
                    Open in repo ↗
                  </a>
                </span>
              </div>
              {edit && edit.path === doc.path ? (
                editor
              ) : (
                <>
                  <article className="mb-md">
                    <Markdown remarkPlugins={MARKDOWN_PLUGINS} components={readComponents}>
                      {doc.text}
                    </Markdown>
                  </article>
                  <PageDecisions items={pageDecisions(decisions ?? [], doc.path)} links={decisionLinks} />
                  {fresh?.status !== 'flagged' && <footer style={docFooterStyle}>{wikiCheckedLine(fresh, formatDay)}</footer>}
                </>
              )}
            </>
          ) : docError ? (
            <Placeholder title="Could not open this doc" body={docError} />
          ) : selected || overviewSection ? (
            <Placeholder title="Loading…" body="" />
          ) : (
            <>
              <WikiStart
                name={mapName}
                description={mapDescription}
                wiki={structure}
                openTopic={startTopic}
                onOpenTopic={setStartTopic}
                bookmarks={bookmarks.bookmarks}
                docExists={(path) => docPaths.has(path)}
                onSearch={() => setMapSearchOpen(true)}
                onOpenPage={select}
                onOpenBookmark={openBookmark}
                onNewPage={canEdit && !askTitle ? () => setAskTitle(true) : undefined}
              />
              <div style={{ maxWidth: 860 }}>
                <WikiSetupCard onOpenTour={() => openTour(TOUR_DEFAULT)} onReviewStructure={openTopics} />
              </div>
            </>
          )}
        </main>
        )}
      </div>
    </div>
    </WikiBookmarksContext.Provider>
  );
}

/**
 * A repo image, fetched with the token and shown from an object URL.
 * A new `version` (the branch tree) fetches again; the old picture stays
 * until the new one is in, so an unchanged image never blinks.
 */
function RepoImage({ mapId, path, version, alt }: { mapId: string; path: string; version: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const shown = useRef(false);
  shown.current = !!url;
  useEffect(() => {
    let cancelled = false;
    api.fetchRepoImage(mapId, path).then(
      (blob) => {
        if (cancelled) return;
        setUrl(URL.createObjectURL(blob));
        setFailed(false);
      },
      (err) => {
        if (cancelled) return;
        // A blip on a re-check keeps the picture; only a deleted image goes.
        if (!shown.current || (err instanceof api.ApiError && err.status === 404)) {
          setUrl(null);
          setFailed(true);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mapId, path, version]);
  // Each object URL is let go once it is replaced or the image unmounts.
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  if (failed) return <span style={{ color: FAINT, fontSize: 12 }}>[image: {alt || path}]</span>;
  return url ? <img src={url} alt={alt} style={{ maxWidth: '100%' }} /> : null;
}

/** A heading id from a link's `#hash`: decoded, lower-cased like `remarkHeadingIds` writes it. */
function anchorId(hash: string): string {
  let id = hash;
  try {
    id = decodeURIComponent(hash);
  } catch {
    // Keep it as written.
  }
  return id.toLowerCase();
}

function scrollToAnchor(container: HTMLElement | null, hash: string) {
  container?.querySelector(`[id="${CSS.escape(anchorId(hash))}"]`)?.scrollIntoView({ block: 'start' });
}

/** An in-page link: scroll there, and the address bar names the section (`?at=`, replaced, not pushed). */
function goToSection(container: HTMLElement | null, hash: string) {
  scrollToAnchor(container, hash);
  useMindmapStore.getState().setWikiAt(anchorId(hash) || null);
}

/** A heading's tools: the link icon (1/3), the bookmark star (2/3) and "Pin for the team" (3/3, editors), labelled with the heading's text. */
function SectionTools({ id }: { id: string }) {
  const label = (button: HTMLElement) => button.closest('h1, h2, h3, h4')?.textContent?.trim() || id;
  return (
    <>
      <SectionLink id={id} />
      <BookmarkStar headingId={id} label={label} />
      <PinButton headingId={id} label={label} />
    </>
  );
}

/** The absolute link to a section of the open wiki page. */
export function sectionUrl(headingId: string): string {
  const search = serializeUrlState(window.location.search, { ...readStoreUrlState(), at: headingId });
  return `${window.location.origin}${window.location.pathname}${search}`;
}

/** A heading's link icon: copies the section's link and puts it in the address bar. */
function SectionLink({ id }: { id: string }) {
  return (
    <button
      type="button"
      className="mb-docs-section-link"
      aria-label="Copy link to this section"
      title="Copy link to this section"
      onClick={() => {
        const url = sectionUrl(id);
        useMindmapStore.getState().setWikiAt(id);
        const copied = navigator.clipboard?.writeText(url) ?? Promise.reject(new Error('no clipboard'));
        copied.then(
          () => showToast('Link copied'),
          () => showToast('Could not copy the link — it is in the address bar', undefined, { warn: true }),
        );
      }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </svg>
    </button>
  );
}

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function Placeholder({ title, body }: { title: string; body: string }) {
  return (
    <div style={{ padding: '48px 24px', textAlign: 'center', color: MUTED }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: INK, marginBottom: 6 }}>{title}</div>
      {body && <div style={{ fontSize: 13, maxWidth: 360, margin: '0 auto', lineHeight: 1.6 }}>{body}</div>}
    </div>
  );
}

// ── Styles ───────────────────────────────────────────────────────

const containerStyle: React.CSSProperties = {
  height: '100%',
  background: PAPER,
  overflow: 'hidden',
};

const searchStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  boxSizing: 'border-box',
  padding: '5px 8px',
  fontSize: 12,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
};

const dirStyle: React.CSSProperties = {
  padding: '8px 14px 2px',
  fontSize: 11,
  fontWeight: 600,
  color: MUTED,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const bannerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: 12,
  padding: '8px 12px',
  marginBottom: 14,
  fontSize: 13,
  color: INK,
  background: ACCENT_SOFT,
  border: '1px solid #c7d2fe',
  borderRadius: 8,
};

const linkButtonStyle: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  fontSize: 12,
  fontWeight: 600,
  color: ACCENT,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const tabStyle: React.CSSProperties = {
  border: 'none',
  borderRadius: 6,
  padding: '4px 10px',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const messageStyle: React.CSSProperties = {
  flex: '1 1 200px',
  minWidth: 0,
  padding: '5px 8px',
  fontSize: 12,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
};

const secondaryButtonStyle: React.CSSProperties = {
  padding: '5px 12px',
  fontSize: 12,
  fontWeight: 600,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 6,
  background: RAISED,
  color: INK,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const primaryButtonStyle: React.CSSProperties = {
  ...secondaryButtonStyle,
  border: `1px solid ${ACCENT}`,
  background: ACCENT,
  color: '#fff',
};

const pendingBadgeStyle: React.CSSProperties = {
  marginLeft: 6,
  padding: '0 6px',
  borderRadius: 8,
  background: ACCENT,
  color: '#fff',
  fontSize: 10.5,
  fontWeight: 600,
};

const docFooterStyle: React.CSSProperties = {
  maxWidth: 860,
  marginTop: 32,
  paddingTop: 10,
  borderTop: `1px solid ${HAIRLINE}`,
  fontSize: 12,
  color: FAINT,
};

const docHeaderStyle: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: 10,
  padding: '0 0 12px',
  marginBottom: 20,
  borderBottom: `1px solid ${HAIRLINE}`,
};

export const docsCss = `
  .mb-docs-grid { display: grid; grid-template-columns: 260px minmax(0, 1fr); height: 100%; }
  .mb-docs-rail { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid ${HAIRLINE}; background: ${RAISED}; }
  .mb-docs-rail-pages { flex: 1 1 0; min-height: 0; overflow: auto; }
  .mb-docs-item { display: block; width: 100%; text-align: left; border: none; padding: 4px 14px; font-size: 12.5px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: inherit; }
  .mb-docs-item:hover { background: ${PAPER}; }
  .mb-docs-drift-dot { display: inline-block; width: 7px; height: 7px; margin-right: 6px; border-radius: 50%; background: #f59e0b; vertical-align: middle; }
  .mb-docs-body { overflow: auto; padding: 24px 32px 64px; min-height: 0; }
  .mb-docs-tour { min-height: 0; min-width: 0; overflow: hidden; }
  ${MARKDOWN_CSS}
  ${SHOWCASE_WRONG_CSS}
  ${SHOWCASE_ASK_CSS}
  ${WIKI_PROPOSALS_CSS}
  ${WIKI_BOOKMARKS_CSS}
  ${WIKI_MORE_CSS}
  ${WIKI_START_CSS}
  .mb-docs-section-link { margin-left: 6px; padding: 2px; border: none; background: none; color: ${FAINT}; cursor: pointer; vertical-align: middle; line-height: 0; border-radius: 4px; opacity: 0; user-select: none; -webkit-user-select: none; }
  .mb-md :is(h1, h2, h3, h4):hover .mb-docs-section-link, .mb-docs-section-link:focus-visible { opacity: 1; }
  .mb-docs-section-link:hover { color: ${ACCENT}; }
  .mb-docs-editor { max-width: 860px; }
  .mb-docs-editor-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
  .mb-docs-textarea { display: block; width: 100%; box-sizing: border-box; min-height: 60vh; padding: 12px 14px; font-family: Menlo, Monaco, monospace; font-size: 13px; line-height: 1.55; color: ${INK}; background: ${RAISED}; border: 1px solid ${HAIRLINE}; border-radius: 8px; resize: vertical; }
  .mb-docs-textarea:focus { outline: 2px solid #c7d2fe; border-color: ${ACCENT}; }
  @media (max-width: 760px) {
    .mb-docs-grid { grid-template-columns: 1fr; grid-template-rows: minmax(0, 45vh) minmax(0, 1fr); }
    .mb-docs-rail { border-right: none; border-bottom: 1px solid ${HAIRLINE}; }
    .mb-docs-body { padding: 16px; }
    /* The start page first, at its full height; the sidebar follows below it. */
    .mb-docs-at-start { display: flex; flex-direction: column; overflow: auto; }
    .mb-docs-at-start > * { flex: none; }
    .mb-docs-at-start .mb-docs-body { order: -1; overflow: visible; }
    .mb-docs-at-start .mb-docs-rail-pages { flex: none; }
    .mb-docs-at-start .mb-docs-more { max-height: none; }
    .mb-docs-at-start .mb-docs-rail { border-top: 1px solid ${HAIRLINE}; }
  }
`;
