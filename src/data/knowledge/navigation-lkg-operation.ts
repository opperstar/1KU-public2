/**
 * OWNER CONTRACT — rebuildable Product navigation branches in the existing C02 Worker.
 * Owns validated branch persistence and revision admission; never physical availability,
 * Space intent, branch generation, traversal or lifecycle. SpaceUi admits responses first.
 */
import type { DatabaseSync } from 'node:sqlite';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import {
  validateNavigationBranch,
  validateNavigationBranchKey,
} from '@/core/sources/vault-folder-snapshot';
import { knowledgeMeta, knowledgeSources, navigationLkg } from './product-schema';

export function runNavigationLkgReadOperation(database: DatabaseSync, input: unknown) {
  const key = validateNavigationBranchKey(input);
  const row = drizzle({ client: database })
    .select()
    .from(navigationLkg)
    .where(
      and(
        eq(navigationLkg.sourceId, key.sourceId),
        eq(navigationLkg.parentRelativeScopeKey, key.parentRelativeScopeKey),
      ),
    )
    .get();
  return row
    ? validateNavigationBranch({
        ...key,
        acceptedRevision: row.acceptedRevision,
        children: JSON.parse(row.childrenJson),
      })
    : null;
}

export function runNavigationLkgWriteOperation(database: DatabaseSync, input: unknown): boolean {
  const branch = validateNavigationBranch(input);
  return drizzle({ client: database }).transaction(
    (tx) => {
      const source = tx
        .select({ targetKind: knowledgeSources.targetKind })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.sourceId, branch.sourceId))
        .get();
      if (!source || source.targetKind !== 'DIRECTORY') return false;
      const revision = tx
        .select({ value: knowledgeMeta.value })
        .from(knowledgeMeta)
        .where(eq(knowledgeMeta.key, 'space_mount_projection_revision'))
        .get();
      if (Number(revision?.value ?? '0') !== branch.acceptedRevision) return false;
      const prior = tx
        .select({ revision: navigationLkg.acceptedRevision })
        .from(navigationLkg)
        .where(
          and(
            eq(navigationLkg.sourceId, branch.sourceId),
            eq(navigationLkg.parentRelativeScopeKey, branch.parentRelativeScopeKey),
          ),
        )
        .get();
      if (prior && prior.revision > branch.acceptedRevision) return false;
      tx.insert(navigationLkg)
        .values({
          sourceId: branch.sourceId,
          parentRelativeScopeKey: branch.parentRelativeScopeKey,
          acceptedRevision: branch.acceptedRevision,
          childrenJson: JSON.stringify(branch.children),
        })
        .onConflictDoUpdate({
          target: [navigationLkg.sourceId, navigationLkg.parentRelativeScopeKey],
          set: {
            acceptedRevision: branch.acceptedRevision,
            childrenJson: JSON.stringify(branch.children),
          },
        })
        .run();
      return true;
    },
    { behavior: 'immediate' },
  );
}
