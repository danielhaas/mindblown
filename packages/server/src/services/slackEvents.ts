/**
 * Ask MindBlown from Slack (#705) — Slack's Events API: an @mention in a
 * channel or a message in the bot's DM goes to the in-app AI chat as the
 * person who wrote it (their linked MindBlown account, their rights), and
 * the answer comes back in a thread under the message.
 *
 * Which maps may be asked about: in a DM, every map the person can view;
 * in a channel only the maps connected to it (#692) — the answer is read by
 * everyone there, who already get those maps' activity; another map is
 * refused there ("ask me in a DM"). Among those:
 *   1. the map the message names ("Loke-Support: what's open?");
 *   2. the only one;
 *   3. the map this person last asked about from Slack.
 * Otherwise the reply asks them to name one.
 *
 * A conversation is remembered (#707, slack_threads): a channel thread
 * (follow-ups @mention the bot again — it hears nothing else there), or the
 * DM, which ends after DM_CONVERSATION_IDLE_MS of quiet. The chat gets the
 * earlier turns; a follow-up stays on the conversation's map unless it
 * names another, which starts a new one. A ticket's thread in a connected
 * channel (slack_ticket_threads) is a conversation too: a reply there goes
 * to the chat on that ticket's map, the first turn naming the ticket. The route acks at once (Slack gives up after three seconds and
 * retries); the work runs after it (`after`).
 */
import * as slackDb from '../db/slack.js';
import { channelMapIds } from '../db/slackChannel.js';
import * as threadDb from '../db/slackTicketThreads.js';
import * as hookDb from '../db/webhooks.js';
import * as mapDb from '../db/maps.js';
import * as permDb from '../db/permissions.js';
import { slackCall } from '../lib/slack.js';

/** Runs one chat request as `userId` on `mapId` — the conversation so far, the new question last; resolves to the assistant's text. */
export type SlackChatRunner = (userId: string, mapId: string, messages: slackDb.SlackTurn[]) => Promise<ChatReply>;

export interface ChatReply {
  text: string;
  toolCalls: NonNullable<slackDb.SlackTurn['toolCalls']>;
}
/** A kept tool result is cut to this — enough to see what was done. */
const TOOL_RESULT_CHARS_MAX = 600;
/** …except an intake draft (#709): its fields are what the accept on the next message writes. */
const INTAKE_RESULT_CHARS_MAX = 6000;

/** A DM conversation ends after this much quiet; a channel thread is its own conversation. */
export const DM_CONVERSATION_IDLE_MS = 30 * 60_000;
/**
 * A reply in a channel thread without @MindBlown is answered only while the
 * bot's conversation there is this fresh: a question it just asked gets its
 * answer, people talking among themselves in an old thread are left alone.
 */
export const THREAD_FOLLOWUP_MS = 30 * 60_000;
/** Turns kept per conversation (question + answer = 2), and the length of one kept answer. */
export const THREAD_TURNS_MAX = 20;
const TURN_CHARS_MAX = 2000;

export interface SlackEventOutcome {
  /** The HTTP body for Slack — at once. */
  ack: unknown;
  /** The work, run after the ack went out. */
  after?: () => Promise<void>;
}

interface SlackMessageEvent {
  type?: string;
  channel_type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  text?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
}

/** Slack's reply text cap is 40k; keep answers readable. */
export const SLACK_ANSWER_MAX = 3800;

/** event_id → seen: Slack resends an event it thinks was not acked. */
const seen = new Map<string, number>();
const SEEN_MS = 10 * 60_000;
/** Slack user → the map they last asked about. */
const lastMap = new Map<string, string>();

export function resetSlackEventsForTests(): void {
  seen.clear();
  lastMap.clear();
}

/** The chat's markdown, as Slack mrkdwn: **bold** → *bold*, [t](u) → <u|t>, # Heading → *Heading*. */
export function toSlackMrkdwn(md: string): string {
  // Escaped first: only the links built below are Slack markup.
  let s = slackEscape(md.replace(/\r\n/g, '\n'));
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');
  s = s.replace(/\*\*(.+?)\*\*/g, '*$1*');
  s = s.replace(/__(.+?)__/g, '*$1*');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>');
  s = s.replace(/^(\s*)[-*]\s+/gm, '$1• ');
  s = s.trim();
  return s.length > SLACK_ANSWER_MAX ? `${s.slice(0, SLACK_ANSWER_MAX - 1)}…` : s;
}

