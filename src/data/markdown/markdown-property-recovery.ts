/** D02 transient pre-edit fragments on the existing database connection; no Main schema or history. */
import type { DatabaseSync } from 'node:sqlite';
import type { MarkdownPropertyRecoveryRecord } from '@/core/markdown';

export function runMarkdownPropertyRecovery(
  database: DatabaseSync,
  input: unknown,
): MarkdownPropertyRecoveryRecord | null {
  const request = input as Record<string, unknown> | null;
  if (
    !request ||
    !['save', 'read', 'remove'].includes(String(request.action)) ||
    typeof request.path !== 'string' ||
    !request.path ||
    typeof request.owner !== 'string' ||
    !request.owner
  )
    throw new Error('MARKDOWN_PROPERTY_RECOVERY_REQUEST_INVALID');
  database.exec(
    'CREATE TEMP TABLE IF NOT EXISTS markdown_property_recovery (path TEXT PRIMARY KEY, owner TEXT NOT NULL, original TEXT NOT NULL, published TEXT NOT NULL)',
  );
  if (request.action === 'save') {
    if (typeof request.original !== 'string' || typeof request.published !== 'string')
      throw new Error('MARKDOWN_PROPERTY_RECOVERY_FRAGMENT_INVALID');
    database
      .prepare(
        'INSERT INTO temp.markdown_property_recovery VALUES (?,?,?,?) ON CONFLICT(path) DO UPDATE SET owner=excluded.owner, original=excluded.original, published=excluded.published',
      )
      .run(request.path, request.owner, request.original, request.published);
  } else if (request.action === 'remove') {
    database
      .prepare('DELETE FROM temp.markdown_property_recovery WHERE path=? AND owner=?')
      .run(request.path, request.owner);
  } else {
    return (
      (database
        .prepare(
          'SELECT original,published FROM temp.markdown_property_recovery WHERE path=? AND owner=?',
        )
        .get(request.path, request.owner) as MarkdownPropertyRecoveryRecord | undefined) ?? null
    );
  }
  return null;
}
