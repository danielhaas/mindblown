/**
 * "Pages on the same subject" on the product wiki's start page: the owner
 * starts the check, and whoever can edit the maps decides each group it
 * found: one main page, merge first, or keep both. The drafted texts are
 * read and can be changed before anything is saved. The server decides who
 * sees which group and what may be saved (services/wikiOverlaps.ts).
 */
import { useCallback, useEffect, useState } from 'react';
import { productPageKey, type ProductWiki, type WikiMainPageLink, type WikiOverlapChange, type WikiOverlapDecision, type WikiOverlapDraft, type WikiOverlapGroup, type WikiOverlaps } from '@mindblown/core';
import * as api from './api.js';
import { productPageHref } from './mapOrder.js';
import { MapLabel } from './WikiPageList.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

const RUNNING_POLL_MS = 4_000;
const SAVING_POLL_MS = 30_000;

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));
const keyOf = (p: { mapId: string; path: string }) => productPageKey(p.mapId, p.path);

export function WikiOverlapsSection({ wiki, onChanged }: { wiki: ProductWiki; onChanged: () => Promise<void> }) {
  const productId = wiki.product.id;
  const [state, setState] = useState<WikiOverlaps | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await api.getWikiOverlaps(productId));
      setError(null);
    } catch (err) {
      setError(said(err));
    }
  }, [productId]);
  // `wiki`: the pages changed, so may what is left to decide.
  useEffect(() => void load(), [load, wiki]);
  const running = state?.check.status === 'running';
  const saving = state?.groups.some((g) => g.running) ?? false;
  useEffect(() => {
    if (!running && !saving) return;
    const t = setInterval(() => void load(), running ? RUNNING_POLL_MS : SAVING_POLL_MS);
    return () => clearInterval(t);
  }, [running, saving, load]);

  const run = async (action: () => Promise<WikiOverlaps | void>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (next) setState(next);
      await onChanged();
    } catch (err) {
      setError(said(err));
    }
    setBusy(false);
  };

  const check = state?.check;
  return (
    <section aria-label="Pages on the same subject" style={{ maxWidth: 830, marginBottom: 24, padding: '12px 14px', border: `1px solid ${HAIRLINE}`, borderRadius: 8, background: '#fff', fontSize: 13, lineHeight: 1.5, color: INK }}>
      <h2 style={{ margin: '0 0 6px', fontSize: 14 }}>Pages on the same subject</h2>
      <p style={{ margin: '0 0 10px' }}>
        Each subject should be explained in full on one page. The AI looks for pages that explain the same thing, also across maps. You decide which one is the main page. Nothing changes before you have read the new texts.
      </p>
      {state?.canCheck && (
        <button type="button" disabled={busy || running} onClick={() => void run(() => api.checkWikiOverlaps(productId))} style={plain}>
          {running ? 'Checking…' : check?.status === 'never' ? 'Check for overlaps' : 'Check again'}
        </button>
      )}
      <div role="status" style={{ marginTop: 8, fontSize: 12, color: MUTED }}>
        {running && <div>The check runs in the background. You can leave this page.</div>}
        {check?.status === 'never' && !state!.canCheck && <div>The product's owner has not started a check yet.</div>}
        {check?.status === 'done' && state!.groups.length === 0 && <div>No pages wait for a decision.</div>}
        {check && check.leftOut.length > 0 && <div>Not compared, because their AI policy allows no AI: {check.leftOut.map((m) => m.name).join(', ')}.</div>}
        {check?.localOnly && <div>One map allows only the local AI, so the local AI does the whole check.</div>}
        {check?.status === 'done' && check.notAsked > 0 && (
          <div>
            {check.notAsked} {check.notAsked === 1 ? 'group' : 'groups'} of similar pages could not be checked this time.
          </div>
        )}
      </div>
      {check?.status === 'failed' && (
        <div role="alert" style={{ marginTop: 8, color: DANGER }}>
          {check.error}
        </div>
      )}
      {error && (
        <div role="alert" style={{ marginTop: 8, color: DANGER }}>
          {error}
        </div>
      )}
      {state?.groups.map((g) =>
        g.running ? (
          <RunningGroup key={g.id} productId={productId} group={g} />
        ) : (
          <OpenGroup key={g.id} productId={productId} isOwner={wiki.product.isOwner} group={g} busy={busy} onDecide={(input) => run(() => api.decideWikiOverlap(productId, g.id, input))} />
        ),
      )}
      <MainPages wiki={wiki} busy={busy} onRemove={(m) => void run(() => api.removeWikiMainPage(productId, m))} />
    </section>
  );
}

