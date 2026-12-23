/**
 * Product overview page (Products 2/7) — `/?product=<id>`: when is the whole
 * product done, how much is left, what is at risk. One row per map the reader
 * can view (each links to its map), a combined row, and the top risks.
 * Everything is computed by GET /api/products/:id/overview; this only lays it out.
 */
import { useEffect, useState } from 'react';
import type { HealthSignal, ProductOverview } from '@mindblown/core';
import * as api from './api.js';
import { Card, Shell, Muted } from './DigestView.js';
import { productHref, productWikiHref } from './mapOrder.js';
import { ProductWikiPage } from './ProductWikiPage.js';

const HEALTH: Record<HealthSignal, { text: string; bg: string; fg: string }> = {
  on_track: { text: 'On Track', bg: '#dcfce7', fg: '#166534' },
  at_risk: { text: 'At Risk', bg: '#fef3c7', fg: '#92400e' },
  behind: { text: 'Behind', bg: '#fee2e2', fg: '#991b1b' },
};

const num = (n: number) => String(Math.round(n * 10) / 10);
const daysFrom = (today: string, date: string) => Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);
const mapHref = (id: string) => `/?map=${encodeURIComponent(id)}`;

function Chip({ health }: { health: HealthSignal }) {
  const h = HEALTH[health];
  return <span style={{ fontSize: 10, fontWeight: 600, padding: '2px 8px', borderRadius: 4, background: h.bg, color: h.fg, whiteSpace: 'nowrap' }}>{h.text}</span>;
}

/** The answer first: "Done by … · N days left · 2 of 4 maps on track". */
export function productHeadline(o: ProductOverview): string {
  const n = o.maps.length;
  const c = o.combined;
  const parts: string[] = [];
  if (c.forecastFinish) {
    const left = daysFrom(o.today, c.forecastFinish);
    parts.push(`Done by ${c.forecastFinish}`, `${left} day${left === 1 ? '' : 's'} left`);
  } else {
    parts.push(o.maps.some((m) => m.openLeaves > 0) ? 'Finish unknown' : 'Done — no open work');
  }
  parts.push(`${c.onTrackMaps} of ${n} map${n === 1 ? '' : 's'} on track`);
  return parts.join(' · ');
}

function remaining(byUnit: ProductOverview['combined']['remainingByUnit']): string {
  const parts = Object.entries(byUnit).map(([unit, v]) => `${num(v ?? 0)} ${unit}`);
  return parts.length > 0 ? parts.join(' + ') : '—';
}

const th: React.CSSProperties = { textAlign: 'left', fontSize: 11, fontWeight: 600, color: '#64748b', padding: '6px 8px', borderBottom: '1px solid #e2e8f0', whiteSpace: 'nowrap' };
const td: React.CSSProperties = { fontSize: 13, color: '#1e293b', padding: '8px', borderBottom: '1px solid #f1f5f9', verticalAlign: 'top' };
const num_: React.CSSProperties = { ...td, textAlign: 'right', whiteSpace: 'nowrap' };

