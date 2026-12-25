/**
 * What a check of an open question found (Questions 3, core askCheck.ts): a
 * recommendation, or "Probably obsolete", with the reason, the evidence and
 * when it was checked. A suggestion — nothing here answers the question.
 */
import { askCheckStaleText, mootText, type AskCheck } from '@mindblown/core';

export function AskCheckNote({ check: c }: { check: AskCheck }) {
  const moot = c.verdict === 'moot';
  const color = c.stale ? '#64748b' : moot ? '#92400e' : '#065f46';
  const at = new Date(c.checkedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div
      data-testid="ask-check"
      title="A suggestion: it never answers or closes the question."
      style={{ marginTop: 6, fontSize: 12, lineHeight: 1.5, color, background: c.stale ? '#f1f5f9' : moot ? '#fef3c7' : '#ecfdf5', borderRadius: 4, padding: '4px 8px' }}
    >
      {moot ? (
        <div>{mootText(c)}</div>
      ) : (
        <>
          <div>
            Recommendation: <b>{c.recommendation}</b>
          </div>
          <div>{c.reason}</div>
        </>
      )}
      {c.evidence.length > 0 && (
        <ul style={{ margin: '2px 0', paddingLeft: 18 }}>
          {c.evidence.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      <div style={{ color: '#64748b' }}>
        Checked {at} by {c.checkedBy}
        {c.stale && <b> · stale: {askCheckStaleText(c.stale)}</b>}
      </div>
    </div>
  );
}
