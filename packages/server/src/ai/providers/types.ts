/**
 * Provider abstraction for the in-app chat.
 *
 * The chat tool-use loop is provider-agnostic: it builds NormalizedMessage[],
 * hands them to a ChatProvider, consumes ProviderEvent, and translates those
 * into the SSE shape AIChatPanel.tsx expects. Each provider handles its own
 * SDK quirks (OpenAI-style function calls vs Anthropic content blocks) and
 * normalizes the output.
 */

import type { ToolSpec } from '@mindblown/tool-kit';

export interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type NormalizedMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls: NormalizedToolCall[] }
  | { role: 'tool'; toolCallId: string; toolName: string; content: string };

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; toolCall: NormalizedToolCall }
  | { type: 'turn_end'; reason: 'stop' | 'tool_use' | 'max_tokens' | 'other' };

export interface RunTurnOptions {
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  /** Abort the upstream HTTP call (client disconnect or watchdog timeout). */
  signal?: AbortSignal;
  /**
   * A person is waiting for this answer (in-app chat, showcase answers and
   * dives). On a local vLLM with `AI_PRIORITY` set it jumps the queue;
   * background jobs leave it unset. Claude ignores it.
   */
  interactive?: boolean;
  /**
   * 'none': the tools stay declared (the history may hold tool calls) but
   * the model may not call one — it has to answer in text. The reader's
   * chat (#810) and Discuss use it for their last step.
   */
  toolChoice?: 'none';
}

export type ProviderName = 'ollama' | 'anthropic';

/**
 * One part of the user turn for a structured completion. Leading parts
 * that stay stable across calls (a map summary, say) can be marked
 * cacheable so a provider with prompt caching places a breakpoint after
 * them; the issue-specific tail stays uncached.
 */
export interface CompletionPart {
  text: string;
  cacheable?: boolean;
}

export interface CompletionOptions {
  systemPrompt: string;
  parts: CompletionPart[];
  /**
   * `json` (default): the reply is expected to be one JSON object and the
   * backend is asked for JSON mode where it has one. `text`: free prose
   * (standup narrative, connectivity ping).
   */
  format?: 'json' | 'text';
  /** Override the provider's default model (e.g. a cheaper class for triage). */
  model?: string;
  /** Default 0 for json, the backend's default for text. */
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * A person is waiting for this answer (in-app chat, showcase answers and
   * dives). On a local vLLM with `AI_PRIORITY` set it jumps the queue;
   * background jobs leave it unset. Claude ignores it.
   */
  interactive?: boolean;
}

export interface ChatProvider {
  readonly name: ProviderName;
  /** Human-facing model label, surfaced in the chat header. */
  readonly model: string;
  runTurn(opts: RunTurnOptions): AsyncIterable<ProviderEvent>;
  /**
   * Single non-streaming completion (triage, breakdown, estimate, standup
   * …). Returns the raw text; JSON callers extract and validate the
   * object themselves, because small local models occasionally wrap or
   * trail it even in JSON mode.
   */
  complete(opts: CompletionOptions): Promise<string>;
}
