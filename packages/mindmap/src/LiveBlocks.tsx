/**
 * The Showcase tab's live blocks (liveBlocks.ts computes them): the status
 * strip, once at the top of the tour (ShowcaseView: chapter 1 only — a
 * `:::live status` marker in a chapter draws nothing), and the blocks a
 * chapter body's other `:::live <kind>` markers stand for (ChapterBody).
 */
import { useState } from 'react';
import { splitLiveMarkers, type LiveBlockKind } from '@mindblown/core';
import { Markdown } from './Markdown.js';
import {
  inProgress,
  LIVE_DELIVERED_DAYS,
  LIVE_JOURNAL_DAYS,
  liveStatus,
  openByArea,
  recentlyShipped,
  topOpenAreas,
  type LiveArea,
  type LiveInput,
} from './liveBlocks.js';

const INK = '#1e293b';
const MUTED = '#64748b';
const FAINT = '#94a3b8';
const HAIRLINE = '#e2e8f0';
const RAISED = '#ffffff';
const ACCENT = '#4f46e5';
const GOOD = '#15803d';

const pct = (p: number) => `${Math.round(p)}%`;

function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** "Live from the map": progress, open, parked, delivered this week. */
export function StatusStrip({ input }: { input: LiveInput }) {
  const s = liveStatus(input);
  const items: { label: string; value: string; title: string }[] = [
    {
      label: s.scope.kind === 'version' ? `of ${s.scope.name} done` : 'done',
      value: pct(s.progress),
      title: s.scope.kind === 'version' ? `Progress of the active version ${s.scope.name}` : 'Progress of the whole map',
    },
    { label: 'open', value: String(s.open), title: 'Open leaves outside parked branches' },
    { label: 'parked', value: String(s.parked), title: 'Open leaves in parked (later / roadmap) branches' },
    {
      label: `delivered in ${LIVE_DELIVERED_DAYS} days`,
      value: s.delivered === null ? '—' : String(s.delivered),
      title: 'Done in the last 7 days (fleet journal)',
    },
  ];
  return (
    <section aria-label="Live from the map" style={stripStyle}>
      <span style={{ fontSize: 11, fontWeight: 600, color: GOOD, textTransform: 'uppercase', letterSpacing: 0.4 }}>● Live from the map</span>
      {items.map((it) => (
        <span key={it.label} title={it.title} style={{ fontSize: 12, color: MUTED, whiteSpace: 'nowrap' }}>
          <strong style={{ color: INK, fontSize: 14 }}>{it.value}</strong> {it.label}
        </span>
      ))}
      <div style={barTrack} aria-hidden="true">
        <div style={{ ...barFill, width: pct(s.progress) }} />
      </div>
    </section>
  );
}

/** A chapter body: markdown, with each `:::live` marker drawn as its block (nothing until the map is there). */
export function ChapterBody({ body, input }: { body: string; input: LiveInput | null }) {
  return (
    <>
      {splitLiveMarkers(body).map((part, i) =>
        part.type === 'markdown' ? (
          <Markdown key={i}>{part.text}</Markdown>
        ) : input ? (
          <LiveBlock key={i} kind={part.kind} count={part.count} input={input} />
        ) : null,
      )}
    </>
  );
}

