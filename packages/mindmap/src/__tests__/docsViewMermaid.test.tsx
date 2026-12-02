// @vitest-environment jsdom
/**
 * The Wiki tab on the shared renderer: a ```mermaid block in a repo doc is
 * drawn, and a doc another tab queued (Showcase "Where this lives") opens
 * instead of the README.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const { listRepoDocs, readRepoDoc } = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listRepoDocs,
  readRepoDoc,
  // The Ask box (Wiki 2/5) is off here: no test reaches the real network.
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';
import { queueDocOpen, queuedDoc } from '../docs.js';

const TEXT: Record<string, string> = {
  'README.md': '# Readme',
  'docs/sync.md': '# Sync\n\n```mermaid\ngraph TD\n  A --> B\n```',
};

beforeEach(() => {
  // jsdom has no element scrolling.
  Element.prototype.scrollTo ??= () => {};
  listRepoDocs.mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [
      { path: 'README.md', sha: 'a', size: 1 },
      { path: 'docs/sync.md', sha: 'b', size: 1 },
    ],
    truncated: false,
  });
  readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: path === 'README.md' ? 'a' : 'b', size: 1, text: TEXT[path], utf8: true, webUrl: `https://f/o/r/blob/main/${path}` }));
  useMindmapStore.setState({ currentMapId: 'm1', currentMap: { id: 'm1', createdBy: 'u1' } as never, user: { id: 'u1' } as never });
});
afterEach(() => cleanup());

describe('Wiki tab', () => {
  it('opens the doc queued by another tab, and draws its Mermaid diagram', async () => {
    queueDocOpen('m1', 'docs/sync.md', null);
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Sync' });
    await screen.findByTestId('diagram');
    // The wiki reads README.md for its sidebar, but opens the queued page, not home.
    await waitFor(() => expect(useMindmapStore.getState().wikiPage).toBe('docs/sync.md'));
    expect(screen.queryByRole('heading', { name: 'Readme' })).toBeNull();
    // Used once: the next visit opens the default again.
    expect(queuedDoc('m1')).toBeNull();
  });
});
