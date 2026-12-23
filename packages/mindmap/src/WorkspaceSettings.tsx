/**
 * Workspace Settings modal — GitHub App connection + per-map repo picker.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { SETTINGS_ANCHORS } from '@mindblown/core';
import type { SettingsAnchor } from '@mindblown/core';
import {
  getGitHubInstallStatus,
  getGitHubInstallUrl,
  getGitHubRepositories,
  disconnectGitHub,
  updateMap,
} from './api.js';
import type { GitHubInstallStatus, GitHubRepoInfo } from './api.js';
import { useMindmapStore } from './store.js';
import { RegistrationPolicyPanel } from './RegistrationPolicyPanel.js';
import { ChangePasswordPanel } from './ChangePasswordPanel.js';
import { DigestMailPanel } from './DigestMailPanel.js';
import { MapWeeklyPanel } from './MapWeeklyPanel.js';
import { SlackPanel } from './SlackPanel.js';
import { LeavePanel } from './LeavePanel.js';
import { AdminPasswordResetPanel } from './AdminPasswordResetPanel.js';
import { ViewAsPanel } from './ViewAsPanel.js';
import { ClaudeConnectPanel } from './ClaudeConnectPanel.js';
import { SettingsApiKeys } from './SettingsApiKeys.js';
import { AiProviderPanel } from './AiProviderPanel.js';
import { forgeLabel } from '@mindblown/core';
import { ForgeIcon } from './icons/ForgeIcon.js';
import { MapAiPolicyPanel } from './MapAiPolicyPanel.js';
import { MapDeployProbePanel } from './MapDeployProbePanel.js';
import { MapSlackPanel } from './MapSlackPanel.js';
import { MapArchivePanel } from './MapArchivePanel.js';
import { MapFleetPanel } from './MapFleetPanel.js';
import { MapProductPanel } from './MapProductPanel.js';
import { MapTrustPolicyPanel } from './MapTrustPolicyPanel.js';
import { RepoCombobox } from './RepoCombobox.js';
import { SETTINGS_HIGHLIGHT_MS, SETTINGS_SETTLE_MS } from './settingsLink.js';
import { YourSetup } from './SetupView.js';
import { useIsViewOnly } from './useCanEditMap.js';

/** Panel names for the "this is a map setting" notice. */
const ANCHOR_LABELS: Record<SettingsAnchor, string> = {
  repository: 'Repository',
  fleet: 'Fleet',
  'trust-policy': 'Who may run the fleet',
  'deploy-probe': 'Deploy probe',
  'slack-channels': 'Slack channels',
  'ai-policy': 'AI policy for this map',
  'weekly-mail': 'Weekly “what changed”',
  slack: 'Slack',
  'daily-mail': 'Daily mail',
};

/**
 * Has the panel rendered its content? A panel that is still loading renders
 * nothing (most return null until their data is in) or marks itself busy.
 */
function panelReady(el: Element): boolean {
  return el.childElementCount > 0 && !el.querySelector('[aria-busy="true"]');
}

/**
 * A Settings panel a `?settings=<anchor>` link can reach (core
 * SETTINGS_ANCHORS): a stable id and `data-settings-anchor`, and a ring
 * while it is the one the link pointed at.
 */
function SettingsSection({ anchor, highlighted, children }: { anchor: SettingsAnchor; highlighted: boolean; children: ReactNode }) {
  return (
    <div
      id={`settings-${anchor}`}
      data-settings-anchor={anchor}
      data-highlighted={highlighted ? 'true' : undefined}
      style={{
        borderRadius: 8,
        transition: 'box-shadow 0.3s',
        boxShadow: highlighted ? '0 0 0 3px #a5b4fc' : 'none',
      }}
    >
      {children}
    </div>
  );
}

