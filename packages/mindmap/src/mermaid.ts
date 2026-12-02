/**
 * Mermaid, loaded on first use: the library is large, and most screens
 * never show a diagram. `import()` puts it in its own chunk; the first
 * diagram that scrolls into view (Markdown.tsx) fetches it, later ones
 * reuse it.
 */
import type { Mermaid } from 'mermaid';

let loading: Promise<Mermaid> | null = null;

export function loadMermaid(): Promise<Mermaid> {
  if (!loading) {
    const p = import('mermaid').then(({ default: mermaid }) => {
      // strict: the diagram's labels are text, never HTML or click handlers.
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral' });
      return mermaid;
    });
    // A failed chunk load (offline) is tried again by the next diagram.
    p.catch(() => {
      if (loading === p) loading = null;
    });
    loading = p;
  }
  return loading;
}

let seq = 0;

/**
 * The diagram as SVG markup. Rejects when the source does not parse —
 * checked first, so a bad diagram never leaves Mermaid's error graphic
 * in the page.
 */
export async function renderMermaid(source: string): Promise<string> {
  const mermaid = await loadMermaid();
  await mermaid.parse(source);
  const { svg } = await mermaid.render(`mb-mermaid-${++seq}`, source);
  return svg;
}
