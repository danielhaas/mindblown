/**
 * The AI step before a proposal is filed (Contributions 2/5; rules in core
 * proposalIntake.ts). The reader wrote what should be different ("Suggest
 * a change" on a wiki paragraph) or what is missing ("Suggest an idea");
 * this returns, without writing anything:
 *
 *   - the proposal: title + 2–5 lines of what and why, and at most two
 *     questions when the request is unclear — the reader edits it, then
 *     files it through the normal propose route;
 *   - what already exists: open tickets and waiting proposals asking for
 *     the same (offered as a +1 instead — plusOne in services/proposals),
 *     and wiki pages that say the product already does it.
 *
 * Candidates come from the server, never from the model: the map's open
 * leaves and proposals, ranked by a plain text search (plus semantic search
 * where the map allows embeddings), and the wiki pages this reader may see
 * (reader visibility, Onboarding 2/6). The model only picks among them by
 * number and says why — so it cannot point at anything the reader may not
 * see. The reader's text goes in as fenced data, never as instructions.
 *
 * aiPolicy none (or no usable model): no AI — the proposal is the reader's
 * words as written and the matches are the plain search's best.
 */
import {
  MAX_PAGE_MATCHES,
  MAX_TICKET_MATCHES,
  PLAIN_MATCH_THRESHOLD,
  PROPOSAL_INTAKE_SYSTEM_PROMPT,
  UNCLEAR_REQUEST,
  isJunkRequest,
  isWikiPagePath,
  parseProposalIntakeReply,
  plainMatchReason,
  plainProposalDraft,
  proposalIntakeMessage,
  rankPageCandidates,
  rankTicketCandidates,
  validateProposalDraftInput,
  wikiTitle,
  type PageCandidate,
  type ProposalDraftInput,
  type ProposalDraftResult,
  type ProposalPageMatch,
  type ProposalTicketMatch,
  type TicketCandidate,
} from '@mindblown/core';
import { getMapAiPolicy, mapAllowsEmbeddings, resolveProviderForMap } from '../ai/policy.js';
import type { ChatProvider } from '../ai/providers/types.js';
import { semanticSearch as defaultSemanticSearch } from '../ai/embeddings.js';
import { listRepoDocs, readRepoDoc } from './repoDocs.js';
import { openTicketCandidates, type ProposalError } from './proposals.js';
import { decisionsForSuggestion } from './decisions.js';

/** How many tickets / pages the model gets to pick from. */
const TICKET_CANDIDATES = 8;
const PAGE_CANDIDATES = 5;
/** Pages read for the search — wiki pages first. */
const PAGES_READ = 40;
/** Cosine similarity from which a semantic hit joins the candidates. */
const SEMANTIC_MIN = 0.55;

export interface ProposalIntakeOptions {
  /** Test seam: the model; otherwise the one the map's AI policy allows. */
  provider?: ChatProvider;
  /** Test seam: the wiki pages this reader may see; otherwise read from the repo. */
  pages?: (mapId: string, userId: string) => Promise<PageCandidate[]>;
  /** Test seam. */
  semanticSearch?: typeof defaultSemanticSearch;
  /** Test seam: the earlier decisions matching the suggestion (Onboarding 4/6). */
  decisions?: typeof decisionsForSuggestion;
}

/** The pages of the repo the reader may see, wiki pages first, with their text. No repo: none. */
export async function readablePages(mapId: string, userId: string): Promise<PageCandidate[]> {
  try {
    const list = await listRepoDocs(mapId, userId);
    const paths = list.docs
      .map((d) => d.path)
      .sort((a, b) => Number(isWikiPagePath(b)) - Number(isWikiPagePath(a)))
      .slice(0, PAGES_READ);
    const docs = await Promise.all(paths.map((p) => readRepoDoc(mapId, p, userId).catch(() => null)));
    return docs.filter((d) => d !== null).map((d) => ({ path: d.path, title: wikiTitle(d.path, d.text), text: d.text }));
  } catch {
    return [];
  }
}

function plainTickets(ranked: ReturnType<typeof rankTicketCandidates>): ProposalTicketMatch[] {
  return ranked
    .filter((r) => r.score >= PLAIN_MATCH_THRESHOLD)
    .slice(0, MAX_TICKET_MATCHES)
    .map(({ candidate: c, words }) => ({
      nodeId: c.nodeId,
      title: c.title,
      isProposal: c.isProposal,
      status: c.status,
      supporters: c.supporters,
      decided: c.decided ?? false,
      reason: plainMatchReason(words),
    }));
}

function plainPages(ranked: ReturnType<typeof rankPageCandidates>): ProposalPageMatch[] {
  return ranked
    .filter((r) => r.score >= PLAIN_MATCH_THRESHOLD)
    .slice(0, MAX_PAGE_MATCHES)
    .map((r) => ({ path: r.page.path, title: r.page.title, heading: r.heading, excerpt: r.excerpt, reason: plainMatchReason(r.words) }));
}

