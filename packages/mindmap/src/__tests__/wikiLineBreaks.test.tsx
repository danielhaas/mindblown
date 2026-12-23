// @vitest-environment jsdom
/**
 * Line breaks through the real wiki editor: four lines typed under each
 * other are four lines in the preview, on the saved page and after a
 * reload; editing again shows them clean. The rules are lineBreaks.test.ts.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ listRepoDocs: vi.fn(), readRepoDoc: vi.fn(), proposeRepoDocEdit: vi.fn() }));
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...m,
  listWaitingDocChanges: vi.fn(async () => []),
  getDocsFill: vi.fn(async () => ({ enabled: false, canFill: false, reason: null, message: null, openTicket: null, started: false, offer: false })),
  listDocDriftRuns: vi.fn(async () => ({ runs: [], running: false })),
  getShowcase: vi.fn(async () => ({ showcase: null, chapters: [] })),
  aiConfig: vi.fn(async () => ({ capabilities: { chat: false } })),
}));

import { wikiTitle } from '@mindblown/core';
import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

vi.setConfig({ testTimeout: 15000 });

let files: Record<string, string>;
const SERVERS = '# Servers\r\n\r\nOld text that was\r\nwrapped by hand.\r\n';

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  sessionStorage.clear();
  localStorage.clear();
  files = { 'README.md': '# Navy', 'docs/servers.md': SERVERS };
  m.listRepoDocs.mockImplementation(async () => ({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: JSON.stringify(files),
    docs: Object.entries(files).map(([path, text]) => ({ path, sha: `sha-${text}`, size: 10, title: wikiTitle(path, text) })),
    truncated: false,
  }));
  m.readRepoDoc.mockImplementation(async (_m: string, path: string) => ({ path, sha: `sha-${files[path]}`, size: 10, text: files[path], utf8: true, webUrl: `https://f/${path}` }));
  m.proposeRepoDocEdit.mockReset().mockImplementation(async (_m: string, input: { path: string; text: string }) => {
    files[input.path] = input.text;
    return { path: input.path, branch: 'b', commitSha: 'c', pullRequest: { number: 7, url: 'https://f/7' }, live: true };
  });
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', name: 'Navy', rootNodeId: 'root', createdBy: 'x', phases: [], statusWorkflow: [] } as never,
    user: { id: 'u1' } as never,
    members: [{ userId: 'u1', name: 'Ann', email: 'a@x', permission: 'edit' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    activeView: 'wiki',
    wikiPage: 'docs/servers.md',
    wikiTour: null,
    searchRequest: null,
    nodes: {},
  });
});
afterEach(cleanup);

const editor = (name: RegExp) => screen.getByRole('textbox', { name }) as HTMLTextAreaElement;
/** The paragraph with "Anna" in it, once it is on screen: its text and how many line breaks it has. */
const fourLines = async () => {
  const p = (await screen.findByText(/Anna/, { selector: 'p' })) as HTMLElement;
  expect(p.querySelectorAll('br')).toHaveLength(3);
  expect(p.textContent!.split('\n').map((l) => l.trim())).toEqual(['Anna', 'Ben', 'Carla', 'Dan']);
};

it('an existing page: preview, saved page, reload, and clean text when edited again', async () => {
  render(<DocsView />);
  await screen.findByText(/Old text/);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const draft = '# Servers\n\nOld text that was\nfolded by hand.\n\nAnna\nBen\nCarla\nDan\n';
  fireEvent.change(editor(/docs\/servers\.md/), { target: { value: draft } });
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
  await fourLines();
  expect(screen.getByText(/folded by hand/).querySelector('br')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText(/^Saved\./);
  expect(files['docs/servers.md']).toBe('# Servers\r\n\r\nOld text that was\r\nfolded by hand.\r\n\r\nAnna  \r\nBen  \r\nCarla  \r\nDan\r\n');
  await fourLines();

  cleanup();
  render(<DocsView />);
  await fourLines();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(editor(/docs\/servers\.md/).value).toBe(draft);
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(editor(/docs\/servers\.md/), { target: { value: draft.replace('# Servers', '# Hosts') } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(m.proposeRepoDocEdit).toHaveBeenCalledTimes(2));
  expect(m.proposeRepoDocEdit.mock.calls[1][1].text).toBe('# Hosts\r\n\r\nOld text that was\r\nfolded by hand.\r\n\r\nAnna  \r\nBen  \r\nCarla  \r\nDan\r\n');
});

it('a new page', async () => {
  render(<DocsView />);
  await screen.findByText(/Old text/);
  fireEvent.click(screen.getAllByRole('button', { name: 'New page' })[0]);
  fireEvent.change(screen.getByLabelText('Title of the new page'), { target: { value: 'Team' } });
  fireEvent.submit(screen.getByLabelText('Title of the new page').closest('form')!);
  fireEvent.change(editor(/docs\/team\.md/), { target: { value: '# Team\n\nAnna\nBen\nCarla\nDan' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save page' }));
  await fourLines();
  expect(files['docs/team.md']).toBe('# Team\n\nAnna  \nBen  \nCarla  \nDan');
});
