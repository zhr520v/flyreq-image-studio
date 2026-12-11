import {
  getAssetBlob,
  getAssetThumbnailBlob,
  listAssets,
  saveAssetMetadata,
  saveSyncedAsset,
  type AssetBlobRecord,
  type AssetItem,
  type ImageAsset,
  type TextAsset,
} from '@/lib/asset-store';
import {
  ASSET_SYNC_EVENT,
  fetchServerAssets,
  imageBlobToDataUrl,
  importAssetToServer,
  updateAssetOnServer,
  type ServerAssetRecord,
} from '@/lib/asset-server-client';

/**
 * 浏览器素材库与服务端素材库的双向同步。
 *
 * - 服务端有、本地无：下载图片 blob/缩略图或写回文本词条。
 * - 本地有、服务端无：一次性上传图片（data URL，串行）或文本。
 * - 两边都有：按 updatedAt 做 last-write-wins。
 *
 * 所有失败只记录告警，不删除或破坏本地素材。
 */

export interface AssetSyncResult {
  ok: boolean;
  downloaded: number;
  uploaded: number;
  updatedLocal: number;
  updatedServer: number;
  skipped: number;
  failed: number;
  error?: string;
}

export interface AssetSyncAdapter {
  listLocalAssets(): Promise<AssetItem[]>;
  getLocalBlob(assetId: string): Promise<Blob | null>;
  getLocalThumbnail(asset: ImageAsset): Promise<Blob | null>;
  saveLocalAsset(asset: AssetItem, blobRecord: AssetBlobRecord | null): Promise<void>;
  saveLocalMetadata(asset: AssetItem): Promise<void>;
}

export interface AssetSyncOptions {
  fetchImpl?: typeof fetch;
  adapter?: AssetSyncAdapter;
  warn?: (message: string, detail?: unknown) => void;
  /** 默认向 window 派发 flyreq-assets-updated；测试可注入空实现。 */
  dispatchUpdated?: () => void;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const defaultAdapter: AssetSyncAdapter = {
  listLocalAssets: () => listAssets(),
  getLocalBlob: assetId => getAssetBlob(assetId),
  getLocalThumbnail: asset => getAssetThumbnailBlob(asset),
  saveLocalAsset: (asset, blobRecord) => saveSyncedAsset(asset, blobRecord),
  saveLocalMetadata: asset => saveAssetMetadata(asset),
};

function dispatchDefaultUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(ASSET_SYNC_EVENT));
  }
}

function createResult(): AssetSyncResult {
  return {
    ok: true,
    downloaded: 0,
    uploaded: 0,
    updatedLocal: 0,
    updatedServer: 0,
    skipped: 0,
    failed: 0,
  };
}

function getLocalKind(asset: AssetItem): ServerAssetRecord['kind'] {
  return asset.kind === 'text' ? 'text' : asset.kind === 'video' ? 'video' : asset.kind === 'audio' ? 'audio' : 'image';
}

async function fetchServerBlob(
  url: string | undefined,
  fetchImpl: typeof fetch,
  label: string,
): Promise<Blob> {
  if (!url) throw new Error(`${label}地址缺失`);
  const response = await fetchImpl(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${label}读取失败: HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob || blob.size === 0) throw new Error(`${label}内容为空`);
  return blob;
}

function buildImageAsset(server: ServerAssetRecord, blob: Blob, blobKey: string): ImageAsset {
  const hash = server.hash || blobKey;
  return {
    id: server.id,
    kind: 'image',
    blobKey,
    hash,
    name: server.name || `素材-${new Date(server.createdAt || Date.now()).toLocaleString()}`,
    mimeType: server.mimeType || blob.type || 'image/png',
    sizeBytes: blob.size,
    width: server.width,
    height: server.height,
    tags: server.tags,
    note: server.note,
    sourceKind: server.sourceKind,
    sourceLabel: server.sourceLabel,
    sourceRef: server.sourceRef,
    prompt: server.prompt,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
    lastUsedAt: server.lastUsedAt,
  };
}

function buildTextAsset(server: ServerAssetRecord): TextAsset {
  const content = server.content || '';
  return {
    id: server.id,
    kind: 'text',
    hash: server.hash,
    content,
    sizeBytes: server.sizeBytes || new TextEncoder().encode(content).byteLength,
    sourceKind: server.sourceKind,
    sourceLabel: server.sourceLabel,
    sourceRef: server.sourceRef,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
    lastUsedAt: server.lastUsedAt,
  };
}

