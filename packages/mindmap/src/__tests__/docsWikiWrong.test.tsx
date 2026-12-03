// @vitest-environment jsdom
/**
 * "This is wrong" on a wiki page (Wiki 4/5): under every paragraph of the
 * page read; the target is the paragraph's text as it stands in the file;
 * the text case answers with a docs change; an open ticket badges its
 * paragraph; with No AI on the map the report is a ticket straight away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  listRepoDocs: vi.fn(),
  readRepoDoc: vi.fn(),
  getDocsFill: vi.fn(),
  listWikiChangeRequests: vi.fn(),
  listWaitingDocChanges: vi.fn(),
  checkShowcaseWrong: vi.fn(),
  reportShowcaseWrong: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...api }));
vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn(async () => '<svg data-testid="diagram"></svg>') }));

import { DocsView } from '../DocsView.js';
import { useMindmapStore } from '../store.js';

const PAGE = 'docs/glossary.md';
const PARA = 'A node is a task.\nIt has *no* estimate.';
const TEXT = `# Glossary\n\n${PARA}\n\n- a list item\n\nA map holds nodes.\n`;

const request = (quote: string) => ({
  id: 'r1',
  showcaseId: null,
  chapterId: null,
  paragraph: null,
  diveId: null,
  docPath: PAGE,
  quote,
  nodeId: 'n1',
  requestedBy: 'u2',
  createdAt: '2026-12-03T10:00:00Z',
  doneAt: null,
  ticket: { text: 'Drop estimates', ref: '#9', url: 'https://f/o/r/issues/9' },
});

beforeEach(() => {
  Element.prototype.scrollTo ??= () => {};
  api.listRepoDocs.mockReset().mockResolvedValue({
    repo: { owner: 'o', name: 'r', branch: 'main', webUrl: 'https://f/o/r', fileWebUrlBase: 'https://f/o/r/blob/main/' },
    treeSha: 't',
    docs: [{ path: PAGE, sha: 'sha-g', size: 10 }],
    truncated: false,
  });
  api.readRepoDoc.mockReset().mockResolvedValue({ path: PAGE, sha: 'sha-g', size: 10, text: TEXT, utf8: true, webUrl: `https://f/o/r/blob/main/${PAGE}` });
  api.getDocsFill.mockReset().mockResolvedValue({ enabled: false, canFill: true, reason: null, message: null, openTicket: null, started: false, offer: false });
  api.listWikiChangeRequests.mockReset().mockResolvedValue([]);
  api.listWaitingDocChanges.mockReset().mockResolvedValue([]);
  api.checkShowcaseWrong.mockReset();
  api.reportShowcaseWrong.mockReset();
  useMindmapStore.setState({
    currentMapId: 'm1',
    currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'any' } as never,
    user: { id: 'u2' } as never,
    members: [{ userId: 'u2', name: 'Rita', email: 'r@x', permission: 'view' }],
    membersMapId: 'm1',
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    wikiPage: PAGE,
  });
});
afterEach(() => cleanup());

describe('"This is wrong" on the Wiki tab', () => {
  it('sits under every paragraph; the check and the report name the page and the paragraph as written; a docs fix says what became of it', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Glossary' });
    // Two paragraphs (the heading and the tight list item are none).
    const links = screen.getAllByRole('button', { name: 'This is wrong' });
    expect(links).toHaveLength(2);

    api.checkShowcaseWrong.mockResolvedValue({ verdict: 'text', reason: 'Node has an estimate.', title: 'Fix', proposedText: 'A node is a task with an estimate.', files: ['src/node.ts'] });
    api.reportShowcaseWrong.mockResolvedValue({
      case: 'text',
      docChange: { id: 'd1', status: 'merged', reasons: [], pr: { number: 3, url: 'https://f/o/r/pull/3' } },
    });
    fireEvent.click(links[0]);
    fireEvent.change(screen.getByPlaceholderText('Say what you expected instead.'), { target: { value: 'Nodes have estimates.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check against the code' }));
    await screen.findByText('The text does not match the code — the text needs fixing.');
    expect(api.checkShowcaseWrong).toHaveBeenCalledWith('m1', { docPath: PAGE, quote: PARA, wanted: 'Nodes have estimates.' });
    fireEvent.click(screen.getByRole('button', { name: 'Fix the docs' }));
    await screen.findByText(/Fixed in the docs — merged on its own\./);
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', {
      docPath: PAGE,
      quote: PARA,
      wanted: 'Nodes have estimates.',
      case: 'text',
      proposedText: 'A node is a task with an estimate.',
      // The PR body names what the check read and why.
      files: ['src/node.ts'],
      reason: 'Node has an estimate.',
      checkVerdict: 'text',
    });
    expect(screen.getByRole('link', { name: 'PR #3' })).toHaveProperty('href', 'https://f/o/r/pull/3');
    // Filed: the badges are read again.
    await waitFor(() => expect(api.listWikiChangeRequests).toHaveBeenCalledTimes(2));
  });

  it('an open ticket badges the paragraph it was filed on — not the others', async () => {
    api.listWikiChangeRequests.mockResolvedValue([request(PARA), request('A paragraph no longer there.')]);
    render(<DocsView />);
    const badge = await screen.findByRole('link', { name: 'Change requested · #9' });
    expect(screen.getAllByText('Change requested · #9')).toHaveLength(1);
    // Right under the first paragraph.
    expect(badge.closest('.mb-wrong-row')?.previousElementSibling?.textContent).toBe('A node is a task.\nIt has no estimate.');
  });

  it('a docs fix waiting for a person marks the paragraph it replaces — "A fix is waiting", the PR a link', async () => {
    const pr = { number: 4, url: 'https://f/o/r/pull/4' };
    api.listWaitingDocChanges.mockResolvedValue([
      { id: 'c1', path: PAGE, source: 'wrong', quote: PARA, pr },
      { id: 'c2', path: PAGE, source: 'wrong', quote: 'A paragraph no longer there.', pr: { number: 5, url: 'https://f/o/r/pull/5' } },
      { id: 'c3', path: 'docs/other.md', source: 'wrong', quote: PARA, pr: { number: 6, url: 'https://f/o/r/pull/6' } },
    ]);
    render(<DocsView />);
    const badge = await screen.findByRole('link', { name: 'A fix is waiting · PR #4' });
    expect(badge.getAttribute('href')).toBe(pr.url);
    expect(screen.getAllByTestId('waiting-fix-badge')).toHaveLength(1);
    expect(badge.closest('.mb-wrong-row')?.previousElementSibling?.textContent).toBe('A node is a task.\nIt has no estimate.');
    // No paragraph fix: no page banner.
    expect(screen.queryByTestId('waiting-doc-change')).toBeNull();
    expect(api.listWaitingDocChanges).toHaveBeenCalledWith('m1');
  });

  it('a waiting change that is no paragraph fix (a new section) puts a banner on the page', async () => {
    api.listWaitingDocChanges.mockResolvedValue([{ id: 'c1', path: PAGE, source: 'ask', quote: null, pr: { number: 3, url: 'https://f/o/r/pull/3' } }]);
    render(<DocsView />);
    const banner = await screen.findByTestId('waiting-doc-change');
    expect(banner.textContent).toContain('A change to this page waits for a person: PR #3');
    expect(screen.getByRole('link', { name: 'PR #3' }).getAttribute('href')).toBe('https://f/o/r/pull/3');
    expect(screen.queryByTestId('waiting-fix-badge')).toBeNull();
  });

  it('No AI on the map: no check — "Create ticket" files it straight away', async () => {
    useMindmapStore.setState({ currentMap: { id: 'm1', createdBy: 'u1', aiPolicy: 'none' } as never });
    api.reportShowcaseWrong.mockResolvedValue({ case: 'product', node: { id: 'n1', text: 'Nodes have estimates.' }, request: request(PARA), waitsForApproval: true });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Glossary' });
    fireEvent.click(screen.getAllByRole('button', { name: 'This is wrong' })[1]);
    expect(screen.queryByRole('button', { name: 'Check against the code' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Say what you expected instead.'), { target: { value: 'Nodes have estimates.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await screen.findByText('Ticket created: Nodes have estimates.');
    expect(api.checkShowcaseWrong).not.toHaveBeenCalled();
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', {
      docPath: PAGE,
      quote: 'A map holds nodes.',
      wanted: 'Nodes have estimates.',
      case: 'product',
      files: [],
    });
  });

  it('a table and a code block get their own link; a report the check moves to the table goes there, as a text fix', async () => {
    const TABLE = '| Column | Values |\n| --- | --- |\n| boat_rows | 4–10 |';
    const CODE = '```sh\npnpm dev\n```';
    const ENUMS = 'Status is an enum.';
    const page = `# Data model\n\n${TABLE}\n\n${CODE}\n\n## Enums\n\n${ENUMS}\n`;
    api.readRepoDoc.mockResolvedValue({ path: PAGE, sha: 'sha-g', size: 10, text: page, utf8: true, webUrl: `https://f/o/r/blob/main/${PAGE}` });
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Enums' });
    const links = screen.getAllByRole('button', { name: 'This is wrong' });
    // The table, the code block, the paragraph.
    expect(links).toHaveLength(3);
    expect(links[0].closest('.mb-wrong-row')?.previousElementSibling?.tagName).toBe('TABLE');
    expect(links[1].closest('.mb-wrong-row')?.previousElementSibling?.tagName).toBe('PRE');

    // Filed under the paragraph, but about the table: the check moves it.
    api.checkShowcaseWrong.mockResolvedValue({
      verdict: 'text',
      reason: 'This is about another part of the page, not the paragraph the link sat under — the report moves there.',
      title: 'Fix',
      proposedText: null,
      files: ['src/rows.ts'],
      quote: TABLE,
    });
    api.reportShowcaseWrong.mockResolvedValue({ case: 'text', docChange: { id: 'd1', status: 'waiting', reasons: [], pr: { number: 4, url: 'https://f/o/r/pull/4' } } });
    fireEvent.click(links[2]);
    fireEvent.change(screen.getByPlaceholderText('Say what you expected instead.'), { target: { value: 'boat_rows is 5, 6 or 10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check against the code' }));
    const about = await screen.findByLabelText('The part this is about');
    expect(about.textContent).toBe(TABLE);
    // The new wording starts from the table, not the paragraph.
    expect((screen.getByRole('textbox', { name: 'New wording' }) as HTMLTextAreaElement).value).toBe(TABLE);
    fireEvent.click(screen.getByRole('button', { name: 'Fix the docs' }));
    await screen.findByText(/Proposed as a pull request/);
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', expect.objectContaining({ docPath: PAGE, quote: TABLE, case: 'text', proposedText: TABLE }));
  });

  it('"Only the text" against "matches the code": allowed, the reader is told it waits for a person, and the report carries the verdict', async () => {
    render(<DocsView />);
    await screen.findByRole('heading', { name: 'Glossary' });
    api.checkShowcaseWrong.mockResolvedValue({ verdict: 'product', reason: 'The text matches the code.', title: 'Add estimates', proposedText: null, files: ['src/node.ts'] });
    api.reportShowcaseWrong.mockResolvedValue({ case: 'text', docChange: { id: 'd1', status: 'waiting', reasons: ['the reader overrode the check, which found the text matches the code — a person decides'], pr: { number: 5, url: 'u' } } });
    fireEvent.click(screen.getAllByRole('button', { name: 'This is wrong' })[0]);
    fireEvent.change(screen.getByPlaceholderText('Say what you expected instead.'), { target: { value: 'Nodes have estimates.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check against the code' }));
    await screen.findByText('The text matches the code — what you want is a change to the product.');
    fireEvent.click(screen.getByRole('radio', { name: /Only the text/ }));
    expect(screen.getByRole('note').textContent).toMatch(/You disagree with the check.*never merges on its own/);
    fireEvent.change(screen.getByRole('textbox', { name: 'New wording' }), { target: { value: 'A node may have an estimate.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fix the docs' }));
    await screen.findByText(/the reader overrode the check/);
    expect(api.reportShowcaseWrong).toHaveBeenCalledWith('m1', {
      docPath: PAGE,
      quote: PARA,
      wanted: 'Nodes have estimates.',
      case: 'text',
      proposedText: 'A node may have an estimate.',
      files: ['src/node.ts'],
      reason: 'The text matches the code.',
      checkVerdict: 'product',
    });
  });
});
