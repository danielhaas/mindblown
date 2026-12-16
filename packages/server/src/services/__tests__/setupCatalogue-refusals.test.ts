/**
 * setup_status's server side (services/setupCatalogue.ts): the person half
 * carries the Claude refusals that keep coming back (ai/providers/fallback.ts),
 * between windows too, and drops them after Claude answers again.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../db/fleets.js', () => ({ isFleetUser: async () => false }));
vi.mock('../slack.js', () => ({ getSlackSettings: async () => ({ configured: false, link: null }) }));
vi.mock('../../db/digestMails.js', () => ({ getDigestMailEnabled: async () => false }));
vi.mock('../../db/answerer.js', () => ({ getAnswerer: async () => ({ answererName: null, effective: 'Dan' }) }));
vi.mock('../../db/maps.js', () => ({ listMapsForUser: async () => [] }));
vi.mock('../../db/versions.js', () => ({}));
vi.mock('../../db/docDriftRuns.js', () => ({}));
vi.mock('../../lib/githubContext.js', () => ({}));
vi.mock('../../lib/forgeProblem.js', () => ({}));
vi.mock('../../lib/slack.js', () => ({ slackConfigured: () => false }));
vi.mock('../trustPolicy.js', () => ({}));
vi.mock('../webhooks.js', () => ({}));

import { personSetup } from '../setupCatalogue.js';
import { providerAfterFailure, noteClaudeSuccess, __resetClaudeOutage } from '../../ai/providers/fallback.js';

const T0 = Date.parse('2026-12-09T01:12:00Z');

beforeEach(() => {
  __resetClaudeOutage();
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

describe('personSetup — Claude refusals', () => {
  it('lists a recurring refusal between windows, and none after a success', async () => {
    const local = async () => ({ name: 'ollama' }) as never;
    for (const m of [0, 30, 60]) {
      vi.setSystemTime(T0 + m * 60_000);
      await providerAfterFailure({ status: 401, error: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } }, { name: 'anthropic' }, local);
    }
    vi.setSystemTime(T0 + 120 * 60_000);
    const view = await personSetup('u1');
    expect('entries' in view && view.claudeRefusals).toEqual([
      { reason: 'Claude: API key rejected', firstAt: '2026-12-09T01:12:00.000Z', lastAt: '2026-12-09T02:12:00.000Z', count: 3, lastMessage: 'invalid x-api-key' },
    ]);
    noteClaudeSuccess();
    const after = await personSetup('u1');
    expect('entries' in after && after.claudeRefusals).toEqual([]);
  });
});