/**
 * 用服务端较新的元数据覆盖本地，但保留本地 blobKey/二进制。
 * @param local 本地图片。
 * @param server 服务端图片。
 * @returns 合并后的图片素材。
 */
function mergeServerImage(local: ImageAsset, server: ServerAssetRecord): ImageAsset {
  return {
    ...local,
    name: server.name || local.name,
    tags: server.tags,
    note: server.note,
    sourceKind: server.sourceKind,
    sourceLabel: server.sourceLabel || local.sourceLabel,
    sourceRef: server.sourceRef,
    prompt: server.prompt,
    createdAt: server.createdAt || local.createdAt,
    updatedAt: server.updatedAt,
    lastUsedAt: server.lastUsedAt,
    width: server.width ?? local.width,
    height: server.height ?? local.height,
  };
}

function mergeServerText(local: TextAsset, server: ServerAssetRecord): TextAsset {
  const content = server.content || local.content;
  return {
    ...local,
    hash: server.hash || local.hash,
    content,
    sizeBytes: server.sizeBytes || new TextEncoder().encode(content).byteLength,
    sourceKind: server.sourceKind,
    sourceLabel: server.sourceLabel || local.sourceLabel,
    sourceRef: server.sourceRef,
    createdAt: server.createdAt || local.createdAt,
    updatedAt: server.updatedAt,
    lastUsedAt: server.lastUsedAt,
  };
}

async function downloadServerAsset(
  server: ServerAssetRecord,
  adapter: AssetSyncAdapter,
  fetchImpl: typeof fetch,
  warn: (message: string, detail?: unknown) => void,
): Promise<void> {
  if (server.kind === 'text') {
    if (!server.content) throw new Error('服务端文本内容为空');
    await adapter.saveLocalAsset(buildTextAsset(server), null);
    return;
  }
  if (server.kind !== 'image') {
    throw new Error('暂不下载视频/音频素材');
  }
  const blob = await fetchServerBlob(server.blobUrl, fetchImpl, '素材');
  let thumbnailBlob: Blob | undefined;
  if (server.thumbnailUrl) {
    try {
      thumbnailBlob = await fetchServerBlob(server.thumbnailUrl, fetchImpl, '缩略图');
    } catch (error) {
      warn('[asset-sync] 缩略图下载失败，仅保存原图', { assetId: server.id, error: getErrorMessage(error) });
    }
  }
  const blobKey = `asset-blob-${server.id}`;
  const asset = buildImageAsset(server, blob, blobKey);
  const record: AssetBlobRecord = {
    key: blobKey,
    hash: server.hash || blobKey,
    blob,
    thumbnailBlob,
    mimeType: asset.mimeType,
    sizeBytes: blob.size,
    width: server.width,
    height: server.height,
    createdAt: server.createdAt,
  };
  await adapter.saveLocalAsset(asset, record);
}

async function uploadLocalAsset(
  asset: AssetItem,
  adapter: AssetSyncAdapter,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (asset.kind === 'text') {
    const result = await importAssetToServer(asset, undefined, undefined, fetchImpl);
    return result.skipped === true;
  }
  if (asset.kind === 'video' || asset.kind === 'audio') {
    throw new Error('暂不上传视频/音频素材');
  }
  const imageAsset = asset as ImageAsset;
  const blob = await adapter.getLocalBlob(imageAsset.id);
  if (!blob || blob.size === 0) throw new Error('本地图片内容为空');
  const blobDataUrl = await imageBlobToDataUrl(blob);
  let thumbnailDataUrl: string | undefined;
  const thumbnail = await adapter.getLocalThumbnail(imageAsset);
  if (thumbnail && thumbnail.size > 0 && thumbnail.size < blob.size) {
    thumbnailDataUrl = await imageBlobToDataUrl(thumbnail);
  }
  const result = await importAssetToServer(asset, blobDataUrl, thumbnailDataUrl, fetchImpl);
  return result.skipped === true;
}

