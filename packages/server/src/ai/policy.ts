/**
 * Per-map AI policy (#375) — which LLM a map's content may reach.
 *
 *   any    follow the server-wide provider preference (the default)
 *   local  only the local OpenAI-compatible backend; NEVER Claude. With no
 *          local backend configured the AI features are simply off for
 *          this map — falling back to Claude would be the leak the
 *          policy exists to prevent.
 *   none   no AI at all for this map, embeddings included.
 *
 * Every AI entry point resolves its backend through here instead of
 * `resolveProvider()` directly: the six structured routes, chat, semantic
 * search + backfill, node embedding and issue triage. The frontend reads
 * the map's effective capabilities from `GET /api/ai/config?mapId=` and
 * hides what the policy forbids.
 *
 * Fail-closed: if the policy cannot be read (DB error) the map is treated
 * as `none` — a privacy setting must never silently widen.
 */

import { embeddingsUsable, localChatUsable } from './health.js';
import { eq, inArray } from 'drizzle-orm';
import type { AiPolicy } from '@mindblown/core';
import { isAiPolicy } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import { aiEnabled, embedEnabled } from './client.js';
import { aiCapabilities, type AiCapabilities } from './capabilities.js';
import { resolveProvider } from './providers/index.js';
import { ollamaProvider } from './providers/ollama.js';
import type { ChatProvider } from './providers/types.js';

export class AiPolicyError extends Error {
  readonly code = 'AI_POLICY' as const;
  constructor(
    public readonly policy: AiPolicy,
    message: string,
  ) {
    super(message);
    this.name = 'AiPolicyError';
  }
}

const NONE: AiCapabilities = {
  enabled: false,
  chat: false,
  structured: false,
  embeddings: false,
  triage: false,
};

/** The map's stored policy; a missing map reads as `any` (the caller 404s it). */
export async function getMapAiPolicy(mapId: string): Promise<AiPolicy> {
  try {
    const [row] = await db
      .select({ aiPolicy: maps.aiPolicy })
      .from(maps)
      .where(eq(maps.id, mapId))
      .limit(1);
    if (!row) return 'any';
    return isAiPolicy(row.aiPolicy) ? row.aiPolicy : 'any';
  } catch (err) {
    console.warn(`[ai-policy] could not read policy for map ${mapId} — treating as none:`, err);
    return 'none';
  }
}

/** Effective capabilities under a policy, given what the server has configured. */
export function capabilitiesForPolicy(policy: AiPolicy): AiCapabilities {
  switch (policy) {
    case 'none':
      return { ...NONE };
    case 'local': {
      // Only the local backend, and only while it answers (#429).
      const local = localChatUsable();
      return {
        enabled: local,
        chat: local,
        structured: local,
        embeddings: embeddingsUsable(),
        // Configured, not reachable: an outage shows as triage_error (see capabilities.ts).
        triage: aiEnabled,
      };
    }
    default:
      return aiCapabilities();
  }
}

export async function capabilitiesForMap(mapId: string): Promise<AiCapabilities> {
  return capabilitiesForPolicy(await getMapAiPolicy(mapId));
}

/**
 * The backend a policy allows for chat / structured calls.
 * `local` pins the local provider without the resolver's Claude fallback.
 */
export async function resolveProviderForPolicy(policy: AiPolicy): Promise<ChatProvider> {
  switch (policy) {
    case 'none':
      throw new AiPolicyError('none', 'AI is disabled for this map by its AI policy.');
    case 'local':
      if (!aiEnabled) {
        throw new AiPolicyError(
          'local',
          'This map allows only a local model and none is configured (AI_BASE_URL).',
        );
      }
      return ollamaProvider;
    default:
      return resolveProvider();
  }
}

export async function resolveProviderForMap(mapId: string): Promise<ChatProvider> {
  return resolveProviderForPolicy(await getMapAiPolicy(mapId));
}

/**
 * One question over the pages of several maps goes by the strictest of their
 * policies: a map on `none` is left out (`leftOut`), and one map on `local`
 * means the local model for all of them. `policy` is null when no map is left.
 */
export async function strictestPolicy(mapIds: readonly string[]): Promise<{ policy: 'any' | 'local' | null; leftOut: Set<string> }> {
  const policies = await Promise.all(mapIds.map(getMapAiPolicy));
  const leftOut = new Set(mapIds.filter((_, i) => policies[i] === 'none'));
  return { policy: leftOut.size === mapIds.length ? null : policies.includes('local') ? 'local' : 'any', leftOut };
}

/** Semantic search / embedding allowed for this map? (`local` and `any` both use the local embedder.) */
export async function mapAllowsEmbeddings(mapId: string): Promise<boolean> {
  return (await capabilitiesForMap(mapId)).embeddings;
}

/**
 * Where a tool result goes: `local` = the local backend (the ollama
 * provider), `remote` = anything else — Claude, or an MCP / API caller,
 * whose model MindBlown cannot know.
 */
export type AiConsumer = 'local' | 'remote';

/** The consumer a chat provider is: only the ollama provider is the local backend. */
export function consumerOf(provider: { name: string } | undefined): AiConsumer {
  return provider?.name === 'ollama' ? 'local' : 'remote';
}

/**
 * Gate for the map's repo code handed to a model (read_repo_file,
 * search_repo). `none`: never; `local`: only to the local backend;
 * `any`: to every consumer. Throws `AiPolicyError` when refused —
 * fail-closed like `getMapAiPolicy`.
 */
export async function assertMapContentMayReach(mapId: string, consumer: AiConsumer): Promise<void> {
  const policy = await getMapAiPolicy(mapId);
  if (policy === 'none') {
    throw new AiPolicyError('none', 'AI is disabled for this map by its AI policy — AI tools cannot read its repo.');
  }
  if (policy === 'local' && consumer !== 'local') {
    throw new AiPolicyError('local', "This map's AI policy allows only the local model — its repo code cannot go to this AI.");
  }
}

/** Of these maps, those whose content may reach the consumer (`assertMapContentMayReach`). A map that is gone allows nothing. */
export async function mapsThatMayReach(mapIds: Iterable<string>, consumer: AiConsumer): Promise<Set<string>> {
  const allowed: string[] = [];
  for (const id of new Set(mapIds)) {
    try {
      await assertMapContentMayReach(id, consumer);
      allowed.push(id);
    } catch (err) {
      if (!(err instanceof AiPolicyError)) throw err;
    }
  }
  if (allowed.length === 0) return new Set();
  const there = await db.select({ id: maps.id }).from(maps).where(inArray(maps.id, allowed));
  return new Set(there.map((m) => m.id));
}