const cardStyle: React.CSSProperties = { marginTop: 12, padding: '10px 12px', border: `1px solid ${HAIRLINE}`, borderRadius: 8 };

function PageLine({ productId, page, children }: { productId: string; page: WikiOverlapGroup['pages'][number]; children?: React.ReactNode }) {
  return (
    <>
      <a href={productPageHref(productId, page.mapId, page.path)} target="_blank" rel="noreferrer" title={page.path} style={{ color: ACCENT, textDecoration: 'none', overflowWrap: 'anywhere' }}>
        {page.title}
      </a>
      <MapLabel name={page.mapName} />
      {page.readerHidden && <span style={{ marginLeft: 6, fontSize: 11, color: MUTED }} title={`Readers don't see this: ${page.readerHidden}`}>editors only</span>}
      {children}
    </>
  );
}

// ── A group that waits for a decision ─────────────────────────────

type Decide = (input: Parameters<typeof api.decideWikiOverlap>[2]) => Promise<void>;

function OpenGroup({ productId, isOwner, group, busy, onDecide }: { productId: string; isOwner: boolean; group: WikiOverlapGroup; busy: boolean; onDecide: Decide }) {
  const [main, setMain] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(new Set());
  const [drafting, setDrafting] = useState<'main' | 'merge' | null>(null);
  const [draft, setDraft] = useState<{ decision: 'main' | 'merge'; value: WikiOverlapDraft } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mainPage = group.pages.find((p) => keyOf(p) === main);
  const covered = group.pages.filter((p) => p !== mainPage && !leftOut.has(keyOf(p)));
  const canCover = mainPage !== undefined && covered.length > 0 && covered.every((p) => p.canEdit);
  const canKeep = isOwner || group.pages.every((p) => p.canEdit);
  const locked = group.pages.filter((p) => !p.canEdit);
  const off = busy || drafting !== null;

  const ask = async (decision: 'main' | 'merge') => {
    setDrafting(decision);
    setError(null);
    try {
      const ref = ({ mapId, path }: { mapId: string; path: string }) => ({ mapId, path });
      setDraft({ decision, value: await api.draftWikiOverlap(productId, group.id, { decision, main: ref(mainPage!), covered: covered.map(ref) }) });
    } catch (err) {
      setError(said(err));
    }
    setDrafting(null);
  };

  return (
    <div role="group" aria-label={group.about ?? group.pages.map((p) => p.title).join(', ')} style={cardStyle}>
      <p style={{ margin: '0 0 8px', fontWeight: 600 }}>{group.about ?? 'These pages seem to cover the same subject.'}</p>
      {group.problem && (
        <p role="note" style={{ margin: '0 0 8px', color: DANGER }}>
          {group.problem}
        </p>
      )}
      {draft ? (
        <Review
          key={`${draft.decision}:${main}`}
          decision={draft.decision}
          draft={draft.value}
          busy={busy}
          onBack={() => setDraft(null)}
          onSave={async (changes) => {
            await onDecide({ decision: draft.decision, main: { mapId: mainPage!.mapId, path: mainPage!.path }, changes });
          }}
        />
      ) : (
        <>
          <fieldset style={{ margin: 0, padding: 0, border: 'none' }}>
            <legend style={{ padding: 0, fontSize: 12, color: MUTED }}>Which one is the main page?</legend>
            {group.pages.map((p) => (
              <div key={keyOf(p)} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '3px 0' }}>
                <input type="radio" name={`main-${group.id}`} aria-label={`${p.title} (${p.mapName}) is the main page`} checked={main === keyOf(p)} disabled={off} onChange={() => setMain(keyOf(p))} />
                <span>
                  <PageLine productId={productId} page={p} />
                </span>
                {group.pages.length > 2 && mainPage && mainPage !== p && (
                  <label style={{ fontSize: 12, color: MUTED }}>
                    <input
                      type="checkbox"
                      checked={leftOut.has(keyOf(p))}
                      disabled={off}
                      onChange={(e) => {
                        const next = new Set(leftOut);
                        if (e.target.checked) next.add(keyOf(p));
                        else next.delete(keyOf(p));
                        setLeftOut(next);
                      }}
                    />{' '}
                    different subject, leave it
                  </label>
                )}
              </div>
            ))}
          </fieldset>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            <button type="button" disabled={off || !canCover || !mainPage?.canEdit} onClick={() => void ask('merge')} style={dimmed(primary, off || !canCover || !mainPage?.canEdit)} title="First brings what only the other pages say into the main page">
              {drafting === 'merge' ? 'Writing the texts…' : 'Merge into the main page'}
            </button>
            <button type="button" disabled={off || !canCover} onClick={() => void ask('main')} style={dimmed(plain, off || !canCover)} title="The other pages become a short summary with a link; the main page stays as it is">
              {drafting === 'main' ? 'Writing the texts…' : 'Only shorten the others'}
            </button>
            <button type="button" disabled={off || !canKeep} onClick={() => void onDecide({ decision: 'keep' })} style={dimmed(plain, off || !canKeep)} title="Not an overlap. Shown again only when one of the pages changes a lot">
              Keep both
            </button>
          </div>
          <p style={{ margin: '8px 0 0', fontSize: 12, color: MUTED }}>
            {locked.length > 0
              ? `You can't edit ${[...new Set(locked.map((p) => p.mapName))].join(', ')}, so you can't change its pages.`
              : 'You read the new texts first. No page is deleted.'}
          </p>
        </>
      )}
      {error && (
        <div role="alert" style={{ marginTop: 8, color: DANGER }}>
          {error}
        </div>
      )}
    </div>
  );
}

