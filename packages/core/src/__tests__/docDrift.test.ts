import { describe, it, expect } from 'vitest';
import { docDriftTicketBrief, docDriftTicketTitle } from '../docDrift.js';

describe('docDriftTicketTitle', () => {
  it("is 'Docs: <path> <summary>', with or without the path repeated by the model", () => {
    const s = 'describes Clerk and Stripe; the code uses Keycloak and has no card payments.';
    expect(docDriftTicketTitle('README.md', s, 2)).toBe('Docs: README.md describes Clerk and Stripe; the code uses Keycloak and has no card payments');
    expect(docDriftTicketTitle('README.md', `README.md ${s}`, 2)).toBe('Docs: README.md describes Clerk and Stripe; the code uses Keycloak and has no card payments');
  });

  it('falls back to a count without a summary, and stays short', () => {
    expect(docDriftTicketTitle('docs/setup.md', null, 1)).toBe('Docs: docs/setup.md is out of date with the code (1 contradiction)');
    expect(docDriftTicketTitle('README.md', 'x'.repeat(400), 1).length).toBeLessThanOrEqual(160);
  });
});

describe('docDriftTicketBrief', () => {
  it('lists each contradiction with its evidence and says when it is done', () => {
    const brief = docDriftTicketBrief(
      'README.md',
      [{ claim: 'Sign-in uses Clerk', actual: 'Keycloak', evidence: [{ path: 'src/auth.ts', line: 12, detail: 'Keycloak client' }, { path: 'package.json', line: null, detail: 'no @clerk' }] }],
      { repo: 'o/navy', branch: 'main', pageUrl: 'https://mind.example/?map=m1&view=wiki&page=README.md' },
    );
    expect(brief).toContain('`README.md` in o/navy (branch main) contradicts the code');
    expect(brief).toContain('1. The doc says: Sign-in uses Clerk');
    expect(brief).toContain('   The code: Keycloak');
    expect(brief).toContain('   - `src/auth.ts:12` — Keycloak client');
    expect(brief).toContain('   - `package.json` — no @clerk');
    expect(brief).toContain('Done when: `README.md` describes what the code does');
    expect(brief).toContain('Wiki page: https://mind.example/?map=m1&view=wiki&page=README.md');
    expect(brief).not.toContain('github.com');
  });
});
