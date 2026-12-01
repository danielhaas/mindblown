/**
 * A parent a node was to be placed under is not a live node of the node's
 * map: missing, in the Trash, or in another map. Thrown before anything is
 * written — before this the node was saved with that parent_id but sat in
 * no parent's childrenOrder, an orphan the map didn't show (01.12.2026).
 *
 * Kept free of DB imports so the global error handler can map it too.
 */
export class ParentValidationError extends Error {
  readonly status: 404 | 400;
  constructor(
    public readonly code: 'PARENT_NOT_FOUND' | 'PARENT_IN_OTHER_MAP',
    message: string,
    /** PARENT_IN_OTHER_MAP: the parent asked for and the map it is in — see parentErrorFor. */
    public readonly other?: { parentId: string; mapId: string },
  ) {
    super(message);
    this.name = 'ParentValidationError';
    this.status = code === 'PARENT_NOT_FOUND' ? 404 : 400;
  }
}

/**
 * The refusal this caller is told. A parent in another map names that map
 * (400 PARENT_IN_OTHER_MAP) only when the caller can view it; to anyone
 * else it is "not found in this map" (404 PARENT_NOT_FOUND), so the answer
 * does not confirm that the id exists elsewhere.
 */
export async function parentErrorFor(
  err: ParentValidationError,
  canView: (mapId: string) => Promise<boolean>,
): Promise<ParentValidationError> {
  if (err.code !== 'PARENT_IN_OTHER_MAP' || !err.other) return err;
  if (await canView(err.other.mapId).catch(() => false)) return err;
  return new ParentValidationError('PARENT_NOT_FOUND', `Parent ${err.other.parentId} not found in this map`);
}
