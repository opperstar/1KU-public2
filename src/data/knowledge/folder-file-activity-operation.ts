import { and, eq, inArray, lt, or, sql, type SQLWrapper } from 'drizzle-orm';
import {
  MARKDOWN_CONTENT_REFERENCE_KINDS,
  type MarkdownContentReferenceKind,
} from '@/core/markdown';
import type { drizzle } from 'drizzle-orm/node-sqlite';
import { SOURCE_ACQUISITION_PAGE_LIMIT } from '@/core/knowledge/materialization-contract';
import { FOLDER_USAGE_WEEK_DAYS } from '@/core/knowledge/query-contract';
import {
  folderFileChanges,
  folderReferenceFirstSeen,
  itemBodyReferences,
  knowledgeItems,
} from './product-schema';

type ProductTransaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

export interface FolderFileLocation {
  readonly sourceId: string;
  readonly relativeLocatorKey: string;
  readonly assetKind: string;
}

export const folderFileLocationColumns = {
  sourceId: knowledgeItems.sourceId,
  relativeLocatorKey: knowledgeItems.relativeLocatorKey,
  assetKind: knowledgeItems.assetKind,
};

export interface FolderFileChange {
  readonly itemId: string;
  readonly before?: FolderFileLocation | undefined;
  readonly after?: FolderFileLocation | undefined;
}

export function folderFileLocationChanged(
  before: FolderFileLocation | undefined,
  after: FolderFileLocation | undefined,
) {
  return (
    before?.sourceId !== after?.sourceId || before?.relativeLocatorKey !== after?.relativeLocatorKey
  );
}

export function folderHttpUrl(target: SQLWrapper) {
  return sql`(lower(${target}) like 'https://_%' or lower(${target}) like 'http://_%')`;
}

/** Accepted body facts and local first-seen history share the same Main transaction. */
export function writeFolderReferenceFirstSeen(
  tx: ProductTransaction,
  itemId: string,
  location: Pick<FolderFileLocation, 'sourceId' | 'relativeLocatorKey'>,
  observedMs: number,
  addedMs: number | null,
) {
  tx.run(sql`
    insert into ${folderReferenceFirstSeen}
      (source_id, relative_locator_key, target_kind, target, observed_ms, added_ms)
    select distinct ${location.sourceId}, ${location.relativeLocatorKey},
      case when ${folderHttpUrl(itemBodyReferences.target)} then 'URL' else 'FILE_LINK' end,
      ${itemBodyReferences.target}, ${observedMs}, ${addedMs}
    from ${itemBodyReferences}
    where ${itemBodyReferences.itemId} = ${itemId}
      and ${inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS)}
    on conflict (source_id, relative_locator_key, target_kind, target) do nothing
  `);
}

const mergeFolderFileObservation = sql`
  on conflict (source_id, relative_locator_key, target_kind, target) do update
    set added_ms = min(${folderReferenceFirstSeen.addedMs}, excluded.added_ms),
      observed_ms = min(${folderReferenceFirstSeen.observedMs}, excluded.observed_ms),
      file_asset_kind = excluded.file_asset_kind, file_locator_key = excluded.file_locator_key
`;

/** A successful binding carries the accepted Markdown observation time to the stable file ID. */
export function bindFolderReferenceFirstSeen(
  tx: ProductTransaction,
  itemId: string,
  location: Pick<FolderFileLocation, 'sourceId' | 'relativeLocatorKey'>,
  references: readonly { referenceKind: MarkdownContentReferenceKind; ordinal: number }[],
) {
  if (!references.length) return;
  const keys = MARKDOWN_CONTENT_REFERENCE_KINDS.map((kind) =>
    and(
      eq(itemBodyReferences.referenceKind, kind),
      inArray(
        itemBodyReferences.ordinal,
        references.filter((entry) => entry.referenceKind === kind).map((entry) => entry.ordinal),
      ),
    ),
  );
  tx.run(sql`
    insert into ${folderReferenceFirstSeen}
      (source_id, relative_locator_key, target_kind, target, observed_ms, added_ms, file_asset_kind, file_locator_key)
    select ${location.sourceId}, ${location.relativeLocatorKey}, 'FILE',
      ${itemBodyReferences.targetItemId}, min(${folderReferenceFirstSeen.observedMs}),
      case when count(added_ms) = count(*) then min(added_ms) end,
      ${knowledgeItems.assetKind}, ${knowledgeItems.relativeLocatorKey}
    from ${itemBodyReferences}
    join ${knowledgeItems} on ${knowledgeItems.itemId} = ${itemBodyReferences.targetItemId}
    join ${folderReferenceFirstSeen}
      on ${folderReferenceFirstSeen.sourceId} = ${location.sourceId}
      and ${folderReferenceFirstSeen.relativeLocatorKey} = ${location.relativeLocatorKey}
      and ${folderReferenceFirstSeen.targetKind} = 'FILE_LINK'
      and ${folderReferenceFirstSeen.target} = ${itemBodyReferences.target}
    where ${itemBodyReferences.itemId} = ${itemId}
      and ${knowledgeItems.presence} = 'PRESENT'
      and ${or(...keys)}
    group by ${itemBodyReferences.targetItemId}
    ${mergeFolderFileObservation}
  `);
}

