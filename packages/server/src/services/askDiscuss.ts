/**
 * Discuss (Questions 6): one open ask talked through with the AI, streamed.
 * The rules and the prompt are core askDiscuss.ts; the tool-use loop is the
 * chat's (ai/chatRun.ts).
 *
 *   who     — whoever may answer the ask: edit on its map, or a reader it is
 *             routed to. The map's AI policy decides the model.
 *   seed    — the ask as the inbox has it (its last check, a re-check asked),
 *             and its ticket node — read here, never taken from the client.
 *   tools   — read-only (DISCUSS_CHAT_TOOLS), as the person: what they can
 *             open, the AI can read. Plus two of its own:
 *             propose_answer — the answer the person confirms on the card;
 *               the card sends it through the answer route. Nothing here
 *               answers the ask.
 *             request_recheck — the fleet's check pass looks again at what
 *               needs host access (services/recommendAsk requestRecheck);
 *               only with edit on the map, as a check needs.
 *   budget  — the last of MAX_STEPS has no tools: the turn ends in an answer.
 *   events  — the chat's (delta, tool_call, tool_result, step_limit, done,
 *             error) and `proposal` { proposal }, `recheck` { recheck }.
 */
import { z } from 'zod';
import type { FastifyReply } from 'fastify';
import {
  DISCUSS_ACTIONS,
  DISCUSS_DECISION_MAX,
  DISCUSS_LAST_STEP_RULE,
  DISCUSS_PROPOSE_TOOL,
  DISCUSS_RECHECK_TOOL,
  DISCUSS_WHY_MAX,
  ASK_RECHECK_MAX,
  discussSeed,
  discussSystemPrompt,
  isPersonStepAsk,
  parseDiscussProposal,
} from '@mindblown/core';
import type { AskRow, DiscussTicket, Node as CoreNode } from '@mindblown/core';
import { defineTool, type ToolSpec } from '@mindblown/tool-kit';
import type { AskKey } from '../db/asks.js';
import * as fleetEntityDb from '../db/fleets.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import { capabilitiesForMap, getMapAiPolicy, resolveProviderForMap } from '../ai/policy.js';
import { MAX_STEPS, newChatRun, openChatStream, priorMessages, runChatSteps, type PriorTurn } from '../ai/chatRun.js';
import { executeTool, getDiscussToolSpecs } from '../ai/tools.js';
import { answerAccess, type RoutingError } from './askRouting.js';
import { openRow, requestRecheck } from './recommendAsk.js';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** A conversation about one question stays short; this bounds what a client can send back. */
export const DISCUSS_MAX_TURNS = 40;
const TURN_MAX_CHARS = 8000;

/** Opens the conversation when the person has not said anything yet. */
export const DISCUSS_OPENING = 'Let us talk this question through. What do you make of it — is the recommendation right?';
/** The same for one of the person's to-dos (Questions 9). */
export const DISCUSS_STEP_OPENING = 'Let us talk this to-do through. What is actually left for me to do — and could the fleet do it instead?';
/** The same for a review of what was built (Delegate 3/3). */
export const DISCUSS_REVIEW_OPENING = 'Let us talk this review through. Does what was built match the idea — what is the same, and what is different?';

const proposeSpec = defineTool({
  name: DISCUSS_PROPOSE_TOOL,
  description:
    'Propose the answer you and the person agreed on. They see it with a Confirm button; it is recorded only when they press it. Call once, then stop and wait.',
  schema: {
    action: z.enum(DISCUSS_ACTIONS).optional().describe('answered (default) | obsolete = the question no longer applies | later = put it off'),
    decision: z.string().max(DISCUSS_DECISION_MAX).optional().describe('For answered: an option of the ask spelled as the option (a note after " — " is fine), or the answer in the person\'s words. For obsolete: why, optional'),
    next: z.enum(['fleet', 'done', 'mine']).optional().describe('Only when the answer means it and the option does not say it: done = close the ticket, mine = the person does it, fleet = back to the queue'),
    why: z.string().max(DISCUSS_WHY_MAX).describe('One or two sentences: why this answer'),
  },
  handler: async () => 'Error: answered by the Discuss route',
});

const recheckSpec = defineTool({
  name: DISCUSS_RECHECK_TOOL,
  description:
    "Ask the fleet's check pass to verify something only a host can show (a secret set, a service live, a login working). It looks on its next round and writes a new check on this ask; you do not get the result in this conversation.",
  schema: {
    question: z.string().max(ASK_RECHECK_MAX).describe('What to verify, in plain words — e.g. "Is the OAuth login to Zendesk live on support1?"'),
  },
  handler: async () => 'Error: answered by the Discuss route',
});

export interface DiscussInput {
  mapId: string;
  askId: string;
  messages: PriorTurn[];
}

