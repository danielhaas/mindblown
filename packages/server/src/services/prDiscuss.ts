/**
 * Discuss on a PR (Questions 10): one fleet PR that waits on a person,
 * talked through with the AI on the Questions page, streamed. The rules and
 * the prompt are core prDiscuss.ts; the tool-use loop is the chat's
 * (ai/chatRun.ts), as in Discuss on an ask (services/askDiscuss.ts).
 *
 *   who     — edit on the map (the route's guard), like a merge. The map's
 *             AI policy decides the model.
 *   seed    — pr_summary and the newest merge-risk review, read here, never
 *             taken from the client.
 *   tools   — read-only (DISCUSS_CHAT_TOOLS), as the person. Plus
 *             propose_answer: "Merge" or "Leave it", which the row shows
 *             with Confirm. Confirm on Merge is the row's own merge call
 *             (POST …/pr/merge) — nothing here merges.
 *   events  — the chat's (delta, tool_call, tool_result, step_limit, done,
 *             error) and `proposal` { proposal }.
 */
import { z } from 'zod';
import type { FastifyReply } from 'fastify';
import {
  DISCUSS_LAST_STEP_RULE,
  DISCUSS_PROPOSE_TOOL,
  DISCUSS_WHY_MAX,
  PR_DISCUSS_DECISIONS,
  PR_DISCUSS_OPENING,
  parsePrDiscussProposal,
  prDiscussSeed,
  prDiscussSystemPrompt,
} from '@mindblown/core';
import type { MergeReview, PrSummary } from '@mindblown/core';
import { defineTool, type ToolSpec } from '@mindblown/tool-kit';
import * as mapDb from '../db/maps.js';
import { capabilitiesForMap, getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import { MAX_STEPS, newChatRun, openChatStream, priorMessages, runChatSteps, type PriorTurn } from '../ai/chatRun.js';
import { executeTool, getDiscussToolSpecs } from '../ai/tools.js';
import { mergerRefusal, prSummary, type PrMergeError } from './prMerge.js';
import { getReview } from './mergeRisk.js';

const proposeSpec = defineTool({
  name: DISCUSS_PROPOSE_TOOL,
  description: 'Propose what to do with the PR, as you and the person agreed. They see it with a Confirm button; nothing happens until they press it. Call once, then stop and wait.',
  schema: {
    decision: z.enum(PR_DISCUSS_DECISIONS).describe('Merge = merge the head the person sees (once CI is green, while it runs) | Leave it = do not merge now'),
    why: z.string().max(DISCUSS_WHY_MAX).describe('One or two sentences: why'),
  },
  handler: async () => 'Error: answered by the Discuss route',
});

export interface PreparedPrDiscussion {
  mapId: string;
  pr: PrSummary;
  review: MergeReview | null;
  mapName: string;
  canMerge: boolean;
}

export type PrDiscussError = { status: 400 | 403 | 404 | 502 | 503; code: string; message: string };

/** The PR, its review and who may merge — or why not, as a plain HTTP status before the stream opens. The route's guard checked edit. */
export async function preparePrDiscussion(userId: string, mapId: string, nodeId: string): Promise<PreparedPrDiscussion | PrDiscussError> {
  if (!(await capabilitiesForMap(mapId)).chat) {
    const policy = await getMapAiPolicy(mapId);
    return {
      status: 503,
      code: 'AI_POLICY',
      message: policy === 'none' ? 'AI is disabled for this map by its AI policy.' : 'This map allows only a local model and none is configured.',
    };
  }
  const pr = await prSummary(mapId, nodeId);
  if ('code' in pr) return pr as PrMergeError;
  const [review, map, refusal] = await Promise.all([getReview(mapId, nodeId), mapDb.getMapSettings(mapId), mergerRefusal(userId, mapId)]);
  return { mapId, pr, review: 'code' in review ? null : review, mapName: map?.name ?? 'this map', canMerge: !refusal };
}

/** Runs one turn of the discussion on an open SSE stream. The caller ran preparePrDiscussion. */
export async function streamPrDiscussion(reply: FastifyReply, userId: string, prepared: PreparedPrDiscussion, turns: PriorTurn[]): Promise<void> {
  const { mapId, pr, review, mapName, canMerge } = prepared;
  const stream = openChatStream(reply);
  const { send } = stream;
  const run = newChatRun();
  try {
    const system = prDiscussSystemPrompt(prDiscussSeed(pr, review, { mapName, canMerge }));
    const messages = priorMessages(turns.length > 0 ? turns : [{ role: 'user', content: PR_DISCUSS_OPENING }]);
    let proposed = false;
    await runChatSteps(run, {
      stream,
      resolve: () => resolveProviderForMap(mapId),
      prompt: () => system,
      tools: (p) => [...getDiscussToolSpecs(p), proposeSpec as unknown as ToolSpec],
      messages,
      lastStepRule: DISCUSS_LAST_STEP_RULE,
      execute: async (call, provider) => {
        send('tool_call', { id: call.id, name: call.name, args: call.args });
        let result: string;
        if (call.name === DISCUSS_PROPOSE_TOOL) {
          const p = parsePrDiscussProposal(call.args);
          if (typeof p === 'string') result = `Refused: ${p}. Fix it and call ${DISCUSS_PROPOSE_TOOL} again.`;
          else if (proposed) result = 'Refused: you already proposed this turn. Stop and wait for the person.';
          else {
            proposed = true;
            send('proposal', { proposal: p });
            result = 'Shown to the person with a Confirm button. Nothing happens until they press it. Stop here: one short line, then wait.';
          }
        } else {
          try {
            result = await executeTool(call.name, call.args ?? {}, { userId, mapId, provider, surface: 'discuss' });
          } catch (err) {
            result = `Error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        send('tool_result', { id: call.id, name: call.name, result });
        return result;
      },
    });
    if (run.stepLimit) send('step_limit', { maxSteps: MAX_STEPS });
    send('done', {});
  } catch (err) {
    stream.fail(err);
  } finally {
    stream.close();
  }
}
