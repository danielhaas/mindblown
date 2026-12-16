/**
 * Provider resolver — picks which ChatProvider handles a given chat request.
 *
 * Priority order:
 *   1. DB preference (system_settings → ai_provider) when configured
 *   2. Auto / env fallback: Anthropic if its key is set, otherwise Ollama
 *
 * The DB preference is a *preference*, not a hard pin: if the user picked
 * Anthropic but the API key isn't set, we fall back to Ollama and surface
 * that mismatch via providerStatus().
 *
 * With a local model configured, Claude is skipped while an outage lasts
 * (credit, key, rate limit, overload, network — see fallback.ts, whose
 * withProviderFallback redoes the failed call on the local model).
 */

import { aiEnabled } from '../client.js';
import { ollamaProvider } from './ollama.js';
import { anthropicProvider, anthropicAvailable } from './anthropic.js';
import { getAiProviderSettings, type AiProviderPreference } from '../../db/settings.js';
import { claudeOutage, claudeRefusals, type ClaudeOutage } from './fallback.js';
import type { ClaudeRefusalView } from '@mindblown/core';
import type { ChatProvider, ProviderName } from './types.js';

export type { ChatProvider, ProviderName, NormalizedMessage, ProviderEvent } from './types.js';

/** Claude, unless it is out and a local model can stand in. */
function claude(): ChatProvider {
  return aiEnabled && claudeOutage() ? ollamaProvider : anthropicProvider;
}

/** Pick a provider given a preference, honoring availability. */
export function pickProvider(preference: AiProviderPreference): ChatProvider | null {
  if (preference === 'anthropic' && anthropicAvailable) return claude();
  if (preference === 'ollama' && aiEnabled) return ollamaProvider;
  // Auto, or the preferred backend isn't available — fall back.
  if (anthropicAvailable) return claude();
  if (aiEnabled) return ollamaProvider;
  return null;
}

export async function resolveProvider(): Promise<ChatProvider> {
  const settings = await getAiProviderSettings();
  const provider = pickProvider(settings.preference);
  if (!provider) {
    throw new Error(
      'No chat provider configured — set ANTHROPIC_API_KEY or AI_BASE_URL',
    );
  }
  return provider;
}

export interface ProviderStatus {
  /** What the chat will actually use right now. */
  active: { name: ProviderName; model: string } | null;
  /** Stored DB preference. */
  preference: AiProviderPreference;
  /** Whether the user's preference is what's actually active. */
  preferenceHonored: boolean;
  /** Per-backend availability — true when its env credentials are set. */
  available: { ollama: boolean; anthropic: boolean };
  /** Default model per backend, for UI display. */
  models: { ollama: string | null; anthropic: string | null };
  /** Claude is being skipped for the local model until `until` (fallback.ts). */
  claudeOutage: { reason: string; until: string } | null;
  /** Refusals that keep coming back (fallback.ts) — shown between windows too, until Claude answers again. */
  claudeRefusals: ClaudeRefusalView[];
}

export async function providerStatus(): Promise<ProviderStatus> {
  const settings = await getAiProviderSettings();
  const provider = pickProvider(settings.preference);
  const honored =
    settings.preference === 'auto' ||
    (settings.preference === 'anthropic' && (provider?.name === 'anthropic' || !!claudeOutage())) ||
    (settings.preference === 'ollama' && provider?.name === 'ollama');
  return {
    active: provider ? { name: provider.name, model: provider.model } : null,
    preference: settings.preference,
    preferenceHonored: honored,
    available: { ollama: aiEnabled, anthropic: anthropicAvailable },
    models: {
      ollama: aiEnabled ? ollamaProvider.model : null,
      anthropic: anthropicAvailable ? anthropicProvider.model : null,
    },
    claudeOutage: outageJson(claudeOutage()),
    claudeRefusals: claudeRefusals(),
  };
}

function outageJson(o: ClaudeOutage | null): { reason: string; until: string } | null {
  return o ? { reason: o.reason, until: o.until.toISOString() } : null;
}
