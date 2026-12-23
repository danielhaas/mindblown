import { exitViewAs, getViewAs } from './viewAs.js';

/** Pinned for as long as this tab shows the app as someone else. */
export function ViewAsBanner() {
  const session = getViewAs();
  if (!session) return null;
  const until = new Date(session.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <div
      role="status"
      data-testid="view-as-banner"
      style={{
        position: 'fixed',
        left: '50%',
        bottom: 16,
        transform: 'translateX(-50%)',
        zIndex: 10001,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        maxWidth: 'calc(100vw - 32px)',
        padding: '8px 12px',
        borderRadius: 8,
        background: '#b45309',
        color: '#fff',
        fontSize: 13,
        boxShadow: '0 4px 16px rgba(15,23,42,0.25)',
      }}
    >
      <span>
        <strong>Viewing as {session.name}</strong> — read-only, until {until}
      </span>
      <button
        onClick={exitViewAs}
        style={{
          flexShrink: 0,
          padding: '3px 10px',
          borderRadius: 4,
          border: '1px solid #fff',
          background: 'transparent',
          color: '#fff',
          fontSize: 12,
          fontFamily: 'inherit',
          cursor: 'pointer',
        }}
      >
        Exit
      </button>
    </div>
  );
}
