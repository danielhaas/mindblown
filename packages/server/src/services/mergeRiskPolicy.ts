/**
 * The merge-risk map setting (#740): read it, and gate a change. Kept apart
 * from services/mergeRisk.ts so the map routes don't load the forge code.
 *
 * The setting is a person's and an admin's: the fleet's key has edit (often
 * admin) on its maps and must not lower the bar for its own PRs.
 */
import { eq } from 'drizzle-orm';
import { checkMergeRiskPolicy, readMergeRiskPolicy } from '@mindblown/core';
import type { MergeRiskPolicy } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps, users } from '../db/schema.js';
import * as permDb from '../db/permissions.js';

export interface MergeRiskError {
  status: 400 | 403 | 404 | 409 | 502;
  code: string;
  message: string;
}

const fail = (status: MergeRiskError['status'], code: string, message: string): MergeRiskError => ({ status, code, message });

export async function mapMergeRiskPolicy(mapId: string): Promise<MergeRiskPolicy> {
  const [row] = await db.select({ mergeRisk: maps.mergeRisk }).from(maps).where(eq(maps.id, mapId));
  return readMergeRiskPolicy(row?.mergeRisk);
}

/**
 * Gate and normalize `mergeRisk` sent with a map update (REST PUT, chat
 * backend), before anything is written. A person who is admin on the map;
 * a fleet key never. Rewrites `fields.mergeRisk` to the cleaned policy.
 *
 * Switching `additiveDbMayMerge` on also takes a web session (`webSession`:
 * a person in the browser, not an API key, the MCP or the AI chat) — it lets
 * migrations merge without a person. Leaving it on or switching it off doesn't.
 */
export async function authorizeMergeRiskChange(
  userId: string,
  mapId: string,
  fields: { mergeRisk?: unknown },
  opts: { webSession: boolean },
): Promise<MergeRiskError | null> {
  if (fields.mergeRisk === undefined) return null;
  const [user] = await db.select({ kind: users.kind }).from(users).where(eq(users.id, userId));
  if (user?.kind !== 'person') return fail(403, 'FORBIDDEN', 'A fleet key cannot change when its PRs need a person');
  if (!permDb.hasPermission(await permDb.getPermission(mapId, userId), 'admin')) {
    return fail(403, 'FORBIDDEN', 'Only map admins can change the merge-risk setting');
  }
  const checked = checkMergeRiskPolicy(fields.mergeRisk);
  if ('error' in checked) return fail(400, 'VALIDATION_ERROR', checked.error);
  if (checked.value?.additiveDbMayMerge && !opts.webSession && !(await mapMergeRiskPolicy(mapId)).additiveDbMayMerge) {
    return fail(403, 'FORBIDDEN', 'Letting additive database changes merge by themselves is switched on in the map settings, by a person in the browser — not with an API key');
  }
  fields.mergeRisk = checked.value;
  return null;
}
