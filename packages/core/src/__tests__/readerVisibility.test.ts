import { describe, expect, it } from 'vitest';
import { readerHiddenPathReason, readerHiddenReason } from '../readerVisibility.js';

describe('readerHiddenPathReason', () => {
  it('hides files under operations folders, at any depth and any case', () => {
    expect(readerHiddenPathReason('deploy/README.md')).toMatch(/deploy\//);
    expect(readerHiddenPathReason('apps/api/Infra/notes.md')).toMatch(/Infra\//);
    expect(readerHiddenPathReason('terraform/main.tf')).not.toBeNull();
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
    expect(readerHiddenPathReason('docs/secrets-management.md')).toBeNull();
    expect(readerHiddenPathReason('.env.example')).toBeNull();
    expect(readerHiddenPathReason('packages/server/src/services/opsBoard.ts')).toBeNull();
  });
});

describe('readerHiddenReason', () => {
  it('judges the path alone when the text is not read', () => {
    expect(readerHiddenReason('README.md', null)).toBeNull();
    expect(readerHiddenReason('deploy/README.md', null)).not.toBeNull();
  });

  it('hides text holding a secret or an internal host', () => {
    expect(readerHiddenReason('docs/setup.md', 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123 to log in')).toMatch(/GitHub token/);
    expect(readerHiddenReason('docs/hosting.md', 'The API runs on 10.0.20.167 behind Caddy.')).toMatch(/private IP/);
    expect(readerHiddenReason('docs/hosting.md', 'ssh into db1.corp first')).toMatch(/internal host/);
  });

  it('keeps text with placeholders and ordinary prose', () => {
    expect(readerHiddenReason('docs/setup.md', 'Set API_KEY=<your key> in .env')).toBeNull();
    expect(readerHiddenReason('README.md', '# MindBlown\n\nA mindmap-based project management tool.')).toBeNull();
  });
});
