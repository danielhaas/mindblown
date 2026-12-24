/**
 * Playwright harness (#610): the real Kanban board + detail view, desktop
 * (`?shell=desktop`: KanbanView + PropertyPanel off the store's loadMap)
 * or phone (`?shell=phone`: MobileViewer, as the app renders it), or the
 * mindmap canvas (`?shell=mindmap`: MindmapEditor), or the new-project
 * wizard (`?shell=setup`: ProjectSetupWizard from the describe step), or the
 * Wiki tab (`?shell=wiki`: DocsView, on its start page or on `&page=`). Not the whole App shell — no login, map list or routing —
 * except for `?shell=app`: App, on the link in the address (`&map=map-1&view=wiki`), and
 * `?shell=phone-app`: MobileApp, likewise. No check needs a
 * server: the spec answers /api and the socket with page.route.
 */
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useMindmapStore } from '../src/store.js';
import { KanbanView } from '../src/KanbanView.js';
import { PropertyPanel } from '../src/PropertyPanel.js';
import { MobileApp } from '../src/mobile/MobileApp.js';
import { MobileViewer } from '../src/mobile/MobileViewer.js';
import { MindmapEditor } from '../src/MindmapEditor.js';
import { App } from '../src/App.js';
import { DocsView } from '../src/DocsView.js';
import { ProjectSetupWizard, type SetupWizardStep } from '../src/ProjectSetupWizard.js';
import type { MapSummary } from '../src/api.js';
import '../src/mobile/mobile.css';

const shell = new URLSearchParams(window.location.search).get('shell') ?? 'desktop';
const mapId = 'map-1';
if (shell !== 'app' && shell !== 'phone-app') useMindmapStore.setState({ user: { id: 'u1', name: 'Daniel Haas', email: 'dan@example.com' } as never });

(window as unknown as { __store: typeof useMindmapStore }).__store = useMindmapStore;

const root = createRoot(document.getElementById('root')!);

function SetupShell() {
  const [step, setStep] = useState<SetupWizardStep | null>('new');
  return step ? <ProjectSetupWizard step={step} onStep={setStep} onClose={() => setStep(null)} /> : <div data-testid="setup-closed" />;
}

if (shell === 'setup') {
  root.render(<SetupShell />);
} else if (shell === 'app') {
  root.render(<App />);
} else if (shell === 'phone-app') {
  root.render(
    <StrictMode>
      <MobileApp />
    </StrictMode>,
  );
} else if (shell === 'mindmap') {
  await useMindmapStore.getState().loadMap(mapId);
  root.render(
    <div style={{ height: '100vh' }}>
      <MindmapEditor />
    </div>,
  );
} else if (shell === 'wiki') {
  await useMindmapStore.getState().loadMap(mapId);
  useMindmapStore.getState().setWikiPage(new URLSearchParams(window.location.search).get('page'));
  root.render(
    <div style={{ height: '100vh' }}>
      <DocsView />
    </div>,
  );
} else if (shell === 'phone') {
  const map = (await fetch(`/api/maps/${mapId}`).then((r) => r.json())).map as MapSummary;
  root.render(<MobileViewer map={map} />);
} else {
  await useMindmapStore.getState().loadMap(mapId);
  root.render(
    <div style={{ display: 'flex', height: '100vh' }}>
      <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <KanbanView />
      </div>
      <PropertyPanel />
    </div>,
  );
}