/** The drafted texts, to read and change before they are saved. */
function Review({
  decision,
  draft,
  busy,
  onSave,
  onBack,
}: {
  decision: Exclude<WikiOverlapDecision, 'keep'>;
  draft: WikiOverlapDraft;
  busy: boolean;
  onSave: (changes: Array<{ mapId: string; path: string; baseSha: string; text: string }>) => Promise<void>;
  onBack: () => void;
}) {
  const [texts, setTexts] = useState(() => new Map(draft.changes.map((c) => [keyOf(c), c.after])));
  const empty = [...texts.values()].some((t) => !t.trim());
  return (
    <div>
      {draft.notes.map((n) => (
        <p key={n} role="note" style={{ margin: '0 0 8px', fontSize: 12, color: MUTED }}>
          {n}
        </p>
      ))}
      {draft.changes.map((c) => (
        <div key={keyOf(c)} style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4 }}>
            <strong>{c.role === 'main' ? 'Main page' : 'Shortened'}:</strong> {c.title}
            <MapLabel name={c.mapName} />
          </div>
          <textarea
            aria-label={`New text of ${c.title} (${c.mapName})`}
            value={texts.get(keyOf(c))}
            disabled={busy}
            onChange={(e) => setTexts(new Map(texts).set(keyOf(c), e.target.value))}
            rows={c.role === 'main' ? 14 : 8}
            style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: 8, border: `1px solid ${HAIRLINE}`, borderRadius: 6, fontFamily: 'Menlo, Monaco, monospace', fontSize: 12, lineHeight: 1.5, color: INK, resize: 'vertical' }}
          />
          <details style={{ marginTop: 4, fontSize: 12, color: MUTED }}>
            <summary style={{ cursor: 'pointer' }}>The page as it is now</summary>
            <pre style={{ maxHeight: 260, overflow: 'auto', margin: '4px 0 0', padding: 8, background: '#f8fafc', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{c.before}</pre>
          </details>
        </div>
      ))}
      <p style={{ margin: '0 0 8px', fontSize: 12, color: MUTED }}>
        {decision === 'merge' ? 'The main page is saved first. The others are shortened once it is live. ' : ''}
        Each page is saved in its own map's repository, with that map's approval setting.
      </p>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={busy || empty} onClick={() => void onSave(draft.changes.map((c) => ({ mapId: c.mapId, path: c.path, baseSha: c.baseSha, text: texts.get(keyOf(c))! })))} style={primary}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" disabled={busy} onClick={onBack} style={plain}>
          Back
        </button>
      </div>
    </div>
  );
}

