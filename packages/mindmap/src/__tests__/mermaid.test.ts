/**
 * mermaid.ts: the library is imported on first use only, once, and a
 * source that does not parse is refused before it is rendered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lib = vi.hoisted(() => ({
  imported: 0,
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => {
  lib.imported++;
  return { default: { initialize: lib.initialize, parse: lib.parse, render: lib.render } };
});

beforeEach(() => {
  vi.resetModules();
  lib.imported = 0;
  lib.initialize.mockReset();
  lib.parse.mockReset();
  lib.render.mockReset();
});

describe('renderMermaid', () => {
  it('loads Mermaid on the first diagram, once, in strict mode', async () => {
    const { renderMermaid } = await import('../mermaid.js');
    expect(lib.imported).toBe(0);
    lib.parse.mockResolvedValue({});
    lib.render.mockResolvedValue({ svg: '<svg/>' });
    await expect(renderMermaid('graph TD')).resolves.toBe('<svg/>');
    await renderMermaid('graph LR');
    expect(lib.imported).toBe(1);
    expect(lib.initialize).toHaveBeenCalledTimes(1);
    expect(lib.initialize).toHaveBeenCalledWith(expect.objectContaining({ startOnLoad: false, securityLevel: 'strict' }));
    // Each diagram its own id.
    expect(lib.render.mock.calls[0][0]).not.toBe(lib.render.mock.calls[1][0]);
  });

  it('a source that does not parse is refused without rendering', async () => {
    const { renderMermaid } = await import('../mermaid.js');
    lib.parse.mockRejectedValue(new Error('Parse error'));
    await expect(renderMermaid('nope')).rejects.toThrow('Parse error');
    expect(lib.render).not.toHaveBeenCalled();
  });
});
