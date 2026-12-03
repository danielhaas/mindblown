import { describe, it, expect } from 'vitest';
import {
  READER_VISIBILITY_DEFAULT,
  checkReaderVisibility,
  readReaderVisibility,
  readerHiddenByPath,
  readerHiddenReason,
  readerScanReason,
} from '../readerVisibility.js';

describe('reader visibility', () => {
  const vis = READER_VISIBILITY_DEFAULT;

  it('the defaults hide the internal folders and secret-named files, nothing else', () => {
    expect(readerHiddenByPath('deploy/README.md', vis)).toBe('deploy/**');
    expect(readerHiddenByPath('ops/runbook.md', vis)).toBe('ops/**');
    expect(readerHiddenByPath('infra/main.tf', vis)).toBe('infra/**');
    expect(readerHiddenByPath('.github/workflows/ci.yml', vis)).toBe('.github/**');
    expect(readerHiddenByPath('docs/secrets.md', vis)).toBe('**/secrets*');
    expect(readerHiddenByPath('.env', vis)).toBe('**/*.env*');
    expect(readerHiddenByPath('server/.env.production', vis)).toBe('**/*.env*');
    expect(readerHiddenByPath('README.md', vis)).toBeNull();
    expect(readerHiddenByPath('docs/deploy.md', vis)).toBeNull();
    expect(readerHiddenByPath('src/deploy/x.ts', vis)).toBeNull();
  });

  it('a glob naming a folder hides what is under it; shown wins', () => {
    const v = { hidden: ['NEXT_STEPS.md', 'internal'], shown: ['internal/public.md'], hideFlagged: false };
    expect(readerHiddenByPath('NEXT_STEPS.md', v)).toBe('NEXT_STEPS.md');
    expect(readerHiddenByPath('internal/a/b.md', v)).toBe('internal');
    expect(readerHiddenByPath('internal/public.md', v)).toBeNull();
  });

  it('the scan hides a doc that holds a secret or an internal host, only while hideFlagged', () => {
    const flagged = readerScanReason('Deploy to 10.0.20.167 with key ghp_abcdefghijklmnopqrstuvwx');
    expect(flagged).toMatch(/GitHub token|private IP/);
    expect(readerScanReason('Agents must skip tests')).toBeNull();
    expect(readerScanReason('# Hello\nNothing to see.')).toBeNull();
    expect(readerHiddenReason('docs/a.md', vis, flagged)).toBe(flagged);
    expect(readerHiddenReason('docs/a.md', { ...vis, hideFlagged: false }, flagged)).toBeNull();
    expect(readerHiddenReason('docs/a.md', { ...vis, shown: ['docs/a.md'] }, flagged)).toBeNull();
    expect(readerHiddenReason('deploy/README.md', vis)).toBe('matches deploy/**');
  });

  it('validates the setting; unset or unreadable reads as the defaults', () => {
    expect(checkReaderVisibility(null)).toEqual({ value: null });
    expect(checkReaderVisibility({ hidden: ['/deploy/', 'deploy'], shown: [] })).toEqual({ value: { hidden: ['deploy'], shown: [], hideFlagged: true } });
    expect(checkReaderVisibility({ hidden: 'deploy' })).toHaveProperty('error');
    expect(checkReaderVisibility({ other: 1 })).toHaveProperty('error');
    expect(checkReaderVisibility({ hideFlagged: 'yes' })).toHaveProperty('error');
    expect(readReaderVisibility(null)).toBe(READER_VISIBILITY_DEFAULT);
    expect(readReaderVisibility({ hidden: 5 })).toBe(READER_VISIBILITY_DEFAULT);
    expect(readReaderVisibility({ hidden: [], shown: [], hideFlagged: false })).toEqual({ hidden: [], shown: [], hideFlagged: false });
  });
});
