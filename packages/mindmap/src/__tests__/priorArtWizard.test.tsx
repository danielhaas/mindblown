// @vitest-environment jsdom
/**
 * Prior art 3/3 in the setup wizard: the describe step starts a search on
 * the root, later steps show it, the plan draft builds on the report.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  aiConfig: vi.fn(),
  createMap: vi.fn(),
  startPriorArt: vi.fn(),
  getPriorArt: vi.fn(),
  fetchMediaText: vi.fn(),
  aiBraindumpQuestions: vi.fn(),
  aiBraindump: vi.fn(),
  getGitHubInstallStatus: vi.fn(),
  getGiteaAuthStatus: vi.fn(),
}));
vi.mock('../api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.js')>()), ...m }));

import { ProjectSetupWizard } from '../ProjectSetupWizard.js';
import { useMindmapStore } from '../store.js';
import { priorArtDoneText, priorArtUnavailable, resetPriorArt, summarizePriorArt } from '../priorArt.js';
import { resetAiCapabilities } from '../aiCapabilities.js';

const REPORT = `# Prior art: bread orders

## Findings
- **Bakesy** — order pages for bakeries. [Bakesy](https://bakesy.example)
- **BreadCo** — a marketplace. [BreadCo](https://breadco.example)
- **Crumb** — open source shop. [Crumb](https://crumb.example)

## Verdict
**Adapt existing** — fork Crumb and add pickup slots; Bakesy is closed source.

---

Researched 16.12.2026 by claude with 4 web searches.

**Sources**

- Bakesy — https://bakesy.example
`;

const CLAUDE = {
  capabilities: { enabled: true, chat: true, structured: true, embeddings: false, triage: false },
  available: { ollama: false, anthropic: true },
  claudeOutage: null,
};

beforeEach(() => {
  resetPriorArt();
  resetAiCapabilities();
  for (const fn of Object.values(m)) fn.mockReset();
  m.aiConfig.mockResolvedValue(CLAUDE);
  m.getPriorArt.mockResolvedValue({ run: null });
  m.getGitHubInstallStatus.mockResolvedValue({ connected: false, installations: [], appConfigured: false });
  m.getGiteaAuthStatus.mockResolvedValue({ configured: false });
  m.aiBraindumpQuestions.mockResolvedValue({ questions: [] });
  m.aiBraindump.mockResolvedValue({ tree: [{ text: 'Fork Crumb', estimate: 1, children: [] }] });
});
afterEach(cleanup);

describe('the report summary', () => {
  it('counts the findings and reads the verdict and the project it names', () => {
    const s = summarizePriorArt(REPORT);
    expect(s).toEqual({ count: 3, verdict: 'Adapt existing', project: 'Crumb' });
    expect(priorArtDoneText(s)).toBe('Found 3 projects — verdict: Adapt existing (Crumb)');
  });

  it('build verdict, no findings', () => {
    const s = summarizePriorArt('# Prior art: x\n\n## Findings\nNothing close.\n\n## Verdict\n**Build** — nothing fits.');
    expect(priorArtDoneText(s)).toBe('Found no close projects — verdict: Build');
  });

  it('says why a search cannot run', () => {
    expect(priorArtUnavailable(CLAUDE as never, 'any')).toBeNull();
    expect(priorArtUnavailable(CLAUDE as never, 'local')).toMatch(/only the local model/);
    expect(priorArtUnavailable(CLAUDE as never, 'none')).toMatch(/no AI/);
    expect(priorArtUnavailable({ available: { ollama: true, anthropic: false } } as never, 'any')).toMatch(/no key/);
    expect(priorArtUnavailable({ ...CLAUDE, claudeOutage: { reason: 'credit', until: 'x' } } as never, 'any')).toMatch(/credit/);
  });
});

function newProject() {
  useMindmapStore.setState({
    currentMap: null,
    loadMap: vi.fn(async () => {}) as never,
    loadMaps: vi.fn(async () => {}) as never,
  });
  m.createMap.mockResolvedValue({ map: { id: 'm1', name: 'Bakery', rootNodeId: 'root' } });
  m.startPriorArt.mockResolvedValue({ run: { runId: 'r1', nodeId: 'root', mapId: 'm1', state: 'running', startedAt: 'now' } });
  const onStep = vi.fn();
  const utils = render(<ProjectSetupWizard step="new" onStep={onStep} onClose={() => {}} />);
  fireEvent.change(utils.getByTestId('new-map-name'), { target: { value: 'Bakery' } });
  fireEvent.change(utils.getByTestId('setup-description'), { target: { value: 'Bread to order online.' } });
  return { ...utils, onStep };
}

describe('describe step', () => {
  it('starts a search on the root with the description, and moves on', async () => {
    const { findByTestId, getByTestId, onStep } = newProject();
    expect(((await findByTestId('setup-prior-art')) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(getByTestId('new-map-create'));
    await waitFor(() => expect(onStep).toHaveBeenCalledWith('repo'));
    expect(m.startPriorArt).toHaveBeenCalledWith('m1', 'root', 'Bread to order online.');
  });

  it('unchecked: no search', async () => {
    const { findByTestId, getByTestId, onStep } = newProject();
    fireEvent.click(await findByTestId('setup-prior-art'));
    fireEvent.click(getByTestId('new-map-create'));
    await waitFor(() => expect(onStep).toHaveBeenCalledWith('repo'));
    expect(m.startPriorArt).not.toHaveBeenCalled();
  });

  it('a local-only project: no box, the reason instead, no search', async () => {
    const { findByTestId, getByTestId, queryByTestId, onStep } = newProject();
    await findByTestId('setup-prior-art');
    fireEvent.click(getByTestId('new-map-ai-policy-local'));
    expect(getByTestId('setup-prior-art-unavailable').textContent).toMatch(/only the local model/);
    expect(queryByTestId('setup-prior-art')).toBeNull();
    fireEvent.click(getByTestId('new-map-create'));
    await waitFor(() => expect(onStep).toHaveBeenCalledWith('repo'));
    expect(m.startPriorArt).not.toHaveBeenCalled();
  });

  it('Claude unavailable on the server: the reason, no box', async () => {
    m.aiConfig.mockResolvedValue({ ...CLAUDE, available: { ollama: true, anthropic: false } });
    const { findByTestId, queryByTestId } = newProject();
    expect((await findByTestId('setup-prior-art-unavailable')).textContent).toMatch(/no key/);
    expect(queryByTestId('setup-prior-art')).toBeNull();
  });
});

describe('plan step', () => {
  function planStep() {
    useMindmapStore.setState({
      currentMap: { id: 'm1', name: 'Bakery', description: '<p>Bread to order online.</p>', rootNodeId: 'root', createdBy: 'u1' } as never,
      rootNodeId: 'root',
      nodes: {
        root: { id: 'root', parentId: null, text: 'Bakery', attachments: [{ id: 'att1', url: '/api/media/abc/report.md', title: 'Prior art' }] },
      } as never,
      loadMap: vi.fn(async () => {}) as never,
    });
    m.getPriorArt.mockResolvedValue({ run: { runId: 'r1', nodeId: 'root', mapId: 'm1', state: 'running', startedAt: 'now' } });
    m.fetchMediaText.mockResolvedValue(REPORT);
    return render(<ProjectSetupWizard step="plan" onStep={() => {}} onClose={() => {}} />);
  }
  const finish = () =>
    act(() => {
      window.dispatchEvent(
        new CustomEvent('ws:prior-art', {
          detail: { type: 'prior-art:updated', nodeId: 'root', run: { runId: 'r1', nodeId: 'root', mapId: 'm1', state: 'done', startedAt: 'now', attachmentId: 'att1' } },
        }),
      );
    });

  it('shows the running search, then the finding; the draft passes the report', async () => {
    const { findByTestId, getByTestId } = planStep();
    expect((await findByTestId('setup-prior-art-status')).textContent).toBe('Searching for existing projects…');
    await finish();
    await waitFor(() => expect(getByTestId('setup-prior-art-status').textContent).toContain('Found 3 projects — verdict: Adapt existing (Crumb)'));
    expect(getByTestId('setup-prior-art-report').getAttribute('href')).toBe('/api/media/abc/report.md');
    expect(m.fetchMediaText).toHaveBeenCalledWith('/api/media/abc/report.md');

    fireEvent.click(await findByTestId('setup-plan-draft'));
    await waitFor(() => expect(m.aiBraindumpQuestions).toHaveBeenCalledWith('m1', 'Bread to order online.', REPORT));
  });

  it('draft while running: "Draft without it" drafts from the description alone', async () => {
    const { findByTestId, getByTestId } = planStep();
    await findByTestId('setup-prior-art-status');
    await waitFor(() => expect(getByTestId('setup-prior-art-status').textContent).toBe('Searching for existing projects…'));
    fireEvent.click(await findByTestId('setup-plan-draft'));
    fireEvent.click(getByTestId('setup-plan-no-wait'));
    await waitFor(() => expect(m.aiBraindumpQuestions).toHaveBeenCalledWith('m1', 'Bread to order online.', undefined));
  });

  it('draft while running: "Wait for it" opens the draft with the report once it lands', async () => {
    const { findByTestId, getByTestId } = planStep();
    await waitFor(() => expect(getByTestId('setup-prior-art-status').textContent).toBe('Searching for existing projects…'));
    fireEvent.click(await findByTestId('setup-plan-draft'));
    fireEvent.click(getByTestId('setup-plan-wait'));
    expect(getByTestId('setup-plan-draft').textContent).toBe('Waiting for the search…');
    expect(m.aiBraindumpQuestions).not.toHaveBeenCalled();
    await finish();
    await waitFor(() => expect(m.aiBraindumpQuestions).toHaveBeenCalledWith('m1', 'Bread to order online.', REPORT));
  });

  it('a failed search says so and the draft goes without it', async () => {
    m.getPriorArt.mockResolvedValue({ run: { runId: 'r1', nodeId: 'root', mapId: 'm1', state: 'failed', startedAt: 'now', error: 'Web search failed (too_many_requests)' } });
    useMindmapStore.setState({
      currentMap: { id: 'm1', name: 'Bakery', description: 'Bread', rootNodeId: 'root', createdBy: 'u1' } as never,
      rootNodeId: 'root',
      nodes: { root: { id: 'root', parentId: null, text: 'Bakery', attachments: [] } } as never,
    });
    const { findByTestId } = render(<ProjectSetupWizard step="plan" onStep={() => {}} onClose={() => {}} />);
    await waitFor(async () => expect((await findByTestId('setup-prior-art-status')).textContent).toContain('too_many_requests'));
    fireEvent.click(await findByTestId('setup-plan-draft'));
    await waitFor(() => expect(m.aiBraindumpQuestions).toHaveBeenCalledWith('m1', 'Bread', undefined));
  });

  it('no search on the map: no status line', async () => {
    m.getPriorArt.mockResolvedValue({ run: null });
    useMindmapStore.setState({
      currentMap: { id: 'm1', name: 'Bakery', description: 'Bread', rootNodeId: 'root', createdBy: 'u1' } as never,
      rootNodeId: 'root',
      nodes: { root: { id: 'root', parentId: null, text: 'Bakery', attachments: [] } } as never,
    });
    const { findByTestId, queryByTestId } = render(<ProjectSetupWizard step="plan" onStep={() => {}} onClose={() => {}} />);
    await findByTestId('setup-plan-draft');
    await waitFor(() => expect(m.getPriorArt).toHaveBeenCalled());
    expect(queryByTestId('setup-prior-art-status')).toBeNull();
  });
});
