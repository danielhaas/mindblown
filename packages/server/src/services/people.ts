/**
 * The wiki's People page (Onboarding 6/6; rules in core people.ts).
 * Collected on every read — only "knows about" and the hide option are
 * stored (map_member_profiles):
 *
 *   people         — the map's creator and members (fleet identities left
 *                    out), their invite's role label, what they know about
 *   contributions  — the ideas credited to them (live nodes they are the
 *                    reporter of, proposals aside), their proposals taken up / shipped and the wiki pages
 *                    those credited them on (Contributions), the asks they
 *                    answered and the decisions they made (the Decisions
 *                    page, as this viewer may see it)
 *   agents         — the fleets that finished tickets on the map lately
 *
 * No email address leaves here. A person who hides their contributions
 * sees them alone. A reader (below edit) gets no wiki page hidden from
 * readers among the credited pages.
 */
import {
  AGENT_RECENT_DAYS,
  agentEntries,
  buildContributions,
  normalizeKnowsAbout,
  peopleEntries,
  validateProfileInput,
  type PeoplePage,
  type PersonProfile,
} from '@mindblown/core';
import * as peopleDb from '../db/people.js';
import * as fleetDb from '../db/fleets.js';
import * as permDb from '../db/permissions.js';
import * as proposalDb from '../db/proposals.js';
import { listDecisions } from './decisions.js';
import { listProposals } from './proposals.js';
import { isReader } from './readerVisibility.js';
import { hiddenReasons, readerGateForMap } from './repoDocs.js';

export interface PeopleError {
  status: number;
  code: string;
  message: string;
}

/** The People page as `viewer` sees it (the caller checked view on the map). */
export async function peoplePage(mapId: string, viewer: string, now: Date = new Date()): Promise<PeoplePage> {
  const [members, profiles, proposals, decisions, mapFleetId, finished, credited] = await Promise.all([
    peopleDb.listPeople(mapId),
    peopleDb.listProfiles(mapId),
    listProposals(mapId),
    listDecisions(mapId, viewer),
    Promise.resolve()
      .then(() => fleetDb.getMapFleetId(mapId))
      .catch(() => null),
    peopleDb.finishedClaims(mapId, new Date(now.getTime() - AGENT_RECENT_DAYS * 86_400_000)),
    peopleDb.creditedNodes(mapId),
  ]);
  // Every proposal node, the ones hidden from this viewer (spam) too: none of them is a credited idea.
  const proposalIds = await proposalDb.proposalNodeIds(credited.map((n) => n.id));

  const contributions = buildContributions(members, proposals, decisions, credited, proposalIds);
  if (await isReader(mapId, viewer)) {
    const paths = [...new Set([...contributions.values()].flatMap((c) => c.wikiPages.map((w) => w.docPath!)))];
    if (paths.length > 0) {
      const gate = await readerGateForMap(mapId, viewer);
      const hidden = new Set<string>();
      (await hiddenReasons(gate, paths)).forEach((why, i) => why && hidden.add(paths[i]));
      for (const c of contributions.values()) c.wikiPages = c.wikiPages.filter((w) => !hidden.has(w.docPath!));
    }
  }

  const fleetIds = [...new Set([mapFleetId, ...finished.map((f) => f.fleetId)].filter((x): x is string => !!x))];
  const [fleets, tickets] = await Promise.all([
    peopleDb.fleetNames(fleetIds),
    peopleDb.builtTickets(mapId, [...new Set(finished.map((f) => f.nodeId))]),
  ]);

  return {
    people: peopleEntries(members, profiles, contributions, viewer),
    agents: agentEntries(finished, tickets, fleets, mapFleetId, now),
  };
}

/** A person sets what they know about / hides their contributions on a map they belong to. */
export async function setMyProfile(mapId: string, userId: string, input: unknown): Promise<PersonProfile | PeopleError> {
  const invalid = validateProfileInput(input);
  if (invalid) return { status: 400, code: 'VALIDATION_ERROR', message: invalid };
  if (!(await permDb.getPermission(mapId, userId))) return { status: 403, code: 'FORBIDDEN', message: 'View access required' };
  const members = await peopleDb.listPeople(mapId);
  if (!members.some((m) => m.userId === userId)) {
    return { status: 403, code: 'NOT_A_PERSON', message: 'Only people on the map have a profile here — a fleet is listed under Agents' };
  }
  const b = input as { knowsAbout?: string | null; hideContributions?: boolean };
  return peopleDb.setProfile(mapId, userId, {
    knowsAbout: b.knowsAbout === undefined ? undefined : normalizeKnowsAbout(b.knowsAbout),
    hideContributions: b.hideContributions,
  });
}
