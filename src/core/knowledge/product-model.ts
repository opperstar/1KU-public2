/**
 * OWNER CONTRACT — Product Knowledge Core model Owner.
 * Owns: Product-scoped UUID identities (Space/Source), availability/presence, AssetKind,
 * metadata-state, and binding-kind enums shared by Product materialization and E01.
 * Does not own: ItemId API, paths, SQL/Drizzle, Source topology inference, parsing, or Host I/O.
 * Consumers extend Product semantics here and must not create parallel string enums/UUID validators.
 */

const CANONICAL_PRODUCT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type ContentSpaceId = string & { readonly __contentSpaceId: unique symbol };
export type SourceId = string & { readonly __sourceId: unique symbol };

export const SOURCE_AVAILABILITIES = ['AVAILABLE', 'UNBOUND', 'SOURCE_UNAVAILABLE'] as const;
export type SourceAvailability = (typeof SOURCE_AVAILABILITIES)[number];

export const ITEM_PRESENCES = ['PRESENT', 'MISSING_ON_DEVICE', 'UNKNOWN'] as const;
export type ItemPresence = (typeof ITEM_PRESENCES)[number];

export const PRODUCT_AVAILABILITIES = [
  'UNBOUND',
  'SOURCE_UNAVAILABLE',
  'PRESENT',
  'MISSING_ON_DEVICE',
  'UNKNOWN',
] as const;
export type ProductAvailability = (typeof PRODUCT_AVAILABILITIES)[number];

export const ASSET_KINDS = ['MARKDOWN', 'IMAGE', 'VIDEO', 'AUDIO', 'OTHER_FILE'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const METADATA_STATES = ['NONE', 'VALID', 'MALFORMED', 'INCOMPATIBLE'] as const;
export type MetadataState = (typeof METADATA_STATES)[number];

export const SOURCE_BINDING_KINDS = ['VAULT_RELATIVE', 'EXTERNAL_ABSOLUTE'] as const;
export type SourceBindingKind = (typeof SOURCE_BINDING_KINDS)[number];

function fail(code: string): never {
  throw new Error(code);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** @internal Shared syntax primitive for Product UUID-branded APIs. */
export function parseCanonicalProductUuid(value: unknown, code: string): string {
  if (typeof value !== 'string' || !CANONICAL_PRODUCT_UUID_PATTERN.test(value)) fail(code);
  return value;
}

export function parseContentSpaceId(value: unknown): ContentSpaceId {
  return parseCanonicalProductUuid(value, 'CONTENT_SPACE_ID_INVALID') as ContentSpaceId;
}

export function createContentSpaceId(): ContentSpaceId {
  return parseContentSpaceId(globalThis.crypto.randomUUID());
}

export function parseSourceId(value: unknown): SourceId {
  return parseCanonicalProductUuid(value, 'SOURCE_ID_INVALID') as SourceId;
}

export function createSourceId(): SourceId {
  return parseSourceId(globalThis.crypto.randomUUID());
}

export function parseSourceAvailability(value: unknown): SourceAvailability {
  if (!isOneOf(value, SOURCE_AVAILABILITIES)) fail('SOURCE_AVAILABILITY_INVALID');
  return value;
}

export function parseItemPresence(value: unknown): ItemPresence {
  if (!isOneOf(value, ITEM_PRESENCES)) fail('ITEM_PRESENCE_INVALID');
  return value;
}

export function parseProductAvailability(value: unknown): ProductAvailability {
  if (!isOneOf(value, PRODUCT_AVAILABILITIES)) fail('PRODUCT_AVAILABILITY_INVALID');
  return value;
}

export function deriveProductAvailability(
  source: SourceAvailability,
  presence: ItemPresence,
): ProductAvailability {
  switch (source) {
    case 'UNBOUND':
      return 'UNBOUND';
    case 'SOURCE_UNAVAILABLE':
      return 'SOURCE_UNAVAILABLE';
    case 'AVAILABLE':
      return presence;
  }
}

export interface ProductAvailabilityDerivationCase {
  readonly source: SourceAvailability;
  readonly presence: ItemPresence;
  readonly availability: ProductAvailability;
}

/** @internal Mechanical projection of the canonical deriveProductAvailability() rule for SQL translators. */
export function getProductAvailabilityDerivationCases(): readonly ProductAvailabilityDerivationCase[] {
  return SOURCE_AVAILABILITIES.flatMap((source) =>
    ITEM_PRESENCES.map((presence) => ({
      source,
      presence,
      availability: deriveProductAvailability(source, presence),
    })),
  );
}

export function parseAssetKind(value: unknown): AssetKind {
  if (!isOneOf(value, ASSET_KINDS)) fail('ASSET_KIND_INVALID');
  return value;
}

export function parseSourceBindingKind(value: unknown): SourceBindingKind {
  if (!isOneOf(value, SOURCE_BINDING_KINDS)) fail('SOURCE_BINDING_KIND_INVALID');
  return value;
}
