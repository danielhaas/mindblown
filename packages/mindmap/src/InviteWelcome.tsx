import { useEffect, useRef, useState } from 'react';
import { loadAiCapabilities } from './aiCapabilities.js';
import * as api from './api.js';
import { openingShowcase } from './openingShowcase.js';
import { useMindmapStore } from './store.js';
import { readerChapters, tourReadMinutes } from './showcase.js';
import { focusAskBox } from './ShowcaseView.js';
import { TOUR_DEFAULT } from './urlState.js';

/**
 * "Welcome, Anna, Dan invited you as Contributor" (Onboarding 1/6). The
 * role is the label the inviter typed — display only, never access.
 */
export function welcomeLine(userName: string | null | undefined, inviterName: string | null, roleLabel: string | null): string {
  const name = userName?.trim();
  const greeting = name ? `Welcome, ${name}` : 'Welcome';
  const who = inviterName?.trim() || 'Someone';
  const role = roleLabel?.trim();
  return role ? `${greeting}, ${who} invited you as ${role}` : `${greeting}, ${who} invited you`;
}

/**
 * Does the Wiki open on the tour instead of its home page (the README)?
 * On an invited person's first visit (their welcome not dismissed yet),
 * when the map has a published tour — unless a link named the page to open.
 */
export function landsOnTour(p: { welcome: boolean; published: boolean; deepLinked: boolean }): boolean {
  return p.welcome && p.published && !p.deepLinked;
}

/** "New here? Take the 10-minute tour" — its length from the chapters' words. */
export function tourCallToAction(minutes: number): string {
  return `New here? Take the ${Math.max(1, minutes)}-minute tour`;
}

interface WelcomeExtras {
  mapId: string;
  /** The published tour's reading time; null without one. */
  tourMinutes: number | null;
  /** The map's AI answers questions (the Ask box is there). */
  ask: boolean;
}

/**
 * The one-line welcome above the wiki and its tour, on an invited
 * person's first visit to a map, with "New here? Take the N-minute tour"
 * (when the map has a published tour) and "or ask a question" (when the
 * map's AI answers). Shown once: the server records it as seen as soon as
 * it shows, so the next visit is the normal page (no "invited you" on
 * day 2); × hides it now. The server keeps it on the membership.
 */
export function InviteWelcome() {
  const mapId = useMindmapStore((s) => s.currentMapId);
  const user = useMindmapStore((s) => s.user);
  const access = useMindmapStore((s) => s.mapAccess);
  const loadMapAccess = useMindmapStore((s) => s.loadMapAccess);

  const [extras, setExtras] = useState<WelcomeExtras | null>(null);

  useEffect(() => {
    if (mapId && access?.mapId !== mapId) void loadMapAccess(mapId);
  }, [mapId, access?.mapId, loadMapAccess]);

  // Shown = seen: recorded once per map while it shows, so it does not come back on the next visit.
  const marked = useRef<Set<string>>(new Set());
  const showing = !!mapId && !!access && access.mapId === mapId && access.welcome;
  useEffect(() => {
    if (!showing || !mapId || marked.current.has(mapId)) return;
    marked.current.add(mapId);
    void api.markWelcomeSeen(mapId).catch(() => {});
  }, [showing, mapId]);

  useEffect(() => {
    if (!showing || !mapId) return;
    let cancelled = false;
    void Promise.all([
      openingShowcase(mapId).then(
        (r) => (r.showcase?.status === 'published' ? tourReadMinutes(readerChapters(r.chapters, false)) : null),
        () => null,
      ),
      loadAiCapabilities(mapId).then((ai) => ai.chat),
    ]).then(([tourMinutes, ask]) => {
      if (!cancelled) setExtras({ mapId, tourMinutes, ask });
    });
    return () => {
      cancelled = true;
    };
  }, [showing, mapId]);

  if (!showing || !mapId || !access) return null;
  const more = extras?.mapId === mapId ? extras : null;

  const dismiss = () => {
    useMindmapStore.setState({ mapAccess: { ...access, welcome: false } });
  };

  return (
    <div
      role="status"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '8px 16px',
        background: '#eef2ff',
        borderBottom: '1px solid #c7d2fe',
        color: '#312e81',
        fontSize: 13,
      }}
    >
      <span style={{ flex: 1 }}>
        {welcomeLine(user?.name, access.invitedByName, access.roleLabel)}
        {more && (more.tourMinutes !== null || more.ask) && <span aria-hidden="true"> · </span>}
        {more?.tourMinutes != null && (
          <button type="button" onClick={() => useMindmapStore.getState().setWikiTour(TOUR_DEFAULT)} style={linkButton}>
            {tourCallToAction(more.tourMinutes)}
          </button>
        )}
        {more?.ask && (
          <>
            {more.tourMinutes !== null && ' '}
            <button type="button" onClick={() => focusAskBox()} style={linkButton}>
              {more.tourMinutes !== null ? 'or ask a question' : 'Ask a question'}
            </button>
          </>
        )}
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss the welcome"
        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 14, padding: '0 4px', fontFamily: 'inherit' }}
      >
        ×
      </button>
    </div>
  );
}

const linkButton: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  color: '#4338ca',
  fontWeight: 600,
  textDecoration: 'underline',
  cursor: 'pointer',
  fontSize: 'inherit',
  fontFamily: 'inherit',
};
