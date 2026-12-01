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
  ) {
    super(message);
    this.name = 'ParentValidationError';
    this.status = code === 'PARENT_NOT_FOUND' ? 404 : 400;
  }
}
