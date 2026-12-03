// @vitest-environment jsdom
/**
 * What readers may see (Team onboarding 2/6): the owner's panel in the Wiki
 * tab shows the default rules and what they hide, unhides a doc, removes a
 * rule, adds a glob, and goes back to the defaults — each saved at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { getReaderVisibility, setReaderVisibility } = vi.hoisted(() => ({ getReaderVisibility: vi.fn(), setReaderVisibility: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  getReaderVisibility,
  setReaderVisibility,
}));

import { ReaderVisibilityPanel } from '../ReaderVisibilityPanel.js';
import type { ReaderVisibility, ReaderVisibilityView } from '../api.js';

const DEFAULTS: ReaderVisibility = { hidden: ['**/{deploy,infra}/**', '.github/**'], shown: ['**/.env.example'], hideFlagged: true };
const view = (setting: ReaderVisibility, hiddenDocs: ReaderVisibilityView['hiddenDocs']): ReaderVisibilityView => ({
  setting,
  isDefault: setting === DEFAULTS,
  defaults: DEFAULTS,
  hiddenDocs,
});

beforeEach(() => {
  getReaderVisibility.mockResolvedValue(view(DEFAULTS, [{ path: 'deploy/README.md', reason: 'it sits in deploy/, which is hidden from readers' }]));
  setReaderVisibility.mockImplementation(async (_m: string, s: ReaderVisibility | null) => view(s ?? DEFAULTS, []));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ReaderVisibilityPanel', () => {
  it('shows what the defaults hide, and why; the owner unhides one doc', async () => {
    const onSaved = vi.fn();
    render(<ReaderVisibilityPanel mapId="m1" onSaved={onSaved} />);
    const hidden = await screen.findByRole('list', { name: 'Docs hidden from readers' });
    expect(hidden.textContent).toContain('deploy/README.md');
    expect(hidden.textContent).toContain('it sits in deploy/');
    expect(screen.getByText(/This map uses the defaults/)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Hidden paths and globs' })).getAllByText('default')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Unhide deploy/README.md' }));
    await waitFor(() => expect(setReaderVisibility).toHaveBeenCalledWith('m1', { ...DEFAULTS, shown: ['**/.env.example', 'deploy/README.md'] }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(await screen.findByText(/None — readers see every page/)).toBeTruthy();
  });

  it('removes a default rule and adds a path of their own', async () => {
    render(<ReaderVisibilityPanel mapId="m1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove .github/**' }));
    await waitFor(() => expect(setReaderVisibility).toHaveBeenLastCalledWith('m1', { ...DEFAULTS, hidden: ['**/{deploy,infra}/**'] }));

    await screen.findByRole('button', { name: 'Back to the defaults' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Path or glob to hide' }), { target: { value: 'NEXT_STEPS.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await waitFor(() =>
      expect(setReaderVisibility).toHaveBeenLastCalledWith('m1', { ...DEFAULTS, hidden: ['**/{deploy,infra}/**', 'NEXT_STEPS.md'] }),
    );
  });

  it('back to the defaults saves null', async () => {
    getReaderVisibility.mockResolvedValue(view({ ...DEFAULTS, hidden: [] }, []));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ReaderVisibilityPanel mapId="m1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to the defaults' }));
    await waitFor(() => expect(setReaderVisibility).toHaveBeenLastCalledWith('m1', null));
  });

  it('a refusal (not admin) shows the error', async () => {
    getReaderVisibility.mockRejectedValue(new Error('Admin access required'));
    render(<ReaderVisibilityPanel mapId="m1" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Admin access required');
  });
});
