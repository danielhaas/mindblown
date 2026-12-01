/**
 * Webhook tools — the MCP surface: every tool forwards its arguments to
 * the backend unchanged, the zod schema knows the event vocabulary, the
 * secret is shown on create only.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createWebhookTool, deleteWebhookTool, listWebhooksTool, pingWebhookTool, updateWebhookTool, webhookTools } from '../webhooks.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';
import type { WebhookSubscription } from '@mindblown/core';

const sub: WebhookSubscription = {
  id: 'w1', workspaceId: 'ws', mapId: 'm1', url: 'https://hub.example/hook', slackChannel: null, events: ['node.done', 'queue.empty'], groupByTicket: false,
  active: true, description: 'Tracer', createdAt: '2026-11-12T00:00:00Z',
  lastDeliveryAt: '2026-11-12T01:02:03Z', lastStatus: 200, lastError: null,
};

function backend(calls: unknown[][]): ToolBackend {
  return {
    listWebhooks: async (...a: unknown[]) => (calls.push(['list', ...a]), [sub, { ...sub, id: 'w2', mapId: null, events: [], lastDeliveryAt: null, lastStatus: null }]),
    webhookStats: async (...a: unknown[]) => (calls.push(['stats', ...a]), [
      { event: 'node.question', sentLastHour: 2, sent24h: 9, suppressed24h: 297 },
    ]),
    createWebhook: async (...a: unknown[]) => (calls.push(['create', ...a]), { ...sub, secret: 'abc123' }),
    updateWebhook: async (...a: unknown[]) => (calls.push(['update', ...a]), { ...sub, active: false }),
    deleteWebhook: async (...a: unknown[]) => (calls.push(['delete', ...a]), { deleted: true, id: 'w1' }),
    pingWebhook: async (...a: unknown[]) => (calls.push(['ping', ...a]), { delivered: true, status: 204, error: null }),
  } as unknown as ToolBackend;
}

describe('webhook tools', () => {
  it('are registered', () => {
    const names = allTools.map((t) => t.name);
    for (const t of webhookTools) expect(names).toContain(t.name);
  });

  it('create forwards every field and shows the secret once', async () => {
    const calls: unknown[][] = [];
    const args = { mapId: 'm1', url: 'https://hub.example/hook', events: ['node.done', 'queue.empty'], scope: 'map', description: 'Tracer', secret: undefined };
    const out = await createWebhookTool.handler(backend(calls), args as never);
    expect(calls).toEqual([['create', 'm1', { url: 'https://hub.example/hook', slackChannel: undefined, events: ['node.done', 'queue.empty'], scope: 'map', description: 'Tracer', secret: undefined }]]);
    expect(out).toContain('secret: abc123');
    expect(out).toContain('node.done, queue.empty');
  });

  it('a Slack channel target: forwarded, no secret shown, listed as the channel (#692)', async () => {
    const calls: unknown[][] = [];
    const slack = { ...sub, url: 'slack:C0123ABCD', slackChannel: 'C0123ABCD', secret: 'unused' };
    const b = { ...backend(calls), createWebhook: async (...a: unknown[]) => (calls.push(['create', ...a]), slack) } as unknown as ToolBackend;
    const out = await createWebhookTool.handler(b, { mapId: 'm1', slackChannel: 'C0123ABCD', events: ['node.question'] } as never);
    expect(calls[0]).toEqual(['create', 'm1', { url: undefined, slackChannel: 'C0123ABCD', events: ['node.question'], scope: undefined, description: undefined, secret: undefined }]);
    expect(out).toContain('Slack channel C0123ABCD');
    expect(out).not.toContain('unused');
    await expect(createWebhookTool.handler(b, { mapId: 'm1' } as never)).rejects.toThrow(/url or slackChannel/);
    await expect(createWebhookTool.handler(b, { mapId: 'm1', url: 'https://x', slackChannel: 'C0123ABCD' } as never)).rejects.toThrow(/url or slackChannel/);
    await updateWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1', slackChannel: 'C0999ZZZZ' } as never);
    expect(calls.at(-1)).toEqual(['update', 'm1', 'w1', { url: undefined, slackChannel: 'C0999ZZZZ', events: undefined, active: undefined, description: undefined }]);
  });

  it('groupByTicket: in the schema on create and update, forwarded both ways, shown in the listing', async () => {
    expect(z.object(createWebhookTool.schema).safeParse({ mapId: 'm', slackChannel: 'C0123ABCD', groupByTicket: false }).success).toBe(true);
    expect(z.object(updateWebhookTool.schema).safeParse({ mapId: 'm', webhookId: 'w1', groupByTicket: true }).success).toBe(true);
    expect(z.object(updateWebhookTool.schema).safeParse({ mapId: 'm', webhookId: 'w1', groupByTicket: 'yes' }).success).toBe(false);
    const calls: unknown[][] = [];
    const slack = { ...sub, url: 'slack:C0123ABCD', slackChannel: 'C0123ABCD', groupByTicket: true, secret: 'unused' };
    const b = {
      ...backend(calls),
      createWebhook: async (...a: unknown[]) => (calls.push(['create', ...a]), slack),
      updateWebhook: async (...a: unknown[]) => (calls.push(['update', ...a]), { ...slack, groupByTicket: false }),
    } as unknown as ToolBackend;
    const out = await createWebhookTool.handler(b, { mapId: 'm1', slackChannel: 'C0123ABCD', groupByTicket: true } as never);
    expect(calls[0]).toEqual(['create', 'm1', expect.objectContaining({ slackChannel: 'C0123ABCD', groupByTicket: true })]);
    expect(out).toContain('Slack channel C0123ABCD (one thread per ticket)');
    const upd = await updateWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1', groupByTicket: false } as never);
    expect(calls.at(-1)).toEqual(['update', 'm1', 'w1', expect.objectContaining({ groupByTicket: false })]);
    expect(upd).not.toContain('one thread per ticket');
    expect(createWebhookTool.description).toMatch(/groupByTicket/);
  });

  it('ticket.proposed (#714): in the schema on create and update, forwarded to the backend, described', async () => {
    expect(z.object(createWebhookTool.schema).safeParse({ mapId: 'm', slackChannel: 'C0123ABCD', events: ['ticket.proposed'] }).success).toBe(true);
    expect(z.object(updateWebhookTool.schema).safeParse({ mapId: 'm', webhookId: 'w1', events: ['ticket.proposed'] }).success).toBe(true);
    const calls: unknown[][] = [];
    const slack = { ...sub, url: 'slack:C0123ABCD', slackChannel: 'C0123ABCD', events: ['ticket.proposed'], secret: 'unused' };
    const b = { ...backend(calls), createWebhook: async (...a: unknown[]) => (calls.push(['create', ...a]), slack) } as unknown as ToolBackend;
    const out = await createWebhookTool.handler(b, { mapId: 'm1', slackChannel: 'C0123ABCD', events: ['ticket.proposed'] } as never);
    expect(calls[0]).toEqual(['create', 'm1', { url: undefined, slackChannel: 'C0123ABCD', events: ['ticket.proposed'], scope: undefined, description: undefined, secret: undefined }]);
    expect(out).toContain('ticket.proposed');
    await updateWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1', events: ['ticket.proposed', 'node.question'] } as never);
    expect(calls.at(-1)).toEqual(['update', 'm1', 'w1', { url: undefined, slackChannel: undefined, events: ['ticket.proposed', 'node.question'], active: undefined, description: undefined }]);
    expect(createWebhookTool.description).toMatch(/ticket\.proposed = a ticket entered the approval gate/);
    expect(createWebhookTool.description).toMatch(/Approve \//);
    expect(createWebhookTool.description).toMatch(/None given = all except ticket\.proposed/);
    expect(createWebhookTool.description).toMatch(/Opt-in/);
  });

  it('the schema takes the known events and refuses others', () => {
    const schema = z.object(createWebhookTool.schema);
    expect(schema.safeParse({ mapId: 'm', url: 'https://x', events: ['node.question', 'node.behind'] }).success).toBe(true);
    expect(schema.safeParse({ mapId: 'm', url: 'https://x', events: ['node.exploded'] }).success).toBe(false);
    expect(schema.safeParse({ mapId: 'm', url: 'https://x', secret: 'short' }).success).toBe(false);
  });

  it('list renders scope, events and the last delivery — never a secret', async () => {
    const calls: unknown[][] = [];
    const out = await listWebhooksTool.handler(backend(calls), { mapId: 'm1' } as never);
    expect(calls).toEqual([['list', 'm1'], ['stats', 'm1']]);
    expect(out).toContain('w1 · active · map · https://hub.example/hook');
    expect(out).toContain('last 2026-11-12 01:02 → 200');
    expect(out).toContain('w2 · active · workspace');
    expect(out).toContain('all events except ticket.proposed · never delivered');
    expect(out).not.toContain('secret');
    expect(out).toContain('node.question: 2 this hour · 9 sent · 297 held back as repeats');
  });

  it('update, delete and ping forward map + webhook id', async () => {
    const calls: unknown[][] = [];
    const b = backend(calls);
    expect(await updateWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1', active: false } as never)).toContain('paused');
    expect(await deleteWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1' } as never)).toBe('Webhook w1 deleted.');
    expect(await pingWebhookTool.handler(b, { mapId: 'm1', webhookId: 'w1' } as never)).toBe('Ping delivered (HTTP 204).');
    expect(calls).toEqual([
      ['update', 'm1', 'w1', { url: undefined, slackChannel: undefined, events: undefined, active: false, description: undefined }],
      ['delete', 'm1', 'w1'],
      ['ping', 'm1', 'w1'],
    ]);
  });
});
