/**
 * OWNER CONTRACT — Product Knowledge Schema semantic Owner.
 * Owns: the one authored Product relational/schema source in Drizzle declarations and the released
 * Product schema/materialization version literals. Drizzle Kit deterministically exports the runtime
 * DDL; the build adapter may only add SQLite STRICT while upstream lacks that table-level option.
 * Owns durable Main business/device/C01 facts separately from source-observed derived columns.
 * Does not own migration execution, Worker lifecycle, Source inference, parsing or query semantics.
 * Consumers extend this schema; no second hand-authored Product DDL is permitted.
 */
import type {
  IkuKanbanRequirement,
  IkuKanbanReferenceLink,
  IkuKanbanRepeat,
} from '@/core/1ku-kanban/template-contract';
import type {
  IkuKanbanCommentProvenance,
  IkuKanbanAttachmentBatch,
} from '@/core/1ku-kanban/card-values';
import type { FileFields } from '@/core/items/file-fields-contract';
import type { PortableProductSourceDomainMap } from '@/core/knowledge/product-source-contract';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { IKU_KANBAN_DEFAULT_BODY_FOLDER } from '../../core/1ku-kanban/card-values';
import {
  ASSET_KINDS,
  ITEM_PRESENCES,
  METADATA_STATES,
  SOURCE_AVAILABILITIES,
  SOURCE_BINDING_KINDS,
} from '../../core/knowledge/product-model';
import { sql } from 'drizzle-orm';
import {
  blob,
  check,
  foreignKey,
  integer,
  index,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export { PRODUCT_SCHEMA_VERSION } from './product-schema-version';
export const MATERIALIZATION_RECIPE_VERSION = '4' as const;

/** An integrity fix must never delete these rows to make foreign_key_check pass. */
export const PRODUCT_DURABLE_TABLES: ReadonlySet<string> = new Set([
  'sources',
  'source_bindings',
  'items',
  'folder_file_changes',
  'folder_reference_first_seen',
  'content_spaces',
  'space_mounts',
  'space_mount_exclusions',
  'related_item_pairs',
  'source_retirements',
  'device_pending_trash',
  'c01_state',
  'c01_committed_deltas',
  'c01_outbox',
  'global_tags',
  'item_user_tags',
  'iku_kanban_project',
  'iku_kanban_board',
  'iku_kanban_list',
  'item_details',
  'iku_kanban_card_number_seq',
  'iku_kanban_label',
  'iku_kanban_card_label',
  'iku_kanban_card_dependency',
  'iku_kanban_checklist',
  'iku_kanban_checklist_item',
  'iku_kanban_comment',
  'iku_kanban_attachment',
  'iku_kanban_attachment_member',
  'iku_kanban_activity',
  'iku_kanban_undo_log',
  'iku_kanban_template',
]);

function sqlLiteralList(values: readonly string[]) {
  return sql.join(
    values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`)),
    sql`, `,
  );
}

export const knowledgeMeta = sqliteTable('knowledge_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const contentSpaces = sqliteTable(
  'content_spaces',
  {
    spaceId: text('space_id').primaryKey(),
    // Structural migration leaves unknown facts absent; activation supplies and validates them.
    name: text('name'),
    nameKey: text('name_key'),
    logoRef: text('logo_ref'),
    creationOrder: integer('creation_order'),
  },
  (table) => [uniqueIndex('content_spaces_name_key_unique').on(table.nameKey)],
);

export const spaceMounts = sqliteTable(
  'space_mounts',
  {
    spaceId: text('space_id').notNull(),
    sourceId: text('source_id').notNull(),
    relativeScopeKey: text('relative_scope_key').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.sourceId, table.relativeScopeKey] }),
    foreignKey({ columns: [table.spaceId], foreignColumns: [contentSpaces.spaceId] }).onDelete(
      'cascade',
    ),
  ],
);

export const spaceMountScopes = sqliteTable(
  'space_mount_scopes',
  {
    owningSpaceId: text('owning_space_id').notNull(),
    owningMountSourceId: text('owning_mount_source_id').notNull(),
    owningMountRelativeScopeKey: text('owning_mount_relative_scope_key').notNull(),
    scopeEffect: text('scope_effect').notNull(),
    resolvedSourceId: text('resolved_source_id').notNull(),
    resolvedRelativeScopeKey: text('resolved_relative_scope_key').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.owningSpaceId,
        table.owningMountSourceId,
        table.owningMountRelativeScopeKey,
        table.scopeEffect,
        table.resolvedSourceId,
        table.resolvedRelativeScopeKey,
      ],
    }),
    foreignKey({
      columns: [table.owningSpaceId, table.owningMountSourceId, table.owningMountRelativeScopeKey],
      foreignColumns: [spaceMounts.spaceId, spaceMounts.sourceId, spaceMounts.relativeScopeKey],
    }).onDelete('cascade'),
    check('space_mount_scopes_effect_check', sql`${table.scopeEffect} in ('INCLUDE','EXCLUDE')`),
  ],
);

export const knowledgeSources = sqliteTable(
  'sources',
  {
    sourceId: text('source_id').primaryKey(),
    parentSourceId: text('parent_source_id'),
    userFields: text('user_fields', { mode: 'json' })
      .$type<Record<string, FileFields>>()
      .notNull()
      .default({}),
    targetKind: text('target_kind').notNull().default('DIRECTORY'),
    bindingKind: text('binding_kind'),
    vaultLocator: text('vault_locator'),
    externalLocator: text('external_locator'),
    availability: text('availability').notNull(),
  },
  (table) => [
    check('sources_target_kind_check', sql`${table.targetKind} in ('DIRECTORY','FILE')`),
    foreignKey({
      columns: [table.parentSourceId],
      foreignColumns: [table.sourceId],
    }),
    check(
      'sources_availability_check',
      sql`${table.availability} in (${sqlLiteralList(SOURCE_AVAILABILITIES)})`,
    ),
    check(
      'sources_parent_not_self_check',
      sql`${table.parentSourceId} is null or ${table.parentSourceId} <> ${table.sourceId}`,
    ),
  ],
);

export const sourceBindings = sqliteTable(
  'source_bindings',
  {
    sourceId: text('source_id').primaryKey(),
    bindingKind: text('binding_kind').notNull(),
    locator: text('locator').notNull(),
    locatorKey: text('locator_key').notNull(),
    rootRealPath: text('root_real_path'),
    enabled: integer('enabled').notNull().default(1),
    lastSuccessfulFullAt: real('last_successful_full_at'),
  },
  (table) => [
    foreignKey({
      columns: [table.sourceId],
      foreignColumns: [knowledgeSources.sourceId],
    }).onDelete('cascade'),
    check(
      'source_bindings_binding_kind_check',
      sql`${table.bindingKind} in (${sqlLiteralList(SOURCE_BINDING_KINDS)})`,
    ),
    unique().on(table.bindingKind, table.locatorKey),
  ],
);

export const spaceMountExclusions = sqliteTable(
  'space_mount_exclusions',
  {
    spaceId: text('space_id').notNull(),
    sourceId: text('source_id').notNull(),
    mountRelativeScopeKey: text('mount_relative_scope_key').notNull(),
    excludedRelativeScopeKey: text('excluded_relative_scope_key').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.spaceId,
        table.sourceId,
        table.mountRelativeScopeKey,
        table.excludedRelativeScopeKey,
      ],
    }),
    foreignKey({
      columns: [table.spaceId, table.sourceId, table.mountRelativeScopeKey],
      foreignColumns: [spaceMounts.spaceId, spaceMounts.sourceId, spaceMounts.relativeScopeKey],
    }).onDelete('cascade'),
  ],
);

/** Retained business terminal evidence, deliberately without an active-source FK. */
export const sourceRetirements = sqliteTable(
  'source_retirements',
  { sourceId: text('source_id').primaryKey(), targetKind: text('target_kind').notNull() },
  (table) => [
    check('source_retirements_kind_check', sql`${table.targetKind} in ('DIRECTORY','FILE')`),
  ],
);

export const devicePendingTrash = sqliteTable(
  'device_pending_trash',
  {
    singleton: integer('singleton').primaryKey().notNull(),
    operationId: text('operation_id').notNull(),
    targetBindingKind: text('target_binding_kind').notNull(),
    targetCanonicalLocator: text('target_canonical_locator').notNull(),
    nativeAbsolutePath: text('native_absolute_path').notNull(),
    targetJson: text('target_json').notNull(),
    affectedSourceIdsJson: text('affected_source_ids_json').notNull(),
    retirementOperationsJson: text('retirement_operations_json').notNull(),
    phase: text('phase').notNull(),
  },
  (table) => [
    check('device_pending_trash_singleton_check', sql`${table.singleton} = 1`),
    check(
      'device_pending_trash_phase_check',
      sql`${table.phase} in ('PREPARED','TRASH_CONFIRMED','FINALIZED')`,
    ),
    check(
      'device_pending_trash_binding_check',
      sql`${table.targetBindingKind} in (${sqlLiteralList(SOURCE_BINDING_KINDS)})`,
    ),
  ],
);

export const c01State = sqliteTable(
  'c01_state',
  {
    singleton: integer('singleton').primaryKey().notNull(),
    writerId: text('writer_id').notNull(),
    transportEpoch: integer('transport_epoch').notNull(),
    productSourceSchema: integer('product_source_schema').notNull(),
    checkpointUpdate: blob('checkpoint_update', { mode: 'buffer' }).notNull(),
    checkpointStateVector: blob('checkpoint_state_vector', { mode: 'buffer' }).notNull(),
    frontierStateVector: blob('frontier_state_vector', { mode: 'buffer' }).notNull(),
    checkpointSequence: integer('checkpoint_sequence').notNull(),
    lastDeltaSequence: integer('last_delta_sequence').notNull(),
  },
  (table) => [
    check('c01_state_singleton_check', sql`${table.singleton} = 1`),
    check('c01_state_epoch_check', sql`${table.transportEpoch} = 4`),
    check('c01_state_schema_check', sql`${table.productSourceSchema} = 6`),
    check(
      'c01_state_sequence_check',
      sql`${table.checkpointSequence} >= 0 and ${table.lastDeltaSequence} >= ${table.checkpointSequence}`,
    ),
  ],
);

export const c01ReceivedArtifacts = sqliteTable(
  'c01_received_artifacts',
  {
    epoch: integer('epoch').notNull(),
    writerId: text('writer_id').notNull(),
    artifactHash: text('artifact_hash').notNull(),
    fileStamp: text('file_stamp').notNull(),
    isFull: integer('is_full', { mode: 'boolean' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.epoch, table.writerId, table.artifactHash] }),
    check('c01_received_artifacts_epoch_check', sql`${table.epoch} = 4`),
  ],
);

export const c01CommittedDeltas = sqliteTable(
  'c01_committed_deltas',
  {
    sequence: integer('sequence').primaryKey().notNull(),
    origin: text('origin').notNull(),
    baseStateVector: blob('base_state_vector', { mode: 'buffer' }).notNull(),
    postStateVector: blob('post_state_vector', { mode: 'buffer' }).notNull(),
    rawUpdate: blob('raw_update', { mode: 'buffer' }).notNull(),
  },
  (table) => [
    check('c01_committed_deltas_origin_check', sql`${table.origin} in ('LOCAL','REMOTE')`),
    check('c01_committed_deltas_sequence_check', sql`${table.sequence} > 0`),
  ],
);

export const c01Outbox = sqliteTable(
  'c01_outbox',
  {
    publicationId: text('publication_id').primaryKey(),
    commitSequence: integer('commit_sequence').notNull(),
    artifactKind: text('artifact_kind').notNull(),
    transportEpoch: integer('transport_epoch').notNull(),
    artifactHash: text('artifact_hash').notNull(),
    artifactBytes: blob('artifact_bytes', { mode: 'buffer' }).notNull(),
  },
  (table) => [
    check('c01_outbox_kind_check', sql`${table.artifactKind} in ('UPDATE','FULL','EPOCH_FENCE')`),
    check('c01_outbox_epoch_check', sql`${table.transportEpoch} = 4`),
    check('c01_outbox_sequence_check', sql`${table.commitSequence} >= 0`),
    check(
      'c01_outbox_hash_check',
      sql`length(${table.artifactHash}) = 64 and ${table.artifactHash} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const sourceMaterialization = sqliteTable(
  'source_materialization',
  {
    sourceId: text('source_id').primaryKey(),
    revision: integer('revision').notNull(),
    completedDiscoveryRevision: integer('completed_discovery_revision'),
    folderActivityBaselined: integer('folder_activity_baselined', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (table) => [
    foreignKey({
      columns: [table.sourceId],
      foreignColumns: [knowledgeSources.sourceId],
    }).onDelete('cascade'),
    check('source_materialization_revision_check', sql`${table.revision} >= 1`),
    check(
      'source_materialization_discovery_revision_check',
      sql`${table.completedDiscoveryRevision} is null or (${table.completedDiscoveryRevision} >= 1 and ${table.completedDiscoveryRevision} <= ${table.revision})`,
    ),
  ],
);

export const knowledgeItems = sqliteTable(
  'items',
  {
    itemId: text('item_id').primaryKey(),
    sourceId: text('source_id').notNull(),
    userFields: text('user_fields', { mode: 'json' }).$type<FileFields>().notNull().default({}),
    relativeLocator: text('relative_locator').notNull(),
    relativeLocatorKey: text('relative_locator_key').notNull(),
    fileNameKey: text('file_name_key'),
    presence: text('presence').notNull(),
    assetKind: text('asset_kind').notNull(),
    metadataState: text('metadata_state').notNull(),
    sizeBytes: integer('size_bytes'),
    mtimeMs: real('mtime_ms'),
    birthtimeMs: real('birthtime_ms'),
    lastSeenRevision: integer('last_seen_revision').notNull(),
    contentFactsRevision: integer('content_facts_revision'),
    contentSha256: text('content_sha256'),
    markdownProjectionVersion: integer('markdown_projection_version'),
    /** Ordered keys only; values remain in item_properties. Null means not yet projected. */
    metadataOrderJson: text('metadata_order_json'),
    metadataCoverCandidatesJson: text('metadata_cover_candidates_json'),
    markdownPropertiesCoverage: text('markdown_properties_coverage'),
    markdownReferencesCoverage: text('markdown_references_coverage'),
    folderReferenceActivity: text('folder_reference_activity', {
      enum: ['AWAITING_BASELINE', 'AWAITING_NEW_FILE', 'BASELINED'],
    })
      .notNull()
      .default('AWAITING_BASELINE'),
    /** D02 ranges + SHA/content revision/recipe; never Markdown text. */
    markdownBodyRangeFactsJson: text('markdown_body_range_facts_json'),
  },
  (table) => [
    foreignKey({
      columns: [table.sourceId],
      foreignColumns: [knowledgeSources.sourceId],
    }),
    check('items_presence_check', sql`${table.presence} in (${sqlLiteralList(ITEM_PRESENCES)})`),
    check('items_asset_kind_check', sql`${table.assetKind} in (${sqlLiteralList(ASSET_KINDS)})`),
    check(
      'items_metadata_state_check',
      sql`${table.metadataState} in (${sqlLiteralList(METADATA_STATES)})`,
    ),
    check('items_size_bytes_check', sql`${table.sizeBytes} is null or ${table.sizeBytes} >= 0`),
    check(
      'items_content_sha256_check',
      sql`${table.contentSha256} is null or (length(${table.contentSha256}) = 64 and ${table.contentSha256} not glob '*[^0-9a-f]*')`,
    ),
    check('items_last_seen_revision_check', sql`${table.lastSeenRevision} >= 1`),
    check(
      'items_content_facts_revision_check',
      sql`${table.contentFactsRevision} is null or ${table.contentFactsRevision} >= 1`,
    ),
    check(
      'items_markdown_projection_check',
      sql`(${table.markdownProjectionVersion} is null and ${table.markdownPropertiesCoverage} is null and ${table.markdownReferencesCoverage} is null) or (${table.markdownProjectionVersion} is not null and ${table.markdownProjectionVersion} = 1 and ${table.markdownPropertiesCoverage} is not null and ${table.markdownPropertiesCoverage} in ('COMPLETE','PARTIAL','FAILED') and ${table.markdownReferencesCoverage} is not null and ${table.markdownReferencesCoverage} in ('COMPLETE','PARTIAL','FAILED'))`,
    ),
    check(
      'items_folder_url_activity_check',
      sql`${table.folderReferenceActivity} in ('AWAITING_BASELINE','AWAITING_NEW_FILE','BASELINED')`,
    ),
    uniqueIndex('items_present_locator_unique')
      .on(table.sourceId, table.relativeLocatorKey)
      .where(sql`${table.presence} = 'PRESENT'`),
    index('items_source_cursor_idx').on(table.sourceId, table.itemId),
    index('items_present_filename_idx')
      .on(table.sourceId, table.fileNameKey)
      .where(sql`${table.presence} = 'PRESENT'`),
    index('items_pending_content_idx')
      .on(table.sourceId, table.itemId)
      .where(sql`${table.presence} = 'PRESENT' and ${table.contentFactsRevision} is null`),
    index('items_pending_kind_idx')
      .on(table.sourceId, table.assetKind, table.itemId)
      .where(sql`${table.presence} = 'PRESENT' and ${table.contentFactsRevision} is null`),
  ],
);

export const itemProperties = sqliteTable(
  'item_properties',
  {
    itemId: text('item_id').notNull(),
    propertyKey: text('property_key').notNull(),
    shape: text('shape').notNull(),
    projectedEntriesJson: text('projected_entries_json'),
  },
  (table) => [
    foreignKey({
      columns: [table.itemId],
      foreignColumns: [knowledgeItems.itemId],
    }).onDelete('cascade'),
    primaryKey({ columns: [table.itemId, table.propertyKey] }),
    check(
      'item_properties_shape_check',
      sql`${table.shape} in ('NULL','SCALAR','LIST','DISPLAY_ONLY')`,
    ),
    check(
      'item_properties_projection_check',
      sql`${table.projectedEntriesJson} is null or (json_valid(${table.projectedEntriesJson}) and json_type(${table.projectedEntriesJson}) = 'array')`,
    ),
  ],
);

/** D02 source evidence with a qualified public file relation; no duplicate file or media facts. */
/** Local observations retain the old endpoint after the file leaves the current inventory. */
export const folderFileChanges = sqliteTable(
  'folder_file_changes',
  {
    changeId: integer('change_id').primaryKey(),
    itemId: text('item_id').notNull(),
    observedMs: integer('observed_ms').notNull(),
    beforeSourceId: text('before_source_id'),
    beforeLocatorKey: text('before_locator_key'),
    beforeAssetKind: text('before_asset_kind'),
    afterSourceId: text('after_source_id'),
    afterLocatorKey: text('after_locator_key'),
    afterAssetKind: text('after_asset_kind'),
  },
  (table) => [
    index('folder_file_changes_observed_idx').on(table.observedMs),
    index('folder_file_changes_item_idx').on(table.itemId),
  ],
);

/** An absent timestamp marks initial inventory. History survives replacement of body references. */
export const folderReferenceFirstSeen = sqliteTable(
  'folder_reference_first_seen',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => knowledgeSources.sourceId, {
        onDelete: 'cascade',
      }),
    relativeLocatorKey: text('relative_locator_key').notNull(),
    targetKind: text('target_kind', { enum: ['URL', 'FILE_LINK', 'FILE'] }).notNull(),
    target: text('target').notNull(),
    observedMs: integer('observed_ms').notNull(),
    addedMs: integer('added_ms'),
    fileAssetKind: text('file_asset_kind'),
    fileLocatorKey: text('file_locator_key'),
  },
  (table) => [
    primaryKey({
      columns: [table.sourceId, table.relativeLocatorKey, table.targetKind, table.target],
    }),
    check(
      'folder_reference_first_seen_file_facts_check',
      sql`(${table.targetKind} = 'FILE' AND ${table.fileAssetKind} IS NOT NULL AND ${table.fileLocatorKey} IS NOT NULL) OR (${table.targetKind} IN ('URL', 'FILE_LINK') AND ${table.fileAssetKind} IS NULL AND ${table.fileLocatorKey} IS NULL)`,
    ),
    index('folder_reference_first_seen_target_idx').on(
      table.targetKind,
      table.target,
      table.sourceId,
      table.addedMs,
    ),
    index('folder_reference_first_seen_recent_idx')
      .on(table.targetKind, table.sourceId, table.addedMs)
      .where(sql`${table.addedMs} is not null`),
  ],
);

export const itemBodyReferences = sqliteTable(
  'item_body_references',
  {
    itemId: text('item_id').notNull(),
    referenceKind: text('reference_kind').notNull().default('BODY'),
    ordinal: integer('ordinal').notNull(),
    propertyKey: text('property_key'),
    syntax: text('syntax'),
    isEmbed: integer('is_embed', { mode: 'boolean' }).notNull(),
    target: text('target').notNull(),
    targetNameKey: text('target_name_key'),
    targetItemId: text('target_item_id').references(() => knowledgeItems.itemId, {
      onDelete: 'set null',
    }),
    label: text('label'),
    raw: text('raw').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.referenceKind, table.ordinal] }),
    index('item_body_references_target_idx').on(table.targetItemId),
    index('item_body_references_unbound_target_idx')
      .on(table.targetNameKey)
      .where(sql`${table.targetItemId} is null`),
    foreignKey({ columns: [table.itemId], foreignColumns: [knowledgeItems.itemId] }).onDelete(
      'cascade',
    ),
    check('item_body_references_ordinal_check', sql`${table.ordinal} >= 0`),
    check('item_body_references_embed_check', sql`${table.isEmbed} in (0,1)`),
    check('item_body_references_target_check', sql`length(${table.target}) > 0`),
    check(
      'item_body_references_syntax_check',
      sql`(${table.referenceKind} in ('BODY','PROPERTY') AND ${table.syntax} IS NOT NULL AND ${table.syntax} in ('MARKDOWN_LINK','MARKDOWN_IMAGE','WIKI_LINK','WIKI_EMBED','AUTOLINK','BARE_URL','HTML_WEB_URL')) OR (${table.referenceKind}='PROPERTY_COVER' AND ${table.syntax} IS NULL)`,
    ),
    check(
      'item_body_references_property_key_check',
      sql`(${table.referenceKind}='PROPERTY' AND ${table.propertyKey} IS NOT NULL AND length(${table.propertyKey}) > 0) OR (${table.referenceKind}<>'PROPERTY' AND ${table.propertyKey} IS NULL)`,
    ),
  ],
);

