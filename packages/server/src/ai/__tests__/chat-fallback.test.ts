/**
 * POST /api/ai/chat during a Claude outage: a turn Claude refuses before
 * saying anything is redone on the local model, with the local model's own
 * prompt; a later turn of the same request goes straight to the local
 * model; a turn Claude already started streaming is not switched.
 * Real route, providers stubbed below it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import Anthropic from '@anthropic-ai/sdk';
import type { ProviderEvent, RunTurnOptions } from '../providers/types.js';

vi.mock('../../db/permissions.js', () => ({ getPermission: async () => 'admin', hasPermission: () => true }));
vi.mock('../../ai/tools.js', () => ({
  getChatToolSpecs: vi.fn(() => []),
  executeTool: vi.fn(async () => 'tool ok'),
  renderTreeForPrompt: vi.fn(() => ''),
  renderFocusContext: vi.fn(() => ''),
  hasMiTools: vi.fn(() => false),
}));
vi.mock('../../ai/embeddings.js', () => ({ semanticSearch: vi.fn(async () => []), backfillMapEmbeddings: vi.fn(), scheduleEmbedNode: vi.fn() }));
vi.mock('../../db/nodes.js', () => ({}));
vi.mock('../../db/maps.js', () => ({
  getMap: async () => ({ map: { id: 'm1', name: 'M' }, nodes: [{ id: 'root', parentId: null, text: 'Root' }] }),
}));
vi.mock('../../ws.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../db/settings.js', () => ({ getAiProviderSettings: vi.fn(async () => ({ preference: 'auto' })), setAiProviderSettings: vi.fn() }));
vi.mock('../../ai/client.js', () => ({
  aiEnabled: true,
  embedEnabled: true,
  aiConfig: () => ({ enabled: true, baseUrl: 'http://local', model: 'qwen', embedModel: 'e' }),
  chatCompletion: vi.fn(),
}));

const fake = vi.hoisted(() => ({
  claudeTurn: vi.fn(),
  localTurn: vi.fn(),
}));
vi.mock('../../ai/providers/anthropic.js', () => ({
  anthropicAvailable: true,
  anthropicProvider: { name: 'anthropic', model: 'claude-test', runTurn: (o: unknown) => fake.claudeTurn(o), complete: vi.fn() },
}));
vi.mock('../../ai/providers/ollama.js', () => ({
  ollamaProvider: { name: 'ollama', model: 'qwen', runTurn: (o: unknown) => fake.localTurn(o), complete: vi.fn() },
}));
vi.mock('../../ai/policy.js', async () => {
  const { pickProvider } = await import('../providers/index.js');
  return {
    AiPolicyError: class extends Error {},
    getMapAiPolicy: async () => 'any',
    capabilitiesForMap: async () => ({ enabled: true, chat: true, structured: true, embeddings: true, triage: true }),
    resolveProviderForMap: async () => pickProvider('auto'),
  };
});

import { aiRoutes } from '../../routes/ai.js';
import { __resetClaudeOutage, claudeOutage } from '../providers/fallback.js';
import { executeTool, hasMiTools } from '../../ai/tools.js';

const CREDIT = Anthropic.APIError.generate(
  400,
  { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } },
  undefined,
  new Headers(),
);

async function* turn(events: ProviderEvent[], failWith?: Error): AsyncIterable<ProviderEvent> {
  for (const e of events) yield e;
  if (failWith) throw failWith;
}
const say = (text: string): ProviderEvent[] => [{ type: 'text_delta', text }, { type: 'turn_end', reason: 'stop' }];
const callTool = (): ProviderEvent[] => [
  { type: 'tool_call', toolCall: { id: 'toolu_1', name: 'search_nodes', args: { q: 'x' } } },
  { type: 'turn_end', reason: 'tool_use' },
];

async function chat(): Promise<string> {
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    req.userId = 'user-1';
  });
  await app.register(aiRoutes);
  const res = await app.inject({ method: 'POST', url: '/api/ai/chat', payload: { mapId: 'm1', messages: [{ role: 'user', content: 'hi' }] } });
  await app.close();
  return res.body;
}

beforeEach(() => {
  __resetClaudeOutage();
  fake.claudeTurn.mockReset();
  fake.localTurn.mockReset();
  vi.mocked(executeTool).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/ai/chat — Claude outage', () => {
  it('redoes a refused turn on the local model, with the local prompt', async () => {
    fake.claudeTurn.mockImplementation(() => turn([], CREDIT));
    fake.localTurn.mockImplementation(() => turn(say('hello from local')));
    const body = await chat();
    expect(body).toContain('hello from local');
    expect(body).not.toContain('credit balance');
    expect(claudeOutage()?.reason).toBe('Claude: credit balance too low');
    const localPrompt = (fake.localTurn.mock.calls[0][0] as RunTurnOptions).systemPrompt;
    expect(localPrompt).toContain('One tool call per message.');
    expect(localPrompt).not.toContain('Keep calling tools until');
  });

  it('a later turn in the same request goes straight to the local model', async () => {
    // Turn 1: Claude calls a tool. Then Claude goes out (another request noted it).
    fake.claudeTurn.mockImplementationOnce(() => turn(callTool())).mockImplementation(() => turn([], CREDIT));
    vi.mocked(executeTool).mockImplementationOnce(async () => {
      const { providerAfterFailure } = await import('../providers/fallback.js');
      const { resolveProvider } = await import('../providers/index.js');
      await providerAfterFailure(CREDIT, { name: 'anthropic' }, resolveProvider);
      return 'tool ok';
    });
    fake.localTurn.mockImplementation(() => turn(say('done locally')));
    const body = await chat();
    expect(body).toContain('done locally');
    expect(fake.claudeTurn).toHaveBeenCalledTimes(1);
  });

  it('does not switch models once Claude has started answering', async () => {
    fake.claudeTurn.mockImplementation(() => turn([{ type: 'text_delta', text: 'partial' }], CREDIT));
    const body = await chat();
    expect(body).toContain('partial');
    expect(body).toContain('event: error');
    expect(fake.localTurn).not.toHaveBeenCalled();
  });
});

describe('POST /api/ai/chat — ticket intake (#709)', () => {
  it('an accept in the same request as the draft is refused: the person sees the draft first', async () => {
    const call = (id: string, name: string): ProviderEvent[] => [
      { type: 'tool_call', toolCall: { id, name, args: {} } },
      { type: 'turn_end', reason: 'tool_use' },
    ];
    fake.claudeTurn
      .mockImplementationOnce(() => turn(call('t1', 'ticket_intake')))
      .mockImplementationOnce(() => turn(call('t2', 'ticket_intake_accept')))
      .mockImplementation(() => turn(say('Here is the draft — create it?')));
    const body = await chat();
    expect(vi.mocked(executeTool).mock.calls.map((c) => c[0])).toEqual(['ticket_intake']);
    expect(body).toContain('Refused: the user has not seen this draft yet');
    expect(body).toContain('create it?');
  });
});

describe('POST /api/ai/chat — setup guide (#724)', () => {
  it('answers a setup question from setup_status: the call runs and its result goes back to the model', async () => {
    vi.mocked(hasMiTools).mockReturnValue(true);
    const catalogue = 'Map "M" (Settings act on this map): 3/10 on.\n- [ ] Approvals in the channel — no channel gets ticket.proposed\n  How: Settings → Slack channels: on the channel, tick the ticket.proposed event. Link: /?map=m1&settings=slack-channels';
    vi.mocked(executeTool).mockImplementationOnce(async () => catalogue);
    const seen: RunTurnOptions[] = [];
    fake.claudeTurn
      .mockImplementationOnce((o: RunTurnOptions) => {
        seen.push({ ...o, messages: [...o.messages] });
        return turn([
          { type: 'tool_call', toolCall: { id: 't1', name: 'setup_status', args: { mapId: 'm1' } } },
          { type: 'turn_end', reason: 'tool_use' },
        ]);
      })
      .mockImplementation((o: RunTurnOptions) => {
        seen.push({ ...o, messages: [...o.messages] });
        return turn(say('Approvals are off: open Settings → Slack channels.'));
      });
    try {
      const body = await chat();
      expect(vi.mocked(executeTool).mock.calls[0].slice(0, 2)).toEqual(['setup_status', { mapId: 'm1' }]);
      expect(seen[1].messages).toContainEqual({ role: 'tool', toolCallId: 't1', toolName: 'setup_status', content: catalogue });
      expect(body).toContain('Settings → Slack channels');
      expect(seen[0].systemPrompt).toContain('call setup_status');
      // The deep link comes from the tool output, already map-qualified (#727).
      expect(seen[0].systemPrompt).toContain('followed by the tool output\'s "Link" (it already names the map');
      expect(seen[0].systemPrompt).toContain('Never change another person');
    } finally {
      vi.mocked(hasMiTools).mockReturnValue(false);
    }
  });

  it('leaves the setup rule out where setup_status is not offered (small local models)', async () => {
    fake.claudeTurn.mockImplementation(() => turn(say('hi')));
    await chat();
    expect((fake.claudeTurn.mock.calls[0][0] as RunTurnOptions).systemPrompt).not.toContain('setup_status');
  });
});
