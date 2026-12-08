-- GENERATED FILE. DO NOT EDIT.
-- Source of truth: src/data/knowledge/product-schema.ts
-- DDL: Drizzle Kit export; local adapter only adds SQLite STRICT to generated CREATE TABLE statements.

CREATE TABLE `c01_committed_deltas` (
	`sequence` integer PRIMARY KEY,
	`origin` text NOT NULL,
	`base_state_vector` blob NOT NULL,
	`post_state_vector` blob NOT NULL,
	`raw_update` blob NOT NULL,
	CONSTRAINT "c01_committed_deltas_origin_check" CHECK("origin" in ('LOCAL','REMOTE')),
	CONSTRAINT "c01_committed_deltas_sequence_check" CHECK("sequence" > 0)
) STRICT;

CREATE TABLE `c01_outbox` (
	`publication_id` text PRIMARY KEY,
	`commit_sequence` integer NOT NULL,
	`artifact_kind` text NOT NULL,
	`transport_epoch` integer NOT NULL,
	`artifact_hash` text NOT NULL,
	`artifact_bytes` blob NOT NULL,
	CONSTRAINT "c01_outbox_kind_check" CHECK("artifact_kind" in ('UPDATE','FULL','EPOCH_FENCE')),
	CONSTRAINT "c01_outbox_epoch_check" CHECK("transport_epoch" = 4),
	CONSTRAINT "c01_outbox_sequence_check" CHECK("commit_sequence" >= 0),
	CONSTRAINT "c01_outbox_hash_check" CHECK(length("artifact_hash") = 64 and "artifact_hash" not glob '*[^0-9a-f]*')
) STRICT;

CREATE TABLE `c01_received_artifacts` (
	`epoch` integer NOT NULL,
	`writer_id` text NOT NULL,
	`artifact_hash` text NOT NULL,
	`file_stamp` text NOT NULL,
	`is_full` integer NOT NULL,
	CONSTRAINT `c01_received_artifacts_pk` PRIMARY KEY(`epoch`, `writer_id`, `artifact_hash`),
	CONSTRAINT "c01_received_artifacts_epoch_check" CHECK("epoch" = 4)
) STRICT;

CREATE TABLE `c01_state` (
	`singleton` integer PRIMARY KEY,
	`writer_id` text NOT NULL,
	`transport_epoch` integer NOT NULL,
	`product_source_schema` integer NOT NULL,
	`checkpoint_update` blob NOT NULL,
	`checkpoint_state_vector` blob NOT NULL,
	`frontier_state_vector` blob NOT NULL,
	`checkpoint_sequence` integer NOT NULL,
	`last_delta_sequence` integer NOT NULL,
	CONSTRAINT "c01_state_singleton_check" CHECK("singleton" = 1),
	CONSTRAINT "c01_state_epoch_check" CHECK("transport_epoch" = 4),
	CONSTRAINT "c01_state_schema_check" CHECK("product_source_schema" = 6),
	CONSTRAINT "c01_state_sequence_check" CHECK("checkpoint_sequence" >= 0 and "last_delta_sequence" >= "checkpoint_sequence")
) STRICT;

CREATE TABLE `content_spaces` (
	`space_id` text PRIMARY KEY,
	`name` text,
	`name_key` text,
	`logo_ref` text,
	`creation_order` integer
) STRICT;

CREATE TABLE `device_pending_trash` (
	`singleton` integer PRIMARY KEY,
	`operation_id` text NOT NULL,
	`target_binding_kind` text NOT NULL,
	`target_canonical_locator` text NOT NULL,
	`native_absolute_path` text NOT NULL,
	`target_json` text NOT NULL,
	`affected_source_ids_json` text NOT NULL,
	`retirement_operations_json` text NOT NULL,
	`phase` text NOT NULL,
	CONSTRAINT "device_pending_trash_singleton_check" CHECK("singleton" = 1),
	CONSTRAINT "device_pending_trash_phase_check" CHECK("phase" in ('PREPARED','TRASH_CONFIRMED','FINALIZED')),
	CONSTRAINT "device_pending_trash_binding_check" CHECK("target_binding_kind" in ('VAULT_RELATIVE', 'EXTERNAL_ABSOLUTE'))
) STRICT;

CREATE TABLE `folder_file_changes` (
	`change_id` integer PRIMARY KEY,
	`item_id` text NOT NULL,
	`observed_ms` integer NOT NULL,
	`before_source_id` text,
	`before_locator_key` text,
	`before_asset_kind` text,
	`after_source_id` text,
	`after_locator_key` text,
	`after_asset_kind` text
) STRICT;