export const itemPropertyValues = sqliteTable(
  'item_property_values',
  {
    itemId: text('item_id').notNull(),
    propertyKey: text('property_key').notNull(),
    ordinal: integer('ordinal').notNull(),
    valueKind: text('value_kind').notNull(),
    textValue: text('text_value'),
    numberValue: real('number_value'),
    booleanValue: integer('boolean_value'),
    dateValue: text('date_value'),
    datetimeValue: text('datetime_value'),
    datetimeQueryKey: text('datetime_query_key'),
    tagCanonicalKey: text('tag_canonical_key'),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.propertyKey, table.ordinal] }),
    foreignKey({
      columns: [table.itemId, table.propertyKey],
      foreignColumns: [itemProperties.itemId, itemProperties.propertyKey],
    }).onDelete('cascade'),
    check('item_property_values_ordinal_check', sql`${table.ordinal} >= 0`),
    check(
      'item_property_values_value_kind_check',
      sql`${table.valueKind} in ('BOOLEAN','NUMBER','DATE','DATETIME','TEXT','TAG')`,
    ),
    check(
      'item_property_values_boolean_value_check',
      sql`${table.booleanValue} is null or ${table.booleanValue} in (0,1)`,
    ),
    check(
      'item_property_values_typed_payload_check',
      sql`
        (${table.valueKind} = 'BOOLEAN' and ${table.booleanValue} is not null and ${table.textValue} is null and ${table.numberValue} is null and ${table.dateValue} is null and ${table.datetimeValue} is null and ${table.datetimeQueryKey} is null and ${table.tagCanonicalKey} is null)
        or
        (${table.valueKind} = 'NUMBER' and ${table.numberValue} is not null and ${table.textValue} is null and ${table.booleanValue} is null and ${table.dateValue} is null and ${table.datetimeValue} is null and ${table.datetimeQueryKey} is null and ${table.tagCanonicalKey} is null)
        or
        (${table.valueKind} = 'DATE' and ${table.dateValue} is not null and ${table.textValue} is null and ${table.numberValue} is null and ${table.booleanValue} is null and ${table.datetimeValue} is null and ${table.datetimeQueryKey} is null and ${table.tagCanonicalKey} is null)
        or
        (${table.valueKind} = 'DATETIME' and ${table.datetimeValue} is not null and ${table.datetimeQueryKey} is not null and ${table.textValue} is null and ${table.numberValue} is null and ${table.booleanValue} is null and ${table.dateValue} is null and ${table.tagCanonicalKey} is null)
        or
        (${table.valueKind} = 'TEXT' and ${table.textValue} is not null and ${table.numberValue} is null and ${table.booleanValue} is null and ${table.dateValue} is null and ${table.datetimeValue} is null and ${table.datetimeQueryKey} is null and ${table.tagCanonicalKey} is null)
        or
        (${table.valueKind} = 'TAG' and ${table.textValue} is not null and ${table.tagCanonicalKey} is not null and ${table.numberValue} is null and ${table.booleanValue} is null and ${table.dateValue} is null and ${table.datetimeValue} is null and ${table.datetimeQueryKey} is null)
      `,
    ),
  ],
);

