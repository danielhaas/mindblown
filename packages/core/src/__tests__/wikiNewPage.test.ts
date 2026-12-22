import { describe, expect, it } from 'vitest';
import { docPathForTitle, findDocPath, newDocPathProblem, suggestDocPath } from '../wiki.js';

describe('a new wiki page: where it is saved', () => {
  it('title → docs/<slug>.md, umlauts spelled out (composed or not), other accents dropped', () => {
    expect(docPathForTitle('Our servers')).toBe('docs/our-servers.md');
    expect(docPathForTitle('  Server-Übersicht: Größe & Öl!  ')).toBe('docs/server-uebersicht-groesse-oel.md');
    expect(docPathForTitle('U\u0308bersicht')).toBe('docs/uebersicht.md');
    expect(docPathForTitle('Café à Genève')).toBe('docs/cafe-a-geneve.md');
    expect(docPathForTitle('../../etc/passwd')).toBe('docs/etc-passwd.md');
    expect(docPathForTitle('日本語')).toBe('docs/page.md');
    expect(docPathForTitle('x'.repeat(200))).toBe(`docs/${'x'.repeat(60)}.md`);
  });

  it('a taken name is numbered, whatever its case; the showcase draft path is never suggested', () => {
    expect(suggestDocPath('Servers', [])).toBe('docs/servers.md');
    expect(suggestDocPath('Servers', ['docs/Servers.MD'])).toBe('docs/servers-2.md');
    expect(suggestDocPath('Servers', ['docs/servers.md', 'docs/servers-2.md'])).toBe('docs/servers-3.md');
    expect(suggestDocPath('Showcase draft', [])).toBe('docs/showcase-draft-2.md');
  });

  it('findDocPath gives the path as the repo spells it', () => {
    expect(findDocPath(['docs/API.md'], 'Docs/api.md')).toBe('docs/API.md');
    expect(findDocPath(['docs/API.md'], 'docs/apis.md')).toBeNull();
  });

  it('accepts markdown inside the repo only', () => {
    for (const ok of ['docs/servers.md', 'NOTES.markdown', 'docs/a b/Ü.md', 'docs/v1.2.md']) expect(newDocPathProblem(ok), ok).toBeNull();
    for (const bad of ['', 'docs/a.txt', 'docs/a', '/docs/a.md', '../a.md', 'docs/../a.md', './a.md', 'docs//a.md', 'docs/.../a.md', 'docs/.md', '.md', 'docs/ .md', 'docs/ a.md', 'docs\\a.md', 'docs/a\n.md', 'docs/a.md/'])
      expect(newDocPathProblem(bad), JSON.stringify(bad)).toBeTruthy();
  });
});