CREATE TABLE `folder_reference_first_seen` (
	`source_id` text NOT NULL,
	`relative_locator_key` text NOT NULL,
	`target_kind` text NOT NULL,
	`target` text NOT NULL,
	`observed_ms` integer NOT NULL,
	`added_ms` integer,
	`file_asset_kind` text,
	`file_locator_key` text,
	CONSTRAINT `folder_reference_first_seen_pk` PRIMARY KEY(`source_id`, `relative_locator_key`, `target_kind`, `target`),
	CONSTRAINT `fk_folder_reference_first_seen_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`) ON DELETE CASCADE,
	CONSTRAINT "folder_reference_first_seen_file_facts_check" CHECK(("target_kind" = 'FILE' AND "file_asset_kind" IS NOT NULL AND "file_locator_key" IS NOT NULL) OR ("target_kind" IN ('URL', 'FILE_LINK') AND "file_asset_kind" IS NULL AND "file_locator_key" IS NULL))
) STRICT;

CREATE TABLE `global_tags` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`canonical_key` text NOT NULL,
	`color` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
) STRICT;

CREATE TABLE `iku_kanban_activity` (
	`id` text PRIMARY KEY,
	`board_id` text,
	`card_id` text,
	`type` text NOT NULL,
	`data` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_activity_board_id_iku_kanban_board_id_fk` FOREIGN KEY (`board_id`) REFERENCES `iku_kanban_board`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_activity_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE SET NULL
) STRICT;

CREATE TABLE `iku_kanban_attachment` (
	`id` text PRIMARY KEY,
	`card_id` text NOT NULL,
	`filename` text NOT NULL,
	`rel_path` text NOT NULL,
	`local_path` text,
	`item_id` text,
	`source_id` text,
	`relative_scope_key` text,
	`direct_link` integer DEFAULT true NOT NULL,
	`purpose` text DEFAULT 'delivery' NOT NULL,
	`mime` text,
	`size` integer,
	`source_url` text,
	`source_title` text,
	`content_sha256` text,
	`content_mtime_ms` real,
	`identity_key` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_attachment_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_attachment_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE SET NULL,
	CONSTRAINT `fk_iku_kanban_attachment_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`) ON DELETE SET NULL
) STRICT;

CREATE TABLE `iku_kanban_attachment_member` (
	`folder_attachment_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`included` integer DEFAULT true NOT NULL,
	`relative_path` text NOT NULL,
	CONSTRAINT `iku_kanban_attachment_member_pk` PRIMARY KEY(`folder_attachment_id`, `attachment_id`),
	CONSTRAINT `fk_iku_kanban_attachment_member_folder_attachment_id_iku_kanban_attachment_id_fk` FOREIGN KEY (`folder_attachment_id`) REFERENCES `iku_kanban_attachment`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_attachment_member_attachment_id_iku_kanban_attachment_id_fk` FOREIGN KEY (`attachment_id`) REFERENCES `iku_kanban_attachment`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_board` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`body_folder` text DEFAULT 'kanban' NOT NULL,
	`color` text,
	`position` text NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`background` text,
	`swimlane_mode` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_board_project_id_iku_kanban_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `iku_kanban_project`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_card_dependency` (
	`card_id` text NOT NULL,
	`blocker_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `iku_kanban_card_dependency_pk` PRIMARY KEY(`card_id`, `blocker_id`),
	CONSTRAINT `fk_iku_kanban_card_dependency_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_card_dependency_blocker_id_item_details_id_fk` FOREIGN KEY (`blocker_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_card_label` (
	`card_id` text NOT NULL,
	`label_id` text NOT NULL,
	`role` text DEFAULT 'related' NOT NULL,
	CONSTRAINT `iku_kanban_card_label_pk` PRIMARY KEY(`card_id`, `label_id`),
	CONSTRAINT `fk_iku_kanban_card_label_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_card_label_label_id_iku_kanban_label_id_fk` FOREIGN KEY (`label_id`) REFERENCES `iku_kanban_label`(`id`) ON DELETE CASCADE,
	CONSTRAINT "iku_kanban_card_label_role_check" CHECK("role" IN ('primary', 'related'))
) STRICT;

CREATE TABLE `iku_kanban_card_number_seq` (
	`id` integer PRIMARY KEY,
	`last` integer NOT NULL
) STRICT;

CREATE TABLE `iku_kanban_checklist` (
	`id` text PRIMARY KEY,
	`card_id` text NOT NULL,
	`name` text NOT NULL,
	`position` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_checklist_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_checklist_item` (
	`id` text PRIMARY KEY,
	`checklist_id` text NOT NULL,
	`text` text NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`position` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_checklist_item_checklist_id_iku_kanban_checklist_id_fk` FOREIGN KEY (`checklist_id`) REFERENCES `iku_kanban_checklist`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_comment` (
	`id` text PRIMARY KEY,
	`card_id` text NOT NULL,
	`body` text NOT NULL,
	`requirement_numbers` text,
	`author` text,
	`provenance` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_comment_card_id_item_details_id_fk` FOREIGN KEY (`card_id`) REFERENCES `item_details`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_label` (
	`id` text PRIMARY KEY,
	`board_id` text NOT NULL,
	`tag_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_label_board_id_iku_kanban_board_id_fk` FOREIGN KEY (`board_id`) REFERENCES `iku_kanban_board`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_iku_kanban_label_tag_id_global_tags_id_fk` FOREIGN KEY (`tag_id`) REFERENCES `global_tags`(`id`) ON DELETE RESTRICT
) STRICT;

CREATE TABLE `iku_kanban_list` (
	`id` text PRIMARY KEY,
	`board_id` text NOT NULL,
	`name` text NOT NULL,
	`color` text,
	`position` text NOT NULL,
	`closed` integer DEFAULT false NOT NULL,
	`wip_limit` integer,
	`sort_mode` text,
	`on_enter` text,
	`card_density` text,
	`visible_card_limit` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_iku_kanban_list_board_id_iku_kanban_board_id_fk` FOREIGN KEY (`board_id`) REFERENCES `iku_kanban_board`(`id`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `iku_kanban_project` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`description` text,
	`color` text,
	`archived` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
) STRICT;

CREATE TABLE `iku_kanban_template` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`data` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
) STRICT;

CREATE TABLE `iku_kanban_undo_log` (
	`id` text PRIMARY KEY,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`board_id` text,
	`description` text NOT NULL,
	`forward` text NOT NULL,
	`inverse` text NOT NULL,
	`file_effect` text,
	`file_expected_sha256` text,
	`file_target_sha256` text,
	`file_published` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'undoable' NOT NULL,
	`group_id` text
) STRICT;

CREATE TABLE `item_body_references` (
	`item_id` text NOT NULL,
	`reference_kind` text DEFAULT 'BODY' NOT NULL,
	`ordinal` integer NOT NULL,
	`property_key` text,
	`syntax` text,
	`is_embed` integer NOT NULL,
	`target` text NOT NULL,
	`target_name_key` text,
	`target_item_id` text,
	`label` text,
	`raw` text NOT NULL,
	CONSTRAINT `item_body_references_pk` PRIMARY KEY(`item_id`, `reference_kind`, `ordinal`),
	CONSTRAINT `fk_item_body_references_target_item_id_items_item_id_fk` FOREIGN KEY (`target_item_id`) REFERENCES `items`(`item_id`) ON DELETE SET NULL,
	CONSTRAINT `fk_item_body_references_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT "item_body_references_ordinal_check" CHECK("ordinal" >= 0),
	CONSTRAINT "item_body_references_embed_check" CHECK("is_embed" in (0,1)),
	CONSTRAINT "item_body_references_target_check" CHECK(length("target") > 0),
	CONSTRAINT "item_body_references_syntax_check" CHECK(("reference_kind" in ('BODY','PROPERTY') AND "syntax" IS NOT NULL AND "syntax" in ('MARKDOWN_LINK','MARKDOWN_IMAGE','WIKI_LINK','WIKI_EMBED','AUTOLINK','BARE_URL','HTML_WEB_URL')) OR ("reference_kind"='PROPERTY_COVER' AND "syntax" IS NULL)),
	CONSTRAINT "item_body_references_property_key_check" CHECK(("reference_kind"='PROPERTY' AND "property_key" IS NOT NULL AND length("property_key") > 0) OR ("reference_kind"<>'PROPERTY' AND "property_key" IS NULL))
) STRICT;

CREATE TABLE `item_details` (
	`id` text PRIMARY KEY,
	`list_id` text,
	`title` text NOT NULL,
	`description` text,
	`body_path` text,
	`body_file_item_id` text,
	`position` text NOT NULL,
	`due_at` integer,
	`completed` integer DEFAULT false NOT NULL,
	`cover_attachment_id` text,
	`cover_cleared_at` integer,
	`archived` integer DEFAULT false NOT NULL,
	`priority` text,
	`list_added_at` integer NOT NULL,
	`collapsed` integer,
	`repeat` text,
	`requirements` text,
	`attachment_batches` text,
	`reference_links` text,
	`number` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT `fk_item_details_list_id_iku_kanban_list_id_fk` FOREIGN KEY (`list_id`) REFERENCES `iku_kanban_list`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_item_details_body_file_item_id_items_item_id_fk` FOREIGN KEY (`body_file_item_id`) REFERENCES `items`(`item_id`) ON DELETE SET NULL
) STRICT;

CREATE TABLE `item_media` (
	`item_id` text PRIMARY KEY,
	`media_kind` text NOT NULL,
	`format` text NOT NULL,
	`codec` text,
	`mime_type` text,
	`duration_seconds` real,
	`width` real,
	`height` real,
	`orientation` integer,
	`rotation` real,
	`sample_rate` real,
	`channel_count` real,
	`captured_at` text,
	`camera_make` text,
	`camera_model` text,
	`gps_latitude` real,
	`gps_longitude` real,
	`geo_city` text,
	`geo_city_zh` text,
	`geo_state` text,
	`geo_state_zh` text,
	`geo_country` text,
	`geo_country_code` text,
	`geo_version` text,
	`is_animated` integer,
	`embedded_preview_available` integer,
	`cover_derivation_json` text,
	`lens_make` text,
	`lens_model` text,
	`f_number` real,
	`exposure_time` text,
	`iso` integer,
	`focal_length_mm` real,
	`frame_rate` real,
	`frame_rate_estimated` integer,
	`audio_title` text,
	`audio_artist` text,
	`audio_album` text,
	`audio_year` integer,
	`audio_genre` text,
	CONSTRAINT `fk_item_media_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT "item_media_kind_check" CHECK("media_kind" in ('IMAGE','VIDEO','AUDIO')),
	CONSTRAINT "item_media_f_number_check" CHECK("f_number" is null or "f_number" > 0),
	CONSTRAINT "item_media_iso_check" CHECK("iso" is null or "iso" > 0),
	CONSTRAINT "item_media_focal_length_mm_check" CHECK("focal_length_mm" is null or "focal_length_mm" > 0),
	CONSTRAINT "item_media_frame_rate_check" CHECK("frame_rate" is null or "frame_rate" > 0),
	CONSTRAINT "item_media_frame_rate_estimated_check" CHECK("frame_rate_estimated" is null or ("frame_rate_estimated" in (0,1) and "frame_rate" is not null)),
	CONSTRAINT "item_media_audio_year_check" CHECK("audio_year" is null or "audio_year" between 1000 and 9999),
	CONSTRAINT "item_media_duration_seconds_check" CHECK("duration_seconds" is null or "duration_seconds" > 0),
	CONSTRAINT "item_media_width_check" CHECK("width" is null or "width" > 0),
	CONSTRAINT "item_media_height_check" CHECK("height" is null or "height" > 0),
	CONSTRAINT "item_media_orientation_check" CHECK("orientation" is null or "orientation" between 1 and 8),
	CONSTRAINT "item_media_sample_rate_check" CHECK("sample_rate" is null or "sample_rate" > 0),
	CONSTRAINT "item_media_channel_count_check" CHECK("channel_count" is null or "channel_count" > 0),
	CONSTRAINT "item_media_gps_latitude_check" CHECK("gps_latitude" is null or "gps_latitude" between -90 and 90),
	CONSTRAINT "item_media_gps_longitude_check" CHECK("gps_longitude" is null or "gps_longitude" between -180 and 180),
	CONSTRAINT "item_media_geo_country_code_check" CHECK("geo_country_code" glob '[A-Z][A-Z]'),
	CONSTRAINT "item_media_is_animated_check" CHECK("is_animated" is null or "is_animated" in (0,1)),
	CONSTRAINT "item_media_embedded_preview_available_check" CHECK("embedded_preview_available" is null or "embedded_preview_available" in (0,1))
) STRICT;

CREATE TABLE `item_properties` (
	`item_id` text NOT NULL,
	`property_key` text NOT NULL,
	`shape` text NOT NULL,
	`projected_entries_json` text,
	CONSTRAINT `item_properties_pk` PRIMARY KEY(`item_id`, `property_key`),
	CONSTRAINT `fk_item_properties_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT "item_properties_shape_check" CHECK("shape" in ('NULL','SCALAR','LIST','DISPLAY_ONLY')),
	CONSTRAINT "item_properties_projection_check" CHECK("projected_entries_json" is null or (json_valid("projected_entries_json") and json_type("projected_entries_json") = 'array'))
) STRICT;

CREATE TABLE `item_property_values` (
	`item_id` text NOT NULL,
	`property_key` text NOT NULL,
	`ordinal` integer NOT NULL,
	`value_kind` text NOT NULL,
	`text_value` text,
	`number_value` real,
	`boolean_value` integer,
	`date_value` text,
	`datetime_value` text,
	`datetime_query_key` text,
	`tag_canonical_key` text,
	CONSTRAINT `item_property_values_pk` PRIMARY KEY(`item_id`, `property_key`, `ordinal`),
	CONSTRAINT `fk_item_property_values_item_id_property_key_item_properties_item_id_property_key_fk` FOREIGN KEY (`item_id`,`property_key`) REFERENCES `item_properties`(`item_id`,`property_key`) ON DELETE CASCADE,
	CONSTRAINT "item_property_values_ordinal_check" CHECK("ordinal" >= 0),
	CONSTRAINT "item_property_values_value_kind_check" CHECK("value_kind" in ('BOOLEAN','NUMBER','DATE','DATETIME','TEXT','TAG')),
	CONSTRAINT "item_property_values_boolean_value_check" CHECK("boolean_value" is null or "boolean_value" in (0,1)),
	CONSTRAINT "item_property_values_typed_payload_check" CHECK(
        ("value_kind" = 'BOOLEAN' and "boolean_value" is not null and "text_value" is null and "number_value" is null and "date_value" is null and "datetime_value" is null and "datetime_query_key" is null and "tag_canonical_key" is null)
        or
        ("value_kind" = 'NUMBER' and "number_value" is not null and "text_value" is null and "boolean_value" is null and "date_value" is null and "datetime_value" is null and "datetime_query_key" is null and "tag_canonical_key" is null)
        or
        ("value_kind" = 'DATE' and "date_value" is not null and "text_value" is null and "number_value" is null and "boolean_value" is null and "datetime_value" is null and "datetime_query_key" is null and "tag_canonical_key" is null)
        or
        ("value_kind" = 'DATETIME' and "datetime_value" is not null and "datetime_query_key" is not null and "text_value" is null and "number_value" is null and "boolean_value" is null and "date_value" is null and "tag_canonical_key" is null)
        or
        ("value_kind" = 'TEXT' and "text_value" is not null and "number_value" is null and "boolean_value" is null and "date_value" is null and "datetime_value" is null and "datetime_query_key" is null and "tag_canonical_key" is null)
        or
        ("value_kind" = 'TAG' and "text_value" is not null and "tag_canonical_key" is not null and "number_value" is null and "boolean_value" is null and "date_value" is null and "datetime_value" is null and "datetime_query_key" is null)
      )
) STRICT;

CREATE TABLE `item_tags` (
	`item_id` text NOT NULL,
	`canonical_key` text NOT NULL,
	`origin` text NOT NULL,
	CONSTRAINT `item_tags_pk` PRIMARY KEY(`item_id`, `canonical_key`, `origin`),
	CONSTRAINT `fk_item_tags_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT "item_tags_origin_check" CHECK("origin" in ('FRONTMATTER','INLINE','USER','MEDIA_GEO'))
) STRICT;

CREATE TABLE `item_user_tags` (
	`item_id` text NOT NULL,
	`tag_id` text NOT NULL,
	`position` integer NOT NULL,
	CONSTRAINT `item_user_tags_pk` PRIMARY KEY(`item_id`, `tag_id`),
	CONSTRAINT `fk_item_user_tags_item_id_items_item_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_item_user_tags_tag_id_global_tags_id_fk` FOREIGN KEY (`tag_id`) REFERENCES `global_tags`(`id`) ON DELETE RESTRICT
) STRICT;

CREATE TABLE `items` (
	`item_id` text PRIMARY KEY,
	`source_id` text NOT NULL,
	`user_fields` text DEFAULT '{}' NOT NULL,
	`relative_locator` text NOT NULL,
	`relative_locator_key` text NOT NULL,
	`file_name_key` text,
	`presence` text NOT NULL,
	`asset_kind` text NOT NULL,
	`metadata_state` text NOT NULL,
	`size_bytes` integer,
	`mtime_ms` real,
	`birthtime_ms` real,
	`last_seen_revision` integer NOT NULL,
	`content_facts_revision` integer,
	`content_sha256` text,
	`markdown_projection_version` integer,
	`metadata_order_json` text,
	`metadata_cover_candidates_json` text,
	`markdown_properties_coverage` text,
	`markdown_references_coverage` text,
	`folder_reference_activity` text DEFAULT 'AWAITING_BASELINE' NOT NULL,
	`markdown_body_range_facts_json` text,
	CONSTRAINT `fk_items_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`),
	CONSTRAINT "items_presence_check" CHECK("presence" in ('PRESENT', 'MISSING_ON_DEVICE', 'UNKNOWN')),
	CONSTRAINT "items_asset_kind_check" CHECK("asset_kind" in ('MARKDOWN', 'IMAGE', 'VIDEO', 'AUDIO', 'OTHER_FILE')),
	CONSTRAINT "items_metadata_state_check" CHECK("metadata_state" in ('NONE', 'VALID', 'MALFORMED', 'INCOMPATIBLE')),
	CONSTRAINT "items_size_bytes_check" CHECK("size_bytes" is null or "size_bytes" >= 0),
	CONSTRAINT "items_content_sha256_check" CHECK("content_sha256" is null or (length("content_sha256") = 64 and "content_sha256" not glob '*[^0-9a-f]*')),
	CONSTRAINT "items_last_seen_revision_check" CHECK("last_seen_revision" >= 1),
	CONSTRAINT "items_content_facts_revision_check" CHECK("content_facts_revision" is null or "content_facts_revision" >= 1),
	CONSTRAINT "items_markdown_projection_check" CHECK(("markdown_projection_version" is null and "markdown_properties_coverage" is null and "markdown_references_coverage" is null) or ("markdown_projection_version" is not null and "markdown_projection_version" = 1 and "markdown_properties_coverage" is not null and "markdown_properties_coverage" in ('COMPLETE','PARTIAL','FAILED') and "markdown_references_coverage" is not null and "markdown_references_coverage" in ('COMPLETE','PARTIAL','FAILED'))),
	CONSTRAINT "items_folder_url_activity_check" CHECK("folder_reference_activity" in ('AWAITING_BASELINE','AWAITING_NEW_FILE','BASELINED'))
) STRICT;

CREATE TABLE `knowledge_meta` (
	`key` text PRIMARY KEY,
	`value` text NOT NULL
) STRICT;

CREATE TABLE `sources` (
	`source_id` text PRIMARY KEY,
	`parent_source_id` text,
	`user_fields` text DEFAULT '{}' NOT NULL,
	`target_kind` text DEFAULT 'DIRECTORY' NOT NULL,
	`binding_kind` text,
	`vault_locator` text,
	`external_locator` text,
	`availability` text NOT NULL,
	CONSTRAINT `fk_sources_parent_source_id_sources_source_id_fk` FOREIGN KEY (`parent_source_id`) REFERENCES `sources`(`source_id`),
	CONSTRAINT "sources_target_kind_check" CHECK("target_kind" in ('DIRECTORY','FILE')),
	CONSTRAINT "sources_availability_check" CHECK("availability" in ('AVAILABLE', 'UNBOUND', 'SOURCE_UNAVAILABLE')),
	CONSTRAINT "sources_parent_not_self_check" CHECK("parent_source_id" is null or "parent_source_id" <> "source_id")
) STRICT;

CREATE TABLE `navigation_lkg` (
	`source_id` text NOT NULL,
	`parent_relative_scope_key` text NOT NULL,
	`accepted_revision` integer NOT NULL,
	`children_json` text NOT NULL,
	CONSTRAINT `navigation_lkg_pk` PRIMARY KEY(`source_id`, `parent_relative_scope_key`),
	CONSTRAINT `fk_navigation_lkg_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`) ON DELETE CASCADE,
	CONSTRAINT "navigation_lkg_revision_check" CHECK("accepted_revision" >= 0)
) STRICT;

