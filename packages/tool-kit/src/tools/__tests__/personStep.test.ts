/**
 * A ticket an agent tags for a person says what to do and when it is done:
 * create_node, update_node and their bulk forms.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ToolBackend } from '../../backend.js';
import { bulkCreateNodesTool, bulkUpdateNodesTool } from '../bulk.js';
import { createNodeTool, updateNodeTool } from '../node.js';

const LINES = '**Next step (a person): Open the app**\n\n**Done means: It opens**';
const STEP = { nextStep: 'Open the app', doneMeans: 'It opens' };

function setup(node: Record<string, unknown> = {}) {
  let n = 0;
  const createNode = vi.fn(async (..._a: unknown[]) => ({ id: `new-${++n}` }));
  const updateNode = vi.fn(async (..._a: unknown[]) => ({ id: 'a' }));
  const getNode = vi.fn(async () => ({ id: 'a', tags: [], childrenIds: [], description: null, ...node }));
  const backend = { createNode, updateNode, getNode } as unknown as ToolBackend;
  return {
    createNode,
    updateNode,
    getNode,
    create: (f: object) => createNodeTool.handler(backend, { mapId: 'm', parentId: 'p', text: 'Test live: login', ...f } as never),
    update: (f: object) => updateNodeTool.handler(backend, { mapId: 'm', nodeId: 'a', ...f } as never),
    bulkCreate: (nodes: object[]) => bulkCreateNodesTool.handler(backend, { mapId: 'm', nodes } as never),
    bulkUpdate: (updates: object[]) => bulkUpdateNodesTool.handler(backend, { mapId: 'm', updates } as never),
  };
}

describe('create_node', () => {
  it('needs-human without a step is refused: what is missing, and an example', async () => {
    const t = setup();
    await expect(t.create({ tags: ['needs-human'] })).rejects.toThrow(/"needs-human".*lacks nextStep.*and doneMeans.*e\.g\. nextStep:/);
    await expect(t.create({ tags: ['needs-dan'], nextStep: 'Open the app' })).rejects.toThrow(/lacks doneMeans/);
    await expect(t.create({ tags: ['Needs-Human'], doneMeans: 'It opens' })).rejects.toThrow(/lacks nextStep/);
    expect(t.createNode).not.toHaveBeenCalled();
  });

  it('with both fields: the lines on top of the description, the fields themselves not sent', async () => {
    const t = setup();
    await t.create({ tags: ['needs-human'], description: 'Built in #7.', ...STEP });
    expect(t.createNode).toHaveBeenCalledWith('m', 'p', 'Test live: login', { tags: ['needs-human'], description: `${LINES}\n\nBuilt in #7.` });
  });

  it('the lines written in the description count', async () => {
    const t = setup();
    await t.create({ tags: ['needs-human'], description: `${LINES}\n\nMore.` });
    expect(t.createNode).toHaveBeenCalledTimes(1);
  });

  it('other tags ask for nothing; a step that is only its label is no step', async () => {
    const t = setup();
    await t.create({ tags: ['ui', 'needs-brief'] });
    expect(t.createNode).toHaveBeenCalledWith('m', 'p', 'Test live: login', { tags: ['ui', 'needs-brief'] });
    await expect(t.create({ tags: ['needs-human'], nextStep: 'Next step: ', doneMeans: 'x' })).rejects.toThrow(/nextStep must be/);
  });
});

describe('update_node', () => {
  it('adding the tag (append or replace) needs the lines; the ticket may have them already', async () => {
    const t = setup({ description: 'Built.' });
    await expect(t.update({ tagsAppend: ['needs-human'] })).rejects.toThrow(/lacks nextStep/);
    await expect(t.update({ tags: ['needs-dan'] })).rejects.toThrow(/lacks nextStep/);
    expect(t.updateNode).not.toHaveBeenCalled();
    await t.update({ tagsAppend: ['needs-human'], ...STEP });
    expect(t.updateNode).toHaveBeenCalledWith('m', 'a', { tagsAppend: ['needs-human'], description: `${LINES}\n\nBuilt.` });

    const has = setup({ description: LINES });
    await has.update({ tagsAppend: ['needs-human'] });
    expect(has.updateNode).toHaveBeenCalledWith('m', 'a', { tagsAppend: ['needs-human'] });
    // The same call takes them away.
    await expect(has.update({ tagsAppend: ['needs-human'], description: 'New text' })).rejects.toThrow(/lacks nextStep/);
  });

  it('a ticket that carries the tag, and a parent, are not refused', async () => {
    const carries = setup({ tags: ['needs-human'] });
    await carries.update({ tags: ['needs-human', 'ui'] });
    await carries.update({ tagsAppend: ['Needs-Human'], priority: 'P1' });
    expect(carries.updateNode).toHaveBeenCalledTimes(2);
    const parent = setup({ childrenIds: ['c'] });
    await parent.update({ tagsAppend: ['needs-human'] });
    expect(parent.updateNode).toHaveBeenCalledTimes(1);
  });

  it('an edit that touches neither tags nor step does not read the ticket', async () => {
    const t = setup();
    await t.update({ status: 'done', tagsRemove: ['needs-human'] });
    expect(t.getNode).not.toHaveBeenCalled();
  });

  it('one line alone replaces only that line, and rich text stays rich text', async () => {
    const t = setup({ tags: ['needs-human'], description: `${LINES}\n\nBody.` });
    await t.update({ doneMeans: 'It opens twice' });
    expect(t.updateNode).toHaveBeenCalledWith('m', 'a', { description: '**Next step (a person): Open the app**\n\n**Done means: It opens twice**\n\nBody.' });
    const rich = setup({ description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] } });
    await rich.update({ tagsAppend: ['needs-human'], ...STEP });
    const sent = rich.updateNode.mock.calls[0][2] as { description: { type: string; content: unknown[] } };
    expect(sent.description.type).toBe('doc');
    expect(sent.description.content).toHaveLength(3);
  });
});

describe('the bulk tools', () => {
  it('bulk_create_nodes: refuses only the item without a step; a parent of the batch is no to-do', async () => {
    const t = setup();
    const out = await t.bulkCreate([
      { tempId: 'epic', parentId: 'p', text: 'Epic', tags: ['needs-human'] },
      { parentId: 'epic', text: 'No step', tags: ['needs-human'] },
      { parentId: 'epic', text: 'With step', tags: ['needs-human'], ...STEP },
    ]);
    expect(out).toContain('2/3 created');
    expect(out).toMatch(/"No step" FAILED — Refused.*lacks nextStep/);
    expect(t.createNode).toHaveBeenLastCalledWith('m', 'new-1', 'With step', { tags: ['needs-human'], description: LINES });
  });

  it('bulk_create_nodes: the schema keeps tags, description and the two fields', () => {
    const node = { parentId: 'p', text: 'x', tags: ['needs-human'], description: 'd', ...STEP };
    expect(bulkCreateNodesTool.schema.nodes.parse([node])).toEqual([node]);
  });

  it('bulk_update_nodes: both shapes', async () => {
    const t = setup();
    const out = await t.bulkUpdate([
      { nodeId: 'a', tagsAppend: ['needs-human'] },
      { nodeId: 'b', fields: { tagsAppend: ['needs-human'], ...STEP } },
      { nodeId: 'c', nextStep: 7 },
    ]);
    expect(out).toMatch(/a: FAILED — Refused/);
    expect(out).toContain('b: updated tagsAppend, description');
    expect(out).toMatch(/c: FAILED — nextStep must be/);
    expect(t.updateNode).toHaveBeenCalledTimes(1);
  });
});
