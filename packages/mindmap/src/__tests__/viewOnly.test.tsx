// @vitest-environment jsdom
/**
 * View-only people see only what they can use (the PM, the coach and the
 * newcomer, view access): per role — view, edit, admin —
 *
 *   - the comment box: a viewer is told why there is none;
 *   - the ticket panel: every field read-only for a viewer;
 *   - the map Settings: a viewer gets their own settings, never the map's
 *     admin panels (Archive, fleet, AI policy …);
 *   - the view tabs: My page, Overview, Kanban, Releases, Wiki on the bar, the rest
 *     under "More" — for a viewer only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  fetchComments: vi.fn(async () => []),
  createComment: vi.fn(),
  getGitHubInstallStatus: vi.fn(async () => ({ connected: false, installations: [], appConfigured: false })),
  getGitHubRepositories: vi.fn(),
}));
// The panels fetch their own data; only whether they are there is under test.
const { Named } = vi.hoisted(() => ({ Named: (name: string) => () => <div data-testid={`panel-${name}`} /> }));
vi.mock('../RegistrationPolicyPanel.js', () => ({ RegistrationPolicyPanel: Named('registration') }));
vi.mock('../ChangePasswordPanel.js', () => ({ ChangePasswordPanel: Named('password') }));
vi.mock('../DigestMailPanel.js', () => ({ DigestMailPanel: Named('daily-mail') }));
vi.mock('../SlackPanel.js', () => ({ SlackPanel: Named('slack') }));
vi.mock('../LeavePanel.js', () => ({ LeavePanel: Named('leave') }));
vi.mock('../AdminPasswordResetPanel.js', () => ({ AdminPasswordResetPanel: Named('admin-reset') }));
vi.mock('../ClaudeConnectPanel.js', () => ({ ClaudeConnectPanel: Named('claude') }));
vi.mock('../SettingsApiKeys.js', () => ({ SettingsApiKeys: Named('api-keys') }));
vi.mock('../AiProviderPanel.js', () => ({ AiProviderPanel: Named('ai-provider') }));
vi.mock('../SetupView.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../SetupView.js')>()), YourSetup: Named('your-setup') }));
vi.mock('../MapAiPolicyPanel.js', () => ({ MapAiPolicyPanel: Named('ai-policy') }));
vi.mock('../MapArchivePanel.js', () => ({ MapArchivePanel: Named('archive') }));
vi.mock('../MapFleetPanel.js', () => ({ MapFleetPanel: Named('fleet') }));
vi.mock('../MapTrustPolicyPanel.js', () => ({ MapTrustPolicyPanel: Named('trust') }));
vi.mock('../MapDeployProbePanel.js', () => ({ MapDeployProbePanel: Named('deploy-probe') }));
vi.mock('../MapWeeklyPanel.js', () => ({ MapWeeklyPanel: Named('weekly') }));
vi.mock('../MapSlackPanel.js', () => ({ MapSlackPanel: Named('slack-channels') }));

import * as api from '../api.js';
import { CommentsPanel } from '../CommentsPanel.js';
import { PropertyPanel } from '../PropertyPanel.js';
import { WorkspaceSettings } from '../WorkspaceSettings.js';
import { ViewSwitcher, splitTabs } from '../ViewSwitcher.js';
import { useMindmapStore } from '../store.js';
import { useToasts } from '../toast.js';
import { makeNode, MAP_ID } from './needsYouFixtures.js';

type Perm = 'view' | 'edit' | 'admin';

function asMember(permission: Perm) {
  const node = makeNode('n1', { text: 'Billing import' });
  useMindmapStore.setState({
    currentMapId: MAP_ID,
    currentMap: { id: MAP_ID, createdBy: 'owner', name: 'M', statusWorkflow: [] } as never,
    user: { id: 'me', email: 'me@example.test' } as never,
    members: [{ userId: 'me', name: 'Me', permission }],
    membersMapId: MAP_ID,
    membersError: null,
    loadMembers: vi.fn(async () => {}) as never,
    nodes: { n1: node } as never,
    selectedNodeId: 'n1',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useToasts.setState({ toasts: [] });
});
afterEach(cleanup);

describe('the comment box', () => {
  it('view: no box — says only editors comment and to suggest a change instead', async () => {
    asMember('view');
    render(<CommentsPanel mapId={MAP_ID} nodeId="n1" />);
    expect((await screen.findByTestId('comment-view-only')).textContent).toMatch(/^Only editors comment on tickets — suggest a change instead/);
    expect(screen.queryByPlaceholderText('Add a comment...')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });

  for (const perm of ['edit', 'admin'] as const) {
    it(`${perm}: the box and Send`, async () => {
      asMember(perm);
      render(<CommentsPanel mapId={MAP_ID} nodeId="n1" />);
      expect(await screen.findByPlaceholderText('Add a comment...')).toBeTruthy();
      expect(screen.queryByTestId('comment-view-only')).toBeNull();
    });
  }

  it('a send that fails for another reason says so; the text stays in the box', async () => {
    asMember('edit');
    vi.mocked(api.createComment).mockRejectedValue(new api.ApiError(500, 'Database down'));
    render(<CommentsPanel mapId={MAP_ID} nodeId="n1" />);
    const box = (await screen.findByPlaceholderText('Add a comment...')) as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'Looks good' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(useToasts.getState().toasts.map((t) => t.text)).toEqual(['Comment not sent — Database down']));
    expect(box.value).toBe('Looks good');
  });
});

describe('the ticket panel', () => {
  it('view: read-only — title, status, priority, % slider, dates, upload all disabled', async () => {
    asMember('view');
    render(<PropertyPanel />);
    expect(screen.getByTestId('property-view-only').textContent).toContain('View only');
    const controls = [...document.querySelectorAll('input, select, textarea')].filter((el) => !el.closest('[data-testid="comment-view-only"]'));
    expect(controls.length).toBeGreaterThan(5);
    // Every form control outside the comments is disabled (a disabled fieldset disables its descendants).
    for (const el of controls) expect((el as HTMLInputElement).matches(':disabled'), el.outerHTML.slice(0, 80)).toBe(true);
    expect(screen.getByRole('slider').matches(':disabled')).toBe(true);
  });

  for (const perm of ['edit', 'admin'] as const) {
    it(`${perm}: editable`, () => {
      asMember(perm);
      render(<PropertyPanel />);
      expect(screen.queryByTestId('property-view-only')).toBeNull();
      expect(screen.getByRole('slider').matches(':disabled')).toBe(false);
      expect((document.querySelector('textarea') as HTMLTextAreaElement).matches(':disabled')).toBe(false);
    });
  }
});

describe('the map Settings', () => {
  const MAP_PANELS = ['fleet', 'trust', 'ai-policy', 'deploy-probe', 'weekly', 'slack-channels', 'archive'];

  it("view: their own settings, none of the map's admin panels — no Archive button", async () => {
    asMember('view');
    render(<WorkspaceSettings onClose={() => {}} mapId={MAP_ID} />);
    expect(await screen.findByTestId('panel-daily-mail')).toBeTruthy();
    for (const p of MAP_PANELS) expect(screen.queryByTestId(`panel-${p}`), p).toBeNull();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Workspace Settings');
  });

  for (const perm of ['edit', 'admin'] as const) {
    it(`${perm}: the map's panels`, async () => {
      asMember(perm);
      render(<WorkspaceSettings onClose={() => {}} mapId={MAP_ID} />);
      expect(await screen.findByTestId('panel-archive')).toBeTruthy();
      for (const p of MAP_PANELS) expect(screen.getByTestId(`panel-${p}`), p).toBeTruthy();
    });
  }
});

describe('the view tabs', () => {
  it('view: My page, Overview, Kanban, Releases, Wiki on the bar; the rest under More', () => {
    const onChange = vi.fn();
    render(<ViewSwitcher active="digest" role="all" isMapAdmin={false} viewOnly onChange={onChange} />);
    const bar = screen.getByLabelText('Views');
    expect(within(bar).getAllByRole('button').map((b) => b.textContent)).toEqual(['My page', 'Overview', 'Kanban', 'Releases', 'Wiki']);
    fireEvent.click(screen.getByTestId('view-more'));
    const menu = screen.getByRole('menu');
    const more = within(menu).getAllByRole('menuitem').map((b) => b.textContent);
    expect(more).toContain('Gantt');
    expect(more).toContain('How to verify');
    expect(more).not.toContain('Setup');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Gantt' }));
    expect(onChange).toHaveBeenCalledWith('gantt');
  });

  it('view: a tab under More that is open names itself on the More button', () => {
    render(<ViewSwitcher active="gantt" role="all" isMapAdmin={false} viewOnly onChange={() => {}} />);
    expect(screen.getByTestId('view-more').textContent).toContain('More: Gantt');
  });

  it('edit/admin: every tab of the lens on the bar, no More', () => {
    render(<ViewSwitcher active="mindmap" role="all" isMapAdmin onChange={() => {}} />);
    expect(screen.queryByTestId('view-more')).toBeNull();
    expect(within(screen.getByLabelText('Views')).getByRole('button', { name: 'Setup' })).toBeTruthy();
  });

  it('tabs never wrap: "How to verify" stays on one line', () => {
    render(<ViewSwitcher active="mindmap" role="all" isMapAdmin={false} onChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'How to verify' }).style.whiteSpace).toBe('nowrap');
  });

  it('splitTabs keeps the bar fixed for a viewer, whatever the lens', () => {
    expect(splitTabs(['mindmap', 'kanban', 'wiki'], false)).toEqual({ bar: ['mindmap', 'kanban', 'wiki'], more: [] });
    expect(splitTabs(['mindmap', 'kanban', 'wiki'], true)).toEqual({ bar: ['me', 'digest', 'kanban', 'releases', 'wiki'], more: ['mindmap'] });
  });
});
