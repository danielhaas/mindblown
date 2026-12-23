/**
 * Admin-only panel: see the app as another person sees it, read-only. Hides
 * itself for non-admins, same as RegistrationPolicyPanel.
 */

import { useEffect, useState } from 'react';
import { listViewAsPeople, startViewAs, type ViewAsPerson } from './api.js';
import { useMindmapStore } from './store.js';
import { enterViewAs } from './viewAs.js';

export function ViewAsPanel() {
  const isAdmin = useMindmapStore((s) => Boolean(s.user?.isAdmin));
  const [people, setPeople] = useState<ViewAsPerson[]>([]);
  const [selected, setSelected] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    listViewAsPeople()
      .then((r) => setPeople(r.people))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load people'));
  }, [isAdmin]);

  if (!isAdmin) return null;

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      enterViewAs(await startViewAs(selected));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start');
      setStarting(false);
    }
  };
  const canStart = Boolean(selected) && !starting;

  return (
    <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' }}>
      <h3 style={{ margin: '0 0 12px', fontSize: 14, fontWeight: 600, color: '#1e293b' }}>View as another person</h3>
      <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 12px' }}>
        Shows MindBlown in this tab the way that person sees it, for 30 minutes. Read-only: nothing can be
        changed or sent in their name. Each start is logged.
      </p>
      {error && (
        <div style={{ fontSize: 12, color: '#dc2626', background: '#fef2f2', padding: '8px 12px', borderRadius: 6, marginBottom: 12 }}>
          {error}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <select
          aria-label="Person to view as"
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
          style={{ flex: 1, minWidth: 0, padding: '8px 12px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 13, fontFamily: 'inherit', color: '#1e293b', background: '#fff' }}
        >
          <option value="">Choose a person…</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.email})
            </option>
          ))}
        </select>
        <button
          onClick={() => void start()}
          disabled={!canStart}
          style={{
            background: canStart ? '#4f46e5' : '#e2e8f0',
            color: canStart ? '#fff' : '#94a3b8',
            border: 'none',
            borderRadius: 8,
            padding: '8px 16px',
            fontSize: 13,
            fontWeight: 600,
            cursor: canStart ? 'pointer' : 'default',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          }}
        >
          View as
        </button>
      </div>
    </div>
  );
}
