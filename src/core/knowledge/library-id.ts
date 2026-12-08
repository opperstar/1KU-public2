/**
 * @hard-rule OWNER CONTRACT: Core owns the canonical LibraryId syntax and generation boundary.
 * This file does not own paths, persistence, synchronization, or local instance identity.
 * Consumers must validate unknown values here before using a LibraryId.
 * Syntax reuses the existing Product UUID primitive; no schema framework is loaded.
 * Extend this branded contract here, never in a persistence or UI consumer.
 */
import { parseCanonicalProductUuid } from './product-model';

export type LibraryId = string & { readonly __libraryId: unique symbol };

export function parseLibraryId(value: unknown): LibraryId {
  return parseCanonicalProductUuid(value, 'LIBRARY_ID_INVALID') as LibraryId;
}

export function createLibraryId(): LibraryId {
  return parseLibraryId(globalThis.crypto.randomUUID());
}