CREATE TABLE `related_item_pairs` (
	`left_item_id` text NOT NULL,
	`right_item_id` text NOT NULL,
	CONSTRAINT `related_item_pairs_pk` PRIMARY KEY(`left_item_id`, `right_item_id`),
	CONSTRAINT `fk_related_item_pairs_left_item_id_items_item_id_fk` FOREIGN KEY (`left_item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_related_item_pairs_right_item_id_items_item_id_fk` FOREIGN KEY (`right_item_id`) REFERENCES `items`(`item_id`) ON DELETE CASCADE,
	CONSTRAINT "related_item_pairs_order_check" CHECK("left_item_id" < "right_item_id")
) STRICT;

CREATE TABLE `source_bindings` (
	`source_id` text PRIMARY KEY,
	`binding_kind` text NOT NULL,
	`locator` text NOT NULL,
	`locator_key` text NOT NULL,
	`root_real_path` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`last_successful_full_at` real,
	CONSTRAINT `fk_source_bindings_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`) ON DELETE CASCADE,
	CONSTRAINT `source_bindings_binding_kind_locator_key_unique` UNIQUE(`binding_kind`,`locator_key`),
	CONSTRAINT "source_bindings_binding_kind_check" CHECK("binding_kind" in ('VAULT_RELATIVE', 'EXTERNAL_ABSOLUTE'))
) STRICT;

