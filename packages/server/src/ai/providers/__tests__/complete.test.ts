/**
 * `complete()` on both chat providers (#365, #366).
 *
 * The SDKs are stubbed at the module boundary; the tests pin the request
 * shape each backend sends (JSON mode + temperature 0 on the local side,
 * cache breakpoints on the Claude side, text format for prose) and the
 * text that comes back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Local / OpenAI-compatible ─────────────────────────────────────
const openai = vi.hoisted(() => ({
  create: vi.fn(),
}));
vi.mock('../../client.js', async (importOriginal) => ({
  JSON_OBJECT_FORMAT: (await importOriginal<typeof import('../../client.js')>()).JSON_OBJECT_FORMAT,
  getClient: () => ({ chat: { completions: { create: openai.create } } }),
  withAiSlot: <T,>(fn: () => Promise<T>) => fn(),
  aiEnabled: true,
  embedEnabled: true,
}));

// ── Anthropic ─────────────────────────────────────────────────────
const anthropic = vi.hoisted(() => ({
  create: vi.fn(),
}));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: anthropic.create };
  },
}));

beforeEach(() => {
  openai.create.mockReset();
  anthropic.create.mockReset();
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
});

describe('ollamaProvider.complete', () => {
  it('json: asks for JSON mode at temperature 0 and returns the trimmed content', async () => {
    const { ollamaProvider } = await import('../ollama.js');
    openai.create.mockResolvedValue({
      choices: [{ message: { content: '  {"decision":"skip"}\n' } }],
    });
    const text = await ollamaProvider.complete({
      systemPrompt: 'SYS',
      parts: [{ text: 'CONTEXT', cacheable: true }, { text: 'ISSUE' }],
      model: 'qwen-test',
      maxTokens: 321,
    });
    expect(text).toBe('{"decision":"skip"}');
    const req = openai.create.mock.calls[0][0];
    expect(req.model).toBe('qwen-test');
    expect(req.temperature).toBe(0);
    expect(req.max_tokens).toBe(321);
    expect(req.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'reply', schema: { type: 'object' } },
    });
    expect(req.messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'CONTEXT\n\nISSUE' },
    ]);
  });

  it('text: no JSON mode, caller temperature honoured', async () => {
    const { ollamaProvider } = await import('../ollama.js');
    openai.create.mockResolvedValue({ choices: [{ message: { content: 'Standup: all good.' } }] });
    const text = await ollamaProvider.complete({
      systemPrompt: 'SYS',
      parts: [{ text: 'summarise' }],
      format: 'text',
      temperature: 0.4,
    });
    expect(text).toBe('Standup: all good.');
    const req = openai.create.mock.calls[0][0];
    expect(req.response_format).toBeUndefined();
    expect(req.temperature).toBe(0.4);
  });

  it('returns an empty string when the backend sends no choice', async () => {
    const { ollamaProvider } = await import('../ollama.js');
    openai.create.mockResolvedValue({ choices: [] });
    expect(await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }] })).toBe('');
  });

  it('no reasoning_effort by default — Ollama 400s it on a non-thinking model', async () => {
    const { ollamaProvider } = await import('../ollama.js');
    openai.create.mockResolvedValue({ choices: [{ message: { content: '{}' } }] });
    await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], maxTokens: 500 });
    const req = openai.create.mock.calls[0][0];
    expect(req.reasoning_effort).toBeUndefined();
    expect(req.max_tokens).toBe(500);
  });

  it('AI_REASONING_EFFORT: sends it and adds thinking headroom to max_tokens', async () => {
    vi.resetModules();
    vi.stubEnv('AI_REASONING_EFFORT', 'low');
    try {
      const { ollamaProvider } = await import('../ollama.js');
      openai.create.mockResolvedValue({ choices: [{ message: { content: '{}' } }] });
      await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], maxTokens: 500 });
      const req = openai.create.mock.calls[0][0];
      expect(req.reasoning_effort).toBe('low');
      expect(req.max_tokens).toBe(500 + 4096);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('AI_THINKING=off: asks the chat template to skip the reasoning phase, on complete() and runTurn()', async () => {
    vi.resetModules();
    vi.stubEnv('AI_THINKING', 'off');
    try {
      const { ollamaProvider } = await import('../ollama.js');
      openai.create.mockResolvedValue({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
      await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], maxTokens: 500 });
      expect(openai.create.mock.calls[0][0]).toMatchObject({
        max_tokens: 500,
        chat_template_kwargs: { enable_thinking: false },
      });
      for await (const _ev of ollamaProvider.runTurn({ systemPrompt: 's', messages: [{ role: 'user', content: 'x' }], tools: [] })) {
        // drain
      }
      expect(openai.create.mock.calls[1][0]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('AI_THINKING=off beats AI_REASONING_EFFORT: vLLM 400s both together', async () => {
    vi.resetModules();
    vi.stubEnv('AI_THINKING', 'off');
    vi.stubEnv('AI_REASONING_EFFORT', 'low');
    try {
      const { ollamaProvider } = await import('../ollama.js');
      openai.create.mockResolvedValue({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
      await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], maxTokens: 500 });
      const req = openai.create.mock.calls[0][0];
      expect(req.reasoning_effort).toBeUndefined();
      expect(req.max_tokens).toBe(500);
      expect(req.chat_template_kwargs).toEqual({ enable_thinking: false });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('without AI_THINKING the request carries no chat_template_kwargs (Ollama may reject it)', async () => {
    vi.resetModules();
    const { ollamaProvider } = await import('../ollama.js');
    openai.create.mockResolvedValue({ choices: [{ message: { content: '{}' } }] });
    await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], maxTokens: 500 });
    expect('chat_template_kwargs' in openai.create.mock.calls[0][0]).toBe(false);
  });
});

describe('vLLM request priority (AI_PRIORITY)', () => {
  const reply = { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };
  const sentPriority = () => {
    const req = openai.create.mock.calls[0][0];
    return 'priority' in req ? req.priority : 'absent';
  };
  const turn = async (interactive?: boolean) => {
    const { ollamaProvider } = await import('../ollama.js');
    for await (const _ of ollamaProvider.runTurn({ systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], interactive })) {
      // drain
    }
  };
  const complete = async (interactive?: boolean) => {
    const { ollamaProvider } = await import('../ollama.js');
    await ollamaProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], interactive });
  };

  beforeEach(() => openai.create.mockResolvedValue(reply));

  it('setting off (unset): an interactive call sends no priority field at all', async () => {
    vi.stubEnv('AI_PRIORITY', '');
    await turn(true);
    expect(sentPriority()).toBe('absent');
  });

  it('setting on: the in-app chat turn carries priority -10', async () => {
    vi.stubEnv('AI_PRIORITY', 'on');
    await turn(true);
    expect(sentPriority()).toBe(-10);
  });

  it('setting on: an interactive completion carries it too', async () => {
    vi.stubEnv('AI_PRIORITY', 'on');
    await complete(true);
    expect(sentPriority()).toBe(-10);
  });

  it('setting on: a background call (no interactive flag) sends nothing', async () => {
    vi.stubEnv('AI_PRIORITY', 'on');
    await complete();
    expect(sentPriority()).toBe('absent');
    openai.create.mockClear();
    await turn(false);
    expect(sentPriority()).toBe('absent');
  });

  it('a configured value replaces -10', async () => {
    vi.stubEnv('AI_PRIORITY', '-3');
    await complete(true);
    expect(sentPriority()).toBe(-3);
  });

  it('parses the setting: off, 0 and junk never send the field', async () => {
    const { interactivePriority } = await import('../ollama.js');
    expect(interactivePriority(undefined)).toBeNull();
    expect(interactivePriority('off')).toBeNull();
    expect(interactivePriority('0')).toBeNull();
    expect(interactivePriority('soon')).toBeNull();
    expect(interactivePriority('1.5')).toBeNull();
    expect(interactivePriority('ON')).toBe(-10);
    expect(interactivePriority(' -20 ')).toBe(-20);
  });
});

describe('anthropicProvider.complete', () => {
  it('json: cache breakpoints on the system prompt and cacheable parts only, no temperature', async () => {
    vi.resetModules();
    const { anthropicProvider } = await import('../anthropic.js');
    anthropic.create.mockResolvedValue({
      content: [
        { type: 'text', text: '{"decision":' },
        { type: 'text', text: '"place"}' },
      ],
    });
    const text = await anthropicProvider.complete({
      systemPrompt: 'SYS',
      parts: [{ text: 'CONTEXT', cacheable: true }, { text: 'ISSUE' }],
      model: 'claude-haiku-4-5',
    });
    expect(text).toBe('{"decision":"place"}');
    const req = anthropic.create.mock.calls[0][0];
    expect(req.model).toBe('claude-haiku-4-5');
    expect(req.max_tokens).toBe(1024);
    expect(req).not.toHaveProperty('temperature');
    expect(req.system).toEqual([
      { type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } },
    ]);
    expect(req.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'CONTEXT', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'ISSUE' },
        ],
      },
    ]);
  });

  it('never forwards temperature — Opus 4.7 rejects the parameter with a 400', async () => {
    vi.resetModules();
    const { anthropicProvider } = await import('../anthropic.js');
    anthropic.create.mockResolvedValue({ content: [{ type: 'text', text: 'prose' }] });
    await anthropicProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], format: 'text' });
    expect(anthropic.create.mock.calls[0][0]).not.toHaveProperty('temperature');
    await anthropicProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], format: 'text', temperature: 0.4 });
    expect(anthropic.create.mock.calls[1][0]).not.toHaveProperty('temperature');
    await anthropicProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }], format: 'json', temperature: 0 });
    expect(anthropic.create.mock.calls[2][0]).not.toHaveProperty('temperature');
  });

  it('falls back to the provider default model', async () => {
    vi.resetModules();
    const { anthropicProvider } = await import('../anthropic.js');
    anthropic.create.mockResolvedValue({ content: [{ type: 'text', text: '{}' }] });
    await anthropicProvider.complete({ systemPrompt: 's', parts: [{ text: 'x' }] });
    expect(anthropic.create.mock.calls[0][0].model).toBe(anthropicProvider.model);
  });
});
