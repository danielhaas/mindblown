/**
 * "Set up this project" card on a new map (guided onboarding): the setup
 * checklist (core projectSetup) until the owner finishes the wizard or
 * dismisses the card. Shown only to the map's creator, who owns the setup,
 * and only while `setupCompletedAt` is null — maps from before the
 * checklist were stamped by the migration.
 *
 * Finished or dismissed, the card does not just vanish: it shrinks to a
 * pointer at the Setup tab (#722), where the map's remaining capabilities
 * live, until closed. Decided from the map itself (#727) — setup completed
 * or dismissed within the last week, and the pointer not closed on this
 * device — so it also follows the New-map wizard, during which the card is
 * never on screen.
 */
import { useMemo, useState } from 'react';
import { projectSetup, type SetupStepId } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import { WikiSetupCard } from './WikiSetupCard.js';

/** Setup completed (or the card dismissed) this recently: the pointer shows. Older maps (the #557 backfill) never get it. */
export const SETUP_POINTER_DAYS = 7;

const closedKey = (mapId: string) => `mindblown:setup-pointer-closed:${mapId}`;
/** Where localStorage is unavailable (private mode): closed for this session. */
const closedInMemory = new Set<string>();

function pointerClosed(mapId: string): boolean {
  if (closedInMemory.has(mapId)) return true;
  try {
    return window.localStorage.getItem(closedKey(mapId)) === '1';
  } catch {
    return false;
  }
}

function closePointer(mapId: string): void {
  closedInMemory.add(mapId);
  try {
    window.localStorage.setItem(closedKey(mapId), '1');
  } catch {
    // Remembered for this session only.
  }
}

/** Does this map get the pointer at the Setup tab? */
export function showsSetupPointer(map: { id: string; setupCompletedAt?: string | null }, now: Date = new Date()): boolean {
  if (!map.setupCompletedAt || pointerClosed(map.id)) return false;
  return now.getTime() - Date.parse(map.setupCompletedAt) < SETUP_POINTER_DAYS * 86_400_000;
}

/** Test hook: forget which pointers were closed. */
export function resetSetupCardSession(): void {
  closedInMemory.clear();
  try {
    for (const k of Object.keys(window.localStorage)) if (k.startsWith('mindblown:setup-pointer-closed:')) window.localStorage.removeItem(k);
  } catch {
    // nothing stored
  }
}

export function ProjectSetupCard({ onContinue }: { onContinue: (step: SetupStepId) => void }) {
  const map = useMindmapStore((s) => s.currentMap);
  const user = useMindmapStore((s) => s.user);
  const nodes = useMindmapStore((s) => s.nodes);
  const updateMapSettings = useMindmapStore((s) => s.updateMapSettings);
  const setActiveView = useMindmapStore((s) => s.setActiveView);
  const [, rerender] = useState(0);
  const setup = useMemo(() => (map ? projectSetup(map, Object.values(nodes)) : null), [map, nodes]);
  if (!map || !setup || map.archivedAt || map.createdBy !== user?.id) return null;
  if (map.setupCompletedAt !== null) {
    if (!showsSetupPointer(map)) return null;
    const close = () => {
      closePointer(map.id);
      rerender((n) => n + 1);
    };
    return (
      <div
        data-testid="project-setup-pointer"
        style={{
          position: 'fixed', left: 16, top: 64, zIndex: 50, width: 260,
          background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '8px 12px',
          boxShadow: '0 8px 24px rgba(15,23,42,0.12)', fontSize: 12, color: '#475569',
          display: 'flex', alignItems: 'center', gap: 8,
        }}
      >
        <span style={{ flex: 1 }}>What else this map can switch on lives in the Setup tab.</span>
        <button
          type="button"
          data-testid="project-setup-open-tab"
          onClick={() => {
            setActiveView('setup');
            close();
          }}
          style={{ padding: '4px 10px', borderRadius: 6, border: 'none', background: '#3b82f6', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          Setup
        </button>
        <button
          type="button"
          aria-label="Close"
          onClick={close}
          style={{ border: 'none', background: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 14, padding: 0 }}
        >
          ×
        </button>
      </div>
    );
  }

  const done = setup.steps.filter((s) => s.done).length;
  return (
    <div
      data-testid="project-setup-card"
      style={{
        position: 'fixed', left: 16, top: 64, zIndex: 50, width: 260,
        background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: 12,
        boxShadow: '0 8px 24px rgba(15,23,42,0.12)', fontSize: 12,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
        <strong style={{ color: '#1e293b', fontSize: 13 }}>Set up this project</strong>
        <span style={{ color: '#64748b' }}>{done} of {setup.steps.length}</span>
      </div>
      <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 10px' }}>
        {setup.steps.map((s) => (
          <li key={s.id} style={{ display: 'flex', gap: 6, padding: '2px 0', color: s.done ? '#64748b' : '#1e293b' }}>
            <span style={{ color: s.done ? '#16a34a' : '#94a3b8', width: 12 }}>{s.done ? '✓' : '○'}</span>
            <span style={{ textDecoration: s.done ? 'line-through' : 'none' }}>{s.label}</span>
          </li>
        ))}
      </ul>
      {/* The wiki's own setup (WikiSetupCard): one line here, the steps on the Wiki tab. */}
      <WikiSetupCard compact />
      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
        <button
          type="button"
          data-testid="project-setup-dismiss"
          onClick={() => void updateMapSettings({ setupCompleted: true })}
          style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          Dismiss
        </button>
        <button
          type="button"
          data-testid="project-setup-continue"
          onClick={() => onContinue(setup.next?.id ?? 'start')}
          style={{ padding: '4px 12px', borderRadius: 6, border: 'none', background: '#3b82f6', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          Continue
        </button>
      </div>
    </div>
  );
}
