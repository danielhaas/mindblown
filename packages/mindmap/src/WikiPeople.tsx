/**
 * People in the wiki (Onboarding 6/6; rules in core people.ts, the page
 * from server services/people.ts — generated, not a repo file).
 *
 *   People  — everyone on the project: name, the role from their invite,
 *             what they know about (their own words), and what they
 *             contributed — ideas credited to them (each opens its node),
 *             proposals accepted / merged / declined /
 *             shipped, wiki pages
 *             credited to them, asks answered, decisions made — each a
 *             count that opens the list of links.
 *   You     — your own row lets you say what you know about and hide your
 *             contribution list from the others.
 *   Agents  — the fleets, apart: they are not people. What they built lately.
 *   Credit ideas (My page 3/7, admins) — on a person's row: an AI pass over
 *             the map proposes the nodes that came from them, a reason
 *             each; the owner ticks/unticks and confirms in one go.
 *
 * No one else's email address: the server never sends them. Your own row
 * names yours, where your weekly "what changed" goes (WeeklyMail.tsx).
 */
import { useCallback, useEffect, useState } from 'react';
import { MAX_KNOWS_ABOUT, type AgentEntry, type ContributionLink, type Contributions, type IdeaCreditProposals, type PeoplePage, type PersonEntry } from '@mindblown/core';
import * as api from './api.js';
import type { DecisionLinks } from './WikiDecisions.js';
import { useMindmapStore } from './store.js';
import { MyWeeklySwitch } from './WeeklyMail.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const ACCENT = '#4f46e5';
const DANGER = '#b91c1c';

const KINDS: Array<{ key: keyof Contributions; one: string; many: string }> = [
  { key: 'ideasCredited', one: 'idea credited', many: 'ideas credited' },
  { key: 'proposalsAccepted', one: 'proposal accepted', many: 'proposals accepted' },
  { key: 'proposalsMerged', one: 'proposal merged', many: 'proposals merged' },
  { key: 'proposalsDeclined', one: 'proposal declined', many: 'proposals declined' },
  { key: 'proposalsShipped', one: 'proposal shipped', many: 'proposals shipped' },
  { key: 'wikiPages', one: 'wiki page credited', many: 'wiki pages credited' },
  { key: 'asksAnswered', one: 'ask answered', many: 'asks answered' },
  { key: 'decisions', one: 'decision', many: 'decisions' },
];

function formatDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function ItemLink({ item, links }: { item: ContributionLink; links: DecisionLinks }) {
  if (item.proposalId) {
    return (
      <button type="button" onClick={() => links.onOpenProposal(item.proposalId!)} style={linkButton}>
        {item.title}
      </button>
    );
  }
  if (item.docPath && item.title === item.docPath) {
    return (
      <button type="button" onClick={() => links.onOpenDoc(item.docPath!)} style={linkButton}>
        {item.docPath}
      </button>
    );
  }
  if (item.url) {
    return (
      <a href={item.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, textDecoration: 'none', fontWeight: 600 }}>
        {item.title} ↗
      </a>
    );
  }
  if (item.nodeId && links.onOpenNode) {
    return (
      <button type="button" onClick={() => links.onOpenNode!(item.nodeId!)} style={linkButton}>
        {item.title}
      </button>
    );
  }
  if (item.docPath) {
    return (
      <button type="button" onClick={() => links.onOpenDoc(item.docPath!)} style={linkButton} title={item.docPath}>
        {item.title}
      </button>
    );
  }
  return <span>{item.title}</span>;
}

