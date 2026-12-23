/**
 * What readers may see (Onboarding 2/6) — the server side of core
 * readerVisibility: the map's setting, who counts as a reader, and the
 * gate the repo reads (services/repoDocs, services/repoCode) and the tour
 * (services/showcase) put in front of a reader.
 *
 * A reader is a user below edit on the map. For them a hidden file does
 * not exist: not in the doc list, a 404 on read, dropped from search, a
 * tour citation reads "an internal file". Edit and admin users see
 * everything, with the reason it is hidden from readers.
 *
 * The scan rule reads a doc's text: its verdict is cached by blob sha, so
 * a doc is scanned once per version, however many readers list the wiki.
 */
import { eq } from 'drizzle-orm';
import { checkReaderVisibility, readReaderVisibility, readerHiddenByPath, readerHiddenReason, readerScanReason, type ReaderVisibility } from '@mindblown/core';
import { db } from '../db/connection.js';
import { maps } from '../db/schema.js';
import * as permDb from '../db/permissions.js';

export class ReaderVisibilityError extends Error {
  constructor(readonly status: 400 | 404, readonly code: 'VALIDATION_ERROR' | 'MAP_NOT_FOUND', message: string) {
    super(message);
  }
}

/** The map's setting as the rules read it; `isDefault` = the map never set it. */
export async function getReaderVisibility(mapId: string): Promise<{ setting: ReaderVisibility; isDefault: boolean }> {
  const [row] = await db.select({ v: maps.readerVisibility }).from(maps).where(eq(maps.id, mapId));
  if (!row) throw new ReaderVisibilityError(404, 'MAP_NOT_FOUND', `Map ${mapId} not found`);
  return { setting: readReaderVisibility(row.v), isDefault: row.v == null };
}

/** Save the setting (admin — the route asks); null = back to the defaults. */
export async function saveReaderVisibility(mapId: string, input: unknown): Promise<{ setting: ReaderVisibility; isDefault: boolean }> {
  const r = checkReaderVisibility(input);
  if ('error' in r) throw new ReaderVisibilityError(400, 'VALIDATION_ERROR', r.error);
  const updated = await db.update(maps).set({ readerVisibility: r.value }).where(eq(maps.id, mapId)).returning({ id: maps.id });
  if (updated.length === 0) throw new ReaderVisibilityError(404, 'MAP_NOT_FOUND', `Map ${mapId} not found`);
  return getReaderVisibility(mapId);
}

/** Below edit on the map: hidden files do not exist for this user. */
export async function isReader(mapId: string, userId: string): Promise<boolean> {
  return !permDb.hasPermission(await permDb.getPermission(mapId, userId), 'edit');
}

export interface ReaderGate {
  /** True: the viewer is a reader — hidden files must not reach them. */
  reader: boolean;
  /** The map's setting this gate decides by. */
  setting: ReaderVisibility;
  /** Why readers may not see this path, or null. */
  hiddenReason(path: string): Promise<string | null>;
}

/** The reason of a file whose text could not be read now: it may pass next time, so no answer built on it is kept. */
export const UNCHECKED_TEXT = 'its text could not be checked';

/** Scan verdicts by blob key (`owner/repo@sha`); bounded, oldest out first. */
const scans = new Map<string, string | null>();
const SCANS_MAX = 20_000;

/** Test seam. */
export function _resetReaderScansForTests(): void {
  scans.clear();
}

/**
 * The gate for one viewer (null = not signed in: a reader). `scanDoc(path)` reads a doc's text (null: not a
 * doc, or not in the tree) under `key(path)` — the cache key, null when
 * the file is not one to scan.
 */
export async function readerGate(
  mapId: string,
  viewer: string | null,
  doc: { key(path: string): string | null; text(path: string): Promise<string> },
): Promise<ReaderGate> {
  const [reader, { setting }] = await Promise.all([viewer ? isReader(mapId, viewer) : true, getReaderVisibility(mapId)]);
  return {
    reader,
    setting,
    async hiddenReason(path) {
      // Path rules first: no blob read for a file a glob already hides.
      if (readerHiddenByPath(path, setting)) return readerHiddenReason(path, setting);
      if (!setting.hideFlagged) return readerHiddenReason(path, setting);
      const key = doc.key(path);
      if (!key) return readerHiddenReason(path, setting);
      let flagged: string | null;
      if (scans.has(key)) flagged = scans.get(key)!;
      else {
        try {
          flagged = readerScanReason(await doc.text(path));
        } catch {
          // Unread is unchecked: hide it from readers this time, ask again next time.
          return readerHiddenReason(path, setting, UNCHECKED_TEXT);
        }
        scans.set(key, flagged);
        while (scans.size > SCANS_MAX) scans.delete(scans.keys().next().value!);
      }
      return readerHiddenReason(path, setting, flagged);
    },
  };
}
