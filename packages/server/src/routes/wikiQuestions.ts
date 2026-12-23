/**
 * Open questions on wiki pages (rules in services/wikiQuestions).
 *
 *   GET  /api/maps/:id/wiki/questions               view  → WikiQuestionList (answers for editors only; the first collection for admins only)
 *   GET  /api/maps/:id/wiki/questions/for-me        view  → { items: WikiQuestionForMe[] }
 *   POST /api/maps/:id/wiki/questions/send          admin → { sent } — the first collection goes out
 *   PUT  /api/maps/:id/wiki/questions/:qid/person   edit  { to } | { anyone: true } → { question }
 *   POST /api/maps/:id/wiki/questions/:qid/answer   view  { action: answered | dont_know | ask_else, text? } → { state }
 *   POST /api/maps/:id/wiki/questions/:qid/change   edit  { action: approve | drop | redraft, changeId?, text? } → WikiAnswerDecision — what the answer changes on the page
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WikiAnswerDecisionInput, WikiQuestionAnswerInput } from '@mindblown/core';
import { guardMapRoutes } from '../lib/mapAccess.js';
import {
  answerWikiQuestion,
  decideWikiAnswer,
  listWikiQuestions,
  sendWikiQuestions,
  setWikiQuestionPerson,
  WikiQuestionError,
  wikiQuestionsForMe,
  type WikiQuestionPersonInput,
} from '../services/wikiQuestions.js';

type OnMap = { Params: { id: string } };
type OnQuestion = { Params: { id: string; qid: string } };

async function answer(reply: FastifyReply, run: () => Promise<object>) {
  try {
    return reply.send(await run());
  } catch (err) {
    if (err instanceof WikiQuestionError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    throw err;
  }
}

export async function wikiQuestionRoutes(app: FastifyInstance): Promise<void> {
  guardMapRoutes(app);

  app.get<OnMap>('/api/maps/:id/wiki/questions', async (req, reply) => reply.send(await listWikiQuestions(req.params.id, req.userId!)));

  app.get<OnMap>('/api/maps/:id/wiki/questions/for-me', async (req, reply) => reply.send({ items: await wikiQuestionsForMe(req.params.id, req.userId!) }));

  app.post<OnMap>('/api/maps/:id/wiki/questions/send', { config: { mapAccess: 'admin' } }, (req, reply) =>
    answer(reply, () => sendWikiQuestions(req.params.id, req.userId!)),
  );

  app.put<OnQuestion & { Body: WikiQuestionPersonInput }>('/api/maps/:id/wiki/questions/:qid/person', (req, reply) =>
    answer(reply, async () => ({ question: await setWikiQuestionPerson(req.params.id, req.params.qid, req.userId!, req.body ?? {}) })),
  );

  app.post<OnQuestion & { Body: Partial<WikiQuestionAnswerInput> }>('/api/maps/:id/wiki/questions/:qid/answer', { config: { mapAccess: 'view' } }, (req, reply) =>
    answer(reply, () => answerWikiQuestion(req.params.id, req.params.qid, req.userId!, req.body ?? {})),
  );

  // The body can carry a whole page, as POST /docs/propose does.
  app.post<OnQuestion & { Body: Partial<WikiAnswerDecisionInput> }>('/api/maps/:id/wiki/questions/:qid/change', { bodyLimit: 5 * 1024 * 1024 }, (req, reply) =>
    // From how the request was authenticated, never from the body: an agent's change waits for a person.
    answer(reply, () => decideWikiAnswer(req.params.id, req.params.qid, { userId: req.userId!, webSession: req.authSource === 'jwt' && req.actor === 'person' }, req.body ?? {})),
  );
}
