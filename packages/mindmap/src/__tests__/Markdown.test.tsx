// @vitest-environment jsdom
/**
 * The shared markdown renderer's Mermaid rules: a ```mermaid block becomes
 * a diagram, other code blocks stay code; the library loads only once a
 * diagram is on screen; a diagram that does not parse shows its source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

vi.mock('../mermaid.js', () => ({ renderMermaid: vi.fn() }));

import { renderMermaid } from '../mermaid.js';
import { Markdown, mermaidSource } from '../Markdown.js';

const render$ = vi.mocked(renderMermaid);
const DIAGRAM = 'graph TD\n  A --> B';
const DOC = `# Title\n\n\`\`\`mermaid\n${DIAGRAM}\n\`\`\`\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n`;

/** An IntersectionObserver the test triggers by hand. */
let observers: { cb: IntersectionObserverCallback; els: Element[] }[] = [];
class FakeObserver {
  constructor(private cb: IntersectionObserverCallback) {
    observers.push({ cb, els: this.els });
  }
  els: Element[] = [];
  observe(el: Element) {
    this.els.push(el);
  }
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}
function scrollIntoView() {
  act(() => {
    for (const o of observers) o.cb(o.els.map((target) => ({ isIntersecting: true, target })) as never, {} as never);
  });
}

beforeEach(() => {
  observers = [];
  render$.mockReset();
  vi.stubGlobal('IntersectionObserver', FakeObserver);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('mermaidSource', () => {
  const code = (className: unknown, text: string) => ({
    type: 'element',
    tagName: 'pre',
    children: [{ type: 'element', tagName: 'code', properties: { className }, children: [{ type: 'text', value: text }] }],
  });

  it('is the text of a language-mermaid code block, without the trailing newline', () => {
    expect(mermaidSource(code(['language-mermaid'], 'graph TD\n'))).toBe('graph TD');
  });

  it('is null for any other block', () => {
    expect(mermaidSource(code(['language-ts'], 'x'))).toBeNull();
    expect(mermaidSource(code(undefined, 'x'))).toBeNull();
    expect(mermaidSource(undefined)).toBeNull();
  });
});

describe('Markdown', () => {
  it('draws a mermaid block once it is on screen, and leaves other code blocks as code', async () => {
    render$.mockResolvedValue('<svg data-testid="diagram"></svg>');
    const { container } = render(<Markdown>{DOC}</Markdown>);
    expect(screen.getByRole('heading', { name: 'Title' })).toBeTruthy();
    expect(container.querySelector('code.language-ts')?.textContent).toContain('const x = 1;');
    // Not on screen yet: the source shows, the library is not even asked for.
    expect(container.querySelector('code.language-mermaid')?.textContent).toBe(DIAGRAM);
    expect(render$).not.toHaveBeenCalled();

    scrollIntoView();
    await waitFor(() => expect(screen.getByTestId('diagram')).toBeTruthy());
    expect(render$).toHaveBeenCalledWith(DIAGRAM);
    expect(container.querySelector('code.language-mermaid')).toBeNull();
    // The plain code block is untouched.
    expect(container.querySelector('code.language-ts')).toBeTruthy();
  });

  it('a page without a diagram never loads Mermaid', () => {
    render(<Markdown>{'Just text.\n\n```js\nlet a;\n```'}</Markdown>);
    scrollIntoView();
    expect(render$).not.toHaveBeenCalled();
  });

  it('a diagram that does not parse shows its source and a note, not an error', async () => {
    render$.mockRejectedValue(new Error('Parse error on line 1'));
    const { container } = render(<Markdown>{'```mermaid\nnot a diagram\n```'}</Markdown>);
    scrollIntoView();
    await waitFor(() => expect(screen.getByText(/could not be drawn/)).toBeTruthy());
    expect(container.querySelector('code.language-mermaid')?.textContent).toBe('not a diagram');
    expect(container.textContent).not.toContain('Parse error');
  });

  it('without IntersectionObserver the diagram is drawn at once', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    render$.mockResolvedValue('<svg data-testid="diagram"></svg>');
    render(<Markdown>{'```mermaid\ngraph LR\n```'}</Markdown>);
    await waitFor(() => expect(screen.getByTestId('diagram')).toBeTruthy());
  });

  it('keeps a caller’s element overrides alongside the diagram renderer', async () => {
    render$.mockResolvedValue('<svg data-testid="diagram"></svg>');
    const components = { a: ({ children }: { children?: React.ReactNode }) => <b data-testid="link">{children}</b> };
    render(<Markdown components={components}>{'[x](y.md)\n\n```mermaid\ngraph LR\n```'}</Markdown>);
    expect(screen.getByTestId('link').textContent).toBe('x');
    scrollIntoView();
    await waitFor(() => expect(screen.getByTestId('diagram')).toBeTruthy());
  });
});
