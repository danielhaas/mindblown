/**
 * Guided idea-giver setup, step 4 — "Preview My page as them": what a
 * person's My page is built from, read for the map's owner/admins.
 *
 *   ideas    the same rows as their own GET /my-ideas (myIdeasFor — one
 *            function for both, so the preview cannot drift);
 *   waiting  the asks routed to them and the proposals they may decide —
 *            what the idea-giver mail counts (ideaGiverMail.ts);
 *   mail     the short mail they would get now (previewIdeaGiverMail).
 *
 * Read only: nothing here writes, and the person is not told.
 */
import { isWaitingProposal, myIdeas, type AskHelpItem, type MyIdeaRow, type Proposal } from '@mindblown/core';
import * as mapDb from '../db/maps.js';
import * as versionDb from '../db/versions.js';
import * as peopleDb from '../db/people.js';
import { asksForMe } from './askRouting.js';
import { deciderRefusal, listProposals } from './proposals.js';
import { previewIdeaGiverMail, type IdeaMailPreview } from './ideaGiverMail.js';

/** Every node on the map credited to `userId`, with what became of it — My page's "Your ideas". Null: no such map. */
export async function myIdeasFor(mapId: string, userId: string): Promise<MyIdeaRow[] | null> {
  const data = await mapDb.getMapIncludingTrash(mapId);
  if (!data) return null;
  const versions = await versionDb.listVersions(data.map.id);
  return myIdeas(data.nodes, userId, { statusWorkflow: data.map.statusWorkflow, versions });
}

export interface MyPagePreview {
  person: { userId: string; name: string; ideaGiver: boolean; externalDocsSource: boolean };
  ideas: MyIdeaRow[];
  waiting: { asks: AskHelpItem[]; proposals: Proposal[] };
  mail: Omit<IdeaMailPreview, 'html'> | null;
}

export class MyPagePreviewError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** `userId`'s My page on `mapId`. The caller checked the reader is an admin of the map. */
export async function myPagePreview(mapId: string, userId: string): Promise<MyPagePreview> {
  const person = (await peopleDb.listPeople(mapId)).find((p) => p.userId === userId);
  if (!person) throw new MyPagePreviewError(404, 'PERSON_NOT_FOUND', 'No such person on this map (fleet agents have no My page)');
  const [ideas, asks, mayDecide, mail] = await Promise.all([
    myIdeasFor(mapId, userId),
    // Best effort, as for their own: without the fleet's inbox the rest still shows.
    asksForMe(userId, mapId).catch(() => [] as AskHelpItem[]),
    deciderRefusal(userId, mapId).then((r) => r === null),
    previewIdeaGiverMail(mapId, userId).catch(() => null),
  ]);
  if (!ideas) throw new MyPagePreviewError(404, 'MAP_NOT_FOUND', `Map ${mapId} not found`);
  const proposals = mayDecide ? (await listProposals(mapId, userId)).filter(isWaitingProposal) : [];
  return {
    person: { userId, name: person.name, ideaGiver: person.ideaGiver === true, externalDocsSource: person.externalDocsSource === true },
    ideas,
    waiting: { asks: asks.filter((a) => a.forMe), proposals },
    mail: mail && { optedOut: mail.optedOut, wouldSend: mail.wouldSend, news: mail.news, subject: mail.subject, text: mail.text },
  };
}