function ContributionList({ c, links }: { c: Contributions; links: DecisionLinks }) {
  const [open, setOpen] = useState<keyof Contributions | null>(null);
  const kinds = KINDS.filter((k) => c[k.key].length > 0);
  if (kinds.length === 0) return <div style={{ color: FAINT, fontSize: 12.5 }}>No contributions yet.</div>;
  return (
    <div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12.5 }}>
        {kinds.map((k) => {
          const n = c[k.key].length;
          return (
            <button
              key={k.key}
              type="button"
              data-testid={`contrib-${k.key}`}
              onClick={() => setOpen((v) => (v === k.key ? null : k.key))}
              aria-expanded={open === k.key}
              style={{ ...linkButton, fontSize: 12.5 }}
            >
              {n} {n === 1 ? k.one : k.many}
            </button>
          );
        })}
      </div>
      {open && (
        <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12.5, lineHeight: 1.6 }}>
          {c[open].map((item, i) => (
            <li key={`${open}-${i}`}>
              <ItemLink item={item} links={links} />
              <span style={{ color: FAINT }}> · {formatDay(item.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Your own row: what you know about, and the hide option. */
function YourEntry({ mapId, person, onSaved }: { mapId: string; person: PersonEntry; onSaved: () => void }) {
  const email = useMindmapStore((s) => s.user?.email);
  const [text, setText] = useState(person.knowsAbout ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** "Saved" under the field once the server took it; gone on the next keystroke. */
  const [saved, setSaved] = useState(false);
  const save = async (patch: { knowsAbout?: string; hideContributions?: boolean }) => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api.setMyPeopleEntry(mapId, patch);
      if (patch.knowsAbout !== undefined) setSaved(true);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label style={{ fontSize: 12, color: MUTED }}>
        What you know about
        <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
          <input
            type="text"
            value={text}
            maxLength={MAX_KNOWS_ABOUT}
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
            placeholder="e.g. billing, the Stripe import, German law"
            aria-label="What you know about"
            style={{ flex: 1, maxWidth: 480, padding: '4px 8px', fontSize: 13, border: `1px solid ${HAIRLINE}`, borderRadius: 6 }}
          />
          <button type="button" disabled={busy || text.trim() === (person.knowsAbout ?? '')} onClick={() => void save({ knowsAbout: text })} style={smallButton}>
            Save
          </button>
          {saved && (
            <span role="status" style={{ color: '#15803d', fontSize: 12, alignSelf: 'center' }}>
              Saved
            </span>
          )}
        </div>
        <span style={{ display: 'block', fontSize: 11.5, color: FAINT, marginTop: 2 }}>
          Everyone on this map sees it here, and it helps route questions to you.
        </span>
      </label>
      <label style={{ fontSize: 12, color: MUTED, display: 'flex', gap: 6, alignItems: 'center' }}>
        <input type="checkbox" checked={person.hidden} disabled={busy} onChange={(e) => void save({ hideContributions: e.target.checked })} />
        Hide my contributions from the People page (your proposals and decisions stay on Proposals and Decisions)
      </label>
      {error && <div style={{ color: DANGER, fontSize: 12 }}>{error}</div>}
      {/* Your weekly "what changed" for this map — the day, where it goes, the switch, a preview */}
      <MyWeeklySwitch mapId={mapId} email={email} />
    </div>
  );
}

/**
 * My page 3/7 — "Credit ideas": the AI pass proposes the nodes that came
 * from this person; all ticked, the owner unticks what is wrong and
 * confirms in one go. Nothing is written before the confirm.
 */
export function CreditIdeas({
  mapId,
  person,
  links,
  onClose,
  onCredited,
}: {
  mapId: string;
  person: Pick<PersonEntry, 'userId' | 'name'>;
  links: Pick<DecisionLinks, 'onOpenNode'>;
  /** Without it there is no Close link (the guided setup embeds the flow). */
  onClose?: () => void;
  /** After the confirm went through, with how many were credited. */
  onCredited?: (n: number) => void;
}) {
  const [result, setResult] = useState<IdeaCreditProposals | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    api
      .proposeIdeaCredits(mapId, person.userId)
      .then((r) => {
        if (!live) return;
        setResult(r);
        setTicked(new Set(r.proposals.map((p) => p.nodeId)));
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [mapId, person.userId]);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.creditIdeas(mapId, person.userId, [...ticked]);
      setDone(r.credited.length);
      onCredited?.(r.credited.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (id: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div data-testid="credit-ideas" style={{ marginTop: 8, padding: 10, border: `1px solid ${HAIRLINE}`, borderRadius: 8, background: '#f8fafc' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <strong style={{ fontSize: 13 }}>Ideas that came from {person.name}</strong>
        {onClose && (
          <button type="button" onClick={onClose} style={linkButton}>
            Close
          </button>
        )}
      </div>
      {error && <div style={{ color: DANGER, fontSize: 12, marginTop: 4 }}>{error}</div>}
      {done !== null ? (
        <div role="status" style={{ color: '#15803d', fontSize: 12.5, marginTop: 4 }}>
          Credited {done} {done === 1 ? 'idea' : 'ideas'} to {person.name}.
        </div>
      ) : !result ? (
        !error && <div style={{ color: MUTED, fontSize: 12.5, marginTop: 4 }}>Reading the map — text, comments, history and attached documents…</div>
      ) : result.proposals.length === 0 ? (
        <div style={{ color: MUTED, fontSize: 12.5, marginTop: 4 }}>Nothing on the map looks like {person.name}'s idea.</div>
      ) : (
        <>
          <div style={{ color: MUTED, fontSize: 12, margin: '4px 0' }}>
            The AI proposes {result.proposals.length} of {result.scanned} nodes{result.truncated ? ' (the map is larger than one pass; the rest were not read)' : ''}. Untick what is not theirs.
          </div>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {result.proposals.map((p) => (
              <li key={p.nodeId} style={{ fontSize: 12.5, lineHeight: 1.5, padding: '3px 0' }}>
                <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', cursor: 'pointer' }}>
                  <input type="checkbox" checked={ticked.has(p.nodeId)} onChange={() => toggle(p.nodeId)} aria-label={`Credit: ${p.text}`} style={{ marginTop: 3 }} />
                  <span>
                    {links.onOpenNode ? (
                      <button type="button" onClick={() => links.onOpenNode!(p.nodeId)} style={{ ...linkButton, fontSize: 12.5 }}>
                        {p.text}
                      </button>
                    ) : (
                      <strong>{p.text}</strong>
                    )}
                    <span style={{ color: FAINT }}> · now: {p.currentReporter ?? 'nobody'}</span>
                    <span style={{ display: 'block', color: MUTED }}>{p.reason}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <button type="button" disabled={busy || ticked.size === 0} onClick={() => void confirm()} style={{ ...smallButton, marginTop: 6 }}>
            Credit {ticked.size} to {person.name}
          </button>
        </>
      )}
    </div>
  );
}

function PersonRow({ mapId, person: p, links, onSaved, canCredit }: { mapId: string; person: PersonEntry; links: DecisionLinks; onSaved: () => void; canCredit: boolean }) {
  const [crediting, setCrediting] = useState(false);
  return (
    <li data-testid="person-row" style={{ padding: '10px 0', borderTop: `1px solid ${HAIRLINE}`, fontSize: 13, lineHeight: 1.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong>{p.name}</strong>
        {p.role && <span style={{ fontSize: 11, fontWeight: 700, color: ACCENT, textTransform: 'uppercase', letterSpacing: 0.3 }}>{p.role}</span>}
        {p.you && <span style={{ fontSize: 12, color: FAINT }}>(you)</span>}
        {p.externalDocsSource && <span style={{ fontSize: 12, color: MUTED }}>· source of the external documents</span>}
        {canCredit && !crediting && (
          <button type="button" onClick={() => setCrediting(true)} style={linkButton} title="An AI pass proposes the nodes that came from them; you confirm in one go">
            Credit ideas
          </button>
        )}
      </div>
      {crediting && <CreditIdeas mapId={mapId} person={p} links={links} onClose={() => setCrediting(false)} />}
      {p.knowsAbout && !p.you && (
        <div data-testid="knows-about">
          <span style={{ color: MUTED }}>Knows about: </span>
          {p.knowsAbout}
        </div>
      )}
      {p.contributions ? (
        <>
          {p.you && p.hidden && <div style={{ color: FAINT, fontSize: 12 }}>Hidden from the People page.</div>}
          <ContributionList c={p.contributions} links={links} />
        </>
      ) : (
        <div style={{ color: FAINT, fontSize: 12.5 }}>Contributions hidden.</div>
      )}
      {p.you && <YourEntry mapId={mapId} person={p} onSaved={onSaved} />}
    </li>
  );
}

function AgentRow({ agent: a, links }: { agent: AgentEntry; links: DecisionLinks }) {
  return (
    <li data-testid="agent-row" style={{ padding: '10px 0', borderTop: `1px solid ${HAIRLINE}`, fontSize: 13, lineHeight: 1.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong>{a.name}</strong>
        <span style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: 'uppercase', letterSpacing: 0.3 }}>Fleet</span>
        {a.hosts.length > 0 && <span style={{ fontSize: 12, color: FAINT }}>{a.hosts.join(', ')}</span>}
      </div>
      {a.built.length === 0 ? (
        <div style={{ color: FAINT, fontSize: 12.5 }}>Nothing built in the last 30 days.</div>
      ) : (
        <>
          <div style={{ color: MUTED, fontSize: 12.5 }}>
            Built lately{a.builtCount > a.built.length ? ` (${a.built.length} of ${a.builtCount})` : ''}:
          </div>
          <ul style={{ margin: '2px 0 0', paddingLeft: 18, fontSize: 12.5, lineHeight: 1.6 }}>
            {a.built.map((b) => (
              <li key={b.nodeId}>
                {links.onOpenNode ? (
                  <button type="button" onClick={() => links.onOpenNode!(b.nodeId)} style={linkButton}>
                    {b.title}
                  </button>
                ) : (
                  b.title
                )}
                {b.pr && (
                  <>
                    {' · '}
                    <a href={b.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, textDecoration: 'none' }}>
                      {b.pr.label} ↗
                    </a>
                  </>
                )}
                <span style={{ color: FAINT }}> · {formatDay(b.at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </li>
  );
}

/** The People page: the people, then the agents apart. */
export function PeoplePane({ mapId, onBack, links }: { mapId: string; onBack: () => void; links: DecisionLinks }) {
  const [page, setPage] = useState<PeoplePage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setPage(await api.listPeople(mapId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [mapId]);
  useEffect(() => {
    setPage(null);
    void load();
  }, [load]);
  // My page 3/7: "Credit ideas" is the owner's / admins' tool.
  const viewerIsAdmin = page?.people.some((p) => p.you && p.permission === 'admin') ?? false;
  return (
    <section aria-label="People" style={{ maxWidth: 860 }}>
      <button type="button" onClick={onBack} style={{ ...linkButton, marginBottom: 12 }}>
        ← Back to the page
      </button>
      <h1 style={{ fontSize: 22, margin: '0 0 4px', color: INK }}>People</h1>
      <p style={{ margin: '0 0 10px', fontSize: 13, color: MUTED }}>Who is on this project, their role, what they know about, and what they contributed.</p>
      {error ? (
        <div style={{ color: DANGER, fontSize: 13 }}>{error}</div>
      ) : !page ? (
        <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>
      ) : (
        <>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {page.people.map((p) => (
              <PersonRow key={p.userId} mapId={mapId} person={p} links={links} onSaved={() => void load()} canCredit={viewerIsAdmin} />
            ))}
          </ul>
          {page.agents.length > 0 && (
            <section aria-label="Agents" style={{ marginTop: 24 }}>
              <h2 style={{ fontSize: 16, margin: '0 0 2px', color: INK }}>Agents</h2>
              <p style={{ margin: '0 0 6px', fontSize: 12.5, color: MUTED }}>The fleet that builds tickets on this project — agents, not people.</p>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {page.agents.map((a) => (
                  <AgentRow key={a.fleetId} agent={a} links={links} />
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </section>
  );
}

const linkButton: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  color: ACCENT,
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
  fontFamily: 'inherit',
  textAlign: 'left',
};

const smallButton: React.CSSProperties = {
  border: `1px solid ${HAIRLINE}`,
  background: '#fff',
  borderRadius: 6,
  padding: '3px 10px',
  fontSize: 12,
  cursor: 'pointer',
  color: INK,
};
