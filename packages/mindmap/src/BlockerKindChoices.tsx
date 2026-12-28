/**
 * The Block choices: what a blocker is, so it reaches a person or resolves
 * itself (flag_blocker's kind). Shown under the blocker text while it has
 * no kind; a blocker left without one is classified after an hour.
 *
 *   Question          → an ask on the Questions card (answerer: map owner)
 *   A person's step   → needs-human, the text becomes the next step; asks
 *                       for "Done means", which may stay empty
 *   A session's work  → the session tag: an agent with access the fleet lacks
 *   External          → kept, the owner is asked again in 7 days
 *   Waits on a ticket → a dependency on the picked ticket, no blocker
 *
 * With a kind it says where the blocker went instead. In a parked branch
 * (#655) it also says the ask is held until the branch is un-parked (#701).
 */
import { useMemo, useState, type CSSProperties } from 'react';
import { parkedHolders, type Node } from '@mindblown/core';
import { useMindmapStore } from './store.js';
import { StepFields, type StepText } from './StepLines.js';

const rowStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6, alignItems: 'center' };
const chipStyle: CSSProperties = {
  fontSize: 11,
  padding: '2px 8px',
  borderRadius: 10,
  border: '1px solid #cbd5e1',
  background: '#fff',
  color: '#334155',
  cursor: 'pointer',
};
const noteStyle: CSSProperties = { marginTop: 6, fontSize: 11, color: '#64748b' };

/** Where a kinded blocker went, in one line. */
export function blockerKindNote(node: Pick<Node, 'blockedReason' | 'blockerInfo'>): string | null {
  const info = node.blockerInfo;
  if (!info || !(node.blockedReason ?? '').trim()) return null;
  if (info.kind === 'question') return `A question for ${info.answerer || 'the map owner'} — on the Questions card${info.auto ? ' (classified automatically)' : ''}.`;
  const date = (info.recheckAt ?? '').slice(0, 10);
  return `Waiting on a party outside — asked again${date ? ` on ${date}` : ''}.`;
}

/** The hold a parked branch puts on the ask (#701): nobody is asked until it is un-parked. */
export function parkedHoldNote(holders: Pick<Node, 'id' | 'text'>[]): string | null {
  if (holders.length === 0) return null;
  const names = holders.map((h) => `"${h.text}"`).join(', ');
  return `Held while parked: ${names} ${holders.length > 1 ? 'are' : 'is'} parked, so nobody is asked — no Questions card, DM or Slack — until it is un-parked (untick Parked on ${names}).`;
}

const holdStyle: CSSProperties = { ...noteStyle, color: '#92400e' };

export function BlockerKindChoices({
  node,
  reason,
  onBeforeFlag,
}: {
  node: Node;
  /** The blocker text as typed (may be ahead of the saved one). */
  reason: string;
  /** Called before the write — the panel cancels its pending debounced reason save. */
  onBeforeFlag?: () => void;
}) {
  const flagBlocker = useMindmapStore((s) => s.flagBlocker);
  const allNodes = useMindmapStore((s) => s.nodes);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [step, setStep] = useState<StepText | null>(null);
  const text = reason.trim();

  const candidates = useMemo(
    () =>
      picking
        ? Object.values(allNodes)
            .filter((n) => n.id !== node.id && n.parentId !== null && (n.percentComplete ?? 0) < 100 && !node.dependencies.some((d) => d.targetNodeId === n.id))
            .sort((a, b) => a.text.localeCompare(b.text))
        : [],
    [picking, allNodes, node.id, node.dependencies],
  );

  const holdNote = useMemo(() => parkedHoldNote(parkedHolders(node, new Map(Object.entries(allNodes)))), [node, allNodes]);
  const hold = holdNote && (
    <div data-testid="blocker-parked-hold" style={holdStyle}>
      {holdNote}
    </div>
  );

  const note = blockerKindNote(node);
  if (note && text === (node.blockedReason ?? '').trim()) {
    return (
      <>
        <div data-testid="blocker-kind-note" style={noteStyle}>
          {note}
        </div>
        {hold}
      </>
    );
  }
  if (!text) return null;

  const flag = async (body: Parameters<typeof flagBlocker>[1]) => {
    onBeforeFlag?.();
    setBusy(true);
    await flagBlocker(node.id, body);
    setBusy(false);
    setPicking(false);
    setStep(null);
  };

  return (
    <div data-testid="blocker-kind-choices">
      <div style={rowStyle}>
        <span style={{ fontSize: 11, color: '#64748b' }}>What is it?</span>
        <button
          type="button"
          data-testid="blocker-kind-question"
          style={chipStyle}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void flag({ kind: 'question', reason: text })}
          title="A decision someone has to make: asked on the Questions card (the map owner answers by default); the answer clears the blocker."
        >
          Question
        </button>
        <button
          type="button"
          data-testid="blocker-kind-person-step"
          style={chipStyle}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (setPicking(false), setStep((s) => (s ? null : { step: text, doneMeans: '' })))}
          title={'Something a person has to do: tagged needs-human, the text becomes "Next step (a person)" on Your steps. No blocker.'}
        >
          A person's step
        </button>
        <button
          type="button"
          data-testid="blocker-kind-session"
          style={chipStyle}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void flag({ kind: 'session', reason: text })}
          title={'Work a Claude session can do but the fleet cannot (ssh to a host, a signed-in browser): tagged session, the text becomes "Next step (a session)". No blocker, no to-do for a person.'}
        >
          A session's work
        </button>
        <button
          type="button"
          data-testid="blocker-kind-external"
          style={chipStyle}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void flag({ kind: 'external', reason: text })}
          title="Waiting on a party outside (vendor, client): the blocker stays and the owner is asked again in 7 days."
        >
          External
        </button>
        <button
          type="button"
          data-testid="blocker-kind-waits-on"
          style={chipStyle}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (setStep(null), setPicking((p) => !p))}
          title="Waiting on another ticket: a dependency on it, no blocker — it clears itself when that ticket is done."
        >
          Waits on a ticket…
        </button>
      </div>
      {step && (
        <div data-testid="blocker-kind-step" style={{ marginTop: 6 }}>
          <StepFields value={step} onChange={setStep} />
          <button
            type="button"
            data-testid="blocker-kind-step-save"
            style={chipStyle}
            disabled={busy}
            onClick={() => void flag({ kind: 'person-step', reason: step.step.trim() || text, ...(step.doneMeans.trim() ? { doneMeans: step.doneMeans.trim() } : {}) })}
          >
            Put it on Your steps
          </button>
          <div style={noteStyle}>“Done means” may stay empty: the AI drafts it.</div>
        </div>
      )}
      {picking && (
        <select
          data-testid="blocker-kind-waits-on-target"
          defaultValue=""
          disabled={busy}
          onKeyDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            if (e.target.value) void flag({ kind: 'waits-on', reason: text, waitsOn: e.target.value });
          }}
          style={{ marginTop: 6, width: '100%', fontSize: 12 }}
        >
          <option value="">Pick the ticket it waits on…</option>
          {candidates.map((n) => (
            <option key={n.id} value={n.id}>
              {n.text}
            </option>
          ))}
        </select>
      )}
      <div style={noteStyle}>Left without a choice, it is sorted in an hour: a wait on a ticket it names, work for a session if only the access is missing, a question to the map owner if it asks one, else a step for a person.</div>
      {hold}
    </div>
  );
}
