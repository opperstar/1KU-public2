/** D02 read projection extension: uses the existing Markdown/YAML providers on committed values.
 * Owns reference syntax only, not image qualification, filesystem I/O, time, cache or scheduling.
 * Consumers use @/data/markdown; never parse the source MD again to choose a cover.
 */
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type { MarkdownBodyReference, MarkdownProjectedValue } from '@/core/markdown';
import { parseMarkdownBody } from './markdown-body-references';
import {
  METADATA_COVER_CANDIDATE_VERSION,
  type MetadataCoverCandidateRepresentation,
} from '@/core/markdown/markdown-contract';

/** Same syntax producer for new facts and durable old-version repair; null preserves unknown. */
export function materializeMetadataCoverCandidates(
  values: readonly MarkdownProjectedValue[] | null,
): MetadataCoverCandidateRepresentation {
  return {
    version: METADATA_COVER_CANDIDATE_VERSION,
    targets: values === null ? null : markdownCoverCandidates(values, []).properties,
  };
}

export function markdownCoverCandidates(
  values: readonly MarkdownProjectedValue[],
  references: readonly MarkdownBodyReference[],
): { readonly properties: readonly string[]; readonly body: readonly string[] } {
  const properties: string[] = [];
  const text = (value: string) => {
    const refs = parseMarkdownBody(value).references;
    if (refs.length) properties.push(...refs.map((ref) => ref.target));
    else properties.push(value.trim()); // Plain local paths still need Host image qualification.
  };
  const visitYaml = (node: unknown) => {
    if (isScalar(node) && typeof node.value === 'string') text(node.value);
    else if (isSeq(node)) node.items.forEach(visitYaml);
    else if (isMap(node)) node.items.forEach((pair) => visitYaml(pair.value));
  };
  const visit = (value: MarkdownProjectedValue) => {
    if (value.kind === 'Text') text(value.value);
    else if (value.kind === 'List') value.items.forEach(visit);
    else if (value.kind === 'Opaque') {
      const doc = parseDocument(value.raw);
      if (!doc.errors.length) visitYaml(doc.contents);
    }
  };
  values.forEach(visit);
  return {
    properties,
    body: references.filter((reference) => reference.isEmbed).map((reference) => reference.target),
  };
}
