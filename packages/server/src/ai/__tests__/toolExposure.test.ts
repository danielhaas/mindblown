/**
 * Chat tool exposure by backend + model (#366).
 *
 * The semantic-search tool used to be gated per provider (Anthropic only).
 * It is now gated per model: Claude and large local models get it, small
 * local models (which pick between text and semantic search at random)
 * do not.
 */
import { describe, it, expect, vi } from 'vitest';

const chat = vi.hoisted(() => ({ readRepoFile: vi.fn() }));
vi.mock('../backend.js', () => ({ createChatBackend: vi.fn(() => chat) }));
vi.mock('../embeddings.js', () => ({ semanticSearch: vi.fn(async () => []) }));

import { createChatBackend } from '../backend.js';
import { executeTool, getChatToolSpecs, isSmallLocalModel } from '../tools.js';
import { MI_CHAT_TOOL_NAMES, INTAKE_CHAT_TOOL_NAMES } from '../miTools.js';

const has = (audience: { name: 'ollama' | 'anthropic'; model: string }, tool: string) =>
  getChatToolSpecs(audience).some((s) => s.name === tool);

describe('isSmallLocalModel', () => {
  it('flags sub-30B local models by their size tag', () => {
    for (const model of ['qwen2.5:14b', 'llama3.1:8b', 'mistral:7b-instruct', 'qwen2.5:14b-instruct-q4_K_M', 'gemma2:2b', 'phi3:3.8b']) {
      expect(isSmallLocalModel({ name: 'ollama', model }), model).toBe(true);
    }
  });

  it('does not flag large local models or Claude', () => {
    for (const model of ['qwen2.5:32b', 'llama3.1:70b', 'qwen3:235b', 'deepseek-r1:32b']) {
      expect(isSmallLocalModel({ name: 'ollama', model }), model).toBe(false);
    }
    expect(isSmallLocalModel({ name: 'anthropic', model: 'claude-haiku-4-5' })).toBe(false);
    expect(isSmallLocalModel({ name: 'anthropic', model: 'claude-opus-4-7' })).toBe(false);
  });
});

describe('getChatToolSpecs', () => {
  it('offers semantic_search to Claude and to large local models only', () => {
    expect(has({ name: 'anthropic', model: 'claude-opus-4-7' }, 'semantic_search')).toBe(true);
    expect(has({ name: 'ollama', model: 'qwen2.5:32b' }, 'semantic_search')).toBe(true);
    expect(has({ name: 'ollama', model: 'qwen2.5:14b' }, 'semantic_search')).toBe(false);
  });

  it('keeps the shared base tools for every audience', () => {
    const small = getChatToolSpecs({ name: 'ollama', model: 'qwen2.5:14b' }).map((s) => s.name);
    const claude = getChatToolSpecs({ name: 'anthropic', model: 'claude-opus-4-7' }).map((s) => s.name);
    expect(small.length).toBeGreaterThan(3);
    expect(claude).toEqual(expect.arrayContaining(small));
    // semantic_search + setup_status + read_repo_file + search_repo + the MI and intake suites.
    expect(claude.length - small.length).toBe(4 + MI_CHAT_TOOL_NAMES.length + INTAKE_CHAT_TOOL_NAMES.length);
  });

  it('offers the management-information tools to Claude and large local models only', () => {
    for (const tool of MI_CHAT_TOOL_NAMES) {
      expect(has({ name: 'anthropic', model: 'claude-opus-4-7' }, tool), tool).toBe(true);
      expect(has({ name: 'ollama', model: 'qwen2.5:32b' }, tool), tool).toBe(true);
      expect(has({ name: 'ollama', model: 'qwen2.5:14b' }, tool), tool).toBe(false);
    }
  });

  it('offers the setup catalogue (setup_status) where the MI tools go (#724)', () => {
    expect(has({ name: 'anthropic', model: 'claude-opus-4-7' }, 'setup_status')).toBe(true);
    expect(has({ name: 'ollama', model: 'qwen2.5:32b' }, 'setup_status')).toBe(true);
    expect(has({ name: 'ollama', model: 'qwen2.5:14b' }, 'setup_status')).toBe(false);
  });
});

