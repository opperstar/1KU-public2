/**
 * OWNER CONTRACT — manual Related Item commands.
 * Owns: add/remove intent through the canonical unordered-pair contract.
 * Does not own: persistence, queues, Source acquisition/currentness or content references.
 * Consumers use this child capability; sequencing stays with the injected P008 writer.
 */
import {
  canonicalRelatedItemPair,
  type ProductSourceDomainOperation,
} from '@/core/knowledge/product-source-contract';
import type { ItemId } from '@/core/items/item-id';

export function createRelatedItemRuntime(
  mutate: (operations: readonly ProductSourceDomainOperation[]) => Promise<unknown>,
  selectCommittedFileItems?: () => Promise<readonly ItemId[]>,
) {
  const addRelatedItems = async (
    itemId: ItemId,
    targetItemIds: readonly ItemId[],
  ): Promise<void> => {
    const operations = [...new Set(targetItemIds)].map((targetItemId) => ({
      kind: 'ADD_RELATED_ITEM' as const,
      ...canonicalRelatedItemPair(itemId, targetItemId),
    }));
    if (operations.length > 0) await mutate(operations);
  };
  return {
    addRelatedItems,
    async addPhysicalRelatedItems(itemId: ItemId): Promise<boolean> {
      if (!selectCommittedFileItems) throw new Error('RELATED_FILE_SELECTION_UNAVAILABLE');
      const targetItemIds = await selectCommittedFileItems();
      if (targetItemIds.length === 0) return false;
      await addRelatedItems(itemId, targetItemIds);
      return true;
    },
    async removeRelatedItem(leftItemId: ItemId, rightItemId: ItemId): Promise<void> {
      await mutate([
        { kind: 'REMOVE_RELATED_ITEM', ...canonicalRelatedItemPair(leftItemId, rightItemId) },
      ]);
    },
  };
}
