/**
 * slack_dm: link → verify → mute/unmute → unlink, round trip through the
 * backend — the MCP surface of /api/me/slack (#690).
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import type { SlackSettings } from '@mindblown/core';
import { slackDmTool } from '../slack.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';

const MAP = '11111111-1111-4111-8111-111111111111';

function memoryBackend(): ToolBackend & { state: SlackSettings } {
  const state: SlackSettings = { configured: true, link: null };
  const b = {
    state,
    getSlackSettings: async () => state,
    startSlackLink: async (slackUserId: string) => {
      state.link = { slackUserId, verifiedAt: null, mutedMapIds: state.link?.mutedMapIds ?? [], digest: state.link?.digest ?? false };
      return state;
    },
    verifySlackLink: async (code: string) => {
      if (code !== '123456') throw new Error('That is not the code Slack sent you');
      state.link!.verifiedAt = '2026-11-30T01:00:00Z';
      return state;
    },
    setSlackMuted: async (mapIds: string[]) => {
      state.link!.mutedMapIds = mapIds;
      return state;
    },
    setSlackDigest: async (digest: boolean) => {
      state.link!.digest = digest;
      return state;
    },
    unlinkSlack: async () => {
      state.link = null;
      return state;
    },
  };
  return b as unknown as ToolBackend & { state: SlackSettings };
}

const run = (backend: ToolBackend, args: Record<string, unknown>) => slackDmTool.handler(backend, args as never);

describe('slack_dm', () => {
  it('is registered on the shared tool list', () => {
    expect(allTools.map((t) => t.name)).toContain('slack_dm');
  });

  it('round trip: link, verify, mute, unmute, unlink', async () => {
    const backend = memoryBackend();
    expect(await run(backend, {})).toContain('Not linked');
    expect(await run(backend, { slackUserId: 'U012AB3CD' })).toContain('pending');
    expect(await run(backend, { code: '123456' })).toContain('Linked to Slack member U012AB3CD');
    expect(await run(backend, { mute: MAP })).toContain(`1 muted map: ${MAP}`);
    expect(backend.state.link!.mutedMapIds).toEqual([MAP]);
    expect(await run(backend, { mute: MAP })).toContain('1 muted map'); // idempotent
    expect(await run(backend, { unmute: MAP })).toContain('every map you can view');
    expect(await run(backend, { unlink: true })).toContain('Unlinked');
    expect(backend.state.link).toBeNull();
  });

  it('daily digest in Slack (#712): off by default, digest true/false round trip', async () => {
    const backend = memoryBackend();
    await run(backend, { slackUserId: 'U012AB3CD' });
    expect(await run(backend, { code: '123456' })).toContain('Daily digest in Slack: off');
    expect(await run(backend, { digest: true })).toContain('Daily digest in Slack: on');
    expect(backend.state.link!.digest).toBe(true);
    expect(await run(backend, {})).toContain('Daily digest in Slack: on');
    expect(await run(backend, { digest: false })).toContain('Daily digest in Slack: off');
    expect(backend.state.link!.digest).toBe(false);
    expect(await run(backend, { digest: true, unlink: true })).toContain('one action at a time');
    expect(z.object(slackDmTool.schema).safeParse({ digest: 'yes' }).success).toBe(false);
  });

  it('one action per call', async () => {
    expect(await run(memoryBackend(), { slackUserId: 'U012AB3CD', unlink: true })).toContain('one action at a time');
  });

  it('schema refuses a malformed member id, code or map id', () => {
    const schema = z.object(slackDmTool.schema);
    expect(schema.safeParse({ slackUserId: '@dan' }).success).toBe(false);
    expect(schema.safeParse({ code: '12345' }).success).toBe(false);
    expect(schema.safeParse({ mute: 'navy' }).success).toBe(false);
    expect(schema.safeParse({ slackUserId: 'U012AB3CD' }).success).toBe(true);
  });

  it('says so when the server has no Slack', async () => {
    const b = memoryBackend();
    b.state.configured = false;
    expect(await run(b, {})).toContain('not set up');
  });
});
