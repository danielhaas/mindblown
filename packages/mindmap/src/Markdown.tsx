/**
 * The shared markdown renderer (Docs tab, Showcase tab): GitHub-flavoured
 * markdown, and a ```mermaid block drawn as a diagram. Raw HTML stays
 * unrendered, except `<img>`: drawn as the picture (htmlImagesToMarkdown).
 *
 * Mermaid rules:
 *   - the library loads only when a diagram block is on screen (or about
 *     to be), never for a page without one (mermaid.ts);
 *   - until it is drawn — and for good when it does not parse — the block
 *     shows its source as a code block, never an error page.
 *
 * Callers style the output with `MARKDOWN_CSS` on a `.mb-md` container.
 */
import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import ReactMarkdown, { type Components, type ExtraProps, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { htmlImagesToMarkdown } from '@mindblown/core';
import { renderMermaid } from './mermaid.js';

const DEFAULT_PLUGINS: Options['remarkPlugins'] = [remarkGfm];

export function Markdown({
  children,
  components,
  remarkPlugins = DEFAULT_PLUGINS,
}: {
  children: string;
  /** Overrides for single elements (Docs: links and images). Keep the object stable. */
  components?: Components;
  /** Defaults to GFM; a caller that passes its own includes remark-gfm itself. */
  remarkPlugins?: Options['remarkPlugins'];
}) {
  const merged = useMemo<Components>(() => ({ pre: MarkdownPre, ...components }), [components]);
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={merged}>
      {/* Raw HTML is not rendered: a page's <img> tags become pictures, not text (feature tours). */}
      {htmlImagesToMarkdown(children)}
    </ReactMarkdown>
  );
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

function hastText(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return node.children?.map(hastText).join('') ?? '';
}

/** The diagram source of a `<pre><code class="language-mermaid">` block, or null for any other block. */
export function mermaidSource(pre: HastNode | undefined): string | null {
  const code = pre?.children?.find((c) => c.type === 'element');
  if (!code || code.tagName !== 'code') return null;
  const cls = code.properties?.className;
  if (!Array.isArray(cls) || !cls.includes('language-mermaid')) return null;
  return hastText(code).replace(/\n$/, '');
}

export function MarkdownPre({ node, children, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const source = mermaidSource(node as HastNode | undefined);
  if (source !== null) return <MermaidBlock source={source} />;
  return <pre {...props}>{children}</pre>;
}

/** Becomes true once the element is near the viewport, and stays true. Without IntersectionObserver: at once. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen || !ref.current) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setSeen(true);
      },
      { rootMargin: '200px' },
    );
    io.observe(ref.current);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

type Drawn = { source: string; svg: string } | { source: string; failed: true };

export function MermaidBlock({ source }: { source: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useSeen(ref);
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  useEffect(() => {
    if (!seen) return;
    let cancelled = false;
    renderMermaid(source).then(
      (svg) => !cancelled && setDrawn({ source, svg }),
      () => !cancelled && setDrawn({ source, failed: true }),
    );
    return () => {
      cancelled = true;
    };
  }, [seen, source]);
  // Only the result for the source on screen counts (an edit re-draws).
  const current = drawn?.source === source ? drawn : null;
  if (current && 'svg' in current) {
    // Mermaid's strict mode sanitises the SVG (DOMPurify).
    return <div ref={ref} className="mb-mermaid" role="img" aria-label="Diagram" dangerouslySetInnerHTML={{ __html: current.svg }} />;
  }
  return (
    <div ref={ref} className="mb-mermaid-source">
      <pre>
        <code className="language-mermaid">{source}</code>
      </pre>
      {current && <div className="mb-mermaid-note">This diagram could not be drawn — its source is shown instead.</div>}
    </div>
  );
}

const INK = '#1e293b';
const HAIRLINE = '#e2e8f0';
const PAPER = '#f8fafc';
const ACCENT = '#4f46e5';

/** Styles for rendered markdown inside a `.mb-md` element. */
export const MARKDOWN_CSS = `
  .mb-md { max-width: 860px; font-size: 14px; line-height: 1.65; color: ${INK}; }
  .mb-md h1 { font-size: 26px; font-weight: 700; margin: 0 0 16px; color: #0f172a; }
  .mb-md h2 { font-size: 20px; font-weight: 700; margin: 32px 0 12px; color: #0f172a; padding-bottom: 6px; border-bottom: 1px solid ${HAIRLINE}; }
  .mb-md h3 { font-size: 16px; font-weight: 600; margin: 24px 0 8px; color: #0f172a; }
  .mb-md h4 { font-size: 14px; font-weight: 600; margin: 20px 0 6px; color: #0f172a; }
  .mb-md p { margin: 0 0 14px; }
  .mb-md ul, .mb-md ol { margin: 0 0 14px; padding-left: 24px; }
  .mb-md li { margin-bottom: 4px; }
  .mb-md a { color: ${ACCENT}; text-decoration: none; }
  .mb-md a:hover { text-decoration: underline; }
  .mb-md code { font-family: Menlo, Monaco, monospace; font-size: 12.5px; background: #f1f5f9; padding: 1px 5px; border-radius: 3px; color: #0f172a; }
  .mb-md pre { background: #0f172a; color: #e2e8f0; padding: 14px 16px; border-radius: 8px; overflow-x: auto; margin: 0 0 16px; }
  .mb-md pre code { background: none; padding: 0; color: inherit; font-size: 12px; }
  .mb-md blockquote { border-left: 3px solid #cbd5e1; margin: 0 0 14px; padding: 2px 14px; color: #475569; }
  .mb-md table { border-collapse: collapse; margin: 0 0 16px; font-size: 13px; display: block; overflow-x: auto; }
  .mb-md th, .mb-md td { border: 1px solid ${HAIRLINE}; padding: 6px 10px; text-align: left; vertical-align: top; }
  .mb-md th { background: ${PAPER}; font-weight: 600; }
  .mb-md hr { border: none; border-top: 1px solid ${HAIRLINE}; margin: 28px 0; }
  .mb-md img { max-width: 100%; }
  .mb-md .mb-mermaid { margin: 0 0 16px; overflow-x: auto; text-align: center; }
  .mb-md .mb-mermaid svg { max-width: 100%; height: auto; }
  .mb-md .mb-mermaid-source { margin: 0 0 16px; }
  .mb-md .mb-mermaid-source pre { margin: 0; }
  .mb-md .mb-mermaid-note { font-size: 12px; color: #64748b; margin-top: 4px; }
`;