/** The message without the bot's @mention. */
export function questionText(text: string | undefined): string {
  return (text ?? '').replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, ' ').replace(/\s+/g, ' ').trim();
}

export type MapChoice = { mapId: string; mapName: string } | { ask: string };

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text names this map as a whole word ("Ops" in "Ops status", not in "stops"). */
export function namesMap(text: string, name: string): boolean {
  const n = name.trim();
  if (n.length < 3) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${reEscape(n)}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
}

/** The text starts with the map's name ("Loke-Support: what's open?"). */
export function startsWithName(text: string, name: string): boolean {
  const n = name.trim();
  if (n.length < 3) return false;
  return new RegExp(`^${reEscape(n)}($|[^\\p{L}\\p{N}])`, 'iu').test(text.trim());
}

/** Text as Slack shows it, not as control sequences: `<!channel>`, `<@U…>` or `<url|label>` from a node title stay text. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Which map a Slack question is about (see the header). Exported for tests. */
export async function chooseMap(
  userId: string,
  slackUserId: string,
  text: string,
  channel: string | null,
  threadMapId?: string | null,
  ticketMapId?: string | null,
): Promise<MapChoice> {
  const mine = (await mapDb.listMapsForUser(userId)).filter((m) => !m.archivedAt);
  const pick = (id: string | undefined) => (id ? mine.find((m) => m.id === id) : undefined);
  // In a channel the answer is posted where everyone in it reads along, and
  // they need not be MindBlown users: only the maps connected to that channel
  // (whose activity it gets already) — any other map in a DM. A ticket thread
  // there also has its ticket's map: a workspace-wide connection posts it.
  const connected = channel ? [...new Set([...(await channelMapIds(channel)), ...(ticketMapId ? [ticketMapId] : [])])] : [];
  const allowed = channel ? connected.map(pick).filter((m): m is NonNullable<typeof m> => !!m) : mine;
  if (channel && allowed.length === 0) {
    return { ask: 'This channel is not connected to a map you can see. Ask me in a DM, or connect the channel in the map\'s Settings → Slack channels.' };
  }
  // "Name: question" (the form the replies teach) — refused in a channel for a map not connected there.
  const leading = mine.filter((m) => startsWithName(text, m.name)).sort((a, b) => b.name.length - a.name.length)[0];
  if (channel && leading && !allowed.includes(leading)) {
    return { ask: `In this channel I only talk about ${allowed.map((m) => slackEscape(m.name)).join(', ')} — ask me about that map in a DM.` };
  }
  const named = leading ?? allowed.filter((m) => namesMap(text, m.name)).sort((a, b) => b.name.length - a.name.length)[0];
  let map: (typeof mine)[number] | undefined = named;
  // A follow-up in a conversation stays on its map — if this person may ask about it here.
  map ??= allowed.find((m) => m.id === threadMapId);
  if (!map && allowed.length === 1) map = allowed[0];
  map ??= allowed.find((m) => m.id === lastMap.get(slackUserId));
  if (!map) {
    const names = allowed.slice(0, 10).map((m) => `• ${slackEscape(m.name)}`).join('\n');
    return {
      ask: allowed.length
        ? `Which map? Start with its name, e.g. "${slackEscape(allowed[0].name)}: what's the status?"\n${names}`
        : 'You have no map in MindBlown yet.',
    };
  }
  // listMapsForUser has created + shared; a revoked share must not linger in lastMap.
  if (map.createdBy !== userId && !permDb.hasPermission(await permDb.getPermission(map.id, userId), 'view')) {
    return { ask: `You no longer have access to ${slackEscape(map.name)}.` };
  }
  lastMap.set(slackUserId, map.id);
  // Escaped: it goes into Slack text.
  return { mapId: map.id, mapName: slackEscape(map.name) };
}

