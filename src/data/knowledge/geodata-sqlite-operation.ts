/** Owns only the independently versioned, rebuildable GeoNames cache. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type {
  GeodataCache,
  GeodataFailure,
  GeodataPoint,
  GeodataQueryResult,
  GeodataReady,
  MediaPlace,
} from '@/core/geodata/geodata-contract';

const halfWidth = 2 * Math.sin(25 / (2 * 6378.168));
const formatVersion = 1;
const batchSize = 500;

function cachePath({ cacheRoot, version }: GeodataCache, create = false): string | undefined {
  if (!isAbsolute(cacheRoot) || !/^[a-f0-9]{64}$/u.test(version))
    throw new Error('GEODATA_CACHE_PATH_INVALID');
  const root = realpathSync(cacheRoot);
  const folder = join(root, 'geodata');
  if (create) mkdirSync(folder, { recursive: true });
  const folderStat = lstatSync(folder, { throwIfNoEntry: false });
  if (!folderStat) return undefined;
  if (!folderStat.isDirectory() || relative(root, realpathSync(folder)) !== 'geodata')
    throw new Error('GEODATA_CACHE_PATH_INVALID');
  const path = join(folder, `geodata-cities50k-${version}.sqlite`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('GEODATA_CACHE_PATH_INVALID');
  return path;
}

function spherical(latitude: number, longitude: number) {
  const lat = (latitude * Math.PI) / 180;
  const lon = (longitude * Math.PI) / 180;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)] as const;
}

function isCorruption(cause: unknown): boolean {
  const errcode = cause && typeof cause === 'object' && 'errcode' in cause ? cause.errcode : null;
  return typeof errcode === 'number' && ((errcode & 255) === 11 || (errcode & 255) === 26);
}

function readVersion(db: DatabaseSync, version: string): boolean {
  const meta = db
    .prepare(
      "select count(*) as n from sqlite_schema where name in ('places','place_bounds','geodata_meta')",
    )
    .get();
  return (
    meta?.n === 3 &&
    db.prepare('select version from geodata_meta where format = ?').get(formatVersion)?.version ===
      version
  );
}

function cacheStatus(path: string, version: string, verify = false): GeodataReady {
  if (!lstatSync(path, { throwIfNoEntry: false })) return 'BUILD_REQUIRED';
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!readVersion(db, version)) return 'BUILD_REQUIRED';
      if (
        verify &&
        (db.prepare('pragma quick_check(1)').get()?.quick_check !== 'ok' ||
          db.prepare("select rtreecheck('place_bounds') as integrity").get()?.integrity !== 'ok')
      )
        return 'BUILD_REQUIRED';
      return 'READY';
    } finally {
      db.close();
    }
  } catch (cause) {
    return isCorruption(cause) ? 'BUILD_REQUIRED' : 'GEODATA_DB_UNAVAILABLE';
  }
}

async function buildCache(path: string, version: string, bytes: Uint8Array): Promise<void> {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      create table places (
        id integer primary key, name text not null, name_zh text,
        country_code text not null, country_name text not null, region text, region_zh text,
        x real not null, y real not null, z real not null
      ) strict;
      create virtual table place_bounds using rtree(id,x_min,x_max,y_min,y_max,z_min,z_max);
      create table geodata_meta (format integer primary key, version text not null) strict;
    `);
    const place = db.prepare('insert into places values (?,?,?,?,?,?,?,?,?,?)');
    const bounds = db.prepare('insert into place_bounds values (?,?,?,?,?,?,?)');
    const source = Readable.from([bytes]);
    const decoder = createGunzip();
    source.on('error', (error) => decoder.destroy(error));
    const reader = createInterface({ input: source.pipe(decoder), crlfDelay: Infinity });
    const drained = Promise.allSettled([
      finished(source, { cleanup: true }),
      finished(decoder, { cleanup: true }),
    ]);
    let count = 0;
    try {
      db.exec('begin');
      for await (const line of reader) {
        const [id, name, nameZh, latitude, longitude, countryCode, country, region, regionZh] =
          line.split('\t');
        const lat = Number(latitude);
        const lon = Number(longitude);
        if (
          !/^\d+$/u.test(id ?? '') ||
          !name ||
          !latitude ||
          !longitude ||
          !Number.isFinite(lat) ||
          Math.abs(lat) > 90 ||
          !Number.isFinite(lon) ||
          Math.abs(lon) > 180 ||
          !countryCode ||
          !/^[A-Z]{2}$/u.test(countryCode) ||
          !country ||
          regionZh === undefined
        )
          throw new Error('GEODATA_INVALID_ROW');
        const [x, y, z] = spherical(lat, lon);
        const placeId = Number(id);
        place.run(
          placeId,
          name,
          nameZh || null,
          countryCode,
          country,
          region || null,
          regionZh || null,
          x,
          y,
          z,
        );
        bounds.run(placeId, x, x, y, y, z, z);
        if (++count % batchSize === 0) db.exec('commit; begin');
      }
      if (!count) throw new Error('GEODATA_EMPTY');
      db.prepare('insert into geodata_meta values (?,?)').run(formatVersion, version);
      db.exec('commit');
    } finally {
      reader.close();
      decoder.destroy();
      source.destroy();
      await drained;
    }
  } finally {
    db.close();
  }
}

export async function runEnsureGeodata(
  input: GeodataCache & { readonly gzipBytes?: Uint8Array; readonly verify?: boolean },
): Promise<GeodataReady> {
  try {
    const path = cachePath(input, true);
    if (!path) return 'GEODATA_DB_UNAVAILABLE';
    const status = cacheStatus(path, input.version, input.verify);
    if (status !== 'BUILD_REQUIRED' || !input.gzipBytes) return status;
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await buildCache(temporary, input.version, input.gzipBytes);
      if (cacheStatus(path, input.version, input.verify) !== 'READY') {
        try {
          renameSync(temporary, path);
        } catch (cause) {
          if (cacheStatus(path, input.version, input.verify) !== 'READY') throw cause;
        }
      }
      return 'READY';
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch {
    return 'GEODATA_DB_UNAVAILABLE';
  }
}

export function runReverseGeocode(
  input: GeodataCache & { readonly points: readonly GeodataPoint[] },
): GeodataQueryResult {
  try {
    const path = cachePath(input);
    if (!path || !lstatSync(path, { throwIfNoEntry: false }))
      return { status: 'GEODATA_DB_CORRUPT' };
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!readVersion(db, input.version)) return { status: 'GEODATA_DB_CORRUPT' };
      const query = db.prepare(`
        select p.name as city,p.name_zh as cityZh,p.region as state,p.region_zh as stateZh,
               p.country_name as country,p.country_code as countryCode,
               (p.x-?1)*(p.x-?1)+(p.y-?2)*(p.y-?2)+(p.z-?3)*(p.z-?3) as score
        from place_bounds b join places p on p.id=b.id
        where b.x_min<=?4 and b.x_max>=?5 and b.y_min<=?6 and b.y_max>=?7
          and b.z_min<=?8 and b.z_max>=?9 and score<=?10
        order by score,p.id limit 1
      `);
      const places = input.points.map(({ latitude, longitude }) => {
        const [x, y, z] = spherical(latitude, longitude);
        const row = query.get({
          '?1': x,
          '?2': y,
          '?3': z,
          '?4': x + halfWidth,
          '?5': x - halfWidth,
          '?6': y + halfWidth,
          '?7': y - halfWidth,
          '?8': z + halfWidth,
          '?9': z - halfWidth,
          '?10': halfWidth * halfWidth,
        }) as (MediaPlace & { readonly score: number }) | undefined;
        if (!row) return null;
        const { score: _score, ...place } = row;
        return place;
      });
      return { status: 'READY', places };
    } finally {
      db.close();
    }
  } catch (cause) {
    const status: GeodataFailure = isCorruption(cause)
      ? 'GEODATA_DB_CORRUPT'
      : 'GEODATA_DB_UNAVAILABLE';
    return { status };
  }
}
