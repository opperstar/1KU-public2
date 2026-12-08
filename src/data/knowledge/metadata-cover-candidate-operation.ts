/**
 * @hard-rule Product's rebuildable property-cover representation read/conditional-write Owner.
 * Owns bounded committed-fact snapshots and Main currentness/representation transactions.
 * Does not own D02 syntax, Host files, acquisition, Query caches, scheduling, or another DB.
 * Consumers use ProductWorkerBridge; do not duplicate discovery, codec, or currentness writes.
 */
import { visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  markdownFileNameKey,
  markdownLocalLinkPath,
  readMetadataCoverCandidateRepresentation,
} from '@/core/markdown/markdown-contract';
import {
  isLibraryCoverRawTargetAdmissible,
  isLibraryVideoPath,
} from '@/core/knowledge/query-contract';
import { imagePreviewMimeType } from '@/sources/media';
import { readProductKnowledgeIdentityFacts } from './product-continuity-operation';
import {
  knowledgeItems,
  knowledgeSources,
  sourceMaterialization,
  itemProperties,
  itemBodyReferences,
} from './product-schema';
import { mapProductRowToKnowledgeItemReference } from './product-row-reference-mapper';
import {
  decodeCommittedProjectedValues,
  reconstructCommittedOrderedMetadata,
} from './markdown-property-projection';

import {
  METADATA_COVER_ID_WINDOW,
  METADATA_COVER_BATCH_CHARACTERS,
  type MetadataCoverCandidateInput,
  type MetadataCoverCandidateReadRequest,
  type MetadataCoverCandidateReadResult,
  type MetadataCoverCandidateCommitRequest,
  type MetadataCoverCandidateCommitResult,
} from './metadata-cover-candidate-contract';

function identity(database: DatabaseSync, libraryId: LibraryId) {
  const facts = readProductKnowledgeIdentityFacts(database);
  if (facts.libraryId !== libraryId) throw new Error('KNOWLEDGE_LIBRARY_ID_MISMATCH');
  if (!/^[0-9a-f]{32}$/u.test(facts.productGenerationId ?? ''))
    throw new Error('PRODUCT_GENERATION_ID_INVALID');
  return facts;
}

const witnessColumns = {
  itemId: knowledgeItems.itemId,
  sourceId: knowledgeItems.sourceId,
  relativeLocatorKey: knowledgeItems.relativeLocatorKey,
  relativeLocator: knowledgeItems.relativeLocator,
  sourceAvailability: knowledgeSources.availability,
  presence: knowledgeItems.presence,
  assetKind: knowledgeItems.assetKind,
  contentSha256: knowledgeItems.contentSha256,
  metadataState: knowledgeItems.metadataState,
  markdownProjectionVersion: knowledgeItems.markdownProjectionVersion,
  markdownPropertiesCoverage: knowledgeItems.markdownPropertiesCoverage,
  markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
  metadataOrderJson: knowledgeItems.metadataOrderJson,
};
function witnessQuery(db: ReturnType<typeof drizzle>, itemId: ItemId) {
  return db
    .select({ ...witnessColumns, candidateJson: knowledgeItems.metadataCoverCandidatesJson })
    .from(knowledgeItems)
    .innerJoin(sourceMaterialization, eq(sourceMaterialization.sourceId, knowledgeItems.sourceId))
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(eq(knowledgeItems.itemId, itemId))
    .get();
}
function token(
  facts: ReturnType<typeof identity>,
  row: NonNullable<ReturnType<typeof witnessQuery>>,
  metadata: MetadataCoverCandidateInput['orderedMetadata'],
) {
  const { candidateJson: _candidateJson, ...witness } = row;
  return JSON.stringify([facts.libraryId, facts.productGenerationId, witness, metadata]);
}

function readProperties(
  db: ReturnType<typeof drizzle>,
  row: NonNullable<ReturnType<typeof witnessQuery>>,
) {
  return row.metadataOrderJson === null || row.metadataOrderJson === '[]'
    ? []
    : db
        .select({ key: itemProperties.propertyKey, json: itemProperties.projectedEntriesJson })
        .from(itemProperties)
        .where(eq(itemProperties.itemId, row.itemId))
        .all();
}

function orderedMetadata(
  row: NonNullable<ReturnType<typeof witnessQuery>>,
  properties: ReturnType<typeof readProperties>,
) {
  const values = new Map(
    properties.map((property) => [property.key, decodeCommittedProjectedValues(property.json)]),
  );
  return reconstructCommittedOrderedMetadata(row.metadataOrderJson, (key) => values.get(key));
}

