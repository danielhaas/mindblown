/**
 * Who may point a map at a GitHub repo through the App (PUT /api/maps/:id).
 * The binding decides whose repo the map syncs and imports with the App's
 * token, so it takes map admin AND a repo the caller can reach on GitHub in
 * that installation, asked of GitHub with the caller's own token. A repo
 * without an installation goes through /api/integrations/github/connect,
 * which brings its own token.
 */

import { eq } from 'drizzle-orm';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as permDb from '../db/permissions.js';
import { userInstallationRepos } from '../lib/githubInstallations.js';
import { isFleetUser } from '../db/fleets.js';

const FIELDS = ['githubInstallationId', 'githubRepoOwner', 'githubRepoName'] as const;
type BindingInput = { [K in (typeof FIELDS)[number]]?: string | null };

export interface RepoBindingError {
  status: number;
  code: string;
  message: string;
}

export async function authorizeMapRepoBinding(
  userId: string,
  mapId: string,
  input: BindingInput,
): Promise<RepoBindingError | null> {
  if (!FIELDS.some((f) => input[f] !== undefined)) return null;
  const [current] = await db
    .select({
      githubInstallationId: maps.githubInstallationId,
      githubRepoOwner: maps.githubRepoOwner,
      githubRepoName: maps.githubRepoName,
    })
    .from(maps)
    .where(eq(maps.id, mapId))
    .limit(1);
  if (!current) return null; // the update itself answers 404
  // A form that resends the binding it shows is not a change.
  if (!FIELDS.some((f) => input[f] !== undefined && (input[f] ?? null) !== (current[f] ?? null))) return null;

  const perm = await permDb.getPermission(mapId, userId);
  if (!permDb.hasPermission(perm, 'admin')) {
    return { status: 403, code: 'FORBIDDEN', message: "Only map admins can change the map's GitHub repository" };
  }
  const next = {
    installationId: input.githubInstallationId !== undefined ? input.githubInstallationId : current.githubInstallationId,
    owner: input.githubRepoOwner !== undefined ? input.githubRepoOwner : current.githubRepoOwner,
    name: input.githubRepoName !== undefined ? input.githubRepoName : current.githubRepoName,
  };
  if (!next.installationId) {
    // Disconnecting clears the repo too; a repo with no installation would
    // sync through whichever stored token matches it, not the caller's.
    if (next.owner || next.name) {
      return { status: 400, code: 'VALIDATION_ERROR', message: 'Pick the repo through the GitHub App, or connect it with a token' };
    }
    return null;
  }
  const access = await userInstallationRepos(userId, next.installationId);
  if ('status' in access) return access;
  const wanted = `${next.owner ?? ''}/${next.name ?? ''}`.toLowerCase();
  if (!access.repos.some((r) => r.full_name.toLowerCase() === wanted)) {
    return { status: 403, code: 'FORBIDDEN', message: `You have no access to ${next.owner}/${next.name} through that GitHub App installation` };
  }
  return null;
}

/**
 * `fleetCanEditCi` lets fleet code change the repo's CI, which can read its
 * secrets. Turning it on is the map creator's call alone: repo credentials
 * go only to a fleet the creator owns (fleetRepoAccess), so a co-admin must
 * not open CI to it. Rebinding the repo clears the flag, so a later
 * binding never inherits it. Never a fleet key's: agent code must not open CI to itself. Any map
 * admin may turn it off; an editor may resend "off" (a settings form).
 * `true` is checked every time, so a stale resend can't undo a switch-off.
 */
export async function authorizeFleetCiChange(
  userId: string,
  mapId: string,
  input: { fleetCanEditCi?: unknown },
): Promise<RepoBindingError | null> {
  if (input.fleetCanEditCi === undefined) return null;
  if (typeof input.fleetCanEditCi !== 'boolean') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'fleetCanEditCi must be true or false' };
  }
  if (input.fleetCanEditCi === false) {
    const [current] = await db.select({ fleetCanEditCi: maps.fleetCanEditCi }).from(maps).where(eq(maps.id, mapId)).limit(1);
    if (!current || !current.fleetCanEditCi) return null;
  }
  if (await isFleetUser(userId)) {
    return { status: 403, code: 'FORBIDDEN', message: 'A fleet key cannot change whether the fleet may edit CI workflows' };
  }
  if (input.fleetCanEditCi) {
    const [map] = await db.select({ createdBy: maps.createdBy }).from(maps).where(eq(maps.id, mapId)).limit(1);
    if (!map) return null; // the update itself answers 404
    if (map.createdBy !== userId) {
      return { status: 403, code: 'FORBIDDEN', message: "Only the map's creator can let the fleet change CI workflows — the fleet uses their forge access" };
    }
    return null;
  }
  const perm = await permDb.getPermission(mapId, userId);
  if (!permDb.hasPermission(perm, 'admin')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Only map admins can change whether the fleet may edit CI workflows' };
  }
  return null;
}

/**
 * `wikiEditsNeedApproval` decides whether an editor's wiki save goes live
 * without anybody looking at it: a map admin's call, never a fleet key's.
 * `aiSortWikiPages` decides whether the AI changes the wiki's order on its
 * own, `askWikiQuestions` whether people get questions in their mail: the
 * same rule. An editor may resend the value it has (a settings form).
 */
export async function authorizeWikiSettingsChange(
  userId: string,
  mapId: string,
  input: { wikiEditsNeedApproval?: unknown; aiSortWikiPages?: unknown; askWikiQuestions?: unknown },
): Promise<RepoBindingError | null> {
  const sent = WIKI_SETTINGS.filter(({ field }) => input[field] !== undefined);
  if (sent.length === 0) return null;
  for (const { field } of sent) {
    if (typeof input[field] !== 'boolean') return { status: 400, code: 'VALIDATION_ERROR', message: `${field} must be true or false` };
  }
  const [current] = await db
    .select({ wikiEditsNeedApproval: maps.wikiEditsNeedApproval, aiSortWikiPages: maps.aiSortWikiPages, askWikiQuestions: maps.askWikiQuestions })
    .from(maps)
    .where(eq(maps.id, mapId))
    .limit(1);
  const change = current && sent.find(({ field }) => current[field] !== input[field]);
  if (!change) return null;
  if (!permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin') || (await isFleetUser(userId))) {
    return { status: 403, code: 'FORBIDDEN', message: `Only map admins can change whether ${change.what}` };
  }
  return null;
}

const WIKI_SETTINGS = [
  { field: 'wikiEditsNeedApproval', what: 'wiki edits need approval first' },
  { field: 'aiSortWikiPages', what: 'the AI sorts new wiki pages' },
  { field: 'askWikiQuestions', what: 'people are asked the open questions on wiki pages' },
] as const;
