import { sql, type SQLWrapper } from 'drizzle-orm';
import { knowledgeItems } from './product-schema';

/** SQLite counterpart of core/sources/physical-path. Logical locators always use slashes. */
export function visibleLocatorSQL(path: SQLWrapper) {
  return sql<boolean>`coalesce((substr(${path},1,1) <> '.' and instr(${path},'/.') = 0),1)`;
}

function drive(path: SQLWrapper) {
  return sql`(substr(${path},1,1) glob '[a-zA-Z]' and substr(${path},2,1)=':' and substr(${path},3,1) in ('/',char(92)))`;
}

function windows(path: SQLWrapper) {
  return sql`(${drive(path)} or substr(${path},1,2) in ('//',char(92)||char(92)))`;
}

export function physicalKeySQL(path: SQLWrapper) {
  const nativeWindows = sql`replace(${path},'/',char(92))`;
  const unpaddedWindows = sql`rtrim(${nativeWindows},char(92))`;
  return sql`case
    when ${drive(path)} then upper(substr(${path},1,1))||case
      when length(${unpaddedWindows})=2 then ':'||char(92)
      else substr(${unpaddedWindows},2) end
    when ${windows(path)} then ${unpaddedWindows}
    when substr(${path},1,1)='/' and rtrim(${path},'/')='' then '/'
    else rtrim(${path},'/') end`;
}

export function visiblePhysicalSQL(path: SQLWrapper) {
  return visibleLocatorSQL(
    sql`case when ${windows(path)} then replace(${path},char(92),'/') else ${path} end`,
  );
}

export function visibleSourceSQL(sourceId: SQLWrapper) {
  return sql<boolean>`not exists (select 1 from sources s left join source_bindings sb on sb.source_id=s.source_id
    where s.source_id=${sourceId} and case when s.binding_kind='VAULT_RELATIVE'
      then not ${visibleLocatorSQL(sql`s.vault_locator`)}
      else not ${visiblePhysicalSQL(sql`s.external_locator`)} or not ${visiblePhysicalSQL(sql`sb.root_real_path`)} end)`;
}

export function visibleItemSQL(
  locator: SQLWrapper = knowledgeItems.relativeLocatorKey,
  sourceId: SQLWrapper = knowledgeItems.sourceId,
) {
  return sql<boolean>`(${visibleLocatorSQL(locator)} and ${visibleSourceSQL(sourceId)})`;
}