// ── A decision that is being saved ────────────────────────────────

const STATE_TEXT: Record<WikiOverlapChange['state'], string> = {
  queued: 'waits until the main page is live',
  waiting: 'saved, not live yet',
  live: 'live',
  failed: 'not saved',
};

function RunningGroup({ productId, group }: { productId: string; group: WikiOverlapGroup }) {
  const { main, changes } = group.running!;
  return (
    <div role="group" aria-label={`Being saved: ${group.about ?? group.pages.map((p) => p.title).join(', ')}`} style={{ ...cardStyle, background: '#f8fafc' }}>
      <p style={{ margin: '0 0 6px', fontWeight: 600 }}>{group.about ?? 'Pages on the same subject'}</p>
      {group.pages.map((p) => {
        const c = changes.find((x) => keyOf(x) === keyOf(p));
        return (
          <div key={keyOf(p)} style={{ padding: '2px 0' }}>
            <PageLine productId={productId} page={p}>
              <span style={{ marginLeft: 6, fontSize: 12, color: MUTED }}>
                {keyOf(p) === keyOf(main) && 'main page'}
                {keyOf(p) === keyOf(main) && c && ', '}
                {c && STATE_TEXT[c.state]}
                {c?.reason && `: ${c.reason}`}
              </span>
              {c?.pr && c.state === 'waiting' && (
                <a href={c.pr.url} target="_blank" rel="noreferrer" style={{ marginLeft: 6, fontSize: 12, color: ACCENT }}>
                  View change
                </a>
              )}
            </PageLine>
          </div>
        );
      })}
      <p style={{ margin: '6px 0 0', fontSize: 12, color: MUTED }}>Changes that wait for approval are on the Approvals page. The rest follows on its own.</p>
    </div>
  );
}

// ── The main pages there are ──────────────────────────────────────

function MainPages({ wiki, busy, onRemove }: { wiki: ProductWiki; busy: boolean; onRemove: (m: WikiMainPageLink) => void }) {
  if (wiki.mainPages.length === 0) return null;
  const titles = new Map(wiki.pages.map((p) => [keyOf(p), p.title]));
  const maps = new Map(wiki.maps.map((m) => [m.id, m]));
  return (
    <details style={{ marginTop: 12, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer' }}>Pages with a main page ({wiki.mainPages.length})</summary>
      {wiki.mainPages.map((m) => {
        const title = titles.get(keyOf(m)) ?? m.path;
        return (
          <div key={keyOf(m)} style={{ padding: '4px 0' }}>
            <a href={productPageHref(wiki.product.id, m.mapId, m.path)} style={{ color: ACCENT }}>
              {title}
            </a>
            <MapLabel name={maps.get(m.mapId)?.name ?? ''} />: main page{' '}
            <a href={productPageHref(wiki.product.id, m.main.mapId, m.main.path)} style={{ color: ACCENT }}>
              {m.main.title}
            </a>
            <MapLabel name={maps.get(m.main.mapId)?.name ?? ''} />
            {maps.get(m.mapId)?.canEdit && (
              <button type="button" aria-label={`Take the main page away from ${title}`} disabled={busy} onClick={() => onRemove(m)} style={{ marginLeft: 8, padding: 0, border: 'none', background: 'none', fontSize: 12, color: MUTED, textDecoration: 'underline', cursor: 'pointer', fontFamily: 'inherit' }}>
                Remove link
              </button>
            )}
          </div>
        );
      })}
    </details>
  );
}

const plain: React.CSSProperties = { padding: '6px 12px', fontSize: 12, fontWeight: 600, border: `1px solid ${HAIRLINE}`, borderRadius: 6, background: '#ffffff', color: INK, cursor: 'pointer', fontFamily: 'inherit' };
const primary: React.CSSProperties = { ...plain, background: ACCENT, borderColor: ACCENT, color: '#ffffff' };
const dimmed = (style: React.CSSProperties, disabled: boolean): React.CSSProperties => (disabled ? { ...style, opacity: 0.5, cursor: 'default' } : style);
