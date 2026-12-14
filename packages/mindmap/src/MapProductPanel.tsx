/**
 * Product picker for the open map (Products epic) — in the map's settings,
 * next to the Fleet picker.
 *
 * A map belongs to at most one product; a product holds many maps. The
 * picker offers the products the user owns (plus the map's current one)
 * and "New product…"; Apply writes `productId` through the store's
 * map-settings action (optimistic, reverts on failure).
 *
 * The server decides (services/products.ts): it needs admin on the map, and
 * only the product's owner may put a map in it. The controls show only to a map
 * admin; any refusal the server still sends is shown as is.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ProductWithMaps } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import * as api from './api.js';

const NONE = '';
const CREATE = '__create__';

export function MapProductPanel() {
  const map = useMindmapStore((s) => s.currentMap);
  const updateMapSettings = useMindmapStore((s) => s.updateMapSettings);
  const user = useMindmapStore((s) => s.user);
  const members = useMindmapStore((s) => s.members);
  const membersMapId = useMindmapStore((s) => s.membersMapId);
  const [products, setProducts] = useState<ProductWithMaps[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>(NONE);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const productId = map?.productId ?? null;

  const reload = useCallback(() => {
    api
      .listProducts()
      .then((p) => {
        setProducts(p);
        setLoadError(null);
      })
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : 'unavailable'));
  }, []);
  useEffect(reload, [reload, productId]);
  useEffect(() => setDraft(productId ?? NONE), [productId]);

  if (!map) return null;

  // Same rule as the server's getPermission: the creator is admin without a permission row.
  const isMapAdmin =
    (user !== null && map.createdBy === user.id) ||
    (membersMapId === map.id && members.some((m) => m.userId === user?.id && m.permission === 'admin'));
  const current = products?.find((p) => p.id === productId);
  const currentName = current?.name ?? map.productName ?? 'a product';
  const otherMaps = current ? current.maps.filter((m) => m.id !== map.id) : [];

  const apply = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      let target: string | null = draft === NONE ? null : draft;
      if (draft === CREATE) {
        try {
          const created = await api.createProduct(newName.trim());
          target = created.id;
          // From here on a retry is a plain move, not a second product.
          setDraft(created.id);
          setNewName('');
        } catch (e: unknown) {
          setError(e instanceof Error ? e.message : 'Creating the product failed.');
          return;
        }
      }
      if (!(await updateMapSettings({ productId: target }))) {
        const cause = useMindmapStore.getState().error;
        setError(cause ? `Saving the product failed: ${cause}` : 'Saving the product failed');
        useMindmapStore.setState({ error: null });
      }
    } finally {
      setBusy(false);
      reload();
    }
  };

  const dirty = draft === CREATE ? newName.trim() !== '' : draft !== (productId ?? NONE);

  return (
    <div style={box} data-testid="map-product">
      <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 600, color: '#1e293b' }}>Product</h3>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 10 }}>
        A product is what several maps together build. Put this map in one to see it with the product&apos;s other maps.
      </div>
      <div style={{ fontSize: 13, color: '#334155', marginBottom: isMapAdmin ? 10 : 0 }} data-testid="map-product-status">
        {productId ? (
          <>
            Part of <strong>{currentName}</strong>
            {otherMaps.length > 0 && <span style={{ color: '#64748b' }}> · with {otherMaps.map((m) => m.name).join(', ')}</span>}
          </>
        ) : (
          <>Not in a product.</>
        )}
      </div>
      {!isMapAdmin ? (
        <div style={{ fontSize: 12, color: '#64748b', marginTop: 6 }} data-testid="map-product-readonly">
          Only a map admin puts this map in a product or takes it out.
        </div>
      ) : (
        <div style={row}>
          <select
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={busy}
            style={input}
            aria-label="Product"
            data-testid="map-product-select"
          >
            <option value={NONE}>No product</option>
            {(products ?? []).filter((p) => p.isOwner || p.id === productId).map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
            {/* The current product before the list has loaded (or one the list no longer shows). */}
            {productId && !current && <option value={productId}>{currentName}</option>}
            <option value={CREATE}>New product…</option>
          </select>
          {draft === CREATE && (
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && dirty && void apply()}
              placeholder="Product name"
              maxLength={200}
              autoFocus
              style={{ ...input, flex: 1, minWidth: 120 }}
              data-testid="map-product-new-name"
            />
          )}
          <button style={{ ...btn, ...(dirty ? btnPrimary : {}) }} disabled={!dirty || busy} onClick={() => void apply()} data-testid="map-product-apply">
            {busy ? 'Saving…' : draft === CREATE ? 'Create and add' : draft === NONE && productId ? 'Remove' : 'Apply'}
          </button>
        </div>
      )}
      {error && <div style={warnBox}>{error}</div>}
      {loadError && <div style={{ fontSize: 11, color: '#b45309', marginTop: 8 }}>Product list unavailable ({loadError}).</div>}
    </div>
  );
}

const box: React.CSSProperties = { marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' };
const input: React.CSSProperties = { fontSize: 12, padding: '3px 6px', border: '1px solid #cbd5e1', borderRadius: 6, fontFamily: 'inherit', background: '#fff' };
const btn: React.CSSProperties = { fontSize: 12, padding: '3px 10px', border: '1px solid #cbd5e1', borderRadius: 6, background: '#fff', color: '#334155', cursor: 'pointer', fontFamily: 'inherit' };
const btnPrimary: React.CSSProperties = { background: '#4f46e5', border: '1px solid #4f46e5', color: '#fff' };
const warnBox: React.CSSProperties = { background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', borderRadius: 8, padding: '6px 10px', fontSize: 12, marginTop: 8 };