export const itemTags = sqliteTable(
  'item_tags',
  {
    itemId: text('item_id').notNull(),
    canonicalKey: text('canonical_key').notNull(),
    origin: text('origin').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.itemId],
      foreignColumns: [knowledgeItems.itemId],
    }).onDelete('cascade'),
    primaryKey({ columns: [table.itemId, table.canonicalKey, table.origin] }),
    check(
      'item_tags_origin_check',
      sql`${table.origin} in ('FRONTMATTER','INLINE','USER','MEDIA_GEO')`,
    ),
    index('item_tags_canonical_item_idx').on(table.canonicalKey, table.itemId),
  ],
);

export const itemMedia = sqliteTable(
  'item_media',
  {
    itemId: text('item_id').primaryKey(),
    mediaKind: text('media_kind').notNull(),
    format: text('format').notNull(),
    codec: text('codec'),
    mimeType: text('mime_type'),
    durationSeconds: real('duration_seconds'),
    width: real('width'),
    height: real('height'),
    orientation: integer('orientation'),
    rotation: real('rotation'),
    sampleRate: real('sample_rate'),
    channelCount: real('channel_count'),
    capturedAt: text('captured_at'),
    cameraMake: text('camera_make'),
    cameraModel: text('camera_model'),
    gpsLatitude: real('gps_latitude'),
    gpsLongitude: real('gps_longitude'),
    geoCity: text('geo_city'),
    geoCityZh: text('geo_city_zh'),
    geoState: text('geo_state'),
    geoStateZh: text('geo_state_zh'),
    geoCountry: text('geo_country'),
    geoCountryCode: text('geo_country_code'),
    geoVersion: text('geo_version'),
    isAnimated: integer('is_animated'),
    embeddedPreviewAvailable: integer('embedded_preview_available'),
    coverDerivationJson: text('cover_derivation_json'),
    lensMake: text('lens_make'),
    lensModel: text('lens_model'),
    fNumber: real('f_number'),
    exposureTime: text('exposure_time'),
    iso: integer('iso'),
    focalLengthMm: real('focal_length_mm'),
    frameRate: real('frame_rate'),
    frameRateEstimated: integer('frame_rate_estimated'),
    audioTitle: text('audio_title'),
    audioArtist: text('audio_artist'),
    audioAlbum: text('audio_album'),
    audioYear: integer('audio_year'),
    audioGenre: text('audio_genre'),
  },
  (table) => [
    foreignKey({
      columns: [table.itemId],
      foreignColumns: [knowledgeItems.itemId],
    }).onDelete('cascade'),
    check('item_media_kind_check', sql`${table.mediaKind} in ('IMAGE','VIDEO','AUDIO')`),
    check('item_media_f_number_check', sql`${table.fNumber} is null or ${table.fNumber} > 0`),
    check('item_media_iso_check', sql`${table.iso} is null or ${table.iso} > 0`),
    check(
      'item_media_focal_length_mm_check',
      sql`${table.focalLengthMm} is null or ${table.focalLengthMm} > 0`,
    ),
    check('item_media_frame_rate_check', sql`${table.frameRate} is null or ${table.frameRate} > 0`),
    check(
      'item_media_frame_rate_estimated_check',
      sql`${table.frameRateEstimated} is null or (${table.frameRateEstimated} in (0,1) and ${table.frameRate} is not null)`,
    ),
    check(
      'item_media_audio_year_check',
      sql`${table.audioYear} is null or ${table.audioYear} between 1000 and 9999`,
    ),
    check(
      'item_media_duration_seconds_check',
      sql`${table.durationSeconds} is null or ${table.durationSeconds} > 0`,
    ),
    check('item_media_width_check', sql`${table.width} is null or ${table.width} > 0`),
    check('item_media_height_check', sql`${table.height} is null or ${table.height} > 0`),
    check(
      'item_media_orientation_check',
      sql`${table.orientation} is null or ${table.orientation} between 1 and 8`,
    ),
    check(
      'item_media_sample_rate_check',
      sql`${table.sampleRate} is null or ${table.sampleRate} > 0`,
    ),
    check(
      'item_media_channel_count_check',
      sql`${table.channelCount} is null or ${table.channelCount} > 0`,
    ),
    check(
      'item_media_gps_latitude_check',
      sql`${table.gpsLatitude} is null or ${table.gpsLatitude} between -90 and 90`,
    ),
    check(
      'item_media_gps_longitude_check',
      sql`${table.gpsLongitude} is null or ${table.gpsLongitude} between -180 and 180`,
    ),
    check('item_media_geo_country_code_check', sql`${table.geoCountryCode} glob '[A-Z][A-Z]'`),
    index('item_media_geo_country_code_idx').on(table.geoCountryCode),
    index('item_media_pending_geo_idx')
      .on(table.itemId)
      .where(sql`${table.gpsLatitude} is not null and ${table.gpsLongitude} is not null`),
    check(
      'item_media_is_animated_check',
      sql`${table.isAnimated} is null or ${table.isAnimated} in (0,1)`,
    ),
    check(
      'item_media_embedded_preview_available_check',
      sql`${table.embeddedPreviewAvailable} is null or ${table.embeddedPreviewAvailable} in (0,1)`,
    ),
  ],
);

