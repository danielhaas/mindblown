/**
 * People in the wiki (Onboarding 6/6; rules in core people.ts, the page
 * from server services/people.ts — generated, not a repo file).
 *
 *   People  — everyone on the project: name, the role from their invite,
 *             what they know about (their own words), and what they
 *             contributed — proposals accepted / merged / declined /
 *             shipped, wiki pages
 *             credited to them, asks answered, decisions made — each a
 *             count that opens the list of links.
 *   You     — your own row lets you say what you know about and hide your
 *             contribution list from the others.
 *   Agents  — the fleets, apart: they are not people. What they built lately.
 *
 * No one else's email address: the server never sends them. Your own row
 * names yours, where your weekly "what changed" goes (WeeklyMail.tsx).
 */
import { useCallback, useEffect, useState } from 'react';
import { MAX_KNOWS_ABOUT, type AgentEntry, type ContributionLink, type Contributions, type PeoplePage, type PersonEntry } from '@mindblown/core';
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

function PersonRow({ mapId, person: p, links, onSaved }: { mapId: string; person: PersonEntry; links: DecisionLinks; onSaved: () => void }) {
  return (
    <li data-testid="person-row" style={{ padding: '10px 0', borderTop: `1px solid ${HAIRLINE}`, fontSize: 13, lineHeight: 1.5, color: INK }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong>{p.name}</strong>
        {p.role && <span style={{ fontSize: 11, fontWeight: 700, color: ACCENT, textTransform: 'uppercase', letterSpacing: 0.3 }}>{p.role}</span>}
        {p.you && <span style={{ fontSize: 12, color: FAINT }}>(you)</span>}
      </div>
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
              <PersonRow key={p.userId} mapId={mapId} person={p} links={links} onSaved={() => void load()} />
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
