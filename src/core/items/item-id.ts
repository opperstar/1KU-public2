/**
 * OWNER CONTRACT — ItemId Owner.
 * Owns: canonical Product Item UUID branding, parsing, and generation.
 * Does not own: paths, Source identity, hashes, persistence, or rename/reappearance policy.
 * Consumers must use this API instead of treating a path/hash/arbitrary string as ItemId.
 */
import { parseCanonicalProductUuid } from '@/core/knowledge/product-model';

export type ItemId = string & { readonly __itemId: unique symbol };

export function parseItemId(value: unknown): ItemId {
  return parseCanonicalProductUuid(value, 'ITEM_ID_INVALID') as ItemId;
}

export function createItemId(): ItemId {
  return parseItemId(globalThis.crypto.randomUUID());
}

/** Compatibility name for existing consumers; now performs canonical UUID validation. */
export function itemId(value: string): ItemId {
  return parseItemId(value);
}
