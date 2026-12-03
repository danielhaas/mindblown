import { describe, it, expect } from 'vitest';
import {
  READER_VISIBILITY_DEFAULT,
  checkReaderVisibility,
  readReaderVisibility,
  readerHiddenByPath,
  readerHiddenPathReason,
  readerHiddenReason,
  readerScanReason,
  hiddenProbePath,
  pathsNamedIn,
  readerHiddenEntries,
  readerOnlySourcesRule,
} from '../readerVisibility.js';
import { docChangeMergeDecision } from '../askDocs.js';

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

describe('what AI doc and tour writers may cite', () => {
  it('pathsNamedIn: back-ticks, links (relative, anchored, forge URLs), bare paths, a folder with its slash', () => {
    const text = [
      'A release runs `deploy/ship.sh` (see [the notes](../deploy/README.md#rollback)).',
      'CI is in .github/workflows/ci.yml, line [12](https://github.com/o/r/blob/main/.github/workflows/ci.yml#L12).',
      'Agents: [settings](./.claude/settings.json), the [folder](../.claude/).',
      'The server is `src/server.ts:40`. An outside link: [docs](https://example.com/guide).',
      'Sources: [`src/app.ts`](../src/app.ts)',
    ].join('\n');
    const named = pathsNamedIn(text);
    expect(named).toEqual(
      expect.arrayContaining(['deploy/ship.sh', 'deploy/README.md', '.github/workflows/ci.yml', '.claude/settings.json', '.claude/', 'src/server.ts', 'src/app.ts']),
    );
    expect(named.some((p) => p.includes('example.com'))).toBe(false);
  });

  it('a folder is checked by a file in it; the brief lists a hidden folder once and the rules', () => {
    expect(readerHiddenByPath(hiddenProbePath('deploy/'), READER_VISIBILITY_DEFAULT)).not.toBeNull();
    expect(readerHiddenByPath(hiddenProbePath('src/'), READER_VISIBILITY_DEFAULT)).toBeNull();
    const hidden = readerHiddenEntries(['deploy/ship.sh', 'deploy/README.md', '.github/workflows/ci.yml', 'src/app.ts', '.env', '.env.example'], READER_VISIBILITY_DEFAULT);
    expect(hidden).toEqual({ entries: ['.env', '.github/', 'deploy/'], more: 0 });
    const rule = readerOnlySourcesRule(hidden, READER_VISIBILITY_DEFAULT).join('\n');
    expect(rule).toContain('Only from files readers may see');
    expect(rule).toContain('  - `deploy/`');
    expect(rule).toContain('secret or an internal host');
    // The owner shows deploy/: it is no longer listed.
    const shown = { ...READER_VISIBILITY_DEFAULT, shown: [...READER_VISIBILITY_DEFAULT.shown, 'deploy/**'] };
    expect(readerHiddenEntries(['deploy/ship.sh'], shown).entries).toEqual([]);
  });

  it('docChangeMergeDecision: a text citing a hidden path waits, with the path', () => {
    const base = { files: [{ path: 'docs/ci.md', additions: 5, deletions: 0 }], check: { verdict: 'pass' as const, reasons: [] }, scan: [], usedToday: 0 };
    expect(docChangeMergeDecision(base)).toEqual({ merge: true, reasons: [] });
    expect(docChangeMergeDecision({ ...base, hiddenCited: ['deploy/ship.sh', '.claude/'] })).toEqual({
      merge: false,
      reasons: ['cites a file hidden from readers: deploy/ship.sh', 'cites a file hidden from readers: .claude/'],
    });
  });
});