CREATE TABLE `source_materialization` (
	`source_id` text PRIMARY KEY,
	`revision` integer NOT NULL,
	`completed_discovery_revision` integer,
	`folder_activity_baselined` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_source_materialization_source_id_sources_source_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`source_id`) ON DELETE CASCADE,
	CONSTRAINT "source_materialization_revision_check" CHECK("revision" >= 1),
	CONSTRAINT "source_materialization_discovery_revision_check" CHECK("completed_discovery_revision" is null or ("completed_discovery_revision" >= 1 and "completed_discovery_revision" <= "revision"))
) STRICT;

CREATE TABLE `source_retirements` (
	`source_id` text PRIMARY KEY,
	`target_kind` text NOT NULL,
	CONSTRAINT "source_retirements_kind_check" CHECK("target_kind" in ('DIRECTORY','FILE'))
) STRICT;

CREATE TABLE `space_mount_exclusions` (
	`space_id` text NOT NULL,
	`source_id` text NOT NULL,
	`mount_relative_scope_key` text NOT NULL,
	`excluded_relative_scope_key` text NOT NULL,
	CONSTRAINT `space_mount_exclusions_pk` PRIMARY KEY(`space_id`, `source_id`, `mount_relative_scope_key`, `excluded_relative_scope_key`),
	CONSTRAINT `fk_space_mount_exclusions_space_id_source_id_mount_relative_scope_key_space_mounts_space_id_source_id_relative_scope_key_fk` FOREIGN KEY (`space_id`,`source_id`,`mount_relative_scope_key`) REFERENCES `space_mounts`(`space_id`,`source_id`,`relative_scope_key`) ON DELETE CASCADE
) STRICT;

