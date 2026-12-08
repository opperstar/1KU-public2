/** Card membership helpers for the original attachment Writer; no IO or independent lifetime. */
import {
  visibleLocatorSQL,
  visibleSourceSQL,
  visiblePhysicalSQL,
} from '@/data/knowledge/product-asset-visibility';
import { and, eq, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import {
  ikuKanbanAttachment as attachment,
  ikuKanbanAttachmentMember as member,
  itemDetails as card,
} from '../product-schema';

export function clearedAttachmentCover(at = Date.now()) {
  return { coverAttachmentId: null, coverClearedAt: at };
}

export const visibleAttachment = sql`(${attachment.directLink}=1 OR EXISTS (
  SELECT 1 FROM iku_kanban_attachment_member m
  JOIN iku_kanban_attachment f ON f.id=m.folder_attachment_id
  WHERE m.attachment_id=${attachment.id} AND m.included=1
    AND ${visibleLocatorSQL(sql`m.relative_path`)} AND ${visibleLocatorSQL(sql`f.relative_scope_key`)}
    AND ${visibleSourceSQL(sql`f.source_id`)} AND (f.source_id IS NOT NULL OR ${visiblePhysicalSQL(sql`f.local_path`)})))`;

export function attachmentOrigins(db: NodeSQLiteDatabase, id: string) {
  return db.select().from(member).where(eq(member.attachmentId, id)).all();
}

/** Explicit unlink removes this origin; physical absence never calls this operation. */
export function unlinkAttachment(db: NodeSQLiteDatabase, id: string) {
  const current = db.select().from(attachment).where(eq(attachment.id, id)).get();
  if (!current) return;
  if (current.mime === 'inode/directory' && current.directLink) {
    // Delete only generated members without another origin, before FK cascades remove this edge.
    db.delete(attachment)
      .where(sql`${attachment.directLink}=0 AND ${attachment.id} IN (
      SELECT own.attachment_id FROM iku_kanban_attachment_member own
      WHERE own.folder_attachment_id=${id} AND NOT EXISTS (
        SELECT 1 FROM iku_kanban_attachment_member other
        WHERE other.attachment_id=own.attachment_id AND other.folder_attachment_id<>${id}))`)
      .run();
    db.delete(member).where(eq(member.folderAttachmentId, id)).run();
    if (attachmentOrigins(db, id).length)
      db.update(attachment).set({ directLink: false }).where(eq(attachment.id, id)).run();
    else db.delete(attachment).where(eq(attachment.id, id)).run();
  } else if (attachmentOrigins(db, id).length) {
    if (current.mime === 'inode/directory') {
      for (const origin of attachmentOrigins(db, id))
        db.update(member)
          .set({ included: false })
          .where(
            and(
              eq(member.folderAttachmentId, origin.folderAttachmentId),
              sql`(${member.relativePath}=${origin.relativePath} OR
            substr(${member.relativePath},1,length(${origin.relativePath})+1)=${origin.relativePath}||'/')`,
            ),
          )
          .run();
    }
    db.update(attachment).set({ directLink: false }).where(eq(attachment.id, id)).run();
    db.update(member).set({ included: false }).where(eq(member.attachmentId, id)).run();
  } else db.delete(attachment).where(eq(attachment.id, id)).run();
  db.update(card)
    .set({ coverAttachmentId: null })
    .where(
      and(
        eq(card.id, current.cardId),
        sql`${card.coverAttachmentId} IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM iku_kanban_attachment a WHERE a.id=${card.coverAttachmentId}
      AND (a.direct_link=1 OR EXISTS (SELECT 1 FROM iku_kanban_attachment_member m
        WHERE m.attachment_id=a.id AND m.included=1)))`,
      ),
    )
    .run();
}
