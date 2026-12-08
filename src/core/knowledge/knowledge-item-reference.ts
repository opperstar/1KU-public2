/**
 * OWNER CONTRACT — neutral logical Product item reference.
 * Owns: the five-field `KnowledgeItemReference` value contract and composite runtime parsing.
 * Does not own: Product availability derivation, RelativeLocatorKey, Query/Search semantics, Reader/Export payloads, or generic resource DTOs.
 * E01/E02 and future sibling consumers reuse this exact value contract and must not fork local equivalents.
 * New shared reference fields must extend this contract at the Core Knowledge boundary before consumer adoption.
 */
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  parseAssetKind,
  parseProductAvailability,
  parseSourceId,
  type AssetKind,
  type ProductAvailability,
  type SourceId,
} from '@/core/knowledge/product-model';

export interface KnowledgeItemReference {
  readonly itemId: ItemId;
  readonly sourceId: SourceId;
  readonly relativeLocator: string;
  readonly assetKind: AssetKind;
  readonly availability: ProductAvailability;
}

function fail(code: string): never {
  throw new Error(code);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('KNOWLEDGE_ITEM_REFERENCE_INVALID');
  }
  return value as Record<string, unknown>;
}

export function parseKnowledgeItemReference(value: unknown): KnowledgeItemReference {
  const candidate = record(value);
  if (
    typeof candidate.relativeLocator !== 'string' ||
    candidate.relativeLocator.trim().length === 0
  ) {
    fail('KNOWLEDGE_ITEM_REFERENCE_RELATIVE_LOCATOR_INVALID');
  }
  return {
    itemId: parseItemId(candidate.itemId),
    sourceId: parseSourceId(candidate.sourceId),
    relativeLocator: candidate.relativeLocator,
    assetKind: parseAssetKind(candidate.assetKind),
    availability: parseProductAvailability(candidate.availability),
  };
}