CREATE TABLE `space_mount_scopes` (
	`owning_space_id` text NOT NULL,
	`owning_mount_source_id` text NOT NULL,
	`owning_mount_relative_scope_key` text NOT NULL,
	`scope_effect` text NOT NULL,
	`resolved_source_id` text NOT NULL,
	`resolved_relative_scope_key` text NOT NULL,
	CONSTRAINT `space_mount_scopes_pk` PRIMARY KEY(`owning_space_id`, `owning_mount_source_id`, `owning_mount_relative_scope_key`, `scope_effect`, `resolved_source_id`, `resolved_relative_scope_key`),
	CONSTRAINT `fk_space_mount_scopes_owning_space_id_owning_mount_source_id_owning_mount_relative_scope_key_space_mounts_space_id_source_id_relative_scope_key_fk` FOREIGN KEY (`owning_space_id`,`owning_mount_source_id`,`owning_mount_relative_scope_key`) REFERENCES `space_mounts`(`space_id`,`source_id`,`relative_scope_key`) ON DELETE CASCADE,
	CONSTRAINT "space_mount_scopes_effect_check" CHECK("scope_effect" in ('INCLUDE','EXCLUDE'))
) STRICT;

CREATE TABLE `space_mounts` (
	`space_id` text NOT NULL,
	`source_id` text NOT NULL,
	`relative_scope_key` text NOT NULL,
	CONSTRAINT `space_mounts_pk` PRIMARY KEY(`space_id`, `source_id`, `relative_scope_key`),
	CONSTRAINT `fk_space_mounts_space_id_content_spaces_space_id_fk` FOREIGN KEY (`space_id`) REFERENCES `content_spaces`(`space_id`) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX `content_spaces_name_key_unique` ON `content_spaces` (`name_key`);

CREATE INDEX `folder_file_changes_observed_idx` ON `folder_file_changes` (`observed_ms`);

CREATE INDEX `folder_file_changes_item_idx` ON `folder_file_changes` (`item_id`);

CREATE INDEX `folder_reference_first_seen_target_idx` ON `folder_reference_first_seen` (`target_kind`,`target`,`source_id`,`added_ms`);

CREATE INDEX `folder_reference_first_seen_recent_idx` ON `folder_reference_first_seen` (`target_kind`,`source_id`,`added_ms`) WHERE "folder_reference_first_seen"."added_ms" is not null;

CREATE UNIQUE INDEX `global_tags_canonical` ON `global_tags` (`canonical_key`);

CREATE INDEX `iku_kanban_idx_activity_board` ON `iku_kanban_activity` (`board_id`,`created_at`);

CREATE INDEX `iku_kanban_idx_activity_card` ON `iku_kanban_activity` (`card_id`,`created_at`);

CREATE INDEX `iku_kanban_idx_attachment_card` ON `iku_kanban_attachment` (`card_id`);

CREATE INDEX `iku_kanban_idx_attachment_source` ON `iku_kanban_attachment` (`source_id`);

CREATE UNIQUE INDEX `iku_kanban_uq_attachment_item` ON `iku_kanban_attachment` (`card_id`,`item_id`);

CREATE UNIQUE INDEX `iku_kanban_uq_attachment_content` ON `iku_kanban_attachment` (`card_id`,`content_sha256`) WHERE "iku_kanban_attachment"."local_path" IS NULL;

CREATE UNIQUE INDEX `iku_kanban_uq_attachment_identity` ON `iku_kanban_attachment` (`card_id`,`identity_key`);

CREATE INDEX `iku_kanban_idx_attachment_member_target` ON `iku_kanban_attachment_member` (`attachment_id`);

CREATE INDEX `iku_kanban_idx_board_project` ON `iku_kanban_board` (`project_id`,`position`);

CREATE INDEX `iku_kanban_idx_card_dependency_blocker` ON `iku_kanban_card_dependency` (`blocker_id`);

CREATE INDEX `iku_kanban_idx_card_label_label` ON `iku_kanban_card_label` (`label_id`);

CREATE INDEX `iku_kanban_idx_checklist_card` ON `iku_kanban_checklist` (`card_id`,`position`);

CREATE INDEX `iku_kanban_idx_checklist_item_checklist` ON `iku_kanban_checklist_item` (`checklist_id`,`position`);

CREATE INDEX `iku_kanban_idx_comment_card` ON `iku_kanban_comment` (`card_id`);

CREATE INDEX `iku_kanban_idx_label_board` ON `iku_kanban_label` (`board_id`);

CREATE UNIQUE INDEX `iku_kanban_idx_label_tag` ON `iku_kanban_label` (`board_id`,`tag_id`);

CREATE INDEX `iku_kanban_idx_list_board` ON `iku_kanban_list` (`board_id`,`position`);

CREATE INDEX `iku_kanban_idx_undo_log_status_created` ON `iku_kanban_undo_log` (`status`,`created_at`);

CREATE INDEX `item_body_references_target_idx` ON `item_body_references` (`target_item_id`);

CREATE INDEX `item_body_references_unbound_target_idx` ON `item_body_references` (`target_name_key`) WHERE "item_body_references"."target_item_id" is null;

CREATE INDEX `iku_kanban_idx_card_list` ON `item_details` (`list_id`,`position`);

CREATE UNIQUE INDEX `iku_kanban_idx_card_number` ON `item_details` (`number`);

CREATE UNIQUE INDEX `iku_kanban_idx_card_body_path` ON `item_details` (`body_path`);

CREATE UNIQUE INDEX `iku_kanban_idx_card_body_file_item` ON `item_details` (`body_file_item_id`);

CREATE INDEX `iku_kanban_idx_card_due` ON `item_details` (`due_at`);

CREATE INDEX `iku_kanban_idx_card_priority` ON `item_details` (`priority`);

CREATE INDEX `item_media_geo_country_code_idx` ON `item_media` (`geo_country_code`);

CREATE INDEX `item_media_pending_geo_idx` ON `item_media` (`item_id`) WHERE "item_media"."gps_latitude" is not null and "item_media"."gps_longitude" is not null;

CREATE INDEX `item_tags_canonical_item_idx` ON `item_tags` (`canonical_key`,`item_id`);

CREATE UNIQUE INDEX `items_present_locator_unique` ON `items` (`source_id`,`relative_locator_key`) WHERE "items"."presence" = 'PRESENT';

CREATE INDEX `items_source_cursor_idx` ON `items` (`source_id`,`item_id`);

CREATE INDEX `items_present_filename_idx` ON `items` (`source_id`,`file_name_key`) WHERE "items"."presence" = 'PRESENT';

CREATE INDEX `items_pending_content_idx` ON `items` (`source_id`,`item_id`) WHERE "items"."presence" = 'PRESENT' and "items"."content_facts_revision" is null;

CREATE INDEX `items_pending_kind_idx` ON `items` (`source_id`,`asset_kind`,`item_id`) WHERE "items"."presence" = 'PRESENT' and "items"."content_facts_revision" is null;

CREATE INDEX `related_item_pairs_right_idx` ON `related_item_pairs` (`right_item_id`);
