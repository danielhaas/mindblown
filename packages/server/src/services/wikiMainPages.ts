/**
 * The main page of each page of one map, for its doc list: only when this
 * viewer can open that page, which may be on another map. Who sets them:
 * services/wikiOverlaps.
 */
import { eq } from 'drizzle-orm';
import { wikiTitle } from '@mindblown/core';
import type { RepoDocsList } from '@mindblown/tool-kit';
import { db } from '../db/connection.js';
import * as permDb from '../db/permissions.js';
import { maps } from '../db/schema.js';
import { mainPagesIn } from '../db/wikiOverlaps.js';
import { listRepoDocs } from './repoDocs.js';

type Doc = RepoDocsList['docs'][number];

export async function mainPagesFor(mapId: string, viewer: string | null, docs: Doc[]): Promise<Map<string, NonNullable<Doc['mainPage']>>> {
  const out = new Map<string, NonNullable<Doc['mainPage']>>();
  const links = await mainPagesIn([mapId]);
  for (const other of new Set(links.map((l) => l.mainMapId))) {
    let there = docs;
    if (other !== mapId) {
      if (!viewer || !permDb.hasPermission(await permDb.getPermission(other, viewer), 'view')) continue;
      // A repo that can't be read now: its pages come back with it.
      there = await listRepoDocs(other, viewer, { titles: true }).then((l) => l.docs, () => []);
    }
    const mapName = other === mapId ? undefined : (await db.select({ name: maps.name }).from(maps).where(eq(maps.id, other)))[0]?.name;
    for (const l of links) {
      const main = l.mainMapId === other ? there.find((d) => d.path === l.mainPath) : undefined;
      if (main) out.set(l.docPath, { mapId: other, path: main.path, title: main.title ?? wikiTitle(main.path, null), ...(mapName ? { mapName } : {}) });
    }
  }
  return out;
}
