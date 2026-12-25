/**
 * What every streamed chat shares: the SSE connection (`openChatStream`) and
 * the tool-use loop (`runChatSteps`). Used by the map's chat and "Ask about
 * this project" (routes/ai.ts) and by the product wiki's Ask
 * (services/productAsk.ts); each brings its own prompt, tools and access.
 */
import type { FastifyReply } from 'fastify';
import type { ToolSpec } from '@mindblown/tool-kit';
import { isToolCallText } from '@mindblown/core';
import { bothFailedError, claudeOutage, providerAfterFailure } from './providers/fallback.js';
import type { ChatProvider, NormalizedMessage, NormalizedToolCall } from './providers/types.js';

/** Bounds runaway loops. */
export const MAX_STEPS = 12;
// No provider event for this long → assume upstream is wedged, abort.
// Generous because qwen2.5:14b on Ollama can take ~90s for tool-heavy turns.
export const TURN_WATCHDOG_MS = 120_000;
// Idle SSE comment cadence — keeps reverse-proxy connections alive while
// we wait on a non-streaming upstream (e.g. Ollama returning a whole
// completion in one shot). Comments are ignored by EventSource.
const HEARTBEAT_MS = 10_000;

export interface ChatStream {
  send(event: string, data: unknown): void;
  /** The reader closed the panel (or the connection broke). */
  gone(): boolean;
  /** Aborted when the reader is gone or the model went silent. */
  signal: AbortSignal;
  /** Why it was aborted, to tell "closed the panel" from "upstream wedged". */
  abortReason(): 'client_disconnect' | 'timeout' | null;
  timeout(): void;
  /** Say why the run failed, unless nobody is listening any more. */
  fail(err: unknown): void;
  close(): void;
}

/** Starts the SSE response. Refusals that should be a plain HTTP status go out before this. */
export function openChatStream(reply: FastifyReply): ChatStream {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  // Once the client disconnects (or the response ended) further writes would EPIPE.
  let clientGone = false;
  const write = (text: string) => {
    if (clientGone || reply.raw.destroyed) return;
    try {
      reply.raw.write(text);
    } catch {
      clientGone = true;
    }
  };
  const send = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const heartbeat = setInterval(() => write(`: hb\n\n`), HEARTBEAT_MS);

  let reason: 'client_disconnect' | 'timeout' | null = null;
  const controller = new AbortController();
  const abort = (why: 'client_disconnect' | 'timeout') => {
    if (controller.signal.aborted) return;
    reason = why;
    controller.abort();
  };
  const onClientClose = () => {
    clientGone = true;
    abort('client_disconnect');
  };
  reply.raw.on('close', onClientClose);

  return {
    send,
    gone: () => clientGone,
    signal: controller.signal,
    abortReason: () => reason,
    timeout: () => abort('timeout'),
    fail(err) {
      if (reason === 'client_disconnect') return;
      if (reason === 'timeout') {
        send('error', {
          code: 'AI_TIMEOUT',
          message: `The AI took too long to respond (waited ${TURN_WATCHDOG_MS / 1000}s). Try again or simplify the request.`,
        });
      } else {
        send('error', { message: err instanceof Error ? err.message : String(err) });
      }
    },
    close() {
      clearInterval(heartbeat);
      reply.raw.off('close', onClientClose);
      if (!reply.raw.destroyed) reply.raw.end();
    },
  };
}

/** How far a run got. Filled as it goes, so it also holds when the run throws. */
export interface ChatRun {
  steps: number;
  provider: ChatProvider | null;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  /** The text after the last tool call. */
  answer: string;
  stepLimit: boolean;
}

export const newChatRun = (): ChatRun => ({ steps: 0, provider: null, calls: [], answer: '', stepLimit: false });

export interface ChatRunOptions {
  stream: ChatStream;
  /** The provider the AI policy allows; asked again when Claude is out. */
  resolve: () => Promise<ChatProvider>;
  /** Depends on the provider (pacing, tools, search hints). */
  prompt: (provider: ChatProvider) => string;
  tools: (provider: ChatProvider) => ToolSpec[];
  messages: NormalizedMessage[];
  /** Runs one tool call and tells the stream about it as the surface wants it. Its text goes to the model. */
  execute: (call: NormalizedToolCall, provider: ChatProvider) => Promise<string>;
  maxSteps?: number;
  /** A chat that has to end in an answer (#810): its last step runs with tools off and this rule added. */
  lastStepRule?: string;
  /** Before each step; throws when this provider may no longer get the content. */
  check?: (provider: ChatProvider) => Promise<void>;
}