export const relatedItemPairs = sqliteTable(
  'related_item_pairs',
  {
    leftItemId: text('left_item_id').notNull(),
    rightItemId: text('right_item_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.leftItemId, table.rightItemId] }),
    foreignKey({ columns: [table.leftItemId], foreignColumns: [knowledgeItems.itemId] }).onDelete(
      'cascade',
    ),
    foreignKey({ columns: [table.rightItemId], foreignColumns: [knowledgeItems.itemId] }).onDelete(
      'cascade',
    ),
    check('related_item_pairs_order_check', sql`${table.leftItemId} < ${table.rightItemId}`),
    index('related_item_pairs_right_idx').on(table.rightItemId),
  ],
);

export const navigationLkg = sqliteTable(
  'navigation_lkg',
  {
    sourceId: text('source_id').notNull(),
    parentRelativeScopeKey: text('parent_relative_scope_key').notNull(),
    acceptedRevision: integer('accepted_revision').notNull(),
    childrenJson: text('children_json').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceId, table.parentRelativeScopeKey] }),
    foreignKey({ columns: [table.sourceId], foreignColumns: [knowledgeSources.sourceId] }).onDelete(
      'cascade',
    ),
    check('navigation_lkg_revision_check', sql`${table.acceptedRevision} >= 0`),
  ],
);

