/**
 * @hard-rule Committed Markdown property decoding, shared by E01 and Product representation reads.
 * Owns projected-value validation and ordered duplicate-key reconstruction, not D02 syntax or SQL.
 * Consumers must reuse these functions; extensions preserve the original malformed/unknown contract.
 */
import type { MarkdownProjectedValue } from '@/core/markdown';
import { validateProjectedValue } from '@/core/knowledge/materialization-contract';

export function decodeCommittedProjectedValues(
  serialized: string | null,
): MarkdownProjectedValue[] {
  if (serialized === null) return [];
  const values: unknown = JSON.parse(serialized);
  if (!Array.isArray(values)) throw new Error('KNOWLEDGE_QUERY_DISPLAY_PROJECTION_INVALID');
  values.forEach(validateProjectedValue);
  return values;
}

export function reconstructCommittedOrderedMetadata(
  orderJson: string | null,
  valuesForKey: (key: string) => readonly MarkdownProjectedValue[] | undefined,
): readonly MarkdownProjectedValue[] | null {
  if (orderJson === null) return null;
  const keys: unknown = JSON.parse(orderJson);
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || !key))
    throw new Error('KNOWLEDGE_QUERY_METADATA_ORDER_INVALID');
  const offsets = new Map<string, number>();
  return keys.map((key: string) => {
    const offset = offsets.get(key) ?? 0;
    offsets.set(key, offset + 1);
    const value = valuesForKey(key)?.[offset];
    if (!value) throw new Error('KNOWLEDGE_QUERY_METADATA_ORDER_VALUE_MISSING');
    return value;
  });
}
