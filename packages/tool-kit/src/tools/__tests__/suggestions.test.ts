/**
 * list_suggestions / dismiss_suggestion on the MCP surface (#723): the
 * caller's open setup suggestions with the tool that sets each up, and
 * Not now / Never through to the backend.
 */
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import type { SuggestionList } from '@mindblown/core';
import { listSuggestionsTool, dismissSuggestionTool } from '../suggestions.js';
import { allTools } from '../../index.js';
import type { ToolBackend } from '../../backend.js';

const list: SuggestionList = {
  items: [
    {
      key: 'mark-deployed',
      id: 'mark-deployed',
      mapId: 'm1',
      mapName: 'Shop',
      audience: 'admin',
      message: '2 finished tickets wait for a deploy. Mark deployed?',
      actionLabel: 'Mark deployed',
      action: { kind: 'mark-deployed' },
      confirm: 'Mark this map deployed?',
      shownAt: '2026-11-30T10:00:00.000Z',
    },
    {
      key: 'parked-question:b1',
      id: 'parked-question',
      mapId: 'm1',
      mapName: 'Shop',
      audience: 'person',
      message: '1 question waits on the parked branch «Later» until it is un-parked: "Pick API". Un-parking it: 3 tickets become pullable by the fleet.',
      actionLabel: 'Un-park «Later»',
      action: { kind: 'unpark', nodeId: 'b1', holderIds: ['b1'], questionIds: ['n1'] },
      confirm: 'Un-park «Later» — 3 tickets become pullable by the fleet?',
      shownAt: null,
    },
  ],
};

function backend(items = list) {
  const listSuggestions = vi.fn(async (_mapId?: string) => items);
  const dismissSuggestion = vi.fn(async (_m: string, _k: string, choice: 'not-now' | 'never') => ({
    ok: true as const,
    choice,
    until: choice === 'never' ? null : '2026-12-07T10:00:00.000Z',
  }));
  return { b: { listSuggestions, dismissSuggestion } as unknown as ToolBackend, listSuggestions, dismissSuggestion };
}

describe('list_suggestions', () => {
  it('is registered with an optional mapId', () => {
    expect(allTools.some((t) => t.name === 'list_suggestions')).toBe(true);
    expect(z.object(listSuggestionsTool.schema).parse({})).toEqual({});
  });

  it('lists each with its key, audience and the tool that sets it up', async () => {
    const { b, listSuggestions } = backend();
    const out = await listSuggestionsTool.handler(b, { mapId: 'm1' });
    expect(listSuggestions).toHaveBeenCalledWith('m1');
    expect(out).toContain('2 open setup suggestions');
    expect(out).toContain('[Shop] 2 finished tickets wait for a deploy. Mark deployed?');
    expect(out).toContain('key: mark-deployed · for: map admins');
    expect(out).toContain('mark_deployed(m1)');
    expect(out).toContain('update_node(m1, b1, parked: false) — releases the whole branch to the fleet: ask first.');
  });

  it('says so when nothing is open', async () => {
    const { b } = backend({ items: [] });
    expect(await listSuggestionsTool.handler(b, {})).toBe('No open setup suggestions.');
  });
});

describe('dismiss_suggestion', () => {
  it('is registered and takes not-now / never only', () => {
    expect(allTools.some((t) => t.name === 'dismiss_suggestion')).toBe(true);
    const schema = z.object(dismissSuggestionTool.schema);
    expect(schema.parse({ mapId: 'm1', key: 'slack-link', choice: 'never' })).toEqual({ mapId: 'm1', key: 'slack-link', choice: 'never' });
    expect(() => schema.parse({ mapId: 'm1', key: 'slack-link', choice: 'later' })).toThrow();
  });

  it('passes the choice through and says until when', async () => {
    const { b, dismissSuggestion } = backend();
    expect(await dismissSuggestionTool.handler(b, { mapId: 'm1', key: 'slack-link', choice: 'not-now' })).toBe(
      'Suggestion slack-link hidden until 2026-12-07T10:00:00.000Z.',
    );
    expect(dismissSuggestion).toHaveBeenCalledWith('m1', 'slack-link', 'not-now');
    expect(await dismissSuggestionTool.handler(b, { mapId: 'm1', key: 'slack-link', choice: 'never' })).toBe('Suggestion slack-link dismissed for good.');
  });
});