export function readMetadataCoverCandidateInputs(
  database: DatabaseSync,
  input: MetadataCoverCandidateReadRequest,
): MetadataCoverCandidateReadResult {
  const libraryId = parseLibraryId(input?.libraryId);
  if (input.mode !== 'ITEMS' && input.mode !== 'SCAN')
    throw new Error('PRODUCT_COVER_READ_INVALID');
  const after = input.afterItemId === undefined ? undefined : parseItemId(input.afterItemId);
  if (input.mode === 'ITEMS' && !Array.isArray(input.itemIds))
    throw new Error('PRODUCT_COVER_READ_INVALID');
  const requested =
    input.mode === 'ITEMS' ? [...new Set(input.itemIds.map(parseItemId))].toSorted() : null;
  const db = drizzle({ client: database });
  return db.transaction(() => {
    const facts = identity(database, libraryId);
    // Identity discovery never hydrates full properties or candidate text for the whole window.
    const ids = db
      .select({ itemId: knowledgeItems.itemId })
      .from(knowledgeItems)
      .where(
        and(
          visibleItemSQL(),
          eq(knowledgeItems.assetKind, 'MARKDOWN'),
          ...(after ? [gt(knowledgeItems.itemId, after)] : []),
          ...(requested ? [inArray(knowledgeItems.itemId, requested)] : []),
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .limit(METADATA_COVER_ID_WINDOW + 1)
      .all();
    const inputs: MetadataCoverCandidateInput[] = [];
    let characters = 0;
    let checked = 0;
    let cursor: ItemId | undefined;
    const query = db
      .select({
        itemId: knowledgeItems.itemId,
        metadataOrderJson: knowledgeItems.metadataOrderJson,
        candidateJson: knowledgeItems.metadataCoverCandidatesJson,
        propertiesCoverage: knowledgeItems.markdownPropertiesCoverage,
      })
      .from(knowledgeItems)
      .where(
        inArray(
          knowledgeItems.itemId,
          ids.slice(0, METADATA_COVER_ID_WINDOW).map(({ itemId }) => itemId),
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .toSQL();
    const rows = database.prepare(query.sql).iterate(...(query.params as string[]));
    for (const candidate of rows) {
      const itemId = parseItemId(candidate.item_id);
      const candidateJson = candidate.metadata_cover_candidates_json as string | null;
      const metadataOrderJson = candidate.metadata_order_json as string | null;
      const representation = readMetadataCoverCandidateRepresentation(candidateJson);
      let itemCharacters = (metadataOrderJson?.length ?? 0) + (candidateJson?.length ?? 0);
      if (representation !== null || candidate.markdown_properties_coverage !== 'COMPLETE') {
        checked++;
        cursor = itemId;
        characters += itemCharacters;
        if (characters >= METADATA_COVER_BATCH_CHARACTERS) break;
        continue;
      }
      const row = witnessQuery(db, itemId);
      if (!row) throw new Error('PRODUCT_COVER_COMMITTED_FACTS_MISSING');
      const properties = readProperties(db, row);
      itemCharacters += properties.reduce((sum, property) => sum + (property.json?.length ?? 0), 0);
      // Oversized single items are intact and isolated. Do not skip an unconsumed trailing item.
      if (itemCharacters > METADATA_COVER_BATCH_CHARACTERS && inputs.length) break;
      const metadata = orderedMetadata(row, properties);
      inputs.push({
        itemId,
        reference: mapProductRowToKnowledgeItemReference({ ...row, itemPresence: row.presence }),
        expectedToken: token(facts, row, metadata),
        orderedMetadata: metadata,
      });
      checked++;
      cursor = itemId;
      characters += itemCharacters;
      if (characters >= METADATA_COVER_BATCH_CHARACTERS) break;
    }
    const exhausted = checked === ids.length;
    return { inputs, exhausted, ...(!exhausted && cursor ? { nextCursor: cursor } : {}) };
  });
}

export function commitMetadataCoverCandidates(
  database: DatabaseSync,
  input: MetadataCoverCandidateCommitRequest,
): MetadataCoverCandidateCommitResult {
  const libraryId = parseLibraryId(input?.libraryId);
  if (!Array.isArray(input.entries)) throw new Error('PRODUCT_COVER_COMMIT_INVALID');
  const entries = input.entries.map((entry) => {
    const itemId = parseItemId(entry?.itemId);
    if (typeof entry.expectedToken !== 'string' || !entry.expectedToken)
      throw new Error('PRODUCT_COVER_TOKEN_INVALID');
    const serialized = JSON.stringify(entry.representation);
    if (readMetadataCoverCandidateRepresentation(serialized) === null)
      throw new Error('PRODUCT_COVER_REPRESENTATION_INVALID');
    const bindings = new Map<number, ItemId>();
    for (const binding of entry.bindings ?? []) {
      if (
        !Number.isSafeInteger(binding.ordinal) ||
        binding.ordinal < 0 ||
        !entry.representation.targets?.[binding.ordinal] ||
        bindings.has(binding.ordinal)
      )
        throw new Error('PRODUCT_COVER_BINDING_INVALID');
      bindings.set(binding.ordinal, parseItemId(binding.targetItemId));
    }
    return {
      itemId,
      expectedToken: entry.expectedToken,
      serialized,
      targets: entry.representation.targets,
      bindings,
    };
  });
  if (new Set(entries.map((entry) => entry.itemId)).size !== entries.length)
    throw new Error('PRODUCT_COVER_COMMIT_DUPLICATE_ITEM');
  const db = drizzle({ client: database });
  return db.transaction(
    () => {
      const facts = identity(database, libraryId);
      const committedItemIds: ItemId[] = [];
      const alreadyCurrentItemIds: ItemId[] = [];
      const staleItemIds: ItemId[] = [];
      for (const entry of entries) {
        const row = witnessQuery(db, entry.itemId);
        if (
          !row ||
          row.assetKind !== 'MARKDOWN' ||
          row.markdownPropertiesCoverage !== 'COMPLETE' ||
          token(facts, row, orderedMetadata(row, readProperties(db, row))) !== entry.expectedToken
        ) {
          staleItemIds.push(entry.itemId);
          continue;
        }
        if (readMetadataCoverCandidateRepresentation(row.candidateJson) !== null) {
          alreadyCurrentItemIds.push(entry.itemId);
          continue;
        }
        db.update(knowledgeItems)
          .set({ metadataCoverCandidatesJson: entry.serialized })
          .where(eq(knowledgeItems.itemId, entry.itemId))
          .run();
        db.delete(itemBodyReferences)
          .where(
            and(
              eq(itemBodyReferences.itemId, entry.itemId),
              eq(itemBodyReferences.referenceKind, 'PROPERTY_COVER'),
            ),
          )
          .run();
        const propertyTargets = new Set(
          db
            .select({ target: itemBodyReferences.target })
            .from(itemBodyReferences)
            .where(
              and(
                eq(itemBodyReferences.itemId, entry.itemId),
                eq(itemBodyReferences.referenceKind, 'PROPERTY'),
              ),
            )
            .all()
            .map(({ target }) => target),
        );
        for (const [ordinal, target] of (entry.targets ?? []).entries()) {
          if (propertyTargets.has(target)) continue;
          const targetItemId = entry.bindings.get(ordinal) ?? null;
          const relative = markdownLocalLinkPath(target);
          if (
            !isLibraryCoverRawTargetAdmissible(target) ||
            (!targetItemId &&
              (!relative || !(imagePreviewMimeType(relative) || isLibraryVideoPath(relative))))
          )
            continue;
          if (
            targetItemId &&
            !db
              .select({ id: knowledgeItems.itemId })
              .from(knowledgeItems)
              .where(
                and(
                  eq(knowledgeItems.itemId, targetItemId),
                  inArray(knowledgeItems.assetKind, ['IMAGE', 'VIDEO']),
                ),
              )
              .get()
          )
            throw new Error('PRODUCT_COVER_BINDING_INVALID');
          db.insert(itemBodyReferences)
            .values({
              itemId: entry.itemId,
              referenceKind: 'PROPERTY_COVER',
              ordinal,
              syntax: null,
              isEmbed: false,
              target,
              targetNameKey: relative ? markdownFileNameKey(relative) || null : null,
              targetItemId,
              raw: target,
            })
            .run();
        }
        committedItemIds.push(entry.itemId);
      }
      return { committedItemIds, alreadyCurrentItemIds, staleItemIds };
    },
    { behavior: 'immediate' },
  );
}