/** In a thread when `threadTs` is set; top level (the DM) otherwise. */
function reply(channel: string, threadTs: string | undefined, text: string) {
  return slackCall('chat.postMessage', { channel, ...(threadTs ? { thread_ts: threadTs } : {}), text, unfurl_links: false });
}

/** A ticket thread a reply came in: which map and ticket "this" is. */
interface TicketContext {
  mapId: string;
  nodeId: string;
  nodeText: string;
}

async function answer(ev: SlackMessageEvent, chat: SlackChatRunner, ticket?: TicketContext): Promise<void> {
  const channel = ev.channel!;
  const isDm = ev.channel_type === 'im';
  // A channel answers in the thread under the question; the DM reads like a chat (a reply in a DM thread stays in it).
  const threadTs = isDm ? ev.thread_ts : (ev.thread_ts ?? ev.ts!);
  const threadKey = threadTs ?? 'dm';
  const userId = await slackDb.linkedPerson(ev.user!);
  if (!userId) {
    await reply(channel, threadTs, 'I only answer people whose Slack account is linked to MindBlown: in MindBlown open Settings → Slack and link it, then ask again.');
    return;
  }
  const text = questionText(ev.text);
  if (!text) {
    await reply(channel, threadTs, 'Ask me something about a map, e.g. "what is blocked?" or "Loke-Support: what\'s the status?"');
    return;
  }
  let thread = await slackDb.getThread(channel, threadKey);
  if (thread && threadKey === 'dm' && Date.now() - thread.updatedAt.getTime() > DM_CONVERSATION_IDLE_MS) thread = null;
  const choice = await chooseMap(userId, ev.user!, text, isDm ? null : channel, thread?.mapId ?? ticket?.mapId, ticket?.mapId);
  if ('ask' in choice) {
    await reply(channel, threadTs, choice.ask);
    return;
  }
  // Something to look at while the model works; replaced by the answer.
  const placeholder = await reply(channel, threadTs, `_Looking at ${choice.mapName}…_`);
  let out: string;
  try {
    // Another map named: a new conversation.
    const history = thread && thread.mapId === choice.mapId ? thread.messages : [];
    // A ticket thread's first turn names the ticket: "this" means it.
    const aboutTicket = ticket && history.length === 0 && choice.mapId === ticket.mapId;
    const asked: slackDb.SlackTurn = {
      role: 'user',
      content: aboutTicket ? `(This Slack thread is about the ticket "${ticket.nodeText}", node id ${ticket.nodeId}.)\n${text}` : text,
    };
    const r = await chat(userId, choice.mapId, [...history, asked]);
    const said = r.text.trim();
    out = said ? `*${choice.mapName}* · ${toSlackMrkdwn(said)}` : `*${choice.mapName}* · (no answer)`;
    if (said) {
      const toolCalls = r.toolCalls.map((c) => ({
        ...c,
        result: c.result.slice(0, c.name === 'ticket_intake' ? INTAKE_RESULT_CHARS_MAX : TOOL_RESULT_CHARS_MAX),
      }));
      const kept = [...history, asked, { role: 'assistant' as const, content: said.slice(0, TURN_CHARS_MAX), toolCalls }].slice(-THREAD_TURNS_MAX);
      await slackDb.saveThread(channel, threadKey, choice.mapId, kept).catch((err) => console.warn('[slack] conversation not saved:', err instanceof Error ? err.message : err));
    }
  } catch (err) {
    out = `Could not answer on ${choice.mapName}: ${slackEscape(err instanceof Error ? err.message : String(err))}`;
  }
  if (placeholder.ok && placeholder.ts) {
    const res = await slackCall('chat.update', { channel: placeholder.channel ?? channel, ts: placeholder.ts, text: out });
    if (res.ok) return;
  }
  await reply(channel, threadTs, out);
}

/**
 * The text @mentions someone. In a thread reply: the bot — that copy comes as
 * app_mention and is answered there — or a colleague: people talking to each
 * other, not to MindBlown.
 */
function mentionsAnyone(text: string | undefined): boolean {
  return /<@[A-Z0-9]+/.test(text ?? '');
}

/**
 * A ticket thread under this parent of a connection still pointed at this
 * channel (active, grouping by ticket) and still covering the ticket's map
 * (that map; a workspace-wide one: a map of that workspace) — not one a
 * moved or removed connection left behind.
 */