/** The turns as sent, checked; a string is why they are refused. */
export function parseDiscussTurns(raw: unknown): PriorTurn[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return 'messages must be a list';
  if (raw.length > DISCUSS_MAX_TURNS) return `A discussion holds up to ${DISCUSS_MAX_TURNS} turns — confirm an answer or start again`;
  const out: PriorTurn[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') return 'each message needs role and content';
    const t = m as Record<string, unknown>;
    if ((t.role !== 'user' && t.role !== 'assistant') || typeof t.content !== 'string') return 'each message needs role (user | assistant) and content';
    if (t.content.length > TURN_MAX_CHARS) return `a message is over ${TURN_MAX_CHARS} characters`;
    const calls = Array.isArray(t.toolCalls) ? (t.toolCalls as PriorTurn['toolCalls'])!.filter((c) => c && typeof c.name === 'string') : undefined;
    out.push({ role: t.role, content: t.content, ...(calls && t.role === 'assistant' ? { toolCalls: calls } : {}) });
  }
  if (out.length > 0 && out[out.length - 1].role !== 'user') return 'the last message must be the person\'s';
  return out;
}

function ticketOf(row: AskRow, nodes: CoreNode[]): DiscussTicket | null {
  const id = row.ask.unblocks.node_id;
  if (!id || !UUID.test(id)) return null;
  const n = nodes.find((x) => x.id.toLowerCase() === id.toLowerCase());
  return n ? { id: n.id, text: n.text, status: n.status ?? null, description: n.description ?? null, blockedReason: n.blockedReason ?? null } : null;
}

/**
 * Who may discuss, and the ask — or why not, as a plain HTTP status before
 * the stream opens.
 */
export async function prepareDiscussion(userId: string, mapId: string, askId: string): Promise<{ key: AskKey; row: AskRow; canRecheck: boolean } | RoutingError> {
  const access = await answerAccess(userId, mapId, askId, 'answered');
  if ('status' in access) return access;
  const fleetId = await fleetEntityDb.getMapFleetId(mapId);
  if (!fleetId) return { status: 404, code: 'ASK_NOT_FOUND', message: `No open ask ${askId}` };
  const key: AskKey = { fleetId, mapId, askId };
  const row = await openRow(key);
  if (!row) return { status: 404, code: 'ASK_NOT_FOUND', message: `No open ask ${askId}` };
  if (!(await capabilitiesForMap(mapId)).chat) {
    const policy = await getMapAiPolicy(mapId);
    return {
      status: 503,
      code: 'AI_POLICY',
      message: policy === 'none' ? 'AI is disabled for this map by its AI policy.' : 'This map allows only a local model and none is configured.',
    };
  }
  const canRecheck = permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit');
  return { key, row, canRecheck };
}

/** Runs one turn of the discussion on an open SSE stream. The caller ran prepareDiscussion. */
export async function streamDiscussion(
  reply: FastifyReply,
  userId: string,
  prepared: { key: AskKey; row: AskRow; canRecheck: boolean },
  turns: PriorTurn[],
): Promise<void> {
  const { key, row, canRecheck } = prepared;
  const mapId = key.mapId!;
  const stream = openChatStream(reply);
  const { send } = stream;
  const run = newChatRun();
  try {
    const detail = await mapDb.getMap(mapId);
    if (!detail) {
      send('error', { message: 'Map not found' });
      return;
    }
    const seed = discussSeed(row, { mapId, mapName: detail.map.name, ticket: ticketOf(row, detail.nodes) });
    const step = isPersonStepAsk(row.ask);
    const review = !!row.ask.review;
    const system = discussSystemPrompt(seed, { canRecheck, step, review });
    const own: ToolSpec[] = [proposeSpec as unknown as ToolSpec, ...(canRecheck ? [recheckSpec as unknown as ToolSpec] : [])];
    const messages = priorMessages(turns.length > 0 ? turns : [{ role: 'user', content: review ? DISCUSS_REVIEW_OPENING : step ? DISCUSS_STEP_OPENING : DISCUSS_OPENING }]);
    let proposed = false;
    await runChatSteps(run, {
      stream,
      resolve: () => resolveProviderForMap(mapId),
      prompt: () => system,
      tools: (p) => [...getDiscussToolSpecs(p), ...own],
      messages,
      lastStepRule: DISCUSS_LAST_STEP_RULE,
      execute: async (call, provider) => {
        send('tool_call', { id: call.id, name: call.name, args: call.args });
        let result: string;
        if (call.name === DISCUSS_PROPOSE_TOOL) {
          const p = parseDiscussProposal(call.args, row.ask);
          if (typeof p === 'string') result = `Refused: ${p}. Fix it and call ${DISCUSS_PROPOSE_TOOL} again.`;
          else if (proposed) result = 'Refused: you already proposed an answer this turn. Stop and wait for the person.';
          else {
            proposed = true;
            send('proposal', { proposal: p });
            result = 'Shown to the person with a Confirm button. Nothing is recorded until they press it. Stop here: one short line, then wait.';
          }
        } else if (call.name === DISCUSS_RECHECK_TOOL) {
          if (!canRecheck) result = 'Refused: only someone who may edit the map can ask the check pass to look again.';
          else {
            const r = await requestRecheck(userId, key, call.args?.question);
            if ('status' in r) result = `Refused: ${r.message}`;
            else {
              send('recheck', { recheck: r });
              result = `Asked. The fleet's check pass looks on its next round and writes a new check on this ask: "${r.question}". You will not see its result in this conversation.`;
            }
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