export function LiveBlock({ kind, count, input }: { kind: LiveBlockKind; count: number | null; input: LiveInput }) {
  // The strip shows once, at the top of the tour — not again inside a chapter.
  if (kind === 'status') return null;
  if (kind === 'open-by-area') return <OpenByArea input={input} />;
  if (kind === 'recently-shipped') {
    const list = recentlyShipped(input, count);
    return (
      <Box title="Recently shipped">
        {list === null ? (
          <Empty>Not available right now.</Empty>
        ) : list.length === 0 ? (
          <Empty>Nothing delivered in the last {LIVE_JOURNAL_DAYS} days.</Empty>
        ) : (
          <ul style={listStyle}>
            {list.map((d) => (
              <li key={d.nodeId} style={itemStyle}>
                <span style={{ color: FAINT, width: 56, flex: 'none' }}>{shortDate(d.completedAt)}</span>
                <span style={{ flex: 1, minWidth: 0 }}>{d.text}</span>
                {d.pr && (
                  <a href={d.pr.url} target="_blank" rel="noreferrer" style={{ color: ACCENT, textDecoration: 'none', flex: 'none' }}>
                    PR #{d.pr.number}
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </Box>
    );
  }
  if (kind === 'in-progress') {
    const list = inProgress(input);
    return (
      <Box title="In progress right now">
        {list.length === 0 ? (
          <Empty>Nothing is claimed right now.</Empty>
        ) : (
          <ul style={listStyle}>
            {list.map((c) => (
              <li key={c.nodeId} style={itemStyle}>
                <span style={{ flex: 1, minWidth: 0 }}>{c.text}</span>
                <span style={{ color: MUTED, flex: 'none' }}>
                  {c.who}
                  {c.fleet && ` (${c.fleet})`}
                  {c.claimedAt && ` · since ${shortDate(c.claimedAt)}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Box>
    );
  }
  return null;
}

/**
 * "Open work by area": what matters now — the top open product areas by
 * priority — with "See all" for every area, housekeeping included.
 */
export function OpenByArea({ input }: { input: LiveInput }) {
  const [all, setAll] = useState(false);
  const areas = openByArea(input);
  const top = topOpenAreas(areas);
  const rows = all ? areas : top;
  return (
    <Box title={all ? 'Open work by area' : 'Open work: the top areas by priority'}>
      {areas.length === 0 ? (
        <Empty>The map has no branches yet.</Empty>
      ) : (
        <>
          {rows.length === 0 ? (
            <Empty>No open work in the product areas.</Empty>
          ) : (
            <table style={tableStyle}>
              <tbody>
                {rows.map((a) => (
                  <AreaRow key={a.nodeId} area={a} />
                ))}
              </tbody>
            </table>
          )}
          {(all || areas.length > top.length) && (
            <button type="button" onClick={() => setAll(!all)} style={linkButtonStyle}>
              {all ? 'Show the top areas only' : `See all ${areas.length} areas`}
            </button>
          )}
        </>
      )}
    </Box>
  );
}

function AreaRow({ area: a }: { area: LiveArea }) {
  return (
    <tr>
      <td style={{ ...cell, color: a.housekeeping ? MUTED : INK }}>{a.inbox ? `${a.text} (incoming issues)` : a.text}</td>
      <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
        <strong>{a.open}</strong> open
      </td>
      <td style={{ ...cell, textAlign: 'right', color: MUTED, whiteSpace: 'nowrap' }}>{pct(a.progress)} done</td>
    </tr>
  );
}

function Box({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} style={boxStyle}>
      <div style={{ fontSize: 12, fontWeight: 600, color: MUTED, marginBottom: 6 }}>
        <span style={{ color: GOOD }}>●</span> {title}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 13, color: FAINT }}>{children}</div>;
}

const stripStyle: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: '6px 16px',
  padding: '10px 14px 12px',
  margin: '0 0 18px',
  background: RAISED,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
  maxWidth: 860,
  boxSizing: 'border-box',
  position: 'relative',
  overflow: 'hidden',
};
const barTrack: React.CSSProperties = { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, background: HAIRLINE };
const barFill: React.CSSProperties = { height: '100%', background: GOOD };
const boxStyle: React.CSSProperties = {
  margin: '0 0 16px',
  padding: '10px 14px',
  background: RAISED,
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
};
const tableStyle: React.CSSProperties = { display: 'table', width: '100%', margin: 0, fontSize: 13 };
const cell: React.CSSProperties = { border: 'none', padding: '3px 0 3px 8px' };
const linkButtonStyle: React.CSSProperties = {
  marginTop: 6,
  padding: 0,
  border: 'none',
  background: 'none',
  color: ACCENT,
  fontSize: 12,
  cursor: 'pointer',
  fontFamily: 'inherit',
};
const listStyle: React.CSSProperties = { listStyle: 'none', margin: 0, padding: 0 };
const itemStyle: React.CSSProperties = { display: 'flex', gap: 10, fontSize: 13, padding: '3px 0', alignItems: 'baseline' };
