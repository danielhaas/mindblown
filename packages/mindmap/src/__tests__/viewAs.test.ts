// @vitest-environment jsdom
/** "View as" in the browser: one tab only, and the admin's own sign-in survives it. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const nav = vi.hoisted(() => ({ exit: vi.fn() }));
vi.mock('../viewAs.js', async (orig) => {
  const real = await orig<typeof import('../viewAs.js')>();
  // jsdom cannot navigate: keep the storage part of the exit.
  return { ...real, exitViewAs: () => { nav.exit(); sessionStorage.clear(); } };
});
const cache = vi.hoisted(() => ({ save: vi.fn(async () => {}), read: vi.fn(async () => null) }));
vi.mock('../offline.js', () => ({
  saveResponse: cache.save,
  cachedResponse: cache.read,
  clearApiCache: vi.fn(),
  markOffline: vi.fn(),
  markOnline: vi.fn(),
}));

import { clearToken, getMe, getToken } from '../api.js';

const viewing = () => sessionStorage.setItem('mindblown_view_as', JSON.stringify({ token: 'mia', name: 'Mia', expiresAt: new Date().toISOString() }));

beforeEach(() => {
  localStorage.setItem('mindblown_token', 'admin');
  sessionStorage.clear();
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('view as', () => {
  it('uses the view-as token in this tab, else the sign-in', () => {
    expect(getToken()).toBe('admin');
    viewing();
    expect(getToken()).toBe('mia');
  });

  it('signing out ends the view, not the admin sign-in', () => {
    viewing();
    clearToken();
    expect(nav.exit).toHaveBeenCalledOnce();
    expect(getToken()).toBe('admin');
  });

  it('an expired session goes back to the admin', async () => {
    viewing();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    await expect(getMe()).rejects.toThrow();
    expect(nav.exit).toHaveBeenCalledOnce();
  });

  it("keeps the person's data out of the shared offline copies", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"id":"u"}', { status: 200 })));
    viewing();
    await getMe();
    expect(cache.save).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await expect(getMe()).rejects.toThrow('offline');
    expect(cache.read).not.toHaveBeenCalled();
  });
});
