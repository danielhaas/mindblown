// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { AskCheck } from '@mindblown/core';
import { AskCheckNote } from '../AskCheckNote.js';

const check: AskCheck = { verdict: 'recommend', recommendation: 'CSV', reason: 'The importer only reads CSV.', evidence: ['importer.ts: CSV only'], checkedAt: '2026-12-25T10:00:00Z', checkedBy: 'check pass', stale: null };
afterEach(cleanup);

describe('AskCheckNote', () => {
  it('shows the recommendation, reason, evidence and who checked', () => {
    render(<AskCheckNote check={check} />);
    const text = screen.getByTestId('ask-check').textContent!;
    for (const t of ['Recommendation: CSV', check.reason, 'importer.ts: CSV only', 'by check pass']) expect(text).toContain(t);
    expect(text).not.toContain('stale');
  });

  it('moot reads "Probably obsolete"; stale says why', () => {
    render(<AskCheckNote check={{ ...check, verdict: 'moot', recommendation: null, stale: 'changed' }} />);
    const text = screen.getByTestId('ask-check').textContent!;
    expect(text).toContain('Probably obsolete: The importer only reads CSV.');
    expect(text).toContain('stale: the question or its ticket changed since');
  });
});