export function ProductOverviewBody({ overview: o }: { overview: ProductOverview }) {
  const c = o.combined;
  return (
    <>
      <h1 style={{ margin: '0 0 4px', fontSize: 22, fontWeight: 700, color: '#1e293b' }}>{o.product.name}</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, fontSize: 14, color: '#334155' }} data-testid="product-headline">
        <span>{productHeadline(o)}</span>
        {o.maps.length > 0 && <Chip health={c.healthSignal} />}
      </div>
      {c.forecastFinish && c.unforecastMaps > 0 && (
        <div style={{ fontSize: 12, color: '#92400e', marginBottom: 12 }}>
          {c.unforecastMaps} map{c.unforecastMaps === 1 ? ' has' : 's have'} open work but no forecast date — the product may finish later.
        </div>
      )}

      <Card title="Maps">
        {o.maps.length === 0 ? (
          <Muted>No map you can view is in this product yet.</Muted>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }} data-testid="product-maps">
            <thead>
              <tr>
                <th style={th}>Map</th>
                <th style={{ ...th, textAlign: 'right' }}>Done</th>
                <th style={th}>Health</th>
                <th style={{ ...th, textAlign: 'right' }}>Left</th>
                <th style={th}>Finish</th>
                <th style={{ ...th, textAlign: 'right' }}>Open asks</th>
                <th style={{ ...th, textAlign: 'right' }}>Blocked</th>
              </tr>
            </thead>
            <tbody>
              {o.maps.map((m) => (
                <tr key={m.id} data-testid="product-map-row">
                  <td style={td}>
                    <a href={mapHref(m.id)} style={{ color: '#4f46e5', fontWeight: 600, textDecoration: 'none' }}>{m.name}</a>
                    {m.archivedAt && <span style={{ marginLeft: 6, fontSize: 11, color: '#94a3b8' }}>archived</span>}
                  </td>
                  <td style={num_}>{Math.round(m.computedProgress)}%</td>
                  <td style={td}><Chip health={m.healthSignal} /></td>
                  <td style={num_}>{num(m.remainingEffort)} {m.effortUnit}</td>
                  <td style={td} title={m.forecastNote}>
                    {m.forecastFinish ?? (m.openLeaves > 0 ? <span style={{ color: '#94a3b8' }}>no forecast</span> : <span style={{ color: '#94a3b8' }}>no open work</span>)}
                  </td>
                  <td style={num_}>{m.openAsks}</td>
                  <td style={num_}>{m.blocked}</td>
                </tr>
              ))}
              <tr data-testid="product-combined-row">
                <td style={{ ...td, fontWeight: 700 }}>All maps</td>
                <td style={num_} />
                <td style={td}><Chip health={c.healthSignal} /></td>
                <td style={{ ...num_, fontWeight: 600 }}>{remaining(c.remainingByUnit)}</td>
                <td style={{ ...td, fontWeight: 600 }}>{c.forecastFinish ?? '—'}</td>
                <td style={{ ...num_, fontWeight: 600 }}>{c.openAsks}</td>
                <td style={{ ...num_, fontWeight: 600 }}>{c.blocked}</td>
              </tr>
            </tbody>
          </table>
        )}
      </Card>

      <Card title={o.riskCount > o.risks.length ? `Top risks (${o.risks.length} of ${o.riskCount})` : 'Top risks'}>
        {o.risks.length === 0 ? (
          <Muted>Nothing at risk or behind.</Muted>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }} data-testid="product-risks">
            {o.risks.map((r) => (
              <li key={`${r.mapId}:${r.nodeId}`} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderBottom: '1px solid #f1f5f9', fontSize: 13 }}>
                <Chip health={r.healthSignal} />
                <a href={`${mapHref(r.mapId)}&node=${encodeURIComponent(r.nodeId)}`} style={{ color: '#1e293b', textDecoration: 'none', flex: 1, minWidth: 0 }}>{r.text}</a>
                <span style={{ color: '#64748b', whiteSpace: 'nowrap' }}>{r.mapName}</span>
                <span style={{ color: '#94a3b8', whiteSpace: 'nowrap' }}>{Math.round(r.percentComplete)}%{r.dueDate ? ` · due ${r.dueDate.slice(0, 10)}` : ''}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** Back to all maps, and the product's two pages: its overview and its Wiki. */
function ProductNav({ productId, tab }: { productId: string; tab: 'overview' | 'wiki' }) {
  const link = (to: 'overview' | 'wiki', label: string, href: string) => (
    <a href={href} aria-current={tab === to ? 'page' : undefined} style={{ color: tab === to ? '#1e293b' : '#4f46e5', fontWeight: tab === to ? 600 : 400 }}>
      {label}
    </a>
  );
  return (
    <nav aria-label="Product" style={{ display: 'flex', gap: 16, fontSize: 12 }}>
      <a href="/" style={{ color: '#4f46e5' }}>← All maps</a>
      {link('overview', 'Overview', productHref(productId))}
      {link('wiki', 'Wiki', productWikiHref(productId))}
    </nav>
  );
}

export function ProductPage({ productId, tab }: { productId: string; tab: 'overview' | 'wiki' }) {
  if (tab === 'overview') return <ProductOverviewPage productId={productId} />;
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#f8fafc' }}>
      <div style={{ padding: '10px 14px', borderBottom: '1px solid #e2e8f0', background: '#fff' }}>
        <ProductNav productId={productId} tab="wiki" />
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ProductWikiPage productId={productId} />
      </div>
    </div>
  );
}

function ProductOverviewPage({ productId }: { productId: string }) {
  const [overview, setOverview] = useState<ProductOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .getProductOverview(productId)
      .then((o) => {
        if (!live) return;
        setOverview(o);
        document.title = `MB: ${o.product.name}`;
      })
      .catch((e: Error) => live && setError(e.message ?? 'Failed to load the product'));
    return () => {
      live = false;
    };
  }, [productId]);
  return (
    <Shell>
      <div style={{ marginBottom: 12 }}>
        <ProductNav productId={productId} tab="overview" />
      </div>
      {error && <Muted>Product unavailable: {error}</Muted>}
      {!overview && !error && <Muted>Loading…</Muted>}
      {overview && <ProductOverviewBody overview={overview} />}
    </Shell>
  );
}