// Source: C:/AI/kanbini 121a4b8, packages/db/src/schema.ts; MIT notice: docs/licenses/1ku-kanban-MIT.txt.
// Product owns this schema; card numbers are assigned by its transactional insertion path.
const ikuKanbanNowMs = sql`(unixepoch() * 1000)`;
const ikuKanbanTimestamps = {
  createdAt: integer('created_at').notNull().default(ikuKanbanNowMs),
  updatedAt: integer('updated_at').notNull().default(ikuKanbanNowMs),
};
export const globalTags = sqliteTable(
  'global_tags',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    canonicalKey: text('canonical_key').notNull(),
    color: text('color').notNull(),
    ...ikuKanbanTimestamps,
  },
  (t) => [uniqueIndex('global_tags_canonical').on(t.canonicalKey)],
);
export const itemUserTags = sqliteTable(
  'item_user_tags',
  {
    itemId: text('item_id')
      .notNull()
      .references(() => knowledgeItems.itemId, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => globalTags.id, { onDelete: 'restrict' }),
    position: integer('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.tagId] })],
);
export const ikuKanbanProject = sqliteTable('iku_kanban_project', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  color: text('color'),
  archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
  ...ikuKanbanTimestamps,
});
export const ikuKanbanBoard = sqliteTable(
  'iku_kanban_board',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => ikuKanbanProject.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    bodyFolder: text('body_folder').notNull().default(IKU_KANBAN_DEFAULT_BODY_FOLDER),
    color: text('color'),
    position: text('position').notNull(),
    archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    background: text('background', { mode: 'json' }),
    swimlaneMode: text('swimlane_mode'),
    ...ikuKanbanTimestamps,
  },
  (t) => [index('iku_kanban_idx_board_project').on(t.projectId, t.position)],
);
export const ikuKanbanList = sqliteTable(
  'iku_kanban_list',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => ikuKanbanBoard.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color'),
    position: text('position').notNull(),
    closed: integer('closed', { mode: 'boolean' }).notNull().default(false),
    wipLimit: integer('wip_limit'),
    sortMode: text('sort_mode'),
    onEnter: text('on_enter', { mode: 'json' }),
    cardDensity: text('card_density'),
    visibleCardLimit: integer('visible_card_limit'),
    ...ikuKanbanTimestamps,
  },
  (t) => [index('iku_kanban_idx_list_board').on(t.boardId, t.position)],
);
export const itemDetails = sqliteTable(
  'item_details',
  {
    id: text('id').primaryKey(),
    listId: text('list_id').references(() => ikuKanbanList.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    bodyPath: text('body_path'),
    bodyFileItemId: text('body_file_item_id').references(() => knowledgeItems.itemId, {
      onDelete: 'set null',
    }),
    position: text('position').notNull(),
    dueAt: integer('due_at'),
    completed: integer('completed', { mode: 'boolean' }).notNull().default(false),
    coverAttachmentId: text('cover_attachment_id'),
    coverClearedAt: integer('cover_cleared_at'),
    archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
    priority: text('priority'),
    listAddedAt: integer('list_added_at')
      .notNull()
      .$defaultFn(() => Date.now()),
    collapsed: integer('collapsed', { mode: 'boolean' }),
    repeat: text('repeat', { mode: 'json' }).$type<IkuKanbanRepeat>(),
    requirements: text('requirements', { mode: 'json' }).$type<IkuKanbanRequirement[]>(),
    attachmentBatches: text('attachment_batches', { mode: 'json' }).$type<
      IkuKanbanAttachmentBatch[]
    >(),
    referenceLinks: text('reference_links', { mode: 'json' }).$type<IkuKanbanReferenceLink[]>(),
    number: integer('number'),
    ...ikuKanbanTimestamps,
  },
  (t) => [
    index('iku_kanban_idx_card_list').on(t.listId, t.position),
    uniqueIndex('iku_kanban_idx_card_number').on(t.number),
    uniqueIndex('iku_kanban_idx_card_body_path').on(t.bodyPath),
    uniqueIndex('iku_kanban_idx_card_body_file_item').on(t.bodyFileItemId),
    index('iku_kanban_idx_card_due').on(t.dueAt),
    index('iku_kanban_idx_card_priority').on(t.priority),
  ],
);
export const ikuKanbanCardNumberSeq = sqliteTable('iku_kanban_card_number_seq', {
  id: integer('id').primaryKey(),
  last: integer('last').notNull(),
});
export const ikuKanbanLabel = sqliteTable(
  'iku_kanban_label',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => ikuKanbanBoard.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => globalTags.id, { onDelete: 'restrict' }),
    ...ikuKanbanTimestamps,
  },
  (t) => [
    index('iku_kanban_idx_label_board').on(t.boardId),
    uniqueIndex('iku_kanban_idx_label_tag').on(t.boardId, t.tagId),
  ],
);
export const ikuKanbanCardLabel = sqliteTable(
  'iku_kanban_card_label',
  {
    cardId: text('card_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    labelId: text('label_id')
      .notNull()
      .references(() => ikuKanbanLabel.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['primary', 'related'] })
      .notNull()
      .default('related'),
  },
  (t) => [
    primaryKey({ columns: [t.cardId, t.labelId] }),
    check('iku_kanban_card_label_role_check', sql`${t.role} IN ('primary', 'related')`),
    index('iku_kanban_idx_card_label_label').on(t.labelId),
  ],
);
export const ikuKanbanCardDependency = sqliteTable(
  'iku_kanban_card_dependency',
  {
    cardId: text('card_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    blockerId: text('blocker_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull().default(ikuKanbanNowMs),
  },
  (t) => [
    primaryKey({ columns: [t.cardId, t.blockerId] }),
    index('iku_kanban_idx_card_dependency_blocker').on(t.blockerId),
  ],
);
export const ikuKanbanChecklist = sqliteTable(
  'iku_kanban_checklist',
  {
    id: text('id').primaryKey(),
    cardId: text('card_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: text('position').notNull(),
    ...ikuKanbanTimestamps,
  },
  (t) => [index('iku_kanban_idx_checklist_card').on(t.cardId, t.position)],
);
export const ikuKanbanChecklistItem = sqliteTable(
  'iku_kanban_checklist_item',
  {
    id: text('id').primaryKey(),
    checklistId: text('checklist_id')
      .notNull()
      .references(() => ikuKanbanChecklist.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    completed: integer('completed', { mode: 'boolean' }).notNull().default(false),
    position: text('position').notNull(),
    ...ikuKanbanTimestamps,
  },
  (t) => [index('iku_kanban_idx_checklist_item_checklist').on(t.checklistId, t.position)],
);
export const ikuKanbanComment = sqliteTable(
  'iku_kanban_comment',
  {
    id: text('id').primaryKey(),
    cardId: text('card_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    requirementNumbers: text('requirement_numbers', { mode: 'json' }).$type<number[]>(),
    author: text('author'),
    provenance: text('provenance', { mode: 'json' }).$type<IkuKanbanCommentProvenance>(),
    ...ikuKanbanTimestamps,
  },
  (t) => [index('iku_kanban_idx_comment_card').on(t.cardId)],
);
export const ikuKanbanAttachment = sqliteTable(
  'iku_kanban_attachment',
  {
    id: text('id').primaryKey(),
    cardId: text('card_id')
      .notNull()
      .references(() => itemDetails.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    relPath: text('rel_path').notNull(),
    localPath: text('local_path'),
    itemId: text('item_id').references(() => knowledgeItems.itemId, { onDelete: 'set null' }),
    sourceId: text('source_id').references(() => knowledgeSources.sourceId, {
      onDelete: 'set null',
    }),
    relativeScopeKey: text('relative_scope_key'),
    directLink: integer('direct_link', { mode: 'boolean' }).notNull().default(true),
    purpose: text('purpose', { enum: ['delivery', 'reference'] })
      .notNull()
      .default('delivery'),
    mime: text('mime'),
    size: integer('size'),
    sourceUrl: text('source_url'),
    sourceTitle: text('source_title'),
    contentSha256: text('content_sha256'),
    contentMtimeMs: real('content_mtime_ms'),
    identityKey: text('identity_key'),
    createdAt: integer('created_at').notNull().default(ikuKanbanNowMs),
  },
  (t) => [
    index('iku_kanban_idx_attachment_card').on(t.cardId),
    index('iku_kanban_idx_attachment_source').on(t.sourceId),
    uniqueIndex('iku_kanban_uq_attachment_item').on(t.cardId, t.itemId),
    uniqueIndex('iku_kanban_uq_attachment_content')
      .on(t.cardId, t.contentSha256)
      .where(sql`${t.localPath} IS NULL`),
    uniqueIndex('iku_kanban_uq_attachment_identity').on(t.cardId, t.identityKey),
  ],
);
/** Card membership only; public Source/Item retain physical identity and currentness. */
export const ikuKanbanAttachmentMember = sqliteTable(
  'iku_kanban_attachment_member',
  {
    folderAttachmentId: text('folder_attachment_id')
      .notNull()
      .references(() => ikuKanbanAttachment.id, { onDelete: 'cascade' }),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => ikuKanbanAttachment.id, { onDelete: 'cascade' }),
    included: integer('included', { mode: 'boolean' }).notNull().default(true),
    relativePath: text('relative_path').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.folderAttachmentId, t.attachmentId] }),
    index('iku_kanban_idx_attachment_member_target').on(t.attachmentId),
  ],
);
export const ikuKanbanActivity = sqliteTable(
  'iku_kanban_activity',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id').references(() => ikuKanbanBoard.id, {
      onDelete: 'cascade',
    }),
    cardId: text('card_id').references(() => itemDetails.id, { onDelete: 'set null' }),
    type: text('type').notNull(),
    data: text('data', { mode: 'json' }),
    createdAt: integer('created_at').notNull().default(ikuKanbanNowMs),
  },
  (t) => [
    index('iku_kanban_idx_activity_board').on(t.boardId, t.createdAt),
    index('iku_kanban_idx_activity_card').on(t.cardId, t.createdAt),
  ],
);
export const ikuKanbanUndoLog = sqliteTable(
  'iku_kanban_undo_log',
  {
    id: text('id').primaryKey(),
    createdAt: integer('created_at').notNull().default(ikuKanbanNowMs),
    boardId: text('board_id'),
    description: text('description').notNull(),
    forward: text('forward', { mode: 'json' }).notNull(),
    inverse: text('inverse', { mode: 'json' }).notNull(),
    fileEffect: text('file_effect', { mode: 'json' }).$type<
      import('@/core/1ku-kanban/body-contract').IkuKanbanFileEffect
    >(),
    fileExpectedSha256: text('file_expected_sha256'),
    fileTargetSha256: text('file_target_sha256'),
    filePublished: integer('file_published', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: ['undoable', 'undone', 'applying', 'undoing', 'redoing'] })
      .notNull()
      .default('undoable'),
    groupId: text('group_id'),
  },
  (t) => [index('iku_kanban_idx_undo_log_status_created').on(t.status, t.createdAt)],
);
export const ikuKanbanTemplate = sqliteTable('iku_kanban_template', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['board', 'list'] }).notNull(),
  data: text('data', { mode: 'json' }).notNull(),
  ...ikuKanbanTimestamps,
});