export async function runChatSteps(run: ChatRun, o: ChatRunOptions): Promise<void> {
  const { stream, messages } = o;
  const maxSteps = o.maxSteps ?? MAX_STEPS;
  let provider = await o.resolve();
  let systemPrompt = o.prompt(provider);
  let fellBack = false;
  for (let step = 0; step < maxSteps; step++) {
    let assistantText = '';
    let firstToolCall: NormalizedToolCall | null = null;
    // Claude went out since this request resolved it (an earlier turn,
    // or another request): go straight to the local model.
    if (provider.name === 'anthropic' && claudeOutage()) {
      provider = await o.resolve();
      systemPrompt = o.prompt(provider);
    }
    await o.check?.(provider);

    // Watchdog: trip if the provider goes silent for too long. Reset on
    // every event we receive. With Ollama's non-streaming runTurn the
    // *only* event arrival is the end of the upstream completion, so the
    // watchdog effectively caps total turn time; with Anthropic streaming
    // the deltas arrive in milliseconds and the watchdog never trips.
    let watchdog: NodeJS.Timeout | null = null;
    const armWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => stream.timeout(), TURN_WATCHDOG_MS);
    };
    armWatchdog();

    const lastStep = o.lastStepRule !== undefined && step === maxSteps - 1;
    run.steps++;
    run.provider = provider;
    try {
      for await (const ev of provider.runTurn({
        systemPrompt: lastStep ? `${systemPrompt}\n\n${o.lastStepRule}` : systemPrompt,
        messages,
        tools: o.tools(provider),
        ...(lastStep ? { toolChoice: 'none' as const } : {}),
        signal: stream.signal,
        interactive: true,
      })) {
        armWatchdog();
        if (ev.type === 'text_delta') {
          assistantText += ev.text;
          stream.send('delta', { content: ev.text });
        } else if (ev.type === 'tool_call') {
          // Only the first tool call per turn — keeps both providers
          // consistent and matches the legacy 14B-stable behavior.
          if (!firstToolCall) firstToolCall = ev.toolCall;
        }
      }
    } catch (err) {
      // Claude refused before saying anything this turn: redo the turn on
      // the local model. Once text has streamed, switching would garble it.
      const next = assistantText || firstToolCall ? null : await providerAfterFailure(err, provider, o.resolve);
      if (next) {
        provider = next;
        systemPrompt = o.prompt(provider);
        fellBack = true;
        step--;
        run.steps--;
        continue;
      }
      if (fellBack && err instanceof Error && err.constructor === Error) throw bothFailedError(err);
      throw err;
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }

    // Append the assistant turn so the next provider call sees the history.
    // Skip turns with neither text nor a tool call — Anthropic rejects empty
    // text blocks, and replaying a no-op turn next request would 400.
    if (assistantText || firstToolCall) {
      messages.push({ role: 'assistant', content: assistantText, toolCalls: firstToolCall ? [firstToolCall] : [] });
    }

    if (!firstToolCall) {
      // With tools off, a local model may still write its call as text
      // (vLLM does not parse calls under tool_choice none): not an answer.
      if (lastStep && isToolCallText(assistantText)) run.stepLimit = true;
      else run.answer = assistantText;
      return;
    }
    // Tools were off: a call now is not run — the reader gets "couldn't finish".
    if (lastStep) {
      run.stepLimit = true;
      return;
    }
    run.calls.push({ name: firstToolCall.name, args: firstToolCall.args ?? {} });

    // If this was the final allowed iteration and the model still wants
    // to call tools, we'll execute this one but mark that we ran out of
    // room to let it summarise — surface that to the UI as step_limit.
    if (step === maxSteps - 1) run.stepLimit = true;

    const result = await o.execute(firstToolCall, provider);
    messages.push({ role: 'tool', toolCallId: firstToolCall.id, toolName: firstToolCall.name, content: result });

    if (stream.gone()) return;
  }
}

/** A turn of the conversation as the panel sends it back: its tool calls with their results. */
export interface PriorTurn {
  role: string;
  content: string;
  toolCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown>; result?: unknown }>;
}

/**
 * The earlier turns for the provider, tool calls and results included, so
 * the model sees what it already did and does not do it again. A call
 * without a result is dropped — Anthropic rejects an unmatched tool_use.
 */
export function priorMessages(turns: PriorTurn[]): NormalizedMessage[] {
  const messages: NormalizedMessage[] = [];
  for (let mIdx = 0; mIdx < turns.length; mIdx++) {
    const m = turns[mIdx];
    if (m.role !== 'assistant') {
      messages.push({ role: 'user' as const, content: m.content });
      continue;
    }
    const completed = (m.toolCalls ?? []).filter((tc) => tc.result !== undefined);
    const toolCalls: NormalizedToolCall[] = completed.map((tc, i) => ({
      id: tc.id ?? `prior-${mIdx}-${i}`,
      name: tc.name,
      args: tc.args ?? {},
    }));
    messages.push({ role: 'assistant' as const, content: m.content, toolCalls });
    for (let i = 0; i < completed.length; i++) {
      const tc = completed[i];
      messages.push({
        role: 'tool' as const,
        toolCallId: toolCalls[i].id,
        toolName: tc.name,
        content: typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result),
      });
    }
  }
  return messages;
}