export function WorkspaceSettings({
  onClose,
  mapId: mapIdProp,
  anchor = null,
}: {
  onClose: () => void;
  mapId?: string | null;
  /** Scroll to this panel and highlight it for a moment (`?settings=<anchor>`). */
  anchor?: SettingsAnchor | null;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [highlighted, setHighlighted] = useState<SettingsAnchor | null>(null);
  // "Your setup →" in a map's Settings switches these to the workspace's.
  const [personal, setPersonal] = useState(false);
  // A view-only reader has no map settings to change (the server refuses
  // every one): their Settings are their own — notifications, password, Slack.
  const viewOnlyHere = useIsViewOnly();
  const openMapId = useMindmapStore((s) => s.currentMapId);
  const viewOnly = viewOnlyHere && !!mapIdProp && openMapId === mapIdProp;
  const mapId = personal || viewOnly ? null : mapIdProp ?? null;
  // An Open link in "Your setup" jumps within these Settings; a fresh object
  // each click so the same link scrolls again.
  const [jump, setJump] = useState<{ anchor: SettingsAnchor } | null>(null);
  const target = jump?.anchor ?? anchor;
  const map = useMindmapStore((s) => s.currentMap);
  // A map's panels read the open map: they wait until it is the one these Settings are for.
  const mapReady = !!mapId && map?.id === mapId;
  // A map's panel asked for with no map to show it on — say so instead of doing nothing.
  const needsMap = !!target && SETTINGS_ANCHORS[target] === 'map' && !mapId;
  useEffect(() => {
    const root = contentRef.current;
    if (!target || !root) return;
    // A map's panel waits for its map: until then the panel shows the previously open one.
    if (mapId && SETTINGS_ANCHORS[target] === 'map' && !mapReady) return;
    // Scroll once the panel has its content; again while panels above it
    // load and push it down, for SETTINGS_SETTLE_MS after the first scroll.
    let first: number | null = null;
    let highlightTimer: number | undefined;
    const scroll = (force = false) => {
      const el = root.querySelector(`[data-settings-anchor="${target}"]`);
      if (!el || (!force && !panelReady(el))) return;
      if (first === null) {
        first = Date.now();
        el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        // The field to fill first, when the panel names one (Slack: the member ID).
        el.querySelector<HTMLElement>('[data-settings-focus]')?.focus({ preventScroll: true });
        setHighlighted(target);
        highlightTimer = window.setTimeout(() => setHighlighted(null), SETTINGS_HIGHLIGHT_MS);
      } else if (Date.now() - first <= SETTINGS_SETTLE_MS) {
        el.scrollIntoView?.({ block: 'start' });
      }
    };
    scroll();
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => scroll());
    observer?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy'] });
    // A panel that never fills (Slack not set up on the server) is scrolled to as it is.
    const fallback = window.setTimeout(() => first === null && scroll(true), SETTINGS_SETTLE_MS);
    const stop = window.setTimeout(() => observer?.disconnect(), SETTINGS_SETTLE_MS * 3);
    return () => {
      observer?.disconnect();
      window.clearTimeout(fallback);
      window.clearTimeout(stop);
      window.clearTimeout(highlightTimer);
    };
  }, [target, jump, mapId, mapReady]);
  const section = (a: SettingsAnchor, children: ReactNode) => (
    <SettingsSection anchor={a} highlighted={highlighted === a}>{children}</SettingsSection>
  );
  const [status, setStatus] = useState<GitHubInstallStatus | null>(null);
  // Every installation's repos, each tagged with the installation that
  // reaches it — a repo is saved with its own installation, not the first.
  const [repos, setRepos] = useState<(GitHubRepoInfo & { installationId: string })[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [saving, setSaving] = useState(false);

  // Current map's GitHub repo from the store (`map` above)
  const currentRepo = map
    ? (map.githubRepoOwner && map.githubRepoName
        ? `${map.githubRepoOwner}/${map.githubRepoName}`
        : '')
    : '';
  const [selectedRepo, setSelectedRepo] = useState(currentRepo);

  useEffect(() => {
    setSelectedRepo(currentRepo);
  }, [currentRepo]);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await getGitHubInstallStatus();
      setStatus(s);

      if (s.connected && s.installations.length > 0) {
        const lists = await Promise.all(s.installations.map(async (inst) => {
          try {
            const r = await getGitHubRepositories(inst.installationId);
            return r.repositories.map((repo) => ({ ...repo, installationId: inst.installationId }));
          } catch {
            // One installation's repos may fail; the others still list.
            return [];
          }
        }));
        setRepos(lists.flat());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load status');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleConnect = useCallback(async () => {
    try {
      const { installUrl } = await getGitHubInstallUrl();
      window.location.href = installUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start GitHub connection');
    }
  }, []);

  const handleDisconnect = useCallback(async () => {
    if (!confirm('Disconnect GitHub? Existing issue links will stop syncing.')) return;
    setDisconnecting(true);
    try {
      await disconnectGitHub();
      setStatus(null);
      setRepos([]);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect');
    } finally {
      setDisconnecting(false);
    }
  }, [loadStatus]);

  const handleSaveRepo = useCallback(async () => {
    if (!mapId) return;
    setSaving(true);
    setError(null);
    try {
      if (selectedRepo) {
        const installationId = repos.find((r) => r.fullName === selectedRepo)?.installationId
          ?? map?.githubInstallationId ?? null;
        const [owner, name] = selectedRepo.split('/');
        await updateMap(mapId, {
          githubInstallationId: installationId,
          githubRepoOwner: owner,
          githubRepoName: name,
        });
      } else {
        await updateMap(mapId, {
          githubInstallationId: null,
          githubRepoOwner: null,
          githubRepoName: null,
        });
      }
      // Refresh map in the store
      useMindmapStore.getState().loadMap(mapId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save repo');
    } finally {
      setSaving(false);
    }
  }, [mapId, selectedRepo, repos, map, onClose]);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.4)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        style={{
          background: '#fff',
          borderRadius: 16,
          width: 520,
          maxWidth: '90vw',
          maxHeight: '80vh',
          overflow: 'auto',
          boxShadow: '0 8px 32px rgba(0,0,0,0.12)',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '20px 24px 16px',
            borderBottom: '1px solid #f1f5f9',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#1e293b' }}>
            {mapId ? `${forgeLabel(map?.forgeKind)} Settings` : 'Workspace Settings'}
          </h2>
          <button
            onClick={onClose}
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              fontSize: 18,
              color: '#94a3b8',
              padding: '4px 8px',
            }}
          >
            x
          </button>
        </div>

        {/* Content */}
        <div style={{ padding: '20px 24px' }} ref={contentRef}>
          {/* A map's panel linked without a map open: say where it lives */}
          {needsMap && (
            <div
              data-testid="settings-needs-map"
              style={{ marginBottom: 16, padding: '10px 12px', borderRadius: 8, background: '#fffbeb', border: '1px solid #fde68a', fontSize: 12, color: '#92400e' }}
            >
              {ANCHOR_LABELS[target!]} is a setting of one map: open the map, then Settings (the map's Setup tab links straight to it).
            </div>
          )}

          {/* A map's Settings: the person's own are one click away */}
          {mapId && (
            <div style={{ marginBottom: 16, fontSize: 12, color: '#64748b' }}>
              These settings act on this map.{' '}
              <a
                href="/?settings=account"
                data-testid="settings-your-setup"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  setPersonal(true);
                  setJump(null);
                }}
                style={{ color: '#3b82f6', textDecoration: 'none' }}
              >
                Your setup →
              </a>
            </div>
          )}

          {/* Your setup (setup catalogue, person half) — workspace-wide view only */}
          {!mapId && <YourSetup onOpen={(a) => setJump({ anchor: a })} />}

          {/* The map these Settings are for is still opening */}
          {mapId && !mapReady && (
            <div data-testid="settings-waiting-map" aria-busy="true" style={{ marginBottom: 16, fontSize: 12, color: '#64748b' }}>
              Opening the map… (if it does not open, you may not have access to it)
            </div>
          )}

          {/* GitHub connection section */}
          <SettingsSection anchor="repository" highlighted={highlighted === 'repository'}>
          <div style={{ marginBottom: mapId && status?.connected ? 0 : 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <ForgeIcon kind={map?.forgeKind} size={18} color="#1e293b" />
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: '#1e293b' }}>
                {forgeLabel(map?.forgeKind)}
              </h3>
            </div>

            {loading && (
              <div style={{ fontSize: 13, color: '#94a3b8', padding: '12px 0' }}>
                Loading...
              </div>
            )}

            {error && (
              <div
                style={{
                  fontSize: 12,
                  color: '#dc2626',
                  background: '#fef2f2',
                  padding: '8px 12px',
                  borderRadius: 6,
                  marginBottom: 12,
                }}
              >
                {error}
              </div>
            )}

            {!loading && status && !status.appConfigured && (
              <div
                style={{
                  fontSize: 13,
                  color: '#64748b',
                  background: '#f8fafc',
                  padding: '12px 16px',
                  borderRadius: 8,
                }}
              >
                GitHub App is not configured on this server. Ask your admin to set
                the <code>GITHUB_APP_*</code> environment variables.
              </div>
            )}

            {!loading && status && status.appConfigured && !status.connected && (
              <div>
                <p style={{ fontSize: 13, color: '#64748b', margin: '0 0 12px' }}>
                  Connect your GitHub account to sync issues, get webhook updates,
                  and link repos to your maps.
                </p>
                <button
                  onClick={handleConnect}
                  style={{
                    background: '#1e293b',
                    color: '#fff',
                    border: 'none',
                    borderRadius: 8,
                    padding: '8px 16px',
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="#fff">
                    <path fillRule="evenodd" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
                  </svg>
                  Connect GitHub
                </button>
              </div>
            )}

            {!loading && status && status.connected && status.identity && (
              <div>
                {/* Connected user info */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    padding: '12px 16px',
                    background: '#f0fdf4',
                    borderRadius: 8,
                    marginBottom: 16,
                  }}
                >
                  {status.identity.avatarUrl && (
                    <img
                      src={status.identity.avatarUrl}
                      alt=""
                      style={{ width: 32, height: 32, borderRadius: '50%' }}
                    />
                  )}
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#166534' }}>
                      Connected as @{status.identity.githubLogin}
                    </div>
                    {status.installations.length > 0 && (
                      <div style={{ fontSize: 11, color: '#15803d', marginTop: 2 }}>
                        {status.installations.map((i) => i.accountLogin).join(', ')}
                      </div>
                    )}
                  </div>
                  <button
                    onClick={handleDisconnect}
                    disabled={disconnecting}
                    style={{
                      background: 'none',
                      border: '1px solid #fca5a5',
                      borderRadius: 6,
                      padding: '4px 12px',
                      fontSize: 11,
                      fontWeight: 600,
                      color: '#dc2626',
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      opacity: disconnecting ? 0.5 : 1,
                    }}
                  >
                    {disconnecting ? 'Disconnecting...' : 'Disconnect'}
                  </button>
                </div>

                {/* Per-map repo picker */}
                {mapId && repos.length > 0 && (
                  <div style={{ marginBottom: 16 }}>
                    <h4 style={{ margin: '0 0 8px', fontSize: 12, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Repository for this map
                    </h4>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <RepoCombobox
                        options={repos.map((repo) => ({
                          value: repo.fullName,
                          fullName: repo.fullName,
                          suffix: repo.private ? '(private)' : undefined,
                        }))}
                        value={selectedRepo}
                        onChange={setSelectedRepo}
                        noneLabel="No repo linked"
                        style={{ flex: 1 }}
                      />
                      <button
                        onClick={handleSaveRepo}
                        disabled={saving || selectedRepo === currentRepo}
                        style={{
                          background: selectedRepo === currentRepo ? '#e2e8f0' : '#4f46e5',
                          color: selectedRepo === currentRepo ? '#94a3b8' : '#fff',
                          border: 'none',
                          borderRadius: 8,
                          padding: '8px 16px',
                          fontSize: 13,
                          fontWeight: 600,
                          cursor: selectedRepo === currentRepo ? 'default' : 'pointer',
                          fontFamily: 'inherit',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {saving ? 'Saving...' : 'Save'}
                      </button>
                    </div>
                    {currentRepo && (
                      <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>
                        Currently linked to <strong>{currentRepo}</strong>
                      </div>
                    )}
                  </div>
                )}

                {/* Accessible repos list (only in workspace view, not per-map) */}
                {!mapId && repos.length > 0 && (
                  <div>
                    <h4 style={{ margin: '0 0 8px', fontSize: 12, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Accessible Repositories ({repos.length})
                    </h4>
                    <div
                      style={{
                        maxHeight: 200,
                        overflow: 'auto',
                        border: '1px solid #e2e8f0',
                        borderRadius: 8,
                      }}
                    >
                      {repos.map((repo) => (
                        <div
                          key={repo.id}
                          style={{
                            padding: '8px 12px',
                            borderBottom: '1px solid #f1f5f9',
                            fontSize: 13,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                          }}
                        >
                          <span style={{ fontWeight: 500, color: '#1e293b' }}>
                            {repo.fullName}
                          </span>
                          {repo.private && (
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: 4,
                                background: '#fef3c7',
                                color: '#92400e',
                              }}
                            >
                              Private
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          </SettingsSection>

          {/* API keys (HTTP MCP, headless clients) — shown only in workspace-wide view */}
          {!mapId && <SettingsApiKeys />}

          {/* Connect to Claude (legacy stdio MCP shim) — shown only in workspace-wide view */}
          {!mapId && <ClaudeConnectPanel />}

          {/* Account password — shown only in workspace-wide view */}
          {!mapId && <ChangePasswordPanel />}

          {/* Daily mail with open questions — shown only in workspace-wide view */}
          {!mapId && section('daily-mail', <DigestMailPanel />)}

          {/* Slack DMs (#690) — hidden without a Slack bot token on the server */}
          {!mapId && section('slack', <SlackPanel />)}

          {/* Personal leave (#664) — shown only in workspace-wide view */}
          {!mapId && <LeavePanel />}

          {/* Registration policy — shown only in workspace-wide view */}
          {!mapId && <RegistrationPolicyPanel />}

          {/* Admin password reset — shown only in workspace-wide view */}
          {!mapId && <AdminPasswordResetPanel />}

          {/* View as another person — shown only in workspace-wide view */}
          {!mapId && <ViewAsPanel />}

          {/* AI chat provider — shown only in workspace-wide view */}
          {!mapId && <AiProviderPanel />}

          {/* Fleet connection (#480) — shown only for a map */}
          {mapReady && section('fleet', <MapFleetPanel />)}

          {/* Product (Products epic) — shown only for a map, next to the fleet */}
          {mapReady && <MapProductPanel />}

          {/* Who may run the fleet (#491) — shown only for a map, to its admins */}
          {mapReady && section('trust-policy', <MapTrustPolicyPanel />)}

          {/* Per-map AI policy (#375) — shown only for a map */}
          {mapReady && section('ai-policy', <MapAiPolicyPanel />)}

          {/* How the map's project is deployed — merged, not live */}
          {mapReady && section('deploy-probe', <MapDeployProbePanel />)}

          {/* The weekly "what changed" message (Onboarding 5/6) — admins switch it and preview members' */}
          {mapReady && section('weekly-mail', <MapWeeklyPanel />)}

          {/* Slack channels (#698) — map admins, hidden without a Slack bot token */}
          {mapReady && section('slack-channels', <MapSlackPanel />)}

          {/* Archive switch — last, it is the "stop everything" lever */}
          {mapReady && <MapArchivePanel />}
        </div>
      </div>
    </div>
  );
}
