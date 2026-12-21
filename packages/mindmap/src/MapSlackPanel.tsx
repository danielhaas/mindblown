/**
 * Slack channels of one map (#698) — map Settings, for the map's admins.
 *
 * Connect a channel by its ID and pick which of the map's events go there
 * (#692: questions arrive with answer buttons and are edited once answered;
 * other events as one line, bursts as a digest). "Group by ticket": one
 * thread per ticket — a live status line in the channel, the ticket's events
 * in its thread (on for new connections). Per connection: events, grouping,
 * pause / resume, a test message, remove. The server decides who may
 * connect a channel (a system admin, or a linked member of it) and says
 * why not; that message is shown as is.
 *
 * Hidden without a Slack bot token on the server, and for anyone who is
 * not an admin of the map (the list route answers 403).
 */
import { useEffect, useState } from 'react';
import { OPT_IN_WEBHOOK_EVENTS, slackChannelName, validateSlackChannelId, WEBHOOK_EVENTS, webhookHears } from '@mindblown/core';
import type { WebhookEvent, WebhookSubscription } from '@mindblown/core';
import {
  connectSlackChannel,
  deleteMapWebhook,
  getSlackSettings,
  listMapWebhooks,
  pingMapWebhook,
  updateMapWebhook,
} from './api.js';
import { useMindmapStore } from './store.js';

/** The events a channel can carry, in the order offered. */
export const SLACK_EVENT_CHOICES: Array<{ event: WebhookEvent; label: string }> = [
  { event: 'node.question', label: 'Questions (with answer buttons)' },
  { event: 'ticket.proposed', label: 'Tickets waiting for approval (with Approve / Reject)' },
  { event: 'node.done', label: 'Done' },
  { event: 'node.blocked', label: 'Blocked' },
  { event: 'node.behind', label: 'Behind schedule' },
  { event: 'node.claimed', label: 'Work started (claimed)' },
  { event: 'node.status_changed', label: 'Every status change' },
  { event: 'fleet.waiting_on_human', label: 'Fleet idle, waiting on people' },
];
const DEFAULT_EVENTS: WebhookEvent[] = ['node.question', 'node.done'];

const input = { fontSize: 13, padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: 6, width: 180 } as const;
const button = { fontSize: 12, padding: '4px 10px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' } as const;
const primary = { ...button, padding: '6px 12px', background: '#4f46e5', borderColor: '#4f46e5', color: '#fff' } as const;
const hint = { fontSize: 12, color: '#64748b' } as const;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Failed';
}

function EventChoices({
  selected,
  disabled,
  onToggle,
  testId,
  emptyMeansAll = true,
}: {
  selected: WebhookEvent[];
  disabled?: boolean;
  onToggle: (event: WebhookEvent, on: boolean) => void;
  testId: string;
  emptyMeansAll?: boolean;
}) {
  // An empty list on the server means every event; in the new-channel form it means none picked yet.
  const all = emptyMeansAll && selected.length === 0;
  // "All" leaves the opt-in events (tickets waiting for approval) out, as the server does.
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginTop: 6 }}>
      {SLACK_EVENT_CHOICES.map((c) => (
        <label key={c.event} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#1e293b' }}>
          <input
            type="checkbox"
            data-testid={`${testId}-${c.event}`}
            checked={all ? webhookHears([], c.event) : selected.includes(c.event)}
            disabled={disabled}
            onChange={(e) => onToggle(c.event, e.target.checked)}
          />
          {c.label}
        </label>
      ))}
    </div>
  );
}

/**
 * A connection's events with one box changed. "All" (empty) opens up to
 * every event it hears — not the opt-in ones; events this panel does not
 * offer (set via MCP) stay.
 */
function toggled(current: WebhookEvent[], event: WebhookEvent, on: boolean): WebhookEvent[] {
  const base: WebhookEvent[] = current.length === 0 ? WEBHOOK_EVENTS.filter((e) => !OPT_IN_WEBHOOK_EVENTS.includes(e)) : current;
  const next = on ? [...new Set([...base, event])] : base.filter((e) => e !== event);
  return WEBHOOK_EVENTS.filter((e) => next.includes(e));
}

/** One thread per ticket: a live status line in the channel, the ticket's events in its thread. */
function GroupByTicket({ checked, disabled, onChange, testId }: { checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; testId: string }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#1e293b', marginTop: 6 }}>
      <input type="checkbox" data-testid={testId} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      Group by ticket
      <span style={hint}>— one line per ticket with its live state; its updates go in that line&apos;s thread</span>
    </label>
  );
}