/** Build-only ownership contract: the original typecheck covers every actual table and column.
 * Ordinary authored keys inherit userFields' C01 domain; they are never registered individually.
 * MAIN_ONLY is an existing business coverage gap, not a claim that those records are device facts. */
type ProductTableExports = {
  [
    Name in keyof typeof import('./product-schema') as (typeof import('./product-schema'))[Name] extends SQLiteTable
      ? Name
      : never
  ]: Extract<(typeof import('./product-schema'))[Name], SQLiteTable>;
};
type ProductFieldOwner =
  | `C01:${PortableProductSourceDomainMap}`
  | 'DEVICE'
  | 'SYSTEM:PRODUCT'
  | 'SYSTEM:C01'
  | 'DERIVED:C01'
  | 'DERIVED:D01'
  | 'DERIVED:D02'
  | 'DERIVED:D03'
  | 'DERIVED:FILE_FIELDS'
  | 'DERIVED:FILE_FIELDS_AND_D02'
  | 'MAIN_ONLY:GLOBAL_TAGS'
  | 'MAIN_ONLY:KANBAN';
type ProductPersistenceShape = {
  [Table in keyof ProductTableExports]: {
    [Field in keyof ProductTableExports[Table]['$inferSelect']]: ProductFieldOwner;
  };
};
type OwnedColumns<Fields extends string, Owner extends ProductFieldOwner> = {
  [Field in Fields]: Owner;
};
type KanbanColumns<Fields extends string> = OwnedColumns<Fields, 'MAIN_ONLY:KANBAN'>;
type ProductTimestampColumns = keyof typeof ikuKanbanTimestamps;
type DeclareProductPersistence<Contract extends ProductPersistenceShape> = Contract;

