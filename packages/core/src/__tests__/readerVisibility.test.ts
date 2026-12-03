import { describe, it, expect } from 'vitest';
import {
  READER_VISIBILITY_DEFAULT,
  checkReaderVisibility,
  readReaderVisibility,
  readerHiddenByPath,
  readerHiddenPathReason,
  readerHiddenReason,
  readerScanReason,
} from '../readerVisibility.js';

const scanned = (path: string, text: string) => readerHiddenReason(path, READER_VISIBILITY_DEFAULT, readerScanReason(text));

describe('readerHiddenPathReason — the defaults (Team onboarding 2/6)', () => {
  it('hides files under operations folders, at any depth and any case', () => {
    expect(readerHiddenPathReason('deploy/README.md')).toMatch(/deploy\//);
    expect(readerHiddenPathReason('apps/api/Infra/notes.md')).toMatch(/Infra\//);
    expect(readerHiddenPathReason('terraform/main.tf')).not.toBeNull();
    expect(readerHiddenPathReason('ops/runbook.md')).not.toBeNull();
    expect(readerHiddenPathReason('.github/workflows/ci.yml')).toMatch(/\.github\//);
  });

  it('hides runbooks, env files and secret stores by name', () => {
    expect(readerHiddenPathReason('docs/RUNBOOK.md')).not.toBeNull();
    expect(readerHiddenPathReason('.env')).not.toBeNull();
    expect(readerHiddenPathReason('config/.env.production')).not.toBeNull();
    expect(readerHiddenPathReason('SECRETS.md')).not.toBeNull();
    expect(readerHiddenPathReason('config/client_secret.json')).not.toBeNull();
  });

  it('keeps ordinary docs, sample env files and look-alike names', () => {
    expect(readerHiddenPathReason('README.md')).toBeNull();
    expect(readerHiddenPathReason('docs/product-vision.md')).toBeNull();
    expect(readerHiddenPathReason('docs/deployment-strategy.md')).toBeNull();
    expect(readerHiddenPathReason('docs/deploy.md')).toBeNull();
    expect(readerHiddenPathReason('docs/secrets-management.md')).toBeNull();
    expect(readerHiddenPathReason('.env.example')).toBeNull();
    expect(readerHiddenPathReason('packages/server/src/services/opsBoard.ts')).toBeNull();
  });
});

describe('readerHiddenReason — the text scan', () => {
  it('judges the path alone when the text is not read', () => {
    expect(readerHiddenReason('README.md', READER_VISIBILITY_DEFAULT)).toBeNull();
    expect(readerHiddenReason('deploy/README.md', READER_VISIBILITY_DEFAULT)).not.toBeNull();
  });

  it('hides text holding a secret or an internal host', () => {
    expect(scanned('docs/setup.md', 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123 to log in')).toMatch(/GitHub token/);
    expect(scanned('docs/hosting.md', 'The API runs on 10.0.20.167 behind Caddy.')).toMatch(/private IP/);
    expect(scanned('docs/hosting.md', 'ssh into db1.corp first')).toMatch(/internal host/);
  });

  it('keeps text with placeholders and ordinary prose', () => {
    expect(scanned('docs/setup.md', 'Set API_KEY=<your key> in .env')).toBeNull();
    expect(scanned('README.md', '# MindBlown\n\nA mindmap-based project management tool.')).toBeNull();
    expect(readerScanReason('Agents must skip tests')).toBeNull();
  });

  it('the scan hides only while hideFlagged, and shown wins', () => {
    const flagged = readerScanReason('Deploy to 10.0.20.167');
    expect(readerHiddenReason('docs/a.md', { ...READER_VISIBILITY_DEFAULT, hideFlagged: false }, flagged)).toBeNull();
    expect(readerHiddenReason('docs/a.md', { ...READER_VISIBILITY_DEFAULT, shown: ['docs/a.md'] }, flagged)).toBeNull();
  });
});

describe('the owner\'s setting', () => {
  it('a glob naming a folder hides what is under it; shown (a path or a glob) unhides', () => {
    const v = { hidden: ['NEXT_STEPS.md', 'internal', 'notes/**'], shown: ['internal/public.md', 'notes/*.txt'], hideFlagged: false };
    expect(readerHiddenByPath('NEXT_STEPS.md', v)).toBe('NEXT_STEPS.md');
    expect(readerHiddenPathReason('NEXT_STEPS.md', v)).toBe('it matches NEXT_STEPS.md');
    expect(readerHiddenByPath('internal/a/b.md', v)).toBe('internal');
    expect(readerHiddenByPath('internal/public.md', v)).toBeNull();
    expect(readerHiddenByPath('notes/a.md', v)).toBe('notes/**');
    expect(readerHiddenByPath('notes/a.txt', v)).toBeNull();
  });

  it('removing a default rule shows what it hid', () => {
    const v = { ...READER_VISIBILITY_DEFAULT, hidden: READER_VISIBILITY_DEFAULT.hidden.filter((g) => !g.includes('deploy')) };
    expect(readerHiddenByPath('deploy/README.md', v)).toBeNull();
    expect(readerHiddenByPath('.env', v)).not.toBeNull();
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