/** A verified replacement owns the old observation in this note's scope. */
export function rebindFolderReferenceFirstSeen(
  tx: ProductTransaction,
  location: Pick<FolderFileLocation, 'sourceId' | 'relativeLocatorKey'>,
  previousId: string,
  targetId: string,
) {
  const previous = and(
    eq(folderReferenceFirstSeen.sourceId, location.sourceId),
    eq(folderReferenceFirstSeen.relativeLocatorKey, location.relativeLocatorKey),
    eq(folderReferenceFirstSeen.targetKind, 'FILE'),
    eq(folderReferenceFirstSeen.target, previousId),
  );
  tx.run(sql`
    insert into ${folderReferenceFirstSeen}
      (source_id, relative_locator_key, target_kind, target, observed_ms, added_ms, file_asset_kind, file_locator_key)
    select ${location.sourceId}, ${location.relativeLocatorKey}, 'FILE', ${targetId},
      ${folderReferenceFirstSeen.observedMs}, ${folderReferenceFirstSeen.addedMs},
      ${knowledgeItems.assetKind}, ${knowledgeItems.relativeLocatorKey}
    from ${folderReferenceFirstSeen}
    join ${knowledgeItems} on ${knowledgeItems.itemId} = ${targetId}
    where ${previous}
    ${mergeFolderFileObservation}
  `);
  tx.delete(folderReferenceFirstSeen).where(previous).run();
}

/** Preserve the last accepted classification when the indexed target is actually retired. */
export function retainRetiredFolderReferenceFacts(tx: ProductTransaction, retiredItemIds: string) {
  tx.run(sql`
    update ${folderReferenceFirstSeen}
    set file_asset_kind = ${knowledgeItems.assetKind}, file_locator_key = ${knowledgeItems.relativeLocatorKey}
    from ${knowledgeItems}
    where ${folderReferenceFirstSeen.targetKind} = 'FILE'
      and ${folderReferenceFirstSeen.target} = ${knowledgeItems.itemId}
      and ${knowledgeItems.itemId} in (select value from json_each(${retiredItemIds}))
  `);
}

/** Discovery admits bytes before the Content stage can identify media by its real format. */
export function classifyFolderFileAddition(
  tx: ProductTransaction,
  itemId: string,
  location: FolderFileLocation,
) {
  tx.update(folderFileChanges)
    .set({ afterAssetKind: location.assetKind })
    .where(
      and(
        eq(folderFileChanges.itemId, itemId),
        eq(folderFileChanges.afterSourceId, location.sourceId),
        eq(folderFileChanges.afterLocatorKey, location.relativeLocatorKey),
        eq(folderFileChanges.afterAssetKind, 'OTHER_FILE'),
      ),
    )
    .run();
}

/** Runs inside the original accepted Product transaction. */
export function writeFolderFileChanges(
  tx: ProductTransaction,
  changes: readonly FolderFileChange[],
) {
  if (!changes.length) return;
  const observedMs = Date.now();
  const rows = changes.map(({ itemId, before, after }) => ({
    itemId,
    observedMs,
    beforeSourceId: before?.sourceId ?? null,
    beforeLocatorKey: before?.relativeLocatorKey ?? null,
    beforeAssetKind: before?.assetKind ?? null,
    afterSourceId: after?.sourceId ?? null,
    afterLocatorKey: after?.relativeLocatorKey ?? null,
    afterAssetKind: after?.assetKind ?? null,
  }));
  const cutoff = new Date(observedMs);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - FOLDER_USAGE_WEEK_DAYS + 1);
  tx.delete(folderFileChanges).where(lt(folderFileChanges.observedMs, cutoff.getTime())).run();
  for (let offset = 0; offset < rows.length; offset += SOURCE_ACQUISITION_PAGE_LIMIT)
    tx.insert(folderFileChanges)
      .values(rows.slice(offset, offset + SOURCE_ACQUISITION_PAGE_LIMIT))
      .run();
}
