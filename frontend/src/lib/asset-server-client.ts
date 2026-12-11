import type { AssetItem, AssetSourceKind, ImageAsset, TextAsset } from '@/lib/asset-store';

/**
 * 素材库服务端接口客户端。
 *
 * 该模块不导入 asset-store 的运行时实现，避免与 asset-store 的同步钩子形成循环依赖。
 */

export const ASSETS_API_PATH = '/api/flyreq/assets';
export const ASSET_SYNC_EVENT = 'flyreq-assets-updated';

const SERVER_LIST_PAGE_SIZE = 500;
const MAX_SERVER_LIST_PAGES = 100;
const DATA_URL_MAX_BYTES = 64 * 1024 * 1024;

export interface ServerAssetRecord {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'text';
  hash: string;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  tags: string[];
  note: string;
  sourceKind: AssetSourceKind;
  sourceLabel: string;
  sourceRef?: string;
  prompt?: string;
  content?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  blobUrl?: string;
  thumbnailUrl?: string;
}

export interface AssetImportResult {
  ok: boolean;
  id?: string;
  skipped?: boolean;
}

function warn(message: string, detail?: unknown): void {
  console.warn(message, detail);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readServerErrorMessage(response: Response): Promise<string> {
  try {
    const data = await response.json() as { error?: unknown };
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch {
    // 非 JSON 响应时回退到状态码。
  }
  return `HTTP ${response.status}`;
}

function normalizeTimestamp(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/**
 * 校验并归一化服务端返回的素材对象。
 * @param value 服务端返回的原始条目。
 * @returns 归一化后的素材；结构无效时返回 null。
 */
function normalizeServerAsset(value: unknown): ServerAssetRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (raw.kind !== 'image' && raw.kind !== 'video' && raw.kind !== 'audio' && raw.kind !== 'text') return null;
  return {
    id: raw.id,
    kind: raw.kind,
    hash: typeof raw.hash === 'string' ? raw.hash : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : undefined,
    sizeBytes: normalizeTimestamp(raw.sizeBytes),
    width: typeof raw.width === 'number' ? raw.width : undefined,
    height: typeof raw.height === 'number' ? raw.height : undefined,
    durationSeconds: typeof raw.durationSeconds === 'number' ? raw.durationSeconds : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    note: typeof raw.note === 'string' ? raw.note : '',
    sourceKind: typeof raw.sourceKind === 'string' ? raw.sourceKind as AssetSourceKind : 'manual',
    sourceLabel: typeof raw.sourceLabel === 'string' ? raw.sourceLabel : '',
    sourceRef: typeof raw.sourceRef === 'string' ? raw.sourceRef : undefined,
    prompt: typeof raw.prompt === 'string' ? raw.prompt : undefined,
    content: typeof raw.content === 'string' ? raw.content : undefined,
    createdAt: normalizeTimestamp(raw.createdAt),
    updatedAt: normalizeTimestamp(raw.updatedAt),
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : undefined,
    blobUrl: typeof raw.blobUrl === 'string' ? raw.blobUrl : undefined,
    thumbnailUrl: typeof raw.thumbnailUrl === 'string' ? raw.thumbnailUrl : undefined,
  };
}

/**
 * 分页读取服务端全部素材元数据。
 * @param fetchImpl 可注入的 fetch 实现。
 * @returns 服务端素材列表。
 */
export async function fetchServerAssets(fetchImpl: typeof fetch = fetch): Promise<ServerAssetRecord[]> {
  const assets: ServerAssetRecord[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_SERVER_LIST_PAGES; page++) {
    const response = await fetchImpl(`${ASSETS_API_PATH}?limit=${SERVER_LIST_PAGE_SIZE}&offset=${offset}`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(await readServerErrorMessage(response));
    const payload = await response.json().catch(() => null) as {
      assets?: unknown;
      hasMore?: unknown;
    } | null;
    const pageAssets = Array.isArray(payload?.assets) ? payload.assets : [];
    for (const raw of pageAssets) {
      const asset = normalizeServerAsset(raw);
      if (asset) assets.push(asset);
    }
    if (payload?.hasMore !== true || pageAssets.length === 0) break;
    offset += pageAssets.length;
  }
  return assets;
}

function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(...bytes.subarray(0, 6));
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/**
 * 读取 Blob 字节；兼容没有 arrayBuffer() 的旧浏览器。
 * @param blob 二进制数据。
 * @returns 字节数组。
 */
async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error || new Error('读取本地素材失败'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * 将图片 Blob 转为服务端接受的 data URL。
 * @param blob 图片数据。
 * @returns base64 data URL。
 */
export async function imageBlobToDataUrl(blob: Blob): Promise<string> {
  if (blob.size > DATA_URL_MAX_BYTES) throw new Error('图片超过 64MB 单条上限');
  const bytes = await readBlobBytes(blob);
  const mimeType = detectImageMime(bytes);
  if (!mimeType) throw new Error('本地图片格式不受支持');
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

/**
 * 构造导入接口使用的素材元数据（不含本地 blobKey 与二进制）。
 * @param asset 本地素材。
 * @returns 可序列化的素材对象。
 */
function serializeAssetForServer(asset: AssetItem): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: asset.id,
    kind: asset.kind || 'image',
    hash: asset.hash,
    sizeBytes: asset.sizeBytes,
    sourceKind: asset.sourceKind,
    sourceLabel: asset.sourceLabel,
    sourceRef: asset.sourceRef,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
    lastUsedAt: asset.lastUsedAt,
  };
  if (asset.kind === 'text') {
    base.content = asset.content;
    return base;
  }
  base.tags = asset.tags;
  base.note = asset.note;
  base.name = asset.name;
  base.mimeType = asset.mimeType;
  if (asset.width !== undefined) base.width = asset.width;
  if (asset.height !== undefined) base.height = asset.height;
  if ('durationSeconds' in asset && asset.durationSeconds !== undefined) base.durationSeconds = asset.durationSeconds;
  if ('prompt' in asset && asset.prompt) base.prompt = asset.prompt;
  return base;
}

/**
 * 导入单条素材到服务端。
 * @param asset 素材元数据。
 * @param blob 图片 data URL；文本素材不需要。
 * @param thumbnail 缩略图 data URL。
 * @param fetchImpl fetch 实现。
 * @returns 导入结果。
 */
export async function importAssetToServer(
  asset: AssetItem,
  blob: string | undefined,
  thumbnail: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<AssetImportResult> {
  const response = await fetchImpl(`${ASSETS_API_PATH}/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({
      asset: serializeAssetForServer(asset),
      ...(blob ? { blob } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    }),
  });
  if (!response.ok) throw new Error(await readServerErrorMessage(response));
  const data = await response.json().catch(() => null) as { ok?: unknown; id?: unknown; skipped?: unknown } | null;
  return {
    ok: data?.ok !== false,
    id: typeof data?.id === 'string' ? data.id : undefined,
    skipped: data?.skipped === true,
  };
}

/**
 * 更新服务端素材的可编辑元数据。
 * @param asset 本地素材。
 * @param fetchImpl fetch 实现。
 * @returns 服务端返回的更新后素材；接口不返回时为空。
 */
export async function updateAssetOnServer(
  asset: AssetItem,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerAssetRecord | null> {
  const payload: Record<string, unknown> = {
    sourceKind: asset.sourceKind,
    sourceLabel: asset.sourceLabel,
    sourceRef: asset.sourceRef,
    updatedAt: asset.updatedAt,
    lastUsedAt: asset.lastUsedAt,
  };
  if (asset.kind !== 'text') {
    payload.tags = asset.tags;
    payload.note = asset.note;
    payload.name = asset.name;
    if ('prompt' in asset && asset.prompt) payload.prompt = asset.prompt;
  }
  const response = await fetchImpl(`${ASSETS_API_PATH}/${encodeURIComponent(asset.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readServerErrorMessage(response));
  const data = await response.json().catch(() => null) as { asset?: unknown } | null;
  return normalizeServerAsset(data?.asset);
}

/**
 * 删除服务端素材；服务端已不存在时视为成功。
 * @param assetId 素材 ID。
 * @param fetchImpl fetch 实现。
 */
export async function deleteAssetOnServer(assetId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const response = await fetchImpl(`${ASSETS_API_PATH}/${encodeURIComponent(assetId)}`, {
    method: 'DELETE',
    cache: 'no-store',
  });
  if (response.ok || response.status === 404) return;
  throw new Error(await readServerErrorMessage(response));
}

/**
 * 异步上传图片/文本素材；失败只告警，不影响本地操作。
 * @param asset 本地素材。
 * @param blob 图片数据。
 * @param thumbnail 缩略图。
 * @returns 不抛错的 Promise。
 */
export async function queueAssetUpload(
  asset: AssetItem,
  blob?: Blob | null,
  thumbnail?: Blob | null,
): Promise<void> {
  try {
    if (asset.kind === 'video' || asset.kind === 'audio') return;
    if (asset.kind === 'text') {
      await importAssetToServer(asset, undefined, undefined);
      return;
    }
    if (!blob || blob.size === 0) {
      warn('[asset-sync] 本地图片为空，跳过上传', { assetId: asset.id });
      return;
    }
    const blobDataUrl = await imageBlobToDataUrl(blob);
    let thumbnailDataUrl: string | undefined;
    if (thumbnail && thumbnail.size > 0 && thumbnail.size < blob.size) {
      try {
        thumbnailDataUrl = await imageBlobToDataUrl(thumbnail);
      } catch (error) {
        warn('[asset-sync] 缩略图转换失败，仅上传原图', { assetId: asset.id, error: getErrorMessage(error) });
      }
    }
    await importAssetToServer(asset, blobDataUrl, thumbnailDataUrl);
  } catch (error) {
    warn('[asset-sync] 素材上传失败，本地数据保持不变', { assetId: asset.id, error: getErrorMessage(error) });
  }
}

/**
 * 异步更新服务端素材元数据；失败只告警。
 * @param asset 本地素材。
 */
export async function queueAssetUpdate(asset: AssetItem): Promise<void> {
  try {
    if (asset.kind === 'video' || asset.kind === 'audio') return;
    await updateAssetOnServer(asset);
  } catch (error) {
    warn('[asset-sync] 素材更新同步失败', { assetId: asset.id, error: getErrorMessage(error) });
  }
}

/**
 * 异步删除服务端素材；失败只告警。
 * @param assetId 素材 ID。
 */
export async function queueAssetDelete(assetId: string): Promise<void> {
  try {
    await deleteAssetOnServer(assetId);
  } catch (error) {
    warn('[asset-sync] 素材删除同步失败', { assetId, error: getErrorMessage(error) });
  }
}

/**
 * 判断素材是否为可同步到服务端的类型。
 * @param asset 素材对象。
 * @returns 图片或文本时返回 true。
 */
export function isServerSyncableAsset(asset: AssetItem | null | undefined): asset is ImageAsset | TextAsset {
  return Boolean(asset) && asset?.kind !== 'video' && asset?.kind !== 'audio';
}

/**
 * 判断是否为图片素材（不依赖 asset-store 运行时导入）。
 * @param asset 素材对象。
 * @returns 图片素材时返回 true。
 */
export function isServerSyncableImage(asset: AssetItem | null | undefined): asset is ImageAsset {
  return Boolean(asset) && (!asset?.kind || asset.kind === 'image');
}
