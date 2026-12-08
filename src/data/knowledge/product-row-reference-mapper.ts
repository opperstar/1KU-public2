/**
 * OWNER CONTRACT — Product persisted reference facts -> neutral KnowledgeItemReference.
 * Owns: the single Data Knowledge boundary mapping from raw Product row reference facts.
 * Does not own: Product availability semantics, Query/Search semantics, SQL, schema, or public APIs.
 * Consumers must reuse this mapper and must not duplicate ProductAvailability synthesis or five-field parsing.
 */
import {
  parseKnowledgeItemReference,
  type KnowledgeItemReference,
} from '@/core/knowledge/knowledge-item-reference';
import {
  deriveProductAvailability,
  parseItemPresence,
  parseSourceAvailability,
} from '@/core/knowledge/product-model';

export interface RawProductItemReferenceFacts {
  readonly itemId: unknown;
  readonly sourceId: unknown;
  readonly relativeLocator: unknown;
  readonly assetKind: unknown;
  readonly sourceAvailability: unknown;
  readonly itemPresence: unknown;
}

export function mapProductRowToKnowledgeItemReference(
  raw: RawProductItemReferenceFacts,
): KnowledgeItemReference {
  const sourceAvailability = parseSourceAvailability(raw.sourceAvailability);
  const itemPresence = parseItemPresence(raw.itemPresence);
  const availability = deriveProductAvailability(sourceAvailability, itemPresence);
  return parseKnowledgeItemReference({
    itemId: raw.itemId,
    sourceId: raw.sourceId,
    relativeLocator: raw.relativeLocator,
    assetKind: raw.assetKind,
    availability,
  });
}
