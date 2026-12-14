/**
 * Products 3/7 — the Product dropdown on the pages that span maps
 * (Approvals, Questions / Your steps): default all products; picking one
 * keeps the rows of that product's maps. Shows nothing while the reader
 * has no product.
 */
import React, { useEffect, useMemo, useState } from 'react';
import type { ProductWithMaps } from '@mindblown/core';
import * as api from './api.js';

/** The reader's products, loaded once per mount (while `enabled`); [] while loading or when the server doesn't answer. */
export function useProducts(enabled = true): ProductWithMaps[] {
  const [products, setProducts] = useState<ProductWithMaps[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    api.listProducts().then(
      (r) => !cancelled && setProducts(r),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return products;
}

/** The map ids of the picked product (null = all products: no filter). */
export function useProductMapIds(products: ProductWithMaps[], productId: string | null): ReadonlySet<string> | null {
  return useMemo(() => {
    if (!productId) return null;
    return new Set(products.find((p) => p.id === productId)?.maps.map((m) => m.id) ?? []);
  }, [products, productId]);
}

export function ProductFilter({
  products,
  value,
  onChange,
}: {
  products: ProductWithMaps[];
  value: string | null;
  onChange: (productId: string | null) => void;
}) {
  if (products.length === 0) return null;
  return (
    <label style={{ fontSize: 12, color: '#475569', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      Product
      <select
        data-testid="product-filter"
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value || null)}
        style={{ fontSize: 12, padding: '2px 4px', borderRadius: 4, border: '1px solid #cbd5e1' }}
      >
        <option value="">All products</option>
        {[...products]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </select>
    </label>
  );
}