async function runSync(options: AssetSyncOptions): Promise<AssetSyncResult> {
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const adapter = options.adapter ?? defaultAdapter;
  const warn = options.warn ?? ((message: string, detail?: unknown) => console.warn(message, detail));
  const dispatchUpdated = options.dispatchUpdated ?? dispatchDefaultUpdated;
  const result = createResult();

  let serverAssets: ServerAssetRecord[];
  let localAssets: AssetItem[];
  try {
    serverAssets = await fetchServerAssets(fetchImpl);
  } catch (error) {
    const message = getErrorMessage(error);
    result.ok = false;
    result.error = message;
    warn('[asset-sync] 读取服务端素材失败，继续使用本地素材', { error: message });
    return result;
  }
  try {
    localAssets = await adapter.listLocalAssets();
  } catch (error) {
    const message = getErrorMessage(error);
    result.ok = false;
    result.error = message;
    warn('[asset-sync] 读取本地素材失败', { error: message });
    return result;
  }

  const serverById = new Map(serverAssets.map(asset => [asset.id, asset]));
  const localById = new Map(localAssets.map(asset => [asset.id, asset]));

  // 1) 服务端有、本地无：下载到 IndexedDB。
  for (const server of serverAssets) {
    if (localById.has(server.id)) continue;
    try {
      await downloadServerAsset(server, adapter, fetchImpl, warn);
      result.downloaded++;
    } catch (error) {
      if (server.kind === 'video' || server.kind === 'audio') {
        result.skipped++;
      } else {
        result.failed++;
        warn('[asset-sync] 下载服务端素材失败', { assetId: server.id, kind: server.kind, error: getErrorMessage(error) });
      }
    }
  }

  // 2) 两边都有：按 updatedAt 做 last-write-wins。
  for (const local of localAssets) {
    const server = serverById.get(local.id);
    if (!server) continue;
    const localKind = getLocalKind(local);
    if (localKind !== server.kind) {
      result.skipped++;
      warn('[asset-sync] 本地与服务端素材类型不一致，跳过', { assetId: local.id, localKind, serverKind: server.kind });
      continue;
    }
    if (localKind === 'video' || localKind === 'audio') {
      result.skipped++;
      continue;
    }
    if (server.updatedAt <= local.updatedAt) {
      if (local.updatedAt > server.updatedAt) {
        try {
          await updateAssetOnServer(local, fetchImpl);
          result.updatedServer++;
        } catch (error) {
          result.failed++;
          warn('[asset-sync] 本地较新素材上传元数据失败', { assetId: local.id, error: getErrorMessage(error) });
        }
      }
      continue;
    }
    try {
      if (localKind === 'text') {
        await adapter.saveLocalMetadata(mergeServerText(local as TextAsset, server));
      } else {
        await adapter.saveLocalMetadata(mergeServerImage(local as ImageAsset, server));
      }
      result.updatedLocal++;
    } catch (error) {
      result.failed++;
      warn('[asset-sync] 应用服务端较新元数据失败', { assetId: local.id, error: getErrorMessage(error) });
    }
  }

  // 3) 本地有、服务端无：一次性上传迁移，串行执行避免大内存并发。
  for (const local of localAssets) {
    if (serverById.has(local.id)) continue;
    const localKind = getLocalKind(local);
    if (localKind === 'video' || localKind === 'audio') {
      result.skipped++;
      warn('[asset-sync] 视频/音频素材暂不支持服务端同步，已跳过', { assetId: local.id, kind: localKind });
      continue;
    }
    try {
      const alreadyPresent = await uploadLocalAsset(local, adapter, fetchImpl);
      if (alreadyPresent) result.skipped++;
      else result.uploaded++;
    } catch (error) {
      result.failed++;
      warn('[asset-sync] 本地素材上传失败，本地数据保持不变', { assetId: local.id, error: getErrorMessage(error) });
    }
  }

  if (result.downloaded > 0 || result.updatedLocal > 0) {
    dispatchUpdated();
  }
  return result;
}

let syncInFlight: Promise<AssetSyncResult> | null = null;

/**
 * 执行一次素材库双向同步。
 *
 * 同步失败不会抛出；调用方只需读取返回值或忽略。并发调用共享同一次执行。
 *
 * @param options fetch/存储适配器注入，主要用于测试。
 * @returns 同步统计。
 */
export function syncAssetsWithServer(options: AssetSyncOptions = {}): Promise<AssetSyncResult> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSync(options).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}
