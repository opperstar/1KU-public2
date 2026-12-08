/** Workspace owner for preparing the shared static GeoNames cache, via the existing Product Worker. */
import type { GeodataPoint, GeodataReady } from '@/core/geodata/geodata-contract';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';

declare const IKU_GEODATA_VERSION: string;
declare function IKU_READ_GEODATA_GZIP_BYTES(): Uint8Array;

const buildingByRoot = new Map<string, Promise<GeodataReady>>();

export class MapRepository {
  private ensuring: Promise<GeodataReady> | undefined;
  private ready: string | undefined;

  get version(): string {
    return IKU_GEODATA_VERSION;
  }

  private async init(
    product: ProductWorkerBridge,
    cacheRoot: string,
    signal: AbortSignal,
    verify = false,
  ) {
    signal.throwIfAborted();
    if (this.ready === cacheRoot) return;
    const input = { cacheRoot, version: this.version, verify };
    let work = buildingByRoot.get(cacheRoot);
    if (!work) {
      work = (async () => {
        const status = await product.ensureGeodata(input);
        if (status !== 'BUILD_REQUIRED') return status;
        return product.ensureGeodata({ ...input, gzipBytes: IKU_READ_GEODATA_GZIP_BYTES() });
      })().finally(() => buildingByRoot.delete(cacheRoot));
      buildingByRoot.set(cacheRoot, work);
    }
    this.ensuring = work;
    try {
      const status = await work;
      signal.throwIfAborted();
      if (status !== 'READY') throw new Error(status);
      this.ready = cacheRoot;
    } finally {
      if (this.ensuring === work) this.ensuring = undefined;
    }
  }

  async reverseGeocodeBatch(
    product: ProductWorkerBridge,
    cacheRoot: string,
    points: readonly GeodataPoint[],
    signal: AbortSignal,
  ) {
    await this.init(product, cacheRoot, signal);
    const input = { cacheRoot, version: this.version, points };
    let result = await product.reverseGeocode(input);
    signal.throwIfAborted();
    if (result.status === 'GEODATA_DB_CORRUPT') {
      this.ready = undefined;
      await this.init(product, cacheRoot, signal, true);
      result = await product.reverseGeocode(input);
      signal.throwIfAborted();
    }
    if (result.status !== 'READY') throw new Error(result.status);
    return result.places;
  }

  async close(): Promise<void> {
    await this.ensuring?.catch(() => undefined);
    this.ready = undefined;
  }
}