async function ticketThreadHere(channel: string, parentTs: string): Promise<threadDb.TicketThread | null> {
  const t = await threadDb.threadByParent(channel, parentTs);
  if (!t) return null;
  const sub = await hookDb.getSubscription(t.subscriptionId);
  if (!sub?.active || !sub.groupByTicket || sub.url !== `slack:${channel}`) return null;
  const covers = sub.mapId ? sub.mapId === t.mapId : (await hookDb.workspaceOfMap(t.mapId)) === sub.workspaceId;
  return covers ? t : null;
}

/**
 * A reply in a channel thread, no @mention: answered when it is MindBlown's
 * conversation there — or a ticket's thread of a connection to this
 * channel — recent (the last post in it), and the writer is linked.
 * Anything else in the channel is dropped unread — no reply, nothing stored.
 */
async function answerThreadReply(ev: SlackMessageEvent, chat: SlackChatRunner, now: number): Promise<void> {
  const [thread, ticket] = await Promise.all([slackDb.getThread(ev.channel!, ev.thread_ts!), ticketThreadHere(ev.channel!, ev.thread_ts!)]);
  const last = Math.max(thread?.updatedAt.getTime() ?? 0, ticket?.lastPostAt.getTime() ?? 0);
  if ((!thread && !ticket) || now - last > THREAD_FOLLOWUP_MS) return;
  if (!(await slackDb.linkedPerson(ev.user!))) return;
  await answer(ev, chat, ticket ? { mapId: ticket.mapId, nodeId: ticket.nodeId, nodeText: ticket.nodeText } : undefined);
}

/**
 * An @mention. In a ticket's thread it is about that ticket, as a reply
 * without the mention is (answerThreadReply) — also when only a
 * workspace-wide connection posts there and channelMapIds has no map.
 * chooseMap still checks the writer may view the ticket's map.
 */
async function answerMention(ev: SlackMessageEvent, chat: SlackChatRunner): Promise<void> {
  const inThread = ev.thread_ts && ev.thread_ts !== ev.ts;
  const ticket = inThread ? await ticketThreadHere(ev.channel!, ev.thread_ts!) : null;
  await answer(ev, chat, ticket ? { mapId: ticket.mapId, nodeId: ticket.nodeId, nodeText: ticket.nodeText } : undefined);
}

/** One Events API request (already signature-checked). */
export function handleSlackEvent(body: unknown, chat: SlackChatRunner, now = Date.now()): SlackEventOutcome {
  const b = (body ?? {}) as {
    type?: string;
    challenge?: unknown;
    event_id?: string;
    event?: SlackMessageEvent;
  };
  if (b.type === 'url_verification') return { ack: { challenge: typeof b.challenge === 'string' ? b.challenge : '' } };
  if (b.type !== 'event_callback' || !b.event) return { ack: {} };
  for (const [id, at] of seen) if (now - at > SEEN_MS) seen.delete(id);
  if (b.event_id) {
    if (seen.has(b.event_id)) return { ack: {} };
    seen.set(b.event_id, now);
  }
  const ev = b.event;
  // Not the bot itself, not edits / joins / other subtypes.
  // A thread reply also sent to the channel (thread_broadcast) is still a reply.
  const broadcast = ev.subtype === 'thread_broadcast';
  if (ev.bot_id || (ev.subtype && !broadcast) || !ev.user || !ev.channel || !ev.ts) return { ack: {} };
  const wanted = !broadcast && (ev.type === 'app_mention' || (ev.type === 'message' && ev.channel_type === 'im'));
  if (wanted) return { ack: {}, after: () => (ev.type === 'app_mention' ? answerMention(ev, chat) : answer(ev, chat)) };
  // message.channels / message.groups: only a thread reply that @mentions nobody.
  const inChannel = ev.type === 'message' && (ev.channel_type === 'channel' || ev.channel_type === 'group');
  if (inChannel && ev.thread_ts && ev.thread_ts !== ev.ts && !mentionsAnyone(ev.text)) {
    return { ack: {}, after: () => answerThreadReply(ev, chat, now) };
  }
  return { ack: {} };
}