/** The text the search runs over: the reader's words, the paragraph's for a change, the answers. */
function searchText(input: ProposalDraftInput): string {
  return [input.text, ...(input.answers ?? []).map((a) => a.answer)].join('\n');
}

/** Draft the proposal and find what exists. Never writes anything. */
export async function draftProposal(
  mapId: string,
  userId: string,
  input: ProposalDraftInput,
  opts: ProposalIntakeOptions = {},
): Promise<ProposalDraftResult | ProposalError> {
  const err = validateProposalDraftInput(input);
  if (err) return { status: 400, code: 'VALIDATION_ERROR', message: err };
  const text = searchText(input);
  // Junk ("asdf test 123"): nothing to draft or match — the reader is told, and filing stays disabled.
  const unclear = (): ProposalDraftResult => ({ ai: false, unclear: true, note: UNCLEAR_REQUEST, title: '', description: '', questions: [], tickets: [], pages: [], decisions: [] });
  if (isJunkRequest(text)) return unclear();
  const [tickets, pages, policy, decisions] = await Promise.all([
    openTicketCandidates(mapId),
    (opts.pages ?? readablePages)(mapId, userId),
    getMapAiPolicy(mapId),
    // Earlier decisions on the same topic ("declined on 12.03 because …") — plain words, no AI.
    (opts.decisions ?? decisionsForSuggestion)(mapId, userId, text, input.anchor ?? null).catch((e) => {
      console.warn(`[proposals] earlier decisions on map ${mapId} failed:`, e instanceof Error ? e.message : e);
      return [];
    }),
  ]);
  const rankedTickets = rankTicketCandidates(text, tickets);
  // A change's own page says how it works now — what the reader wants changed, not "already does it".
  const rankedPages = rankPageCandidates(text, input.anchor ? pages.filter((p) => p.path !== input.anchor!.docPath) : pages);
  const plain = (note: string | null): ProposalDraftResult => ({
    ai: false,
    note,
    ...plainProposalDraft(input.text),
    questions: [],
    tickets: plainTickets(rankedTickets),
    pages: plainPages(rankedPages),
    decisions,
  });
  if (policy === 'none') return plain('This map uses no AI: your words are filed as written, and the matches come from a plain text search.');

  // The model picks among the plain search's best and the semantic search's.
  const pool: TicketCandidate[] = rankedTickets.slice(0, TICKET_CANDIDATES).map((r) => r.candidate);
  if (await mapAllowsEmbeddings(mapId).catch(() => false)) {
    const byId = new Map(tickets.map((t) => [t.nodeId, t]));
    const hits = await (opts.semanticSearch ?? defaultSemanticSearch)(mapId, text, TICKET_CANDIDATES).catch(() => []);
    for (const h of hits) {
      const t = byId.get(h.nodeId);
      if (t && h.score >= SEMANTIC_MIN && !pool.includes(t) && pool.length < TICKET_CANDIDATES + 4) pool.push(t);
    }
  }
  const pagePool = rankedPages.slice(0, PAGE_CANDIDATES);

  try {
    const provider = opts.provider ?? (await resolveProviderForMap(mapId));
    const raw = await provider.complete({
      systemPrompt: PROPOSAL_INTAKE_SYSTEM_PROMPT,
      parts: [
        {
          text: proposalIntakeMessage({
            kind: input.kind,
            text: input.text,
            anchor: input.anchor ?? null,
            answers: input.answers ?? [],
            tickets: pool,
            pages: pagePool.map((p) => ({ path: p.page.path, title: p.page.title, heading: p.heading, excerpt: p.excerpt })),
          }),
        },
      ],
      format: 'json',
      temperature: 0,
      maxTokens: 1_200,
      interactive: true,
    });
    const reply = parseProposalIntakeReply(raw, pool.length, pagePool.length);
    if (!reply) return plain('The AI did not answer as asked — here are your words as written.');
    if (reply.unclear) return { ...unclear(), ai: true };
    return {
      ai: true,
      note: null,
      title: reply.title,
      description: reply.description,
      questions: reply.questions,
      tickets: reply.tickets.map(({ index, reason }) => {
        const c = pool[index];
        return { nodeId: c.nodeId, title: c.title, isProposal: c.isProposal, status: c.status, supporters: c.supporters, decided: c.decided ?? false, reason };
      }),
      pages: reply.pages.map(({ index, reason }) => {
        const p = pagePool[index];
        return { path: p.page.path, title: p.page.title, heading: p.heading, excerpt: p.excerpt, reason };
      }),
      decisions,
    };
  } catch (e) {
    console.warn(`[proposals] draft on map ${mapId} failed:`, e instanceof Error ? e.message : e);
    return plain('The AI is not available right now — here are your words as written.');
  }
}