export type ProductPersistenceContract = DeclareProductPersistence<{
  knowledgeMeta: OwnedColumns<'key' | 'value', 'SYSTEM:PRODUCT'>;
  contentSpaces: {
    spaceId: 'C01:content-spaces-v1';
    name: 'C01:content-spaces-v1';
    logoRef: 'C01:content-spaces-v1';
    nameKey: 'DERIVED:C01';
    creationOrder: 'DERIVED:C01';
  };
  spaceMounts: OwnedColumns<'spaceId' | 'sourceId' | 'relativeScopeKey', 'C01:space-mounts-v1'>;
  spaceMountScopes: OwnedColumns<
    | 'owningSpaceId'
    | 'owningMountSourceId'
    | 'owningMountRelativeScopeKey'
    | 'scopeEffect'
    | 'resolvedSourceId'
    | 'resolvedRelativeScopeKey',
    'DERIVED:C01'
  >;
  knowledgeSources: {
    sourceId: 'C01:product-source-core-v2';
    parentSourceId: 'C01:product-source-parent-topology-v2';
    userFields: 'C01:authored-file-fields-v1';
    targetKind: 'C01:product-source-core-v2';
    bindingKind: 'C01:product-source-core-v2';
    vaultLocator: 'C01:product-source-vault-locator-v2';
    externalLocator: 'C01:product-source-core-v2';
    availability: 'DERIVED:D01';
  };
  sourceBindings: OwnedColumns<
    | 'sourceId'
    | 'bindingKind'
    | 'locator'
    | 'locatorKey'
    | 'rootRealPath'
    | 'enabled'
    | 'lastSuccessfulFullAt',
    'DEVICE'
  >;
  spaceMountExclusions: OwnedColumns<
    'spaceId' | 'sourceId' | 'mountRelativeScopeKey' | 'excludedRelativeScopeKey',
    'C01:space-mount-exclusions-v1'
  >;
  sourceRetirements: {
    sourceId: 'C01:retired-identities-v1';
    targetKind: 'C01:product-source-core-v2';
  };
  devicePendingTrash: OwnedColumns<
    | 'singleton'
    | 'operationId'
    | 'targetBindingKind'
    | 'targetCanonicalLocator'
    | 'nativeAbsolutePath'
    | 'targetJson'
    | 'affectedSourceIdsJson'
    | 'retirementOperationsJson'
    | 'phase',
    'DEVICE'
  >;
  c01State: OwnedColumns<
    | 'singleton'
    | 'writerId'
    | 'transportEpoch'
    | 'productSourceSchema'
    | 'checkpointUpdate'
    | 'checkpointStateVector'
    | 'frontierStateVector'
    | 'checkpointSequence'
    | 'lastDeltaSequence',
    'SYSTEM:C01'
  >;
  c01CommittedDeltas: OwnedColumns<
    'sequence' | 'origin' | 'baseStateVector' | 'postStateVector' | 'rawUpdate',
    'SYSTEM:C01'
  >;
  c01ReceivedArtifacts: OwnedColumns<
    'epoch' | 'writerId' | 'artifactHash' | 'fileStamp' | 'isFull',
    'SYSTEM:C01'
  >;
  c01Outbox: OwnedColumns<
    | 'publicationId'
    | 'commitSequence'
    | 'artifactKind'
    | 'transportEpoch'
    | 'artifactHash'
    | 'artifactBytes',
    'SYSTEM:C01'
  >;
  sourceMaterialization: OwnedColumns<
    'sourceId' | 'revision' | 'completedDiscoveryRevision' | 'folderActivityBaselined',
    'DEVICE'
  >;
  folderFileChanges: OwnedColumns<keyof typeof folderFileChanges.$inferSelect, 'DEVICE'>;
  folderReferenceFirstSeen: OwnedColumns<
    keyof typeof folderReferenceFirstSeen.$inferSelect,
    'DEVICE'
  >;
  knowledgeItems: {
    itemId: 'C01:product-item-location-v2';
    sourceId: 'C01:product-item-location-v2';
    relativeLocatorKey: 'C01:product-item-location-v2';
    fileNameKey: 'DERIVED:D01';
    userFields: 'C01:authored-file-fields-v1';
    relativeLocator: 'DERIVED:D01';
    presence: 'DERIVED:D01';
    assetKind: 'DERIVED:D01';
    metadataState: 'DERIVED:D01';
    sizeBytes: 'DERIVED:D01';
    mtimeMs: 'DERIVED:D01';
    birthtimeMs: 'DERIVED:D01';
    lastSeenRevision: 'DEVICE';
    contentFactsRevision: 'DEVICE';
    contentSha256: 'DERIVED:D01';
    markdownProjectionVersion: 'DERIVED:D02';
    metadataOrderJson: 'DERIVED:D02';
    metadataCoverCandidatesJson: 'DERIVED:D02';
    markdownPropertiesCoverage: 'DERIVED:D02';
    markdownReferencesCoverage: 'DERIVED:D02';
    folderReferenceActivity: 'DEVICE';
    markdownBodyRangeFactsJson: 'DERIVED:D02';
  };
  itemProperties: OwnedColumns<
    'itemId' | 'propertyKey' | 'shape' | 'projectedEntriesJson',
    'DERIVED:D02'
  >;
  itemBodyReferences: OwnedColumns<
    | 'itemId'
    | 'referenceKind'
    | 'ordinal'
    | 'propertyKey'
    | 'syntax'
    | 'isEmbed'
    | 'target'
    | 'targetNameKey'
    | 'targetItemId'
    | 'label'
    | 'raw',
    'DERIVED:D02'
  >;
  itemPropertyValues: OwnedColumns<
    | 'itemId'
    | 'propertyKey'
    | 'ordinal'
    | 'valueKind'
    | 'textValue'
    | 'numberValue'
    | 'booleanValue'
    | 'dateValue'
    | 'datetimeValue'
    | 'datetimeQueryKey'
    | 'tagCanonicalKey',
    'DERIVED:D02'
  >;
  itemTags: OwnedColumns<'itemId' | 'canonicalKey' | 'origin', 'DERIVED:FILE_FIELDS_AND_D02'>;
  itemMedia: OwnedColumns<
    | 'itemId'
    | 'mediaKind'
    | 'format'
    | 'codec'
    | 'mimeType'
    | 'durationSeconds'
    | 'width'
    | 'height'
    | 'orientation'
    | 'rotation'
    | 'sampleRate'
    | 'channelCount'
    | 'capturedAt'
    | 'cameraMake'
    | 'cameraModel'
    | 'gpsLatitude'
    | 'gpsLongitude'
    | 'geoCity'
    | 'geoCityZh'
    | 'geoState'
    | 'geoStateZh'
    | 'geoCountry'
    | 'geoCountryCode'
    | 'geoVersion'
    | 'isAnimated'
    | 'embeddedPreviewAvailable'
    | 'lensMake'
    | 'lensModel'
    | 'fNumber'
    | 'exposureTime'
    | 'iso'
    | 'focalLengthMm'
    | 'frameRate'
    | 'frameRateEstimated'
    | 'audioTitle'
    | 'audioArtist'
    | 'audioAlbum'
    | 'audioYear'
    | 'audioGenre'
    | 'coverDerivationJson',
    'DERIVED:D03'
  >;
  relatedItemPairs: OwnedColumns<'leftItemId' | 'rightItemId', 'C01:related-item-pairs-v1'>;
  navigationLkg: OwnedColumns<
    'sourceId' | 'parentRelativeScopeKey' | 'acceptedRevision' | 'childrenJson',
    'DEVICE'
  >;
  globalTags: OwnedColumns<
    'id' | 'name' | 'canonicalKey' | 'color' | ProductTimestampColumns,
    'MAIN_ONLY:GLOBAL_TAGS'
  >;
  itemUserTags: OwnedColumns<'itemId' | 'tagId' | 'position', 'DERIVED:FILE_FIELDS'>;
  ikuKanbanProject: KanbanColumns<
    'id' | 'name' | 'description' | 'color' | 'archived' | ProductTimestampColumns
  >;
  ikuKanbanBoard: KanbanColumns<
    | 'id'
    | 'projectId'
    | 'name'
    | 'description'
    | 'bodyFolder'
    | 'color'
    | 'position'
    | 'archived'
    | 'pinned'
    | 'background'
    | 'swimlaneMode'
    | ProductTimestampColumns
  >;
  ikuKanbanList: KanbanColumns<
    | 'id'
    | 'boardId'
    | 'name'
    | 'color'
    | 'position'
    | 'closed'
    | 'wipLimit'
    | 'sortMode'
    | 'onEnter'
    | 'cardDensity'
    | 'visibleCardLimit'
    | ProductTimestampColumns
  >;
  itemDetails: KanbanColumns<
    | 'id'
    | 'listId'
    | 'title'
    | 'description'
    | 'bodyPath'
    | 'bodyFileItemId'
    | 'position'
    | 'dueAt'
    | 'completed'
    | 'coverAttachmentId'
    | 'coverClearedAt'
    | 'archived'
    | 'priority'
    | 'listAddedAt'
    | 'collapsed'
    | 'repeat'
    | 'requirements'
    | 'attachmentBatches'
    | 'referenceLinks'
    | 'number'
    | ProductTimestampColumns
  >;
  ikuKanbanCardNumberSeq: KanbanColumns<'id' | 'last'>;
  ikuKanbanLabel: KanbanColumns<'id' | 'boardId' | 'tagId' | ProductTimestampColumns>;
  ikuKanbanCardLabel: KanbanColumns<'cardId' | 'labelId' | 'role'>;
  ikuKanbanCardDependency: KanbanColumns<'cardId' | 'blockerId' | 'createdAt'>;
  ikuKanbanChecklist: KanbanColumns<
    'id' | 'cardId' | 'name' | 'position' | ProductTimestampColumns
  >;
  ikuKanbanChecklistItem: KanbanColumns<
    'id' | 'checklistId' | 'text' | 'completed' | 'position' | ProductTimestampColumns
  >;
  ikuKanbanComment: KanbanColumns<
    | 'id'
    | 'cardId'
    | 'body'
    | 'requirementNumbers'
    | 'author'
    | 'provenance'
    | ProductTimestampColumns
  >;
  ikuKanbanAttachment: {
    id: 'MAIN_ONLY:KANBAN';
    cardId: 'MAIN_ONLY:KANBAN';
    filename: 'DERIVED:D01';
    relPath: 'DEVICE';
    localPath: 'DEVICE';
    itemId: 'MAIN_ONLY:KANBAN';
    sourceId: 'MAIN_ONLY:KANBAN';
    relativeScopeKey: 'MAIN_ONLY:KANBAN';
    directLink: 'MAIN_ONLY:KANBAN';
    purpose: 'MAIN_ONLY:KANBAN';
    mime: 'DERIVED:D01';
    size: 'DERIVED:D01';
    sourceUrl: 'MAIN_ONLY:KANBAN';
    sourceTitle: 'MAIN_ONLY:KANBAN';
    contentSha256: 'DERIVED:D01';
    contentMtimeMs: 'DERIVED:D01';
    identityKey: 'DEVICE';
    createdAt: 'MAIN_ONLY:KANBAN';
  };
  ikuKanbanAttachmentMember: KanbanColumns<
    'folderAttachmentId' | 'attachmentId' | 'included' | 'relativePath'
  >;
  ikuKanbanActivity: KanbanColumns<'id' | 'boardId' | 'cardId' | 'type' | 'data' | 'createdAt'>;
  ikuKanbanUndoLog: KanbanColumns<
    | 'id'
    | 'createdAt'
    | 'boardId'
    | 'description'
    | 'forward'
    | 'inverse'
    | 'fileEffect'
    | 'fileExpectedSha256'
    | 'fileTargetSha256'
    | 'filePublished'
    | 'status'
    | 'groupId'
  >;
  ikuKanbanTemplate: KanbanColumns<'id' | 'name' | 'kind' | 'data' | ProductTimestampColumns>;
}>;

type NoUnownedStructure<Missing extends never> = Missing;
export type ProductPersistenceExactCoverage = NoUnownedStructure<
  | Exclude<keyof ProductPersistenceContract, keyof ProductTableExports>
  | {
      [Table in keyof ProductTableExports]: Exclude<
        keyof ProductPersistenceContract[Table],
        keyof ProductTableExports[Table]['$inferSelect']
      >;
    }[keyof ProductTableExports]
>;
