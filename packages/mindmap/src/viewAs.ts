// "View as": an admin sees the app as another person sees it, read-only (the
// server refuses every write). The session lives in sessionStorage, so it
// covers this tab only — the admin's own sign-in in localStorage is untouched
// and every other tab keeps using it.

const VIEW_AS_KEY = 'mindblown_view_as';

export interface ViewAsSession {
  token: string;
  /** The person being viewed. */
  name: string;
  expiresAt: string;
}

export function getViewAs(): ViewAsSession | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(VIEW_AS_KEY);
    return raw ? (JSON.parse(raw) as ViewAsSession) : null;
  } catch {
    return null;
  }
}

/** Switch this tab over. A full load, so nothing of the admin's own state stays on screen. */
export function enterViewAs(session: ViewAsSession): void {
  sessionStorage.setItem(VIEW_AS_KEY, JSON.stringify(session));
  window.location.assign('/');
}

/** Back to the admin's own sign-in. */
export function exitViewAs(): void {
  sessionStorage.removeItem(VIEW_AS_KEY);
  window.location.assign('/');
}
