/**
 * "Your notifications" (user menu): the signed-in person's own mail and
 * message switches — the daily questions mail and, per map, the weekly
 * "what changed" message with its day and where it goes. Every member has
 * one, view-only too, so it sits where a member looks, not in a map's
 * admin Settings.
 */
import { DigestMailPanel } from './DigestMailPanel.js';

export function NotificationsDialog({ onClose }: { onClose: () => void }) {
  return (
    <div
      role="dialog"
      aria-label="Your notifications"
      data-testid="notifications-dialog"
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div style={{ background: '#fff', borderRadius: 16, width: 520, maxWidth: '90vw', maxHeight: '80vh', overflow: 'auto', boxShadow: '0 8px 32px rgba(0,0,0,0.12)' }}>
        <div style={{ padding: '20px 24px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#1e293b' }}>Your notifications</h2>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: '#94a3b8', padding: '4px 8px' }}>
            ×
          </button>
        </div>
        <div style={{ padding: '0 24px 20px' }}>
          <DigestMailPanel />
        </div>
      </div>
    </div>
  );
}