describe('repo code tools in the in-app chat', () => {
  it('go to Claude and large local models, not to a small local model', () => {
    for (const tool of ['read_repo_file', 'search_repo']) {
      expect(has({ name: 'anthropic', model: 'claude-opus-4-7' }, tool), tool).toBe(true);
      expect(has({ name: 'ollama', model: 'qwen2.5:32b' }, tool), tool).toBe(true);
      expect(has({ name: 'ollama', model: 'qwen2.5:14b' }, tool), tool).toBe(false);
    }
  });

  it('executeTool builds the backend for the provider the result goes to (the AI-policy consumer)', async () => {
    chat.readRepoFile.mockResolvedValue({
      repo: { owner: 'o', name: 'r', branch: 'main' }, path: 'a.ts', sha: 's', size: 1, webUrl: 'u',
      startLine: 1, endLine: 1, totalLines: 1, text: 'x',
    });
    const ctx = { userId: 'u1', mapId: 'm1' };
    const out = await executeTool('read_repo_file', { path: 'a.ts' }, { ...ctx, provider: { name: 'ollama', model: 'qwen2.5:32b' } });
    expect(out).toContain('# a.ts');
    expect(createChatBackend).toHaveBeenLastCalledWith('u1', { aiConsumer: 'local' });
    expect(chat.readRepoFile).toHaveBeenLastCalledWith('m1', 'a.ts', { offset: undefined, limit: undefined });
    await executeTool('read_repo_file', { path: 'a.ts' }, { ...ctx, provider: { name: 'anthropic', model: 'claude-opus-4-7' } });
    expect(createChatBackend).toHaveBeenLastCalledWith('u1', { aiConsumer: 'remote' });
    await executeTool('read_repo_file', { path: 'a.ts' }, ctx);
    expect(createChatBackend).toHaveBeenLastCalledWith('u1', { aiConsumer: 'remote' });
  });

  it('a policy refusal comes back to the model as the tool result', async () => {
    chat.readRepoFile.mockRejectedValue(new Error("This map's AI policy allows only the local model — its repo code cannot go to this AI."));
    const out = await executeTool('read_repo_file', { path: 'a.ts' }, { userId: 'u1', mapId: 'm1', provider: { name: 'anthropic', model: 'c' } });
    expect(out).toMatch(/^Error: .*allows only the local model/);
  });
});

describe('getShowcaseToolSpecs — the reader\'s chat on the Showcase tab', () => {
  it('offers read-only tools only, the repo tools to a small local model too', async () => {
    const { getShowcaseToolSpecs } = await import('../tools.js');
    const small = getShowcaseToolSpecs({ name: 'ollama', model: 'qwen2.5:14b' }).map((s) => s.name);
    const claude = getShowcaseToolSpecs({ name: 'anthropic', model: 'claude-opus-4-7' }).map((s) => s.name);
    expect(small.sort()).toEqual(['get_map', 'get_showcase', 'list_docs', 'read_doc', 'read_repo_file', 'search_nodes', 'search_repo']);
    expect(claude.sort()).toEqual([...small, 'semantic_search'].sort());
  });

  it('refuses any other tool the model asks for, before the backend is touched', async () => {
    vi.mocked(createChatBackend).mockClear();
    const out = await executeTool('update_node', { nodeId: 'n1', text: 'x' }, { userId: 'u1', mapId: 'm1', surface: 'showcase' });
    expect(out).toMatch(/^Error: "update_node" is not available here/);
    expect(createChatBackend).not.toHaveBeenCalled();
  });

  it('runs a read tool the normal chat does not have (get_showcase)', async () => {
    (chat as Record<string, unknown>).getShowcase = vi.fn(async () => ({ showcase: null, chapters: [] }));
    const out = await executeTool('get_showcase', {}, { userId: 'u1', mapId: 'm1', surface: 'showcase' });
    expect(out).toBe('This map has no showcase yet.');
    expect(await executeTool('get_showcase', {}, { userId: 'u1', mapId: 'm1' })).toMatch(/Unknown tool/);
  });
});