export function MapSlackPanel() {
  const mapId = useMindmapStore((s) => s.currentMap?.id ?? null);
  // Settings acts on the map that is open — say which, so a channel isn't connected to the wrong one.
  const mapName = useMindmapStore((s) => s.currentMap?.name ?? 'this map');
  const [hooks, setHooks] = useState<WebhookSubscription[] | null>(null);
  const [channel, setChannel] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>(DEFAULT_EVENTS);
  const [grouped, setGrouped] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!mapId) return;
    let live = true;
    setHooks(null);
    Promise.all([getSlackSettings(), listMapWebhooks(mapId)])
      .then(([settings, list]) => live && setHooks(settings.configured ? list : null))
      .catch(() => live && setHooks(null)); // 403: not an admin of this map
    return () => {
      live = false;
    };
  }, [mapId]);

  if (!mapId || !hooks) return null;
  const slack = hooks.filter((h) => h.slackChannel);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const replace = (h: WebhookSubscription) => setHooks((list) => (list ?? []).map((x) => (x.id === h.id ? h : x)));
  const note = (id: string, text: string) => setNotes((n) => ({ ...n, [id]: text }));

  const connect = () => {
    const upper = channel.trim().toUpperCase();
    const name = validateSlackChannelId(upper) ? slackChannelName(channel) : null; // an ID typed in lower case stays an ID
    const id = name ?? upper;
    const bad = name ? null : validateSlackChannelId(id);
    if (bad) return setError(bad);
    if (events.length === 0) return setError('Pick at least one event');
    void run(async () => {
      const h = await connectSlackChannel(mapId, id, events, grouped);
      setHooks((list) => [...(list ?? []), h]);
      setChannel('');
      setEvents(DEFAULT_EVENTS);
      setGrouped(true);
    });
  };

  return (
    <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid #f1f5f9' }} data-testid="map-slack-panel">
      <h3 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 600, color: '#1e293b' }} data-testid="map-slack-title">
        Slack channels for <span style={{ color: '#4f46e5' }}>{mapName}</span>
      </h3>
      <div style={{ ...hint, marginBottom: 12 }}>
        Send this map&apos;s activity to a team channel. Questions arrive with answer buttons and change once someone
        answers; bursts of other updates come as one digest.
      </div>

      {slack.length === 0 && <div style={{ ...hint, marginBottom: 12 }}>No channel connected yet.</div>}
      {slack.map((h) => {
        const workspaceWide = h.mapId === null;
        const ok = h.lastStatus !== null && h.lastStatus < 300;
        return (
          <div
            key={h.id}
            data-testid={`map-slack-row-${h.slackChannel}`}
            style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 12px', marginBottom: 10, opacity: h.active ? 1 : 0.6 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <code style={{ fontSize: 13, fontWeight: 600 }}>{h.slackChannel}</code>
              {!h.active && <span style={{ fontSize: 11, color: '#b45309' }}>paused</span>}
              {workspaceWide && <span style={{ fontSize: 11, color: '#64748b' }}>every map of the workspace — change it in its own settings</span>}
              {h.lastDeliveryAt && (
                <span style={{ fontSize: 11, color: ok ? '#16a34a' : '#dc2626' }} title={h.lastError ?? undefined}>
                  {ok ? 'last post OK' : `last post failed${h.lastError ? `: ${h.lastError}` : ''}`}
                </span>
              )}
              {!workspaceWide && (
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    style={button}
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const r = await pingMapWebhook(mapId, h.id);
                        note(h.id, r.delivered ? 'Test message sent — check the channel' : `Slack refused: ${r.error ?? r.status ?? 'no answer'}`);
                        // The test is a delivery too: its outcome is the row's new "last post".
                        const fresh = (await listMapWebhooks(mapId).catch(() => [])).find((x) => x.id === h.id);
                        if (fresh) replace(fresh);
                      })
                    }
                  >
                    Send test
                  </button>
                  <button type="button" style={button} disabled={busy} onClick={() => run(async () => replace(await updateMapWebhook(mapId, h.id, { active: !h.active })))}>
                    {h.active ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    type="button"
                    style={{ ...button, color: '#dc2626' }}
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`Stop sending ${mapName} to ${h.slackChannel}?`)) return;
                      void run(async () => {
                        await deleteMapWebhook(mapId, h.id);
                        setHooks((list) => (list ?? []).filter((x) => x.id !== h.id));
                      });
                    }}
                  >
                    Remove
                  </button>
                </span>
              )}
            </div>
            <EventChoices
              testId={`map-slack-events-${h.slackChannel}`}
              selected={h.events}
              disabled={busy || workspaceWide}
              onToggle={(event, on) => {
                const next = toggled(h.events, event, on);
                if (next.length === 0) return setError('Keep at least one event — or remove the channel');
                void run(async () => replace(await updateMapWebhook(mapId, h.id, { events: next })));
              }}
            />
            <GroupByTicket
              testId={`map-slack-group-${h.slackChannel}`}
              checked={h.groupByTicket}
              disabled={busy || workspaceWide}
              onChange={(on) => void run(async () => replace(await updateMapWebhook(mapId, h.id, { groupByTicket: on })))}
            />
            {notes[h.id] && <div style={{ ...hint, marginTop: 6 }}>{notes[h.id]}</div>}
          </div>
        );
      })}

      <div style={{ marginTop: 12 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            data-testid="map-slack-channel"
            placeholder="Channel ID (C0123ABCD) or #name"
            value={channel}
            disabled={busy}
            onChange={(e) => setChannel(e.target.value)}
            style={input}
          />
          <button type="button" style={primary} disabled={busy || !channel.trim()} onClick={connect}>
            Connect channel
          </button>
        </div>
        <EventChoices
          testId="map-slack-new"
          selected={events}
          disabled={busy}
          emptyMeansAll={false}
          onToggle={(event, on) =>
            setEvents((cur) => SLACK_EVENT_CHOICES.map((c) => c.event).filter((e) => (e === event ? on : cur.includes(e))))
          }
        />
        <GroupByTicket testId="map-slack-new-group" checked={grouped} disabled={busy} onChange={setGrouped} />
        <div style={{ ...hint, marginTop: 6 }}>
          In Slack: open the channel → its name → About → Channel ID at the bottom. System admins may type a public
          channel's name instead. Invite the bot first with{' '}
          <code>/invite @MindBlown</code>. Only a member of the channel (with Slack linked under Settings) or a system admin
          may connect it.
        </div>
      </div>
      {error && <div style={{ marginTop: 8, fontSize: 12, color: '#dc2626' }} data-testid="map-slack-error">{error}</div>}
    </div>
  );
}
